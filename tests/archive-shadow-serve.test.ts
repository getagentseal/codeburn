import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter, readSnapshot } from '../src/archive/database.js'
import { verify } from '../src/archive/verify.js'
import { getConfigFilePath } from '../src/config.js'
import { readShadowStatus } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { readCacheOnDisk } from './fixtures/session-cache-io.js'
import { buildTrace, buildTraceEnv } from './helpers/build-trace.js'

const file = archiveFixture()
// Each helper starts its build in a child through tsx, which a loaded Windows runner takes many seconds to start.
vi.setConfig({ testTimeout: 120_000 })
// A comparison runs after its reply is on the wire.
const compared = { timeout: 10_000 }
const today = new Date().toISOString().slice(0, 10)
const status = ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline']

function configure(enabled: boolean) {
  const path = getConfigFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ experimentalArchiveShadow: enabled }))
}

// A quiet root is deterministic even where recursive filesystem watches are unavailable.
const quietRoot = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
fs.watch = () => ({ on() {}, close() {} })
syncBuiltinESMExports()`

const fixedClockRoot = `
const OriginalDate = Date
const fixedNow = ${Date.parse('2026-04-11T12:00:00.000Z')}
globalThis.Date = class extends OriginalDate {
  constructor(...args) { super(...(args.length ? args : [fixedNow])) }
  static now() { return fixedNow }
}`
const fixedClockImport = 'data:text/javascript,' + encodeURIComponent(fixedClockRoot)
const buildExitRoot = `
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const originalSpawn = childProcess.spawn
let builds = 0
childProcess.spawn = (...args) => {
  if (String(args[1] ?? '').includes('build-child')) {
    builds++
    if (builds === 2 && process.env.CODEBURN_TEST_SHADOW_GATE) {
      args[2] = { ...(args[2] ?? {}), env: { ...process.env, CODEBURN_TEST_BUILD_GATE_ACTIVE: '1' } }
      process.stderr.write('shadow-build-gated\\n')
    }
  }
  const child = originalSpawn(...args)
  if (String(args[1] ?? '').includes('build-child')) {
    child.once('close', code => process.stderr.write('shadow-build-exit:' + code + '\\n'))
  }
  return child
}
syncBuiltinESMExports()`
const buildExitImport = 'data:text/javascript,' + encodeURIComponent(buildExitRoot)
const progressClockRoot = `
if (process.argv[1]?.includes('build-child')) {
  let calls = 0
  Object.defineProperty(globalThis.performance, 'now', { value: () => calls++ < 4 ? 0 : 6000 })
}`
const progressClockImport = 'data:text/javascript,' + encodeURIComponent(progressClockRoot)
const buildGateRoot = `
if (process.env.CODEBURN_TEST_BUILD_GATE_ACTIVE === '1' && process.argv[1]?.includes('build-child')) {
  await new Promise(() => process.on('disconnect', () => process.exit(0)))
}`
const buildGateImport = 'data:text/javascript,' + encodeURIComponent(buildGateRoot)

const shutdown: (() => Promise<void>)[] = []
// Each helper's stderr, for a failure message.
const helperLogs: (() => string)[] = []
async function shutdownHelpers() {
  helperLogs.length = 0
  await Promise.all(shutdown.splice(0).map(close => close()))
}
afterEach(shutdownHelpers)

async function helper(quiet = false, fixedClock = false) {
  const preload = quiet ? ['--import', 'data:text/javascript,' + encodeURIComponent(quietRoot)] : []
  const traced = buildTraceEnv()
  const env = fixedClock
    ? { ...process.env, ...traced, NODE_OPTIONS: [traced.NODE_OPTIONS, '--import', fixedClockImport, '--import', buildExitImport,
      process.env.CODEBURN_TEST_SHADOW_GATE ? '--import' : '', process.env.CODEBURN_TEST_SHADOW_GATE ? progressClockImport : '',
      process.env.CODEBURN_TEST_SHADOW_GATE ? '--import' : '', process.env.CODEBURN_TEST_SHADOW_GATE ? buildGateImport : ''].filter(Boolean).join(' ') }
    : { ...process.env, ...traced }
  const child = spawn(process.execPath, ['--import', 'tsx', ...preload, 'src/cli.ts', 'serve', '--stdio'], { env })
  let stderr = ''
  helperLogs.push(() => stderr)
  let resolveBuildExit: (code: number) => void = () => undefined
  const buildExited = new Promise<number>(resolve => { resolveBuildExit = resolve })
  let resolveBuildGated: () => void = () => undefined
  const buildGated = new Promise<void>(resolve => { resolveBuildGated = resolve })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', chunk => {
    stderr += chunk
    if (stderr.includes('shadow-build-gated')) resolveBuildGated()
    const match = stderr.match(/shadow-build-exit:(-?\d+)/)
    if (match) resolveBuildExit(Number(match[1]))
  })
  const exited = once(child, 'exit')
  shutdown.push(async () => {
    child.stdin.end()
    await exited
  })
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function next() {
    const { value } = await frames.next()
    return JSON.parse(value!)
  }
  expect(await next()).toMatchObject({ ready: true })
  let id = 0
  return Object.assign(async (args: string[]) => {
    child.stdin.write(jsonl({ id: ++id, args }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    expect(frame).toMatchObject({ id, ok: true })
    return frame
  }, { buildExited, buildGated, exited, kill: () => child.kill('SIGKILL') })
}

const diagnosis = () => `steps:\n${buildTrace()}\nhelper stderr:\n${helperLogs.map(log => log()).join('\n---\n')}`

async function built(filesRead = 1) {
  await vi.waitFor(() => {
    expect(readShadowStatus().lastBuild, diagnosis()).toMatchObject({ complete: true, filesRead })
  }, { timeout: 75_000 })
}

it('does no archive work by default and picks up both changes to the setting without a restart', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  const request = await helper()
  const args = [...status, '--provider', 'claude', '--day', '2026-04-10']
  expect(JSON.parse((await request(args)).output).current.calls).toBe(1)
  expect(existsSync(dirname(archivePath()))).toBe(false)

  configure(true)
  await request(args)
  await built()
  await request(args)
  await vi.waitFor(() => expect(readShadowStatus().daysCompared).toBeGreaterThan(0), compared)
  const before = readShadowStatus()
  configure(false)
  await request(args)
  await request(args)
  expect(readShadowStatus()).toEqual(before)
})

it('reads through a held writer, then compares the same memo against newly committed costs on selected dates', async () => {
  configure(true)
  const now = new Date().toISOString()
  const between = '2026-04-11T12:00:00Z'
  writeFileSync(file(), jsonl(
    prompt('a'), reply('a'), prompt('b', between), reply('b', 42, between),
    prompt('c', now), reply('c', 13, now),
  ))
  const request = await helper(true)
  await built()
  const args = [...status, '--days', '2026-04-10,' + today]
  const { db } = openWriter(archivePath())
  let first
  try {
    db.exec('UPDATE days SET cost=cost+1')
    first = await request(args)
    expect(JSON.parse(first.output).current.calls).toBe(2)
    await vi.waitFor(() => expect(readShadowStatus()).toMatchObject({ requestsCompared: 1, daysCompared: 2, mismatches: 0 }), compared)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  const second = await request(args)
  expect(second.generation).toEqual(first.generation)
  expect(second.output).toBe(first.output)
  await vi.waitFor(() => expect(readShadowStatus()).toMatchObject({
    requestsCompared: 2, daysCompared: 4, mismatches: 1, daysMoving: 1,
    lastTenLines: [{ date: '2026-04-10', field: 'cost' }],
  }), compared)
})

it('compares only the Claude slice behind a combined total and skips filtered views', async () => {
  configure(true)
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  const sessions = join(process.env.HOME!, '.codex', 'sessions', '2026', '04', '10')
  mkdirSync(sessions, { recursive: true })
  const timestamp = '2026-04-10T09:00:00Z'
  writeFileSync(join(sessions, 'rollout-other.jsonl'), jsonl(
    { type: 'session_meta', timestamp, payload: { session_id: 'other', model: 'gpt-5.5', cwd: sessions, originator: 'codex_cli_rs' } },
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'work' }] } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1000, output_tokens: 200 }, total_token_usage: { total_tokens: 1200 },
    } } },
  ))
  const request = await helper()
  await built()
  const args = [...status, '--day', '2026-04-10']
  expect(JSON.parse((await request(args)).output).current.calls).toBe(2)
  await request([...args, '--project', 'other'])
  await request([...args, '--provider', 'codex'])
  await vi.waitFor(() => expect(readShadowStatus()).toMatchObject({
    requestsCompared: 1, daysCompared: 1, mismatches: 0,
    daysSkippedByReason: { 'project-filter': 1, 'unsupported-provider': 1 },
  }), compared)
})

it('compares a background fill only when its memo is served', async () => {
  configure(true)
  vi.stubEnv('CODEBURN_SERVE_PROGRESSIVE', '1')
  vi.stubEnv('CODEBURN_SERVE_FILL_DELAY_MS', '10')
  const old = new Date(Date.now() - 200 * 86400_000)
  writeFileSync(file('old'), jsonl(reply('old', 30, old.toISOString())))
  utimesSync(file('old'), old, old)
  writeFileSync(file(), jsonl(reply('new', 20, new Date().toISOString())))
  const request = await helper(true)
  await built(2)
  const first = await request(status)
  expect(JSON.parse(first.output).hydration.complete).toBe(false)
  await vi.waitFor(async () => expect((await readCacheOnDisk()).complete).toBe(true), { timeout: 10_000 })
  const filled = await request(status)
  expect(JSON.parse(filled.output).hydration).toBeUndefined()
  expect(filled.generation.n).toBe(2)
  await vi.waitFor(() => expect(readShadowStatus()).toMatchObject({
    requestsCompared: 1, daysCompared: 1, mismatches: 0, daysSkippedByReason: { 'product-incomplete': 1 },
  }), compared)
})

it('records a failed build and keeps answering requests', async () => {
  configure(true)
  writeFileSync(file(), 'invalid\n')
  const request = await helper()
  await vi.waitFor(() => expect(readShadowStatus().lastBuild, diagnosis()).toMatchObject({
    complete: false, error: expect.any(String),
  }), { timeout: 10_000 })
  await request(status)
  await request(['status', '--format', 'json'])
  expect(readShadowStatus().mismatches).toBe(0)
})

it('steps again soon after a held archive turned its steps away, well before the next interval', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  expect((await buildArchive()).complete).toBe(true)
  configure(true)
  // Another process holds the archive's write lock: each step child meets it and says busy.
  const { db } = openWriter(archivePath())
  try {
    await helper()
    // Past the four quick retries a step used to get; a Windows runner starts each child slowly.
    await vi.waitFor(() => expect(buildTrace().match(/message "busy"/g)?.length ?? 0, diagnosis()).toBeGreaterThanOrEqual(5),
      { timeout: 110_000 })
  } finally {
    db.exec('ROLLBACK')
    db.close()
  }
  // The step interval is five minutes; a freed lock is stepped within a minute.
  await vi.waitFor(() => expect(readShadowStatus().lastBuild, diagnosis()).toMatchObject({ complete: true }), { timeout: 50_000 })
}, 200_000)

it('shares a single build between two helpers and retains both comparisons', async () => {
  configure(true)
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  const first = await helper(false, true)
  await expect(first.buildExited).resolves.toBe(0)
  expect(readShadowStatus().lastBuild).toMatchObject({ complete: true, filesRead: 1 })
  const second = await helper(false, true)
  await expect(second.buildExited).resolves.toBe(0)
  const helpers = [first, second]
  const args = [...status, '--provider', 'claude', '--day', '2026-04-10']
  await Promise.all(helpers.map(request => request(args)))
  await shutdownHelpers()
  expect(readShadowStatus()).toMatchObject({
    requestsCompared: 2, daysCompared: 2, mismatches: 0, lastBuild: { filesRead: 1 },
  })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT count(*) AS n FROM frames').get())).toEqual({ n: 1 })
  expect(Object.values(verify(archivePath())).every(count => count === 0)).toBe(true)
})

it('answers while catch-up is gated and restarts after the helper is killed', async () => {
  configure(true)
  vi.stubEnv('CODEBURN_TEST_SHADOW_GATE', '1')
  const oldData = jsonl(prompt('old', '2026-04-08T09:00:00Z'), reply('old', 80, '2026-04-08T09:01:00Z'))
  const newData = jsonl(prompt('new', '2026-04-10T09:00:00Z'), reply('new', 80, '2026-04-10T09:01:00Z'))
  writeFileSync(file('old'), oldData)
  writeFileSync(file('new'), newData)
  utimesSync(file('old'), new Date('2026-04-08T00:00:00Z'), new Date('2026-04-08T00:00:00Z'))
  utimesSync(file('new'), new Date('2026-04-10T00:00:00Z'), new Date('2026-04-10T00:00:00Z'))
  const first = await helper(true, true)
  await expect(first.buildExited).resolves.toBe(0)
  const firstShadow = archive('shadow')
  expect(firstShadow.lastBuild).toMatchObject({ complete: false, progress: {
    mode: 'catching-up', filesRead: 1, filesRemaining: 1,
    bytesRead: Buffer.byteLength(newData), bytesRemaining: Buffer.byteLength(oldData), oldestAffectedDay: '2026-04-08',
  } })
  expect(firstShadow.lastBuild.progress.estimatedSecondsRemaining).toBeGreaterThan(0)
  const firstFrame = readSnapshot(archivePath(), db => db.prepare('SELECT id, file_offset, file_bytes FROM frames ORDER BY id LIMIT 1').get())
  await first.buildGated
  const firstRequest = await first(status)
  const secondRequest = await first(status)
  expect(firstRequest.ok).toBe(true)
  expect(secondRequest.ok).toBe(true)
  expect(secondRequest.generation).toEqual(firstRequest.generation)
  first.kill()
  await first.exited
  await shutdownHelpers()

  vi.stubEnv('CODEBURN_TEST_SHADOW_GATE', '')
  const second = await helper(true, true)
  await expect(second.buildExited).resolves.toBe(0)
  const finalShadow = archive('shadow')
  expect(finalShadow.lastBuild).toMatchObject({ complete: true, filesRead: 1, progress: {
    filesRemaining: 0, bytesRemaining: 0, oldestAffectedDay: null, estimatedSecondsRemaining: 0,
  } })
  expect(Object.values(verify(archivePath())).every(count => count === 0)).toBe(true)
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT count(*) AS n FROM frames').get())).toEqual({ n: 2 })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT id, file_offset, file_bytes FROM frames ORDER BY id LIMIT 1').get())).toEqual(firstFrame)
})
