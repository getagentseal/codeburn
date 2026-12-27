import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import * as cli from '../src/quota/antigravity.js'

const spawnSyncCalls = vi.hoisted(() => [] as unknown[][])
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>()
  return {
    ...actual,
    spawnSync: ((...args: unknown[]) => {
      spawnSyncCalls.push(args)
      if (String(args[0]).endsWith('taskkill.exe')) return { status: 1 }
      return (actual.spawnSync as (...a: unknown[]) => unknown)(...args)
    }) as typeof actual.spawnSync,
  }
})

// Lets a test see the system folders as a Windows host does: nothing in /bin or /usr/bin.
const noSystemTools = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    accessSync: ((...args: Parameters<typeof actual.accessSync>) => {
      if (noSystemTools.on) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return actual.accessSync(...args)
    }) as typeof actual.accessSync,
  }
})

const started: number[] = []
const folders: string[] = []

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-hardening-'))
  folders.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const pid of started.splice(0)) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
  // Windows keeps a folder busy until a just-killed process is really gone, so the removal is retried;
  // a folder it still holds after that is left to the system's own temp cleanup rather than failing the test.
  for (const dir of folders.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) } catch { /* still held */ }
  }
})

describe.skipIf(process.platform === 'win32')('system tools are started by their full path', () => {
  it('ps and lsof come from the system folders, never from the PATH or the current folder', async () => {
    const planted = folder()
    for (const name of ['ps', 'lsof']) {
      writeFileSync(join(planted, name), '#!/bin/sh\nexit 0\n')
      chmodSync(join(planted, name), 0o755)
    }
    vi.stubEnv('PATH', `.:${planted}:/usr/bin:/bin`)
    const calls: string[] = []
    await cli.fetchAntigravityQuota({
      platform: 'darwin', findAgy: () => null, request: async () => null,
      execFile: async file => {
        calls.push(file)
        return { stdout: /ps$/.test(file) ? '777 agy\n' : '' }
      },
    })
    expect(calls).toHaveLength(2)
    for (const file of calls) {
      expect(isAbsolute(file)).toBe(true)
      expect(file.startsWith(planted)).toBe(false)
      expect(file).toMatch(/^\/(usr\/)?s?bin\/(ps|lsof)$/)
    }
  })
})

describe('with no ps or lsof in the system folders, as on a Windows host', () => {
  it('the POSIX listing still asks by a full path and reads the server it finds', async () => {
    const calls: string[] = []
    const summary = { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'weekly', remainingFraction: 0.5 }] }] }
    noSystemTools.on = true
    try {
      const quota = await cli.fetchAntigravityQuota({
        platform: 'darwin', findAgy: () => null,
        request: async () => ({ status: 200, text: JSON.stringify(summary) }),
        execFile: async file => {
          calls.push(file)
          return { stdout: /ps$/.test(file)
            ? '1234 /Applications/Antigravity.app/Contents/Resources/antigravity/language_server --app_data_dir antigravity --csrf_token t\n'
            : 'server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:54321 (LISTEN)\n' }
        },
      })
      expect(quota.connection).toBe('connected')
    } finally {
      noSystemTools.on = false
    }
    expect(calls).toEqual(['/usr/bin/ps', '/usr/bin/lsof'])
  })
})

