// `agy` is started at most once every five minutes by every CodeBurn on the machine together: the desktop app
// and the Windows dock poll `codeburn quota` while a person may run it too.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const identity = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined, reached: () => {} }))
vi.mock('../src/claude-identity.js', async original => {
  const actual = await original<typeof import('../src/claude-identity.js')>()
  return { ...actual, currentClaudeMarker: async (dir: string) => { identity.reached(); await identity.gate; return actual.currentClaudeMarker(dir) } }
})

import { removeClaudeAccount } from '../src/quota/accounts.js'
import * as cli from '../src/quota/antigravity.js'
import { collectQuota, quotaCommandOptions, type ProviderReader } from '../src/quota/index.js'
import { loadLastReadings, lockLastReadings, saveLastReadings, type LastReading } from '../src/quota/last-reading.js'

const T0 = new Date('2026-12-08T12:00:00Z').getTime()
const answer = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.7 }] },
] } } })
const store = () => join(process.env.CODEBURN_CACHE_DIR!, 'quota-last-readings.json')
/** The lock as another program leaves it on disk. */
const heldBy = (pid: number) => {
  mkdirSync(process.env.CODEBURN_CACHE_DIR!, { recursive: true })
  writeFileSync(join(process.env.CODEBURN_CACHE_DIR!, 'quota-last-readings.lock'), JSON.stringify({ pid, token: 'another-program', at: Date.now() }))
}
const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-agy-once-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
})
afterEach(() => { vi.unstubAllEnvs(); identity.gate = undefined; identity.reached = () => {} })

const reader = (runAgy: cli.AntigravityDeps['runAgy'], now: () => Date = () => new Date(T0)): ProviderReader => () => cli.fetchAntigravityQuota({
  platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => '/opt/bin/agy', runAgy, now,
})

describe('two CodeBurns at the same moment start agy once', () => {
  it('eight readers in one instant: one starts agy, and all of them get its answer', async () => {
    const runAgy = vi.fn(async () => { await tick(600); return { stdout: answer, stderr: '', code: 0, timedOut: false } })
    const rows = await Promise.all(Array.from({ length: 8 }, () => reader(runAgy)(new AbortController().signal, async () => ({ status: 'missing' }) as never)))
    expect(runAgy).toHaveBeenCalledTimes(1)
    expect(rows.map(row => [row.connection, row.details[0]?.percent.toFixed(2)])).toEqual(Array(8).fill(['connected', '0.30']))
  })

  it.each([
    ['whose agy has ended', T0, Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }))],
    ['that is out of time', T0 - 12_500, process.pid],
  ])('waits no longer for a run %s', async (_name, at, pid) => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    await saveLastReadings({ 'antigravity-cli-attempt': { at: new Date(at).toISOString(), windows: [], source: 'cli', outcome: 'started', run: { agy: '0123456789abcdef', pid } } })
    const began = Date.now()
    const quota = await reader(runAgy)(new AbortController().signal, async () => ({ status: 'missing' }) as never)
    expect(Date.now() - began).toBeLessThan(5_000)
    expect(quota).toMatchObject({ connection: 'disconnected', reason: 'unavailable' })
    expect(runAgy).not.toHaveBeenCalled()
  })

  it('a reader whose clock reading is older than the other one\'s attempt does not start agy again', async () => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    const lock = (await lockLastReadings())!
    let clock = T0
    const waiting = reader(runAgy, () => new Date(clock))(new AbortController().signal, async () => ({ status: 'missing' }) as never)
    await tick(100)
    clock = T0 + 60
    await saveLastReadings({ 'antigravity-cli-attempt': { at: new Date(T0 + 50).toISOString(), windows: [{ label: 'Weekly', usedPct: 30 }], source: 'cli', outcome: 'ok' } })
    await lock.release()
    expect(await waiting).toMatchObject({ connection: 'connected', details: [{ label: 'Weekly', percent: 0.3 }] })
    expect(runAgy).not.toHaveBeenCalled()
  })

  it('does not start agy while another program holds the record', async () => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    heldBy(process.ppid)
    const quota = await reader(runAgy)(new AbortController().signal, async () => ({ status: 'missing' }) as never)
    expect(runAgy).not.toHaveBeenCalled()
    expect(quota).toMatchObject({ connection: 'disconnected', reason: 'unavailable' })
    expect(quota.footerLines[0]).toContain('could not read or save its record')
  })

  it('does not start agy when another program took the record over while this one saved', async () => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    const quota = await cli.fetchAntigravityQuota({
      platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => '/opt/bin/agy', runAgy, now: () => new Date(T0),
      cliAttempts: { last: async () => null, record: async () => heldBy(process.ppid) },
    })
    expect(runAgy).not.toHaveBeenCalled()
    expect(quota).toMatchObject({ connection: 'disconnected', reason: 'unavailable' })
  })

  it('takes over a record left by a program killed before it wrote its name', async () => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    heldBy(0)
    const lock = join(process.env.CODEBURN_CACHE_DIR!, 'quota-last-readings.lock')
    writeFileSync(lock, '')
    utimesSync(lock, new Date(Date.now() - 6_000), new Date(Date.now() - 6_000))
    expect((await reader(runAgy)(new AbortController().signal, async () => ({ status: 'missing' }) as never)).connection).toBe('connected')
  })

  it('a program killed while it held the record does not stop the next one', async () => {
    const runAgy = vi.fn(async () => ({ stdout: answer, stderr: '', code: 0, timedOut: false }))
    heldBy(Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' })))
    const quota = await reader(runAgy)(new AbortController().signal, async () => ({ status: 'missing' }) as never)
    expect(quota.connection).toBe('connected')
    expect(runAgy).toHaveBeenCalledTimes(1)
  })
})

