import { createCipheriv, pbkdf2Sync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { cursorDatabasePath, cursorSessionFromDatabase, decodeGrokbotUsage, fetchGrokbotQuota, grokbotInstalled } from './grokbot'

// The live response shape, captured from the account the app itself reads.
const liveBody = {
  currentPeriodStart: '2026-09-13T14:56:21.487Z',
  nextResetTimestampUtc: '2026-09-20T14:56:21.487Z',
  usagePercent: 98.542043,
  hasAvailableUsage: true,
  hasNonZeroIncludedLimit: true,
  grokPlanLabel: 'Grok Bot Plan',
}

const okJson = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
const deps = (fetchImpl: typeof fetch, token: string | null = 'synthetic-cursor-token') => ({
  fetch: fetchImpl,
  databasePath: '/mock/state.vscdb',
  loadSession: vi.fn(async () => ({ token, email: null })),
})

describe('Grok Bot usage decode', () => {
  it('decodes the weekly window, plan label and reset stamp', () => {
    const quota = decodeGrokbotUsage(liveBody)
    expect(quota).not.toBe(null)
    if (quota === null || typeof quota === 'string') throw new Error('expected a quota')
    expect(quota.connection).toBe('connected')
    expect(quota.primary?.label).toBe('Weekly usage')
    expect(quota.primary?.percent).toBeCloseTo(0.98542043, 8)
    expect(quota.primary?.resetsAt).toBe('2026-09-20T14:56:21.487Z')
    expect(quota.planLabel).toBe('Grok Bot Plan')
    expect(quota.footerLines).toEqual(['Source: Cursor dashboard (the account the Cursor app is signed into)'])
  })

  it('reports no reading rather than a zero it cannot stand behind', () => {
    expect(decodeGrokbotUsage({ ...liveBody, usagePercent: undefined })).toBe(null)
    expect(decodeGrokbotUsage({ ...liveBody, hasNonZeroIncludedLimit: false })).toBe('noAllowance')
    expect(decodeGrokbotUsage({ ...liveBody, usesPooledEnterpriseAllowance: true })).toBe('pooled')
    expect(decodeGrokbotUsage('not an object')).toBe(null)
  })
})

describe('the login and email of the Cursor app', () => {
  it('are read as Cursor saved them, each absent when it is', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cursor-session-'))
    try {
      const file = path.join(dir, 'state.vscdb')
      expect(await cursorSessionFromDatabase(file)).toEqual({ token: null, email: null })
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
      const save = (key: string, value: string | Uint8Array) => db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(key, value)
      save('cursorAuth/refreshToken', 'not this one')
      save('cursorAuth/accessToken', new TextEncoder().encode(' synthetic-login '))
      expect(await cursorSessionFromDatabase(file)).toEqual({ token: 'synthetic-login', email: null })
      save('cursorAuth/cachedEmail', 'someone@example.com')
      expect(await cursorSessionFromDatabase(file)).toEqual({ token: 'synthetic-login', email: 'someone@example.com' })
      db.exec("INSERT INTO ItemTable VALUES ('cursorAuth/cachedEmail', 9223372036854775807)")
      expect(await cursorSessionFromDatabase(file)).toEqual({ token: 'synthetic-login', email: null })
      save('cursorAuth/cachedEmail', 'someone@example.com')
      save('cursorAuth/accessToken', ' ')
      expect(await cursorSessionFromDatabase(file)).toEqual({ token: null, email: 'someone@example.com' })
      db.close()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('Grok Bot quota fetch', () => {
  it('names the account only by something that is an email', async () => {
    const named = async (email: string | null) => (await fetchGrokbotQuota({ ...deps(vi.fn(async () => okJson(liveBody)) as unknown as typeof fetch), loadSession: async () => ({ token: 'synthetic-cursor-token', email }) })).accountName
    expect(await named('someone@example.com')).toBe('someone@example.com')
    expect(await named('cursor-safe-storage:v1:djEw')).toBeUndefined()
    expect(await named(null)).toBeUndefined()
  })

  it('posts an empty Connect body with the Cursor bearer', async () => {
    const fetchMock = vi.fn(async () => okJson(liveBody)) as unknown as typeof fetch
    const { quota } = await fetchGrokbotQuota(deps(fetchMock))
    expect(quota.connection).toBe('connected')
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(url).toBe('https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{}')
    expect(init.headers.Authorization).toBe('Bearer synthetic-cursor-token')
    expect(init.headers['connect-protocol-version']).toBe('1')
  })

  it('reports the signed-out state when Cursor holds no session', async () => {
    const fetchMock = vi.fn(async () => okJson(liveBody)) as unknown as typeof fetch
    const { quota } = await fetchGrokbotQuota(deps(fetchMock, null))
    expect(quota.connection).toBe('disconnected')
    expect(quota.footerLines[0]).toContain('Sign in to the Cursor app')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('treats a rejected session as terminal and a malformed body as retryable', async () => {
    const rejected = await fetchGrokbotQuota(deps((async () => new Response('', { status: 401 })) as unknown as typeof fetch))
    expect(rejected.quota.connection).toBe('terminalFailure')

    const malformed = await fetchGrokbotQuota(deps((async () => new Response('not json', { status: 200 })) as unknown as typeof fetch))
    expect(malformed.quota.connection).toBe('transientFailure')
  })

  it('reports an account with no per-account reading as terminal, not signed out', async () => {
    for (const [body, expected] of [
      [{ ...liveBody, usesPooledEnterpriseAllowance: true }, 'pooled enterprise allowance'],
      [{ ...liveBody, hasNonZeroIncludedLimit: false }, 'no included Grok Bot allowance'],
    ] as const) {
      const { quota } = await fetchGrokbotQuota(deps((async () => okJson(body)) as unknown as typeof fetch))
      expect(quota.connection).toBe('terminalFailure')
      expect(quota.footerLines[0]).toContain(expected)
    }
  })

  it('backs off on a 429 with the served Retry-After', async () => {
    const response = new Response('', { status: 429, headers: { 'Retry-After': '900' } })
    const result = await fetchGrokbotQuota(deps((async () => response) as unknown as typeof fetch))
    expect(result.quota.rateLimited).toBe(true)
    expect(result.retryAfterSeconds).toBe(900)
  })
})

describe('Grok Bot quota with a wrapped Cursor session', () => {
  // The opened key stays in memory between calls, so each test wraps with its own password.
  const wrap = (jwt: string, password: string, version = 'v1') => {
    const cipher = createCipheriv('aes-128-cbc', pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'), Buffer.alloc(16, 0x20))
    const blob = Buffer.concat([Buffer.from('v10'), cipher.update(jwt, 'utf8'), cipher.final()])
    return `cursor-safe-storage:${version}:${blob.toString('base64')}`
  }
  const setup = (stored: string | null, password: string, options: { platform?: string; outcome?: { status: string; value?: string }; response?: () => Response } = {}) => {
    const fetchMock = vi.fn(async () => (options.response ?? (() => okJson(liveBody)))())
    const readKeychain = vi.fn(async () => options.outcome ?? { status: 'found', value: `${password}\n` })
    const d = { ...deps(fetchMock as unknown as typeof fetch, stored), platform: options.platform ?? 'darwin', readKeychain }
    return {
      fetchMock,
      readKeychain,
      background: () => fetchGrokbotQuota(d as never),
      userAction: () => fetchGrokbotQuota({ ...d, allowKeychain: true } as never),
    }
  }
  const bearer = (fetchMock: ReturnType<typeof vi.fn>) => (fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }])[1].headers.Authorization

  it('sends a plain token unchanged without touching the Keychain', async () => {
    const run = setup('plain.cursor.token', 'pw-plain')
    const { quota } = await run.userAction()
    expect(quota.connection).toBe('connected')
    expect(bearer(run.fetchMock)).toBe('Bearer plain.cursor.token')
    expect(run.readKeychain).not.toHaveBeenCalled()
  })

  it('unlocks on a user action and sends the decrypted token', async () => {
    const run = setup(wrap('unlock.header.signature', 'pw-unlock'), 'pw-unlock')
    const { quota } = await run.userAction()
    expect(quota.connection).toBe('connected')
    expect(run.readKeychain).toHaveBeenCalledWith('Cursor Safe Storage', ['Cursor Key', 'Cursor'])
    expect(bearer(run.fetchMock)).toBe('Bearer unlock.header.signature')
  })

  it('never reads the Keychain on a background poll', async () => {
    const run = setup(wrap('background.header.signature', 'pw-background'), 'pw-background')
    const { quota } = await run.background()
    expect(quota.connection).toBe('keychainUnchecked')
    expect(run.readKeychain).not.toHaveBeenCalled()
    expect(run.fetchMock).not.toHaveBeenCalled()
  })

  it('opens a renewed session on a background poll with the key a user action unlocked', async () => {
    await setup(wrap('first.header.signature', 'pw-renew'), 'pw-renew').userAction()
    const renewed = setup(wrap('renewed.header.signature', 'pw-renew'), 'pw-renew')
    const { quota } = await renewed.background()
    expect(quota.connection).toBe('connected')
    expect(renewed.readKeychain).not.toHaveBeenCalled()
    expect(bearer(renewed.fetchMock)).toBe('Bearer renewed.header.signature')
  })

  it('drops a held key that no longer opens the session, without a Keychain read', async () => {
    await setup(wrap('held.header.signature', 'pw-held'), 'pw-held').userAction()
    const rotated = setup(wrap('rotated.header.signature', 'pw-rotated'), 'pw-rotated')
    expect((await rotated.background()).quota.connection).toBe('keychainUnchecked')
    expect(rotated.readKeychain).not.toHaveBeenCalled()
    expect(rotated.fetchMock).not.toHaveBeenCalled()
    const back = setup(wrap('back.header.signature', 'pw-held'), 'pw-held')
    expect((await back.background()).quota.connection).toBe('keychainUnchecked')
    expect(back.fetchMock).not.toHaveBeenCalled()
  })

  it('forgets the key when Cursor signs out', async () => {
    await setup(wrap('signout.header.signature', 'pw-signout'), 'pw-signout').userAction()
    expect((await setup(null, 'pw-signout').background()).quota.connection).toBe('disconnected')
    const again = setup(wrap('again.header.signature', 'pw-signout'), 'pw-signout')
    expect((await again.background()).quota.connection).toBe('keychainUnchecked')
    expect(again.fetchMock).not.toHaveBeenCalled()
  })

  it('stops at a Keychain Deny without a request', async () => {
    const run = setup(wrap('deny.header.signature', 'pw-deny'), 'pw-deny', { outcome: { status: 'accessDenied' } })
    const { quota } = await run.userAction()
    expect(quota.connection).toBe('accessDenied')
    expect(run.fetchMock).not.toHaveBeenCalled()
  })

  it('reports a missing Keychain item as unlockable, not as a prompt to allow', async () => {
    const run = setup(wrap('missing.header.signature', 'pw-missing'), 'pw-missing', { outcome: { status: 'notFound' } })
    const { quota } = await run.userAction()
    expect(quota.connection).toBe('terminalFailure')
    expect(quota.connectable).toBeUndefined()
    expect(quota.footerLines).toEqual(['Cursor encrypted its app session in a form CodeBurn cannot unlock yet.'])
    expect(run.fetchMock).not.toHaveBeenCalled()
  })

  it('says it cannot unlock on Windows and Linux, with no reconnect and no Keychain call', async () => {
    for (const [platform, name] of [['win32', 'Windows'], ['linux', 'Linux']] as const) {
      const run = setup(wrap(`elsewhere.${platform}.signature`, 'pw-elsewhere'), 'pw-elsewhere', { platform })
      const { quota } = await run.userAction()
      expect(quota.connection).toBe('terminalFailure')
      expect(quota.connectable).toBeUndefined()
      expect(quota.footerLines).toEqual([`Cursor encrypted its app session, which CodeBurn cannot unlock on ${name} yet.`])
      expect(run.readKeychain).not.toHaveBeenCalled()
      expect(run.fetchMock).not.toHaveBeenCalled()
    }
  })

  it('never sends a corrupt, unknown-version or unopenable wrapped value', async () => {
    for (const stored of ['cursor-safe-storage:v1:!!!', wrap('version.header.signature', 'pw-corrupt', 'v9'), wrap('key.header.signature', 'another-password')]) {
      const run = setup(stored, 'pw-corrupt')
      const { quota } = await run.userAction()
      expect(quota.connection).not.toBe('connected')
      expect(run.fetchMock).not.toHaveBeenCalled()
    }
  })

  it('never sends or keeps a key that opens to text that is not a token', async () => {
    const run = setup(wrap('not a token\u0001', 'pw-garbage'), 'pw-garbage')
    expect((await run.userAction()).quota.connection).not.toBe('connected')
    expect(run.fetchMock).not.toHaveBeenCalled()
    const next = setup(wrap('valid.header.signature', 'pw-garbage'), 'pw-garbage')
    expect((await next.background()).quota.connection).toBe('keychainUnchecked')
    expect(next.fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the stored value, the opened token and the Keychain password out of logs and footers', async () => {
    const password = 'pw-secret-leak-check'
    const jwt = 'leak.header.signature'
    const stored = wrap(jwt, password)
    const logged: string[] = []
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(level =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) }))
    try {
      const responses: (() => Response)[] = [
        () => new Response('', { status: 401 }),
        () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }),
        () => new Response('', { status: 500 }),
        () => { throw new TypeError('fetch failed') },
      ]
      for (const response of responses) {
        const run = setup(stored, password, { response })
        const { quota } = await run.userAction()
        expect(run.fetchMock).toHaveBeenCalledTimes(1)
        logged.push(...quota.footerLines)
      }
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(logged.length).toBeGreaterThan(0)
    for (const line of logged) {
      for (const secret of [stored, jwt, password]) expect(line).not.toContain(secret)
    }
  })
})

describe('Grok Bot install detection', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'grokbot-home-'))
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  it('accepts either Applications bundle or the data root', () => {
    const applications = path.join(home, 'SystemApplications')
    const installed = (platform: string) => grokbotInstalled(platform, home, applications)
    expect(installed('darwin')).toBe(false)
    expect(installed('linux')).toBe(false)

    mkdirSync(path.join(home, 'Applications', 'Grok Bot.app'), { recursive: true })
    expect(installed('darwin')).toBe(true)
    // Only macOS ships an .app bundle, so the data root is the marker elsewhere.
    expect(installed('linux')).toBe(false)

    mkdirSync(path.join(applications, 'Grok Bot.app'), { recursive: true })
    expect(installed('darwin')).toBe(true)

    mkdirSync(path.join(home, '.grokbot'))
    expect(installed('linux')).toBe(true)
  })

  it('follows the VS Code state layout for the Cursor session', () => {
    expect(cursorDatabasePath('darwin', '/h')).toBe('/h/Library/Application Support/Cursor/User/globalStorage/state.vscdb')
    expect(cursorDatabasePath('win32', '/h')).toBe('/h/AppData/Roaming/Cursor/User/globalStorage/state.vscdb')
    expect(cursorDatabasePath('linux', '/h')).toBe('/h/.config/Cursor/User/globalStorage/state.vscdb')
  })
})