// The fake agy is node itself, so this runs on every platform: `node usage --json` runs usage.js from the home folder.
describe('on Windows the whole process tree is ended, only while agy itself runs', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => { Object.defineProperty(process, 'platform', platform) })

  function runAsWindows(usage: string, limits: { stopAfterMs: number; killAfterMs: number }) {
    const home = folder()
    writeFileSync(join(home, 'usage.js'), usage)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    spawnSyncCalls.length = 0
    let pid = 0
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const run = cli.runAgyUsage(process.execPath, { SystemRoot: 'C:\\Windows' }, limits, id => { pid = id; started.push(id) })
    Object.defineProperty(process, 'platform', platform)
    const taskkills = () => spawnSyncCalls.filter(call => String(call[0]).endsWith('taskkill.exe'))
    return { home, run, pid: () => pid, taskkills }
  }

  it('agy still running at the deadline: taskkill from System32 ends agy and everything it started, once', async () => {
    const { run, pid, taskkills } = runAsWindows('setTimeout(() => {}, 60000)\n', { stopAfterMs: 500, killAfterMs: 200 })
    expect((await run).timedOut).toBe(true)
    expect(taskkills()).toHaveLength(1)
    // The system folder's letter case differs between Windows machines (C:\\Windows, C:\\WINDOWS).
    expect(taskkills()[0]![0]).toMatch(/^C:\\Windows[\\/]System32[\\/]taskkill\.exe$/i)
    expect(taskkills()[0]![1]).toEqual(['/T', '/F', '/PID', String(pid())])
  })

  it('agy exited while a program it started holds the pipe: its answer is read and nothing is killed by its id', async () => {
    const { home, run, taskkills } = runAsWindows(`const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const held = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true })
writeFileSync(join(__dirname, 'held'), String(held.pid))
held.unref()
process.stdout.write('{"status":"SUCCESS"}')
`, { stopAfterMs: 5_000, killAfterMs: 200 })
    const begun = Date.now()
    const result = await run
    started.push(Number(readFileSync(join(home, 'held'), 'utf8')))
    expect(Date.now() - begun).toBeLessThan(4_000)
    expect(result).toMatchObject({ stdout: '{"status":"SUCCESS"}', code: 0, timedOut: false })
    expect(taskkills()).toHaveLength(0)
  })
})

describe.skipIf(process.platform === 'win32')('where agy runs', () => {
  it('starts in the home folder, never the folder quota was run from or the shared temp folder', async () => {
    const home = folder()
    vi.stubEnv('HOME', home)
    const script = join(folder(), 'agy')
    writeFileSync(script, '#!/bin/sh\npwd -P\n', { mode: 0o755 })
    const run = await cli.runAgyUsage(script, { PATH: '/usr/bin:/bin' }, { stopAfterMs: 5_000, killAfterMs: 300 })
    expect(run.stdout.trim()).toBe(realpathSync(home))
  })
})

describe.skipIf(process.platform === 'win32')('a run leaves no stop or exit listener behind', () => {
  const listeners = () => ['SIGTERM', 'SIGINT', 'SIGHUP', 'exit'].map(event => process.listenerCount(event))
  const limits = { stopAfterMs: 300, killAfterMs: 100 }

  it('a spawn that throws reaches the caller and leaves none', async () => {
    vi.stubEnv('HOME', folder())
    const before = listeners()
    await expect(cli.runAgyUsage('agy\0', { PATH: '/usr/bin:/bin' }, limits)).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' })
    expect(listeners()).toEqual(before)
  })

  it.each([
    ['a missing program', () => join(folder(), 'missing'), { code: -1, timedOut: false }],
    ['an agy that answers', () => script('echo ok'), { stdout: 'ok\n', code: 0, timedOut: false }],
    ['an agy that times out', () => script('exec sleep 60'), { timedOut: true }],
  ])('%s, run three times, leaves none', async (_case, program, expected) => {
    vi.stubEnv('HOME', folder())
    const file = program()
    const before = listeners()
    for (let i = 0; i < 3; i++) {
      expect(await cli.runAgyUsage(file, { PATH: '/usr/bin:/bin' }, { ...limits, stopAfterMs: expected.timedOut ? 300 : 10_000 })).toMatchObject(expected)
      expect(listeners()).toEqual(before)
    }
  })

  function script(body: string): string {
    const file = join(folder(), 'agy')
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return file
  }
})

describe('without a home folder agy is not started', () => {
  const message = 'CodeBurn did not start the Antigravity CLI: it could not find your home folder, the only folder it starts it in. Check that HOME (USERPROFILE on Windows) names a folder that exists, then run this again.'

  it.each([
    ['that is missing', (dir: string) => join(dir, 'missing')],
    ['that is relative', () => '.'],
    ['that is empty', () => ''],
  ])('a home folder %s: the row says so, and nothing is started or recorded', async (_case, home) => {
    const dir = folder()
    vi.stubEnv('HOME', home(dir))
    vi.stubEnv('USERPROFILE', home(dir))
    const runAgy = vi.fn(async () => ({ stdout: '', stderr: '', code: 0, timedOut: false }))
    const record = vi.fn(async () => {})
    const { toCommandProvider } = await import('../src/quota/index.js')
    const row = toCommandProvider('antigravity', 'Antigravity', await cli.fetchAntigravityQuota({
      platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => '/opt/bin/agy', runAgy,
      cliAttempts: { last: async () => null, record },
    }))
    expect(runAgy).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
    expect(row).toMatchObject({ available: false, state: 'unavailable', message })
    expect(row.error).toBeUndefined()
    await expect(cli.runAgyUsage(join(dir, 'agy'), {}, { stopAfterMs: 5_000, killAfterMs: 300 })).rejects.toThrow(message)
  })
})

