import { EventEmitter } from 'node:events'
import { watch, watchFile, unwatchFile, type FSWatcher, appendFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as registry from '../src/providers/index.js'
import type { Provider } from '../src/providers/types.js'
import { inputFingerprint, scanInputs, watchInputs, type InputChange, type WatchOptions } from '../src/db/watch.js'

vi.mock('node:fs', async importActual => {
  const fs = await importActual<typeof import('node:fs')>()
  return { ...fs, watch: vi.fn(fs.watch), watchFile: vi.fn(fs.watchFile), unwatchFile: vi.fn(fs.unwatchFile) }
})

let home: string
let root: string
let db: string
let providers: Provider[]
let watcher: Awaited<ReturnType<typeof watchInputs>> | undefined
const changes: InputChange[] = []
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function provider(name: string, dir: string): Provider {
  return {
    name,
    displayName: name,
    modelDisplayName: model => model,
    toolDisplayName: tool => tool,
    createSessionParser() { throw new Error('detection must not parse sessions') },
    async probeRoots() { return [{ path: dir, label: 'sessions' }] },
    async discoverSessions() {
      return readdirSync(dir).filter(file => file.endsWith('.jsonl'))
        .map(file => ({ path: join(dir, file), project: 'p', provider: name }))
    },
  }
}

async function start(opts: WatchOptions = {}) {
  watcher = await watchInputs(event => changes.push(event), { debounceMs: 20, safetyMs: 80, ...opts })
}

async function changed(path: string) {
  await vi.waitFor(() => expect(changes.some(event => event.paths.includes(path))).toBe(true), { timeout: 3000 })
  const event = changes.find(row => row.paths.includes(path))!
  changes.length = 0
  return event
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-watch-'))
  root = join(home, 'sessions')
  db = join(root, 'usage.sqlite')
  mkdirSync(root)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CODEBURN_DB_PATH', db)
  providers = [provider('example', root)]
  vi.spyOn(registry, 'getAllProviders').mockImplementation(async () => providers)
})

