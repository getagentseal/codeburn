import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  fetchKimiQuota,
  parseManagedOAuthKey,
  resolveCredentialFilenameFromKey,
} from '../src/quota/kimi.js'

const liveBody = {
  user: { userId: 'x', region: 'REGION_OVERSEA', membership: { level: 'LEVEL_INTERMEDIATE' } },
  usage: { limit: '100', used: '5', remaining: '95', resetTime: '2026-07-30T13:27:17.211Z' },
  limits: [
    {
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { limit: '100', remaining: '100', resetTime: '2026-07-23T23:27:17.211Z' },
    },
  ],
}

const nowMs = 1_700_000_000_000
const validExpiry = nowMs / 1000 + 3600
const expiredExpiry = nowMs / 1000 + 10
const okJson = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
const tokenJson = (accessToken: string, expiresAt: number) =>
  JSON.stringify({ access_token: accessToken, expires_at: expiresAt })

const originalKimiHome = process.env['KIMI_CODE_HOME']
const tempDirs: string[] = []

async function makeTempKimiHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeburn-kimi-'))
  tempDirs.push(dir)
  await fs.mkdir(path.join(dir, 'credentials'), { recursive: true })
  return dir
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') await fs.chmod(filePath, 0o600)
}

afterEach(async () => {
  vi.restoreAllMocks()
  if (originalKimiHome === undefined) delete process.env['KIMI_CODE_HOME']
  else process.env['KIMI_CODE_HOME'] = originalKimiHome
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Kimi OAuth config parsing and filename validation', () => {
  it('parses double-quoted and single-quoted managed:kimi-code oauth keys', () => {
    expect(parseManagedOAuthKey(`
[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code-env-env_12345" # inline comment
`)).toBe('oauth/kimi-code-env-env_12345')

    expect(parseManagedOAuthKey(`
[providers.'managed:kimi-code'.oauth]
key = 'kimi-code-env-env_67890'
`)).toBe('kimi-code-env-env_67890')

    expect(parseManagedOAuthKey(`
[providers."other".oauth]
key = "oauth/other-env"
`)).toBeNull()
  })

  it('rejects path traversal, separators, and NUL bytes in OAuth keys', () => {
    expect(resolveCredentialFilenameFromKey('oauth/kimi-code-env-abc123')).toBe('kimi-code-env-abc123.json')
    expect(resolveCredentialFilenameFromKey('kimi-code-env-abc123.json')).toBe('kimi-code-env-abc123.json')
    expect(resolveCredentialFilenameFromKey('../../etc/passwd')).toBeNull()
    expect(resolveCredentialFilenameFromKey('oauth/../../secret')).toBeNull()
    expect(resolveCredentialFilenameFromKey('oauth/sub/dir-file')).toBeNull()
    expect(resolveCredentialFilenameFromKey('oauth\\kimi-code-env-abc')).toBeNull()
    expect(resolveCredentialFilenameFromKey('oauth/kimi-code-env-ok\0.json')).toBeNull()
  })
})

describe('Kimi dynamic credential discovery', () => {
  it('resolves the credential file configured in KIMI_CODE_HOME/config.toml on disk', async () => {
    const home = await makeTempKimiHome()
    process.env['KIMI_CODE_HOME'] = home

    await fs.writeFile(
      path.join(home, 'config.toml'),
      `[providers."managed:kimi-code".oauth]\nstorage = "file"\nkey = "oauth/kimi-code-env-win281"\n`,
      'utf8',
    )
    await writePrivateFile(
      path.join(home, 'credentials', 'kimi-code-env-win281.json'),
      tokenJson('tok_from_config', validExpiry),
    )
    await writePrivateFile(path.join(home, 'device_id'), 'dev-win-1\n')

    const fetchMock = vi.fn(async () => okJson(liveBody))
    const result = await fetchKimiQuota({ fetch: fetchMock, now: () => nowMs })

    expect(result.quota.connection).toBe('connected')
    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok_from_config',
      'X-Msh-Device-Id': 'dev-win-1',
    })
  })

  it('falls back to kimi-code-env-*.json discovery when config.toml is absent and prefers fresh over expired', async () => {
    const home = await makeTempKimiHome()
    process.env['KIMI_CODE_HOME'] = home

    await writePrivateFile(
      path.join(home, 'credentials', 'kimi-code-env-01.json'),
      tokenJson('tok_expired', expiredExpiry),
    )
    await writePrivateFile(
      path.join(home, 'credentials', 'kimi-code-env-02.json'),
      tokenJson('tok_fresh', validExpiry),
    )

    const fetchMock = vi.fn(async () => okJson(liveBody))
    const result = await fetchKimiQuota({ fetch: fetchMock, now: () => nowMs })

    expect(result.quota.connection).toBe('connected')
    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok_fresh' })
  })

  it('returns terminalFailure when all discovered kimi-code-env-*.json files are expired', async () => {
    const home = await makeTempKimiHome()
    process.env['KIMI_CODE_HOME'] = home

    await writePrivateFile(
      path.join(home, 'credentials', 'kimi-code-env-a.json'),
      tokenJson('tok_old', expiredExpiry),
    )

    const fetchMock = vi.fn()
    const result = await fetchKimiQuota({ fetch: fetchMock, now: () => nowMs })

    expect(result.quota.connection).toBe('terminalFailure')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps legacy kimi-code.json working when config.toml has no oauth key', async () => {
    const home = await makeTempKimiHome()
    process.env['KIMI_CODE_HOME'] = home

    await writePrivateFile(
      path.join(home, 'credentials', 'kimi-code.json'),
      tokenJson('tok_legacy', validExpiry),
    )

    const fetchMock = vi.fn(async () => okJson(liveBody))
    const result = await fetchKimiQuota({ fetch: fetchMock, now: () => nowMs })

    expect(result.quota.connection).toBe('connected')
    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok_legacy' })
  })

  it('ignores unsafe traversal keys in config.toml and falls back safely', async () => {
    const home = await makeTempKimiHome()
    process.env['KIMI_CODE_HOME'] = home

    const legacyPath = path.join(home, 'credentials', 'kimi-code.json')
    const readFile = vi.fn(async (filePath: string) =>
      filePath === legacyPath ? tokenJson('tok_safe', validExpiry) : null,
    )
    const fetchMock = vi.fn(async () => okJson(liveBody))

    const result = await fetchKimiQuota({
      fetch: fetchMock,
      readFile,
      readConfigFile: vi.fn(async () => '[providers."managed:kimi-code".oauth]\nkey = "oauth/../../outside"\n'),
      listCredentialsDir: vi.fn(async () => []),
      now: () => nowMs,
    })

    expect(result.quota.connection).toBe('connected')
    expect(readFile).not.toHaveBeenCalledWith(expect.stringContaining('outside'), expect.any(Number))
  })
})