describe('a stored reading is cleaned and range-checked on load', () => {
  it('cleans and caps its text and ignores a reading whose figures are out of range', async () => {
    const cache = folder()
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    const at = '2026-12-08T12:00:00.000Z'
    const window = (usedPct: unknown) => ({ label: 'Weekly', usedPct })
    writeFileSync(join(cache, 'quota-last-readings.json'), `{"version":1,"readings":{
      "kept": ${JSON.stringify({ at, plan: '\x1b]0;owned\x07Pro\x1b[31m plan', windows: [
        { label: `\x1b[2J${'x'.repeat(80)}\n`, usedPct: 30, resetsAt: '2026-12-15T13:14:47Z\x1b[0m' },
      ] })},
      "over": ${JSON.stringify({ at, windows: [window(30), window(150)] })},
      "under": ${JSON.stringify({ at, windows: [window(-1)] })},
      "text": ${JSON.stringify({ at, windows: [window('30')] })},
      "infinite": {"at":"${at}","windows":[{"label":"Weekly","usedPct":1e999}]}
    }}`)
    const { loadLastReadings } = await import('../src/quota/last-reading.js')
    const { readings } = await loadLastReadings()
    expect(Object.keys(readings)).toEqual(['kept'])
    expect(readings.kept).toEqual({ at, plan: 'Pro plan', windows: [{ label: 'x'.repeat(40), usedPct: 30, resetsAt: '2026-12-15T13:14:47Z' }] })
  })
})

describe('claude-accounts add takes a folder only', () => {
  it('refuses a file and a missing path, and saves nothing', async () => {
    const home = folder()
    vi.stubEnv('HOME', home)
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'))
    const file = join(home, 'notes.txt')
    writeFileSync(file, 'x')
    const { addClaudeAccount } = await import('../src/quota/accounts.js')
    await expect(addClaudeAccount(file)).rejects.toThrow(/^Not a folder: .*notes\.txt\. claude-accounts add takes a Claude config folder\.$/)
    await expect(addClaudeAccount(join(home, 'missing'))).rejects.toThrow(/^No such folder: /)
    expect(existsSync(join(home, '.config'))).toBe(false)
  })
})

// The real reader, bundled and run under plain node as the dock runs it, against a fake agy that never answers.
const HANGS = `#!/bin/sh
here=$(dirname "$0")
echo $$ >> "$here/starts"
sleep 60 &
echo $! > "$here/grandchild"
wait
`
const READER = `import { fetchAntigravityQuota } from './reader.mjs'
const [agy, offset] = process.argv.slice(2)
const quota = await fetchAntigravityQuota({
  platform: process.platform, execFile: async () => ({ stdout: '' }), request: async () => null,
  findAgy: () => agy, now: () => new Date(Date.now() + Number(offset)),
})
process.stdout.write(JSON.stringify(quota))
`

describe.skipIf(process.platform === 'win32')('a CodeBurn killed while agy runs', () => {
  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
  }
  async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (check()) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return check()
  }

  let root: string
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'codeburn-agy-leftover-'))
    execFileSync(join(process.cwd(), 'node_modules', '.bin', 'esbuild'), [
      join(process.cwd(), 'src', 'quota', 'antigravity.ts'), '--bundle', '--platform=node', '--format=esm', '--log-level=warning', `--outfile=${join(root, 'reader.mjs')}`,
    ])
    writeFileSync(join(root, 'run.mjs'), READER)
  })
  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  function setup(name: string) {
    const dir = join(root, name)
    mkdirSync(join(dir, 'bin'), { recursive: true })
    mkdirSync(join(dir, 'home'))
    const agy = join(dir, 'bin', 'agy')
    writeFileSync(agy, HANGS, { mode: 0o755 })
    const env = { PATH: '/usr/bin:/bin', HOME: join(dir, 'home'), CODEBURN_CACHE_DIR: join(dir, 'cache') }
    const store = join(dir, 'cache', 'quota-last-readings.json')
    const attempt = () => {
      try { return JSON.parse(readFileSync(store, 'utf8')).readings['antigravity-cli-attempt'] } catch { return undefined }
    }
    const starts = () => existsSync(join(dir, 'bin', 'starts')) ? readFileSync(join(dir, 'bin', 'starts'), 'utf8').trim().split('\n').map(Number) : []
    const read = (offset: number) => new Promise<{ footerLines: string[] }>((resolve, reject) => {
      const reader = spawn(process.execPath, [join(root, 'run.mjs'), agy, String(offset)], { env, stdio: ['ignore', 'pipe', 'inherit'] })
      started.push(reader.pid!)
      let out = ''
      reader.stdout!.on('data', chunk => { out += chunk })
      reader.on('exit', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`reader exited ${code}`)))
    })
    // Starts a read and kills it with SIGKILL once agy runs and its process id is on record.
    const readAndKill = async () => {
      const reader = spawn(process.execPath, [join(root, 'run.mjs'), agy, '0'], { env, stdio: 'ignore' })
      started.push(reader.pid!)
      const ready = await waitFor(() => starts().length === 1 && existsSync(join(dir, 'bin', 'grandchild')) && attempt()?.run?.pid === starts()[0], 10_000)
      reader.kill('SIGKILL')
      await new Promise(resolve => reader.on('exit', resolve))
      const grandchild = existsSync(join(dir, 'bin', 'grandchild')) ? Number(readFileSync(join(dir, 'bin', 'grandchild'), 'utf8')) : 0
      started.push(...starts(), ...(grandchild ? [grandchild] : []))
      expect(ready).toBe(true)
      return { pid: starts()[0]!, grandchild }
    }
    return { attempt, starts, read, readAndKill }
  }

  it('leaves an attempt on record, so the next run waits for it and starts no second agy, and a verified leftover is ended', async () => {
    const { attempt, starts, read, readAndKill } = setup('verified')
    const { pid, grandchild } = await readAndKill()
    expect(alive(pid)).toBe(true)
    expect(attempt()).toMatchObject({ outcome: 'started', run: { pid } })

    const soon = await read(0)
    expect(starts()).toEqual([pid])
    expect(alive(pid)).toBe(true)
    expect(soon.footerLines.join(' ')).toMatch(/^The Antigravity CLI did not answer within 10 seconds/)

    const later = await read(60_000)
    expect(await waitFor(() => !alive(pid) && !alive(grandchild), 5_000)).toBe(true)
    expect(starts()).toEqual([pid])
    expect(attempt()).toMatchObject({ outcome: 'timedOut' })
    expect(later.footerLines.join(' ')).toMatch(/^The Antigravity CLI did not answer within 10 seconds/)
  }, 60_000)

  it('leaves a process it cannot verify alone and still starts no second agy', async () => {
    const { attempt, starts, read, readAndKill } = setup('unverified')
    const { pid } = await readAndKill()
    const stranger = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
    started.push(stranger.pid!)
    const store = JSON.parse(readFileSync(join(root, 'unverified', 'cache', 'quota-last-readings.json'), 'utf8'))
    store.readings['antigravity-cli-attempt'].run.pid = stranger.pid
    writeFileSync(join(root, 'unverified', 'cache', 'quota-last-readings.json'), JSON.stringify(store))

    const later = await read(60_000)
    expect(alive(stranger.pid!)).toBe(true)
    expect(alive(pid)).toBe(true)
    expect(starts()).toEqual([pid])
    expect(attempt()).toMatchObject({ outcome: 'started', run: { pid: stranger.pid } })
    expect(later.footerLines.join(' ')).toMatch(/^The Antigravity CLI did not answer within 10 seconds/)
  }, 30_000)
})