afterEach(() => {
  watcher?.close()
  watcher = undefined
  changes.length = 0
  vi.mocked(watch).mockReset()
  vi.mocked(watchFile).mockClear()
  vi.mocked(unwatchFile).mockClear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it('tracks successive appends, replacement, deletion and creation while ignoring generated files', async () => {
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'a')
  await start()
  for (const suffix of ['', '-wal', '-journal', '-shm', '.worker.lock']) writeFileSync(db + suffix, '')
  writeFileSync(join(root, 'provider.db-shm'), '')
  writeFileSync(join(root, 'noise.txt'), 'ignored')
  await sleep(200)
  expect(changes).toEqual([])
  for (const chunk of ['b', 'c']) {
    appendFileSync(file, chunk)
    expect((await changed(file)).providers).toEqual(['example'])
  }
  writeFileSync(file + '.tmp', 'xyz')
  renameSync(file + '.tmp', file)
  await changed(file)
  rmSync(file)
  await changed(file)
  writeFileSync(file, 'replacement')
  await changed(file)
  watcher!.close()
  appendFileSync(file, 'after close')
  await sleep(150)
  expect(changes).toEqual([])
})

it('watches a database via its parent, including new WALs and replacement inodes', async () => {
  const path = join(root, 'state.db')
  writeFileSync(path, 'old')
  providers[0]!.probeRoots = async () => [{ path, label: 'db' }]
  providers[0]!.discoverSessions = async () => [{ path: path + '#session=1', project: '', provider: 'example' }]
  await start()
  writeFileSync(path + '-wal', 'new')
  await changed(path + '-wal')
  writeFileSync(path + '.tmp', 'new')
  renameSync(path + '.tmp', path)
  await changed(path)
  appendFileSync(path, 'append')
  await changed(path)
})

it('takes one update of a session in a shared database as one change of that tool', async () => {
  const path = join(root, 'opencode.db')
  writeFileSync(path, 'old')
  let version = 1_700_000_000_000
  providers[0]!.discoverSessions = async () => ['a', 'b'].map(id =>
    ({ path: `${path}:${id}`, project: 'p', provider: 'example', sourceVersion: id === 'a' ? version : 1 }))
  await start({ safetyMs: 700 })
  for (const message of ['first', 'second']) {
    version += 1000
    appendFileSync(path, message)
    expect(await changed(path)).toEqual({ full: false, providers: ['example'], paths: [path] })
  }
  // The next full scan reads the new version. The file has not changed since.
  await sleep(900)
  expect(changes).toEqual([])
})

it('watches the Orca sessions of Antigravity on Windows', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const dir = join(home, 'roaming', 'orca', 'agy-sessions', 'abc123', 'conversations')
  const path = join(dir, 'session.pb')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, 'old')
  vi.stubEnv('APPDATA', join(home, 'roaming'))
  providers = [(await registry.getProvider('antigravity'))!]
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    await start()
    appendFileSync(path, 'step')
    expect(await changed(path)).toEqual({ full: false, providers: ['antigravity'], paths: [path] })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

it('follows Pi into the session folder that its settings name', async () => {
  const folder = join(home, 'pi-sessions')
  const path = join(folder, 'a.jsonl')
  mkdirSync(folder)
  writeFileSync(path, JSON.stringify({ type: 'session', id: 'a', timestamp: '2026-04-16T10:00:00Z', cwd: '/work/app' }) + '\n')
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
  providers = [(await registry.getProvider('pi'))!]
  await start()
  writeFileSync(join(home, '.pi', 'agent', 'settings.json'), JSON.stringify({ sessionDir: folder }))
  expect((await changed(path)).providers).toEqual(['pi'])
  await sleep(200)
  changes.length = 0
  appendFileSync(path, '{}\n')
  expect(await changed(path)).toEqual({ full: false, providers: ['pi'], paths: [path] })
})

it('reconciles an unwatchable source, config and pricing with safety scans, then stays quiet', async () => {
  providers[0]!.probeRoots = async () => []
  await start({ safetyMs: 50 })
  const path = join(root, 'missed.jsonl')
  writeFileSync(path, 'initial')
  expect(await changed(path)).toMatchObject({ full: false, providers: ['example'] })
  const config = join(home, '.config', 'codeburn')
  mkdirSync(config, { recursive: true })
  const settings = join(config, 'config.json')
  writeFileSync(settings, '{}')
  expect((await changed(settings)).full).toBe(true)
  mkdirSync(join(home, 'cache'))
  const pricing = join(home, 'cache', 'litellm-pricing.json')
  writeFileSync(pricing, '{}')
  expect((await changed(pricing)).full).toBe(true)
  await sleep(200)
  expect(changes).toEqual([])
})

it('looks at an old Claude log in turn, and at once when it is named, when events were lost or when it is new', async () => {
  const project = join(root, 'project')
  mkdirSync(project)
  const old = new Date(Date.now() - 3 * 86_400_000)
  const log = (name: string, text = 'one\n') => {
    const path = join(project, `${name}.jsonl`)
    writeFileSync(path, text)
    utimesSync(path, old, old)
    return path
  }
  const [quiet, named, folder] = [log('quiet'), log('named'), log('folder')]
  let looks = 0
  providers = [{ ...provider('claude', root), async discoverSessions() { looks++; return [{ path: project, project: 'p', provider: 'claude' }] } }]
  let tell: (file: string | null) => void = () => {}
  vi.mocked(watch).mockImplementation(((path, _, listener) => {
    if (String(path) === root) tell = file => (listener as (event: string, file: string | null) => void)('change', file)
    return Object.assign(new EventEmitter(), { close() {} }) as FSWatcher
  }) as typeof watch)
  const turn = (path: string) => Number(statSync(path, { bigint: true }).ino % 10n)

  // The first look of all is at every file, so the regular ones begin with turn 2.
  await start({ safetyMs: 400 })
  log('quiet', 'two and more\n')
  await vi.waitFor(() => expect(changes.flatMap(event => event.paths)).toEqual([quiet]), { timeout: 15_000, interval: 5 })
  expect(looks - 1).toBe(((turn(quiet) + 8) % 10) + 1)
  watcher!.close()
  changes.length = 0

  await start({ safetyMs: 60_000 })
  log('named', 'two and more\n')
  tell('project/named.jsonl')
  expect((await changed(named)).paths).toEqual([named])

  // Another folder came in its place.
  log('folder', 'two and more\n')
  tell('project')
  expect((await changed(folder)).paths).toEqual([folder])

  // A new log is seen in the list. The old one beside it is not asked for.
  log('quiet', 'three\n')
  const added = log('added')
  tell('project/added.jsonl')
  expect((await changed(added)).paths).toEqual([added])

  // The system says that it lost some events.
  tell(null)
  expect((await changed(quiet)).paths).toEqual([quiet])
}, 40_000)

it('looks at an old log that is named while the regular look is about to begin', async () => {
  const project = join(root, 'project')
  mkdirSync(project)
  const old = new Date(Date.now() - 3 * 86_400_000)
  const path = join(project, 'old.jsonl')
  const say = (text: string) => { writeFileSync(path, text); utimesSync(path, old, old) }
  say('one\n')
  providers = [{ ...provider('claude', root), async discoverSessions() { return [{ path: project, project: 'p', provider: 'claude' }] } }]
  let tell: (file: string) => void = () => {}
  vi.mocked(watch).mockImplementation(((at, _, listener) => {
    if (String(at) === root) tell = file => (listener as (event: string, file: string) => void)('change', file)
    return Object.assign(new EventEmitter(), { close() {} }) as FSWatcher
  }) as typeof watch)
  // A regular look is due after 300 ms and begins 300 ms later. The first of them takes the logs of turn 2, the second those of turn 3.
  const turn = Number(statSync(path, { bigint: true }).ino % 10n)
  await start({ safetyMs: 300, debounceMs: 300 })
  if (turn === 2) { await sleep(600); await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(true)) }
  await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(false), { interval: 5 })
  say('two and more\n')
  tell('project/old.jsonl')
  await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(true), { interval: 5 })
  expect(changes.flatMap(event => event.paths)).toEqual([path])
})

