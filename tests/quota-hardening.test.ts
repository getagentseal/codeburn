import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
