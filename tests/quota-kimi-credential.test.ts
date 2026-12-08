import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { fetchKimiQuota } from '../src/quota/kimi.js'

const credential = (expiresAt: number) => JSON.stringify({ access_token: 'eyJhbGciOiJFUzI1NiJ9.payload.sig', expires_at: expiresAt })
const fresh = credential(2_000_000_000)
const liveBody = { usage: { limit: '100', used: '5', remaining: '95', resetTime: '2026-07-30T13:27:17.211Z' } }
const okJson = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
const now = () => 1_700_000_000_000

describe('Kimi quota credential filename', () => {

  const body = () => okJson(liveBody)
  const home = (...files: Array<[string, string, number]>) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kimi-cred-'))
    for (const [name, contents, mtime] of files) {
      const file = path.join(dir, name)
      writeFileSync(file, contents, { mode: 0o600 })
      utimesSync(file, mtime, mtime)
    }
    return dir
  }
  const run = (credentialsDir: string, extra: Partial<Parameters<typeof fetchKimiQuota>[0]> = {}) =>
    fetchKimiQuota({ fetch: vi.fn(async () => body()), credentialsDir, now, ...extra })

  it.each([
    ['Windows-style id', 'kimi-code-env-win281.json'],
    ['macOS-style id', 'kimi-code-env-4f9c2a1e-77b0-4d1d-9a53-0c6e8d2b1f10.json'],
  ])('connects with a per-install file (%s)', async (_label, name) => {
    const dir = home([name, fresh, 1_700_000_000])
    expect((await run(dir)).quota.connection).toBe('connected')
  })

  it('uses the newest valid file among several candidates and never a stale older token', async () => {
    const dir = home(
      ['kimi-code.json', credential(1_699_999_999), 1_600_000_000],
      ['kimi-code-env-old.json', credential(1_699_999_999), 1_650_000_000],
      ['kimi-code-env-new.json', fresh, 1_700_000_000],
      ['unrelated.json', fresh, 1_800_000_000],
    )
    const fetchMock = vi.fn(async () => body())
    expect((await run(dir, { fetch: fetchMock })).quota.connection).toBe('connected')
    const auth = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>
    expect(JSON.stringify(auth)).toContain('eyJhbGciOiJFUzI1NiJ9')
  })

  it('reports expired when every candidate is expired', async () => {
    const dir = home(['kimi-code-env-a.json', credential(1_699_999_999), 1_700_000_000])
    expect((await run(dir)).quota.connection).toBe('terminalFailure')
  })

  it('is not connected when the folder holds no credential file', async () => {
    const dir = home(['unrelated.json', fresh, 1_700_000_000])
    expect((await run(dir)).quota.connection).not.toBe('connected')
  })

  it('never reads a listed name that could leave the credentials folder', async () => {
    const dir = home()
    const readFile = vi.fn(async (_file: string) => fresh)
    const result = await run(dir, {
      readFile,
      listCredentials: async () => ['../kimi-code-env-x.json', 'kimi-code-env-..\\..\\x.json', 'kimi-code-env-a/../../b.json'],
    })
    expect(readFile.mock.calls.map(call => call[0]).filter(file => file.startsWith(dir))).toEqual([path.join(dir, 'kimi-code.json')])
    expect(result.quota.connection).toBe('connected')
  })
})