it('looks at every file by itself, and sooner, while the system tells of nothing', async () => {
  const project = join(root, 'project')
  mkdirSync(project)
  const old = new Date(Date.now() - 3 * 86_400_000)
  const path = join(project, 'old.jsonl')
  const say = (text: string) => { writeFileSync(path, text); utimesSync(path, old, old) }
  say('one\n')
  providers = [{ ...provider('claude', root), async discoverSessions() { return [{ path: project, project: 'p', provider: 'claude' }] } }]
  vi.mocked(watch).mockImplementation((() => Object.assign(new EventEmitter(), { close() {} }) as FSWatcher) as typeof watch)
  await start({ safetyMs: 300_000 })
  expect([watcher!.allTold(), watcher!.seenUpTo()]).toEqual([true, undefined])

  const before = Date.now()
  watcher!.setDeaf(true)
  // Until it has looked it knows of nothing since its first look.
  expect(watcher!.allTold()).toBe(false)
  expect(watcher!.seenUpTo()).toBeLessThanOrEqual(before)
  await vi.waitFor(() => expect(watcher!.seenUpTo()).toBeGreaterThanOrEqual(before))
  expect(changes).toEqual([])

  // Nobody tells of this one, and it is no log of today.
  say('two and more\n')
  await vi.waitFor(() => expect(changes.flatMap(event => event.paths)).toEqual([path]), { timeout: 30_000 })
  expect(watcher!.allTold()).toBe(false)

  // What came in the last moment before it hears again is found by one more look.
  say('three\n')
  changes.length = 0
  let upTo: number | undefined
  const told = changes.push.bind(changes)
  changes.push = (...events) => { upTo = watcher!.seenUpTo(); return told(...events) }
  try {
    watcher!.setDeaf(false)
    expect(watcher!.allTold()).toBe(false)
    await vi.waitFor(() => expect(watcher!.allTold()).toBe(true))
  } finally { delete (changes as { push?: unknown }).push }
  expect(changes.flatMap(event => event.paths)).toEqual([path])
  expect([typeof upTo, watcher!.seenUpTo()]).toEqual(['number', undefined])
}, 45_000)

