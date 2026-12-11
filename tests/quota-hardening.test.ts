import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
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

describe.skipIf(process.platform === 'win32')('on Windows the whole process tree is ended', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => { Object.defineProperty(process, 'platform', platform) })

  it('a timeout asks taskkill from System32 to end agy and everything it started', async () => {
    const dir = folder()
    const script = join(dir, 'agy')
    writeFileSync(script, `#!/bin/sh\necho $$ > "${dir}/pid"\nexec sleep 30\n`, { mode: 0o755 })
    spawnSyncCalls.length = 0
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const run = cli.runAgyUsage(script, { PATH: '/usr/bin:/bin', SystemRoot: 'C:\\Windows' }, { stopAfterMs: 500, killAfterMs: 200 })
    Object.defineProperty(process, 'platform', platform)
    const result = await run
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    started.push(pid)
    expect(result.timedOut).toBe(true)
    const taskkill = spawnSyncCalls.find(call => String(call[0]).endsWith('taskkill.exe'))
    expect(taskkill?.[0]).toMatch(/^C:\\Windows[\\/]System32[\\/]taskkill\.exe$/)
    expect(taskkill?.[1]).toEqual(['/T', '/F', '/PID', String(pid)])
  })
})

describe.skipIf(process.platform === 'win32')('where agy runs', () => {
  it('starts in the system temp folder, never the folder quota was run from', async () => {
    const dir = folder()
    const script = join(dir, 'agy')
    writeFileSync(script, '#!/bin/sh\npwd -P\n', { mode: 0o755 })
    const run = await cli.runAgyUsage(script, { PATH: '/usr/bin:/bin' }, { stopAfterMs: 5_000, killAfterMs: 300 })
    expect(run.stdout.trim()).toBe(realpathSync(tmpdir()))
    expect(run.stdout.trim()).not.toBe(realpathSync(process.cwd()))
  })
})