describe.skipIf(process.platform === 'win32')('without its record of attempts CodeBurn does not start agy', () => {
  const ok = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'G', buckets: [{ id: 'w', name: 'Weekly', remaining_fraction: 0.5 }] }] } } })
  const read = async (runAgy: cli.AntigravityDeps['runAgy']) => {
    const { toCommandProvider } = await import('../src/quota/index.js')
    return toCommandProvider('antigravity', 'Antigravity', await cli.fetchAntigravityQuota({
      platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => '/opt/bin/agy', runAgy,
    }))
  }

  it.each([
    ['written by a newer CodeBurn', (cache: string) => writeFileSync(join(cache, 'quota-last-readings.json'), '{"version":2,"readings":{}}'),
      'CodeBurn did not start the Antigravity CLI: its record of when it last did was written by a newer CodeBurn. Update CodeBurn, then run this again.'],
    ['in a folder that cannot be written', (cache: string) => chmodSync(cache, 0o500),
      'CodeBurn did not start the Antigravity CLI: it could not read or save its record of when it last did. Check that the CodeBurn cache folder can be written, then run this again.'],
    ['in a file that cannot be read', (cache: string) => writeFileSync(join(cache, 'quota-last-readings.json'), '{"version":1,"readings":{}}', { mode: 0o000 }),
      'CodeBurn did not start the Antigravity CLI: it could not read or save its record of when it last did. Check that the CodeBurn cache folder can be written, then run this again.'],
  ])('a record %s: agy is not started and the row says why, with no reconnect', async (_case, spoil, message) => {
    const cache = folder()
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    spoil(cache)
    const runAgy = vi.fn(async () => ({ stdout: ok, stderr: '', code: 0, timedOut: false }))
    try {
      const row = await read(runAgy)
      expect(runAgy).not.toHaveBeenCalled()
      expect(row).toMatchObject({ available: false, state: 'unavailable', message })
      expect(row.error).toBeUndefined()
    } finally {
      chmodSync(cache, 0o700)
    }
  })
})