it('uses an idle gap for a due sweep but preserves the deadline when reads resume', async () => {
  providers[0]!.probeRoots = async () => []
  const discover = vi.spyOn(providers[0]!, 'discoverSessions')
  await start({ safetyMs: 1200 })
  watcher!.setIdle(true)
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2), { timeout: 900 })
  await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(true))
  watcher!.setIdle(true)
  watcher!.setIdle(false)
  await sleep(700)
  expect(discover).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(3))
})

it('starts a queued safety sweep before a read without suppressing new inputs', async () => {
  providers[0]!.probeRoots = async () => []
  await start({ debounceMs: 30_000, safetyMs: 50 })
  const file = join(root, 'late.jsonl')
  writeFileSync(file, 'a')
  await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(false))
  await watcher!.settleForRead()
  expect(changes[0]?.paths).toContain(file)
})

it('tracks account and name metadata even when no session files change', async () => {
  providers = [provider('codex', root), provider('claude', root)]
  const config = join(home, '.config', 'codeburn')
  mkdirSync(config, { recursive: true })
  await start()
  const index = join(home, 'session_index.jsonl')
  writeFileSync(index, '{}')
  expect((await changed(index)).providers).toEqual(['codex'])
  const log = join(config, 'identity-log.v1.json')
  writeFileSync(log, '{}')
  expect((await changed(log)).providers).toEqual(['claude'])
})

it('keeps the previous baseline through discovery failure and detects the next successful sweep', async () => {
  const errors = vi.fn()
  const provider = providers[0]!
  provider.probeRoots = async () => []
  const discover = provider.discoverSessions
  await start({ safetyMs: 40, onError: errors })
  provider.discoverSessions = async () => { throw new Error('temporarily unavailable') }
  const file = join(root, 'pending.jsonl')
  writeFileSync(file, 'a')
  await vi.waitFor(() => expect(changes).toEqual([{ providers: [], paths: [], full: true }]))
  expect(errors).toHaveBeenCalled()
  expect(watcher!.scanComplete()).toBe(false)
  provider.discoverSessions = discover
  expect((await changed(file)).full).toBe(true)
})

it('takes a tool nobody may read for one change, and says of the others that everything was told', async () => {
  const [shut, path] = [provider('shut', join(home, 'shut')), join(root, 'first.jsonl')]
  mkdirSync(join(home, 'shut'))
  writeFileSync(join(home, 'shut', 'mine.jsonl'), 'x')
  writeFileSync(path, 'x')
  providers.push(shut)
  const discover = shut.discoverSessions
  shut.discoverSessions = async () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) }
  await start()
  expect(watcher!.allTold()).toBe(true)
  appendFileSync(path, 'x')
  expect(await changed(path)).toEqual({ providers: ['example'], paths: [path], full: false })
  shut.discoverSessions = discover
  await vi.waitFor(() => expect(changes).toMatchObject([{ providers: ['shut'], paths: [join(home, 'shut', 'mine.jsonl')] }]), { timeout: 3000 })
  // The same logs as before, after they could not be read for a while.
  for (const now of [async () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) }, discover]) {
    changes.length = 0
    shut.discoverSessions = now
    await vi.waitFor(() => expect(changes).toEqual([{ providers: ['shut'], paths: [], full: true }]), { timeout: 3000 })
    await sleep(300)
    expect(changes).toHaveLength(1)
  }
  await vi.waitFor(() => expect(watcher!.allTold()).toBe(true))
})