describe.skipIf(process.platform === 'win32')('an agy left by a CodeBurn that was cut off', () => {
  const agy = '/opt/bin/agy'
  const hash = createHash('sha256').update(agy).digest('hex').slice(0, 16)
  const cutOff = (pid: number): LastReading => ({ at: new Date(T0).toISOString(), windows: [], source: 'cli', outcome: 'started', run: { agy: hash, pid } })
  const later = () => new Date(T0 + 20_000)
  const next = (last: () => LastReading, record: (attempt: LastReading) => Promise<void>) => cli.fetchAntigravityQuota({
    platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => agy, now: later,
    processInfo: async () => ({ startedAt: T0, command: `${agy} usage --json` }), runAgy: async () => { throw new Error('not due') },
    cliAttempts: { last: async () => last(), record },
  })

  it('does not write over the attempt another CodeBurn made meanwhile', async () => {
    const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' })
    const newer: LastReading = { ...cutOff(child.pid!), at: later().toISOString() }
    const record = vi.fn(async (_attempt: LastReading) => {})
    let reads = 0
    await next(() => reads++ === 0 ? cutOff(child.pid!) : newer, record)
    expect(record).not.toHaveBeenCalled()
  })
})

describe('a save by another run keeps the attempt', () => {
  const attempt: LastReading = { at: new Date(T0).toISOString(), windows: [], source: 'cli', outcome: 'started' }
  const record = async () => {
    const lock = (await lockLastReadings())!
    const { readings } = await loadLastReadings()
    await saveLastReadings({ ...readings, 'antigravity-cli-attempt': attempt })
    await lock.release()
  }

  it('an attempt recorded while a quota run is between its read and its save is still there after', async () => {
    mkdirSync(join(process.env.HOME!, '.claude'))
    let open!: () => void
    identity.gate = new Promise(resolve => { open = resolve })
    const loaded = new Promise<void>(resolve => { identity.reached = resolve })
    const run = collectQuota({
      readers: [{ id: 'claude', name: 'Claude', read: async () => ({ provider: 'claude', connection: 'connected', primary: null, details: [{ label: 'Weekly', percent: 0.2, resetsAt: null }], planLabel: null, footerLines: [] }) }],
      remember: true, now: () => new Date(T0),
    })
    await loaded
    const recorded = record()
    await tick(100)
    open()
    await Promise.all([run, recorded])
    const kept = Object.keys((await loadLastReadings()).readings)
    expect(kept).toContain('antigravity-cli-attempt')
    expect(kept).toHaveLength(2)
  })

  it('removing a remembered Claude account waits for the record too', async () => {
    const id = 'a'.repeat(12)
    await saveLastReadings({ [`claude-account:${id}`]: { at: new Date().toISOString(), windows: [{ label: 'Weekly', usedPct: 10 }] } })
    const lock = (await lockLastReadings())!
    const removed = removeClaudeAccount(id)
    await tick(100)
    const { readings } = await loadLastReadings()
    expect(Object.keys(readings)).toEqual([`claude-account:${id}`])
    await saveLastReadings({ ...readings, 'antigravity-cli-attempt': attempt })
    await lock.release()
    await removed
    expect(Object.keys((await loadLastReadings()).readings)).toEqual(['antigravity-cli-attempt'])
  })

  it('a quota run still answers when the store cannot be held, and saves nothing', async () => {
    heldBy(process.ppid)
    const report = await collectQuota({
      readers: [{ id: 'kimi', name: 'Kimi', read: async () => ({ provider: 'kimi', connection: 'connected', primary: null, details: [{ label: 'Weekly', percent: 0.2, resetsAt: null }], planLabel: null, footerLines: [] }) }],
      remember: true, now: () => new Date(T0),
    })
    expect(report.providers[0]).toMatchObject({ available: true, windows: [{ label: 'Weekly', usedPct: 20 }] })
    expect(existsSync(store())).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('the cache folder it makes is readable by its owner alone', async () => {
    await (await lockLastReadings())!.release()
    expect(statSync(process.env.CODEBURN_CACHE_DIR!).mode & 0o777).toBe(0o700)
  })
})

describe('codeburn quota --provider', () => {
  it('reads the one provider asked for and no Claude folder', () => {
    const options = quotaCommandOptions({ json: true, tty: false, provider: 'antigravity' })!
    expect(options.readers!.map(entry => entry.id)).toEqual(['antigravity'])
    expect(options).toMatchObject({ claudeProfileDetail: 'none', remember: true })
    expect(quotaCommandOptions({ json: false, tty: true, provider: 'antigravity' })).toMatchObject({ claudeProfileDetail: 'none' })
  })

  it('reads every provider without it, and keeps the Claude folders for Claude', () => {
    for (const provider of [undefined, 'all']) expect(quotaCommandOptions({ json: true, tty: false, provider })!.readers).toBeUndefined()
    const claude = quotaCommandOptions({ json: false, tty: true, provider: 'claude' })!
    expect(claude.readers!.map(entry => entry.id)).toEqual(['claude'])
    expect(claude.claudeProfileDetail).toBe('full')
  })

  it('lists no Claude folder when Claude was not asked for', async () => {
    const dirs = ['.claude', '.claude-work'].map(name => join(process.env.HOME!, name))
    dirs.forEach(dir => mkdirSync(dir))
    vi.stubEnv('CLAUDE_CONFIG_DIRS', dirs.join(process.platform === 'win32' ? ';' : ':'))
    const readers = [{ id: 'kimi' as const, name: 'Kimi', read: async () => ({ provider: 'kimi' as const, connection: 'disconnected' as const, primary: null, details: [], planLabel: null, footerLines: [] }) }]
    expect((await collectQuota({ readers })).claudeProfiles).toHaveLength(2)
    expect((await collectQuota({ readers, claudeProfileDetail: 'none' })).claudeProfiles).toBeUndefined()
  })
})

// The real command as separate programs, with a stand-in `agy` that logs each start.
describe.skipIf(process.platform === 'win32')('the command itself', () => {
  let bin: string
  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), 'codeburn-agy-once-bin-'))
    execFileSync(join(process.cwd(), 'node_modules', '.bin', 'esbuild'), [
      join(process.cwd(), 'src', 'quota', 'antigravity.ts'), '--bundle', '--platform=node', '--format=esm', '--log-level=warning', `--outfile=${join(bin, 'reader.mjs')}`,
    ])
    writeFileSync(join(bin, 'agy'), `#!/bin/sh\necho start >> "$HOME/starts"\nsleep 0.2\necho '${answer}'\n`)
    chmodSync(join(bin, 'agy'), 0o755)
    // Every caller waits for the same instant, so they meet at the record rather than drift past each other.
    writeFileSync(join(bin, 'caller.mjs'), `import { fetchAntigravityQuota } from './reader.mjs'
const at = Number(process.argv[2])
await new Promise(resolve => setTimeout(resolve, at - Date.now()))
while (Date.now() < at + 5) {}
const quota = await fetchAntigravityQuota({ execFile: async () => ({ stdout: '' }), request: async () => null })
process.stdout.write(quota.connection)
process.exit(0)
`)
  })

  it('told to stop, it lets agy finish cleaning up first', async () => {
    const home = process.env.HOME!
    const polite = mkdtempSync(join(tmpdir(), 'codeburn-agy-polite-'))
    writeFileSync(join(polite, 'agy'), `#!/bin/sh\ntrap 'sleep 0.1; echo done > "$HOME/cleaned"; exit 0' TERM\necho start > "$HOME/starts"\nsleep 30 & wait\n`, { mode: 0o755 })
    const child = spawn(process.execPath, [join(bin, 'caller.mjs'), String(Date.now())], { env: { ...process.env, PATH: `${polite}:/usr/bin:/bin` }, stdio: 'ignore' })
    const exited = new Promise(resolve => child.on('exit', (_code, signal) => resolve(signal)))
    while (!existsSync(join(home, 'starts'))) await tick(20)
    await tick(200)
    child.kill('SIGTERM')
    expect(await exited).toBe('SIGTERM')
    expect(existsSync(join(home, 'cleaned'))).toBe(true)
  }, 20_000)

  it('six programs at once start agy once and all get its answer', async () => {
    const home = process.env.HOME!
    const at = Date.now() + 1_500
    const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin` }
    const answers = await Promise.all(Array.from({ length: 6 }, () => new Promise<string>(resolve => {
      const child = spawn(process.execPath, [join(bin, 'caller.mjs'), String(at)], { env, stdio: ['ignore', 'pipe', 'inherit'] })
      let out = ''
      child.stdout.on('data', chunk => { out += chunk })
      child.on('close', () => resolve(out))
    })))
    expect(readFileSync(join(home, 'starts'), 'utf8')).toBe('start\n')
    expect(answers).toEqual(Array(6).fill('connected'))
  }, 20_000)
})