describe('a signed-out agy is asked less and less often', () => {
  const T0 = new Date('2026-12-08T12:00:00Z').getTime()
  const at = (ms: number) => new Date(T0 + ms)
  const clock = (ms: number) => at(ms).toLocaleTimeString()
  const S = 1000
  const M = 60 * S
  const signedOut = { stdout: '', stderr: 'Error: not signed in', code: 1, timedOut: false }
  const good = { stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'G', buckets: [{ id: 'w', name: 'Weekly', remaining_fraction: 0.5 }] }] } } }), stderr: '', code: 0, timedOut: false }
  const kept = (asked: number, after: number) =>
    `The Antigravity CLI said you were not signed in when CodeBurn asked at ${clock(asked)}. Run agy and sign in, then run this again after ${clock(after)}.`

  it('30 seconds once, then five minutes, then hourly; any other answer starts over', async () => {
    vi.stubEnv('CODEBURN_CACHE_DIR', folder())
    const { toCommandProvider } = await import('../src/quota/index.js')
    const runAgy = vi.fn(async () => signedOut)
    const read = async (ms: number) => toCommandProvider('antigravity', 'Antigravity', await cli.fetchAntigravityQuota({
      platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null, findAgy: () => '/opt/bin/agy', runAgy, now: () => at(ms),
    }))
    const expectRuns = async (ms: number, runs: number, message?: string) => {
      const row = await read(ms)
      expect(runAgy).toHaveBeenCalledTimes(runs)
      if (message) expect(row.message).toBe(message)
      return row
    }

    await expectRuns(0, 1, 'The Antigravity CLI says you are not signed in. Run agy and sign in, then run this again.')
    await expectRuns(29 * S, 1, kept(0, 30 * S))
    await expectRuns(30 * S, 2, kept(30 * S, 30 * S + 5 * M))
    await expectRuns(30 * S + 4 * M, 2, kept(30 * S, 30 * S + 5 * M))
    const third = 30 * S + 5 * M
    await expectRuns(third, 3, kept(third, third + 60 * M))
    await expectRuns(third + 59 * M, 3, kept(third, third + 60 * M))
    const fourth = third + 60 * M
    await expectRuns(fourth, 4, kept(fourth, fourth + 60 * M))
    await expectRuns(fourth + 30 * M, 4)

    runAgy.mockImplementation(async () => good)
    const back = fourth + 60 * M
    expect((await expectRuns(back, 5)).available).toBe(true)
    runAgy.mockImplementation(async () => signedOut)
    await expectRuns(back + 5 * M, 6, 'The Antigravity CLI says you are not signed in. Run agy and sign in, then run this again.')
    await expectRuns(back + 5 * M + 30 * S, 7, kept(back + 5 * M + 30 * S, back + 10 * M + 30 * S))
  })
})