it('fingerprints same-length rewrites and directory-shaped sources without calling network providers', async () => {
  const nested = join(root, 'sub')
  mkdirSync(nested)
  const file = join(nested, 'messages.jsonl')
  writeFileSync(file, 'ab')
  const timestamp = new Date('2025-01-01')
  utimesSync(file, timestamp, timestamp)
  providers[0]!.discoverSessions = async () => [{ path: nested, provider: 'example', project: 'p' }]
  const network = vi.fn(async () => [])
  providers.push({ ...providers[0]!, network: true, name: 'remote', discoverSessions: network })
  const before = await inputFingerprint()
  expect(await inputFingerprint()).toEqual(before)
  await sleep(30)
  writeFileSync(file, 'cd')
  utimesSync(file, timestamp, timestamp)
  expect(statSync(file).mtimeMs).toBe(timestamp.getTime())
  expect(await inputFingerprint()).not.toBe(before)
  expect(network).not.toHaveBeenCalled()
})

it('debounces native writes and retains events delivered during an in-flight discovery', async () => {
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'a')
  let note!: (event: string, file: string) => void
  const close = vi.fn()
  vi.mocked(watch).mockImplementation(((path, _, listener) => {
    if (path === root) note = listener as typeof note
    return Object.assign(new EventEmitter(), { close }) as unknown as FSWatcher
  }) as typeof watch)
  const source = providers[0]!
  const discover = vi.spyOn(source, 'discoverSessions')
  await start({ safetyMs: 60_000 })
  for (let i = 0; i < 10; i++) {
    appendFileSync(file, 'x')
    note('change', 'session.jsonl')
  }
  expect((await changed(file)).full).toBe(false)
  expect(discover).toHaveBeenCalledTimes(1)
  // Simulate a file appearing just after the discovery listing was captured.
  const second = join(root, 'second.jsonl')
  discover.mockImplementationOnce(async () => {
    writeFileSync(second, 'new')
    note('rename', 'second.jsonl')
    return [{ path: file, project: 'p', provider: 'example' }]
  })
  note('rename', 'unrelated.tmp')
  await changed(second)
  expect(discover).toHaveBeenCalledTimes(3)
  watcher!.close()
  expect(close).toHaveBeenCalled()
})

it('treats native watcher exhaustion as polling fallback, never as an input change', async () => {
  const errors = vi.fn()
  vi.mocked(watch).mockImplementation(() => { throw Object.assign(new Error('watch limit'), { code: 'EMFILE' }) })
  await start({ onError: errors })
  await sleep(250)
  expect(changes).toEqual([])
  expect(errors).toHaveBeenCalledTimes(1)
  expect(watch).toHaveBeenCalledTimes(1)
  const file = join(root, 'after-failure.jsonl')
  writeFileSync(file, 'a')
  await changed(file)
  expect(errors).toHaveBeenCalledTimes(1)
})

it('polls active files after a native watch failure before the long safety scan', async () => {
  vi.mocked(watch).mockImplementation(() => { throw new Error('watch unavailable') })
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'a')
  await start({ safetyMs: 60_000 })
  expect([...watcher!.trackedInputs().keys()]).toContain(file)
  await sleep(100)
  appendFileSync(file, 'b')
  expect((await changed(file)).full).toBe(false)
})

it('keeps a watch from look to look, and takes a new one when another folder stands at its place', async () => {
  await start({ safetyMs: 40 })
  const first = vi.mocked(watch).mock.calls.length
  const asked = () => vi.mocked(watch).mock.calls.slice(first).map(([path]) => String(path))
  expect(first).toBeGreaterThan(0)
  await sleep(300)
  expect(asked()).toEqual([])
  renameSync(root, root + '-before')
  mkdirSync(root)
  await vi.waitFor(() => expect(asked()).toEqual([root]))
  const file = join(root, 'in-the-new-folder.jsonl')
  writeFileSync(file, 'a')
  await changed(file)
  await sleep(200)
  expect(asked()).toEqual([root])
})

it('invalidates once on failed probes and again on full recovery even with unchanged files', async () => {
  const probe = providers[0]!.probeRoots
  providers[0]!.probeRoots = async () => { throw new Error('inaccessible root') }
  await start({ safetyMs: 40 })
  await sleep(180)
  expect(changes).toEqual([{ providers: [], paths: [], full: true }])
  expect(watcher!.scanComplete()).toBe(false)
  providers[0]!.probeRoots = probe
  await vi.waitFor(() => expect(changes).toHaveLength(2))
  expect(changes[1]).toEqual({ providers: [], paths: [], full: true })
  // Looks follow each other every 40 ms here, and macOS can hold the program for 0.4 s when one sets up its watch again.
  await vi.waitFor(() => expect(watcher!.scanComplete()).toBe(true), { timeout: 10_000, interval: 5 })
})

it('removes exactly the fallback polling listeners it added on close', async () => {
  vi.mocked(watch).mockImplementation(() => { throw new Error('watch unavailable') })
  await start({ safetyMs: 60_000 })
  expect(watcher!.scanComplete()).toBe(true)
  expect([...watcher!.trackedInputs().keys()]).toEqual(expect.arrayContaining([root, join(home, 'cache', 'litellm-pricing.json')]))
  const subscriptions = vi.mocked(watchFile).mock.calls
  expect(subscriptions.length).toBeGreaterThan(0)
  watcher!.close()
  watcher!.close()
  expect(watcher!.scanComplete()).toBe(false)
  expect(unwatchFile).toHaveBeenCalledTimes(subscriptions.length)
  for (const [path, , listener] of subscriptions) expect(unwatchFile).toHaveBeenCalledWith(path, listener)
})

it('rediscovers inputs before allowing reuse after an independent check fails', async () => {
  await start({ safetyMs: 60_000 })
  const created = join(root, 'unannounced.jsonl')
  writeFileSync(created, 'a')
  watcher!.rescan()
  expect(watcher!.scanComplete()).toBe(false)
  expect((await changed(created)).full).toBe(true)
  expect([...watcher!.trackedInputs().keys()]).toContain(created)
  expect(watcher!.scanComplete()).toBe(true)
})

it('ignores empty SQLite WAL churn but observes the first frame and a later checkpoint', async () => {
  const path = join(root, 'state.db')
  const wal = path + '-wal'
  writeFileSync(path, 'main')
  providers[0]!.probeRoots = async () => [{ path, label: 'db' }, { path: wal, label: 'wal' }]
  providers[0]!.discoverSessions = async () => [{ path: path + '#session=1', project: '', provider: 'example' }]
  await start()
  const before = await inputFingerprint()
  writeFileSync(wal, '')
  await sleep(220)
  expect(await inputFingerprint()).toBe(before)
  rmSync(wal)
  await sleep(220)
  expect(changes).toEqual([])
  writeFileSync(wal, 'frame')
  await changed(wal)
  expect(await inputFingerprint()).not.toBe(before)
  writeFileSync(wal, '')
  await changed(wal)
  expect(await inputFingerprint()).toBe(before)
})

it('ignores a metadata touch of Hermes WAL bytes but observes an equal-size replacement', async () => {
  const path = join(root, 'state.db')
  const wal = path + '-wal'
  writeFileSync(path, 'main')
  writeFileSync(wal, 'frame-a')
  providers = [provider('hermes', root)]
  providers[0]!.discoverSessions = async () => [{ path: path + '#hermes-session=a', project: '', provider: 'hermes' }]
  await start()
  const before = statSync(wal)
  utimesSync(wal, before.atime, new Date(before.mtimeMs + 2000))
  await sleep(250)
  expect(changes).toEqual([])
  writeFileSync(wal, 'frame-b')
  utimesSync(wal, before.atime, before.mtime)
  await changed(wal)
})

it('hears of what is read of Hermes and not of its heartbeat, across checkpoints and in both files', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const path = join(root, 'state.db')
  const wal = path + '-wal'
  const source = new DatabaseSync(path)
  try {
    source.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, model TEXT, input_tokens INTEGER, output_tokens INTEGER, last_activity_at REAL);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL);
      CREATE TABLE session_model_usage(session_id TEXT, task TEXT, model TEXT, billing_provider TEXT, billing_base_url TEXT, billing_mode TEXT, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT, first_seen REAL);
      CREATE TABLE gateway_heartbeats(at REAL);
      INSERT INTO sessions VALUES('a', 'm', 10, 5, 0);
      INSERT INTO messages VALUES(1, 'a', 'user', 'first', NULL, 1)`)
    providers = [provider('hermes', root)]
    providers[0]!.discoverSessions = async () => [{ path: path + '#hermes-session=a', project: '', provider: 'hermes' }]
    await start()
    const before = (await scanInputs()).get('hermes')
    source.exec('INSERT INTO gateway_heartbeats VALUES(1); UPDATE sessions SET last_activity_at = 1')
    await sleep(250)
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    await sleep(250)
    source.exec('INSERT INTO gateway_heartbeats VALUES(2)')
    await sleep(250)
    expect(changes).toEqual([])
    expect((await scanInputs()).get('hermes')).toEqual(before)
    for (const change of [
      'UPDATE sessions SET output_tokens = 6',
      // The same length, the same number and the same time.
      "UPDATE messages SET content = 'fir5t'",
      "INSERT INTO session_model_usage(session_id, task, model, input_tokens) VALUES('a', 'title', 'm', 3)",
      "INSERT INTO sessions VALUES('b', 'm', 1, 1, 0)",
      "DELETE FROM sessions WHERE id = 'b'",
    ]) {
      const was = (await scanInputs()).get('hermes')
      source.exec(change)
      await changed(wal)
      expect((await scanInputs()).get('hermes'), change).not.toEqual(was)
    }
  } finally { source.close() }
})

it('observes Antigravity titles and lineage across WAL checkpoints without waking for unrelated metadata', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const path = join(root, 'conversation_summaries.db')
  const wal = path + '-wal'
  const source = new DatabaseSync(path)
  try {
    source.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, parent_conversation_id TEXT, heartbeat INTEGER);
      INSERT INTO conversation_summaries VALUES('abc','first',NULL,0)`)
    providers = [provider('antigravity', root)]
    providers[0]!.probeRoots = async () => [{ path, label: 'summaries' }, { path: wal, label: 'summaries' }]
    await start()
    source.exec('UPDATE conversation_summaries SET heartbeat=1')
    await sleep(250)
    expect(changes).toEqual([])
    source.exec("UPDATE conversation_summaries SET title='second'")
    await changed(wal)
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    await sleep(250)
    expect(changes).toEqual([])
    source.exec("UPDATE conversation_summaries SET title='first'")
    await changed(wal)
    source.exec("UPDATE conversation_summaries SET parent_conversation_id='parent'")
    await changed(wal)
  } finally { source.close() }
})

it('does not wake for an Antigravity checkpoint whose two files are seen one after the other', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const path = join(root, 'conversation_summaries.db')
  const wal = path + '-wal'
  const source = new DatabaseSync(path)
  const listeners: Array<(event: string, file: string) => void> = []
  const note = (file: string) => { for (const listener of listeners) listener('change', file) }
  vi.mocked(watch).mockImplementation(((dir, _, listener) => {
    if (dir === root) listeners.push(listener as typeof listeners[number])
    return Object.assign(new EventEmitter(), { close() {} }) as unknown as FSWatcher
  }) as typeof watch)
  try {
    source.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, heartbeat INTEGER);
      INSERT INTO conversation_summaries VALUES('abc','first',0)`)
    providers = [provider('antigravity', root)]
    providers[0]!.probeRoots = async () => [{ path, label: 'summaries' }, { path: wal, label: 'summaries' }]
    await start({ debounceMs: 1, safetyMs: 60_000 })
    // Both files changed, and one of them is told first.
    for (const first of ['conversation_summaries.db', 'conversation_summaries.db-wal']) {
      source.exec('UPDATE conversation_summaries SET heartbeat = heartbeat + 1; PRAGMA wal_checkpoint; UPDATE conversation_summaries SET heartbeat = heartbeat + 1')
      note(first)
      await sleep(100)
      expect(changes, first).toEqual([])
    }
    source.exec("UPDATE conversation_summaries SET title = 'second'")
    note('conversation_summaries.db-wal')
    await changed(wal)
  } finally { source.close() }
})

it('settles a queued event before a desktop read and still reports actual changes', async () => {
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'a')
  let note!: (event: string, file: string) => void
  const close = vi.fn()
  vi.mocked(watch).mockImplementation(((path, _, listener) => {
    if (path === root) note = listener as typeof note
    return Object.assign(new EventEmitter(), { close }) as unknown as FSWatcher
  }) as typeof watch)
  await start({ debounceMs: 30_000, safetyMs: 60_000 })
  const discover = providers[0]!.discoverSessions!
  vi.spyOn(providers[0]!, 'discoverSessions').mockImplementationOnce(() => {
    note('change', 'noise.txt')
    return discover()
  })
  writeFileSync(join(root, 'noise.txt'), 'ignored')
  note('change', 'noise.txt')
  await watcher!.settleForRead()
  expect(watcher!.scanComplete()).toBe(true)
  expect(changes).toEqual([])
  appendFileSync(file, 'b')
  note('change', 'session.jsonl')
  await watcher!.settleForRead()
  expect(changes).toHaveLength(1)
  expect(changes[0]?.paths).toContain(file)
})

it.each(['poll', 'safety'])('groups active changes across a staggered %s scan in provider order', async mode => {
  const other = join(home, 'projects')
  mkdirSync(other)
  const codex = join(root, 'a.jsonl')
  const claude = join(other, 'b.jsonl')
  const sibling = join(other, 'c.jsonl')
  writeFileSync(codex, 'one')
  writeFileSync(claude, 'one')
  writeFileSync(sibling, 'one')
  const first = provider('codex', root)
  const second = provider('claude', other)
  const discover = async () => [{ path: other, provider: 'claude', project: 'p' }]
  second.discoverSessions = discover
  providers = [first, second]
  vi.mocked(watch).mockImplementation(() => { throw new Error('watch unavailable') })
  vi.mocked(watchFile).mockImplementation(() => undefined as never)
  try {
    await start({ safetyMs: 60_000 })
    const update = () => {
      appendFileSync(codex, 'two')
      appendFileSync(claude, 'two')
      appendFileSync(sibling, 'two')
    }
    const signal = (path: string) => {
      const listener = vi.mocked(watchFile).mock.calls.find(([p]) => p === path)![2]!
      listener(statSync(path), statSync(path))
    }
    if (mode === 'poll') {
      update()
      signal(claude)
    } else {
      vi.spyOn(second, 'discoverSessions').mockImplementationOnce(async () => { update(); return discover() })
      watcher!.rescan()
    }
    await vi.waitFor(() => expect(changes).toHaveLength(1))
    expect(changes[0]?.providers).toEqual(['codex', 'claude'])
    expect(changes[0]?.paths.sort()).toEqual([codex, claude, sibling].sort())
    signal(codex)
    signal(sibling)
    await watcher!.settleForRead()
    expect(changes).toHaveLength(1)
    rmSync(codex)
    appendFileSync(claude, 'three')
    signal(claude)
    await vi.waitFor(() => expect(changes).toHaveLength(2))
    expect(changes[1]?.providers).toEqual(['codex', 'claude'])
    expect(watcher!.trackedInputs().has(codex)).toBe(false)
  } finally { vi.mocked(watchFile).mockReset() }
})
