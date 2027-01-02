import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { claudeConfigDir, claudeCredentialKey, claudeKeychainService, decodeClaudeUsage, fetchClaudeQuota, forgetClaudeLogin, planLabel } from './claude'
import { QuotaService } from './index'
import type { ClaudeResult } from './claude'
import type { FreshQuota } from './limit-history'
import { readKeychainPassword } from './security'
import type { KeychainOutcome } from './security'

// Every Keychain lookup is answered here; no test reaches /usr/bin/security.
vi.mock('./security', async importOriginal => ({
  ...await importOriginal<typeof import('./security')>(),
  readKeychainPassword: vi.fn(),
}))

const credential = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'sk-ant-test-secret',
    refreshToken: 'unused',
    expiresAt: Date.now() + 86_400_000,
    rateLimitTier: 'max_20x',
  },
})

afterEach(() => vi.restoreAllMocks())

describe('Claude quota', () => {
  it('decodes ordered five-hour, weekly, model, and scoped windows with credential tier', () => {
    const quota = decodeClaudeUsage({
      five_hour: { utilization: 25, resets_at: '2026-07-12T12:00:00Z' },
      seven_day: { utilization: 50, resets_at: '2026-07-19T12:00:00.123Z' },
      seven_day_opus: { utilization: 75, resets_at: '2026-07-19T12:00:00Z' },
      seven_day_sonnet: { utilization: 90, resets_at: '2026-07-19T12:00:00Z' },
      limits: [
        { kind: 'weekly_all', percent: 88, scope: { model: { display_name: 'Duplicate' } } },
        { kind: 'weekly_scoped', percent: 10, resets_at: '2026-07-20T00:00:00Z', scope: { model: { display_name: 'Haiku' } } },
      ],
    }, { accessToken: 'hidden', rateLimitTier: 'max_20x' })

    expect(quota.connection).toBe('connected')
    expect(quota.planLabel).toBe('Ultra')
    expect(quota.primary?.label).toBe('Weekly')
    expect(quota.details.map(row => row.label)).toEqual(['5-hour', 'Weekly', 'Weekly · Opus', 'Weekly · Sonnet', 'Weekly · Haiku'])
    expect(quota.details.map(row => row.percent)).toEqual([0.25, 0.5, 0.75, 0.9, 0.1])
    expect(quota.details.map(row => row.windowSeconds)).toEqual([18_000, 604_800, 604_800, 604_800, 604_800])
  })

  it('shows enabled extra usage spend and monthly limit in minor units', () => {
    const quota = decodeClaudeUsage({
      seven_day: { utilization: 50, resets_at: '2026-07-19T12:00:00.123Z' },
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: 'USD' },
    }, { accessToken: 'hidden', rateLimitTier: 'max_20x' })
    expect(quota.footerLines).toEqual(['Extra usage · $12.34 of $50.00'])
  })

  it('shows extra usage with no monthly limit and omits disabled or malformed blocks', () => {
    const footerLines = (extra_usage: unknown) => decodeClaudeUsage({
      seven_day: { utilization: 50, resets_at: '2026-07-19T12:00:00.123Z' },
      extra_usage,
    }, { accessToken: 'hidden', rateLimitTier: 'max_20x' }).footerLines
    expect(footerLines({ is_enabled: true, monthly_limit: null, used_credits: 1234, utilization: null, currency: 'EUR' })).toEqual(['Extra usage · €12.34 · no limit'])
    expect(footerLines({ is_enabled: false, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: 'USD' })).toEqual([])
    expect(footerLines({ is_enabled: true, monthly_limit: '5000', used_credits: 1234, currency: 'USD' })).toEqual([])
    expect(footerLines({ is_enabled: true, monthly_limit: 5000, used_credits: -1, currency: 'USD' })).toEqual([])
    expect(footerLines({ is_enabled: true, monthly_limit: 5000, used_credits: 1234, currency: 'US' })).toEqual([])
  })

  it('returns disconnected without credentials and never fetches', async () => {
    // Off darwin there is no keychain to look in, so no credential file really
    // does mean disconnected. (On darwin it means "not checked yet" — below.)
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const fetchMock = vi.fn()
      const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null) })
      expect(result.quota.connection).toBe('disconnected')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
    }
  })

  it('prefers subscriptionType over rateLimitTier for the plan label', () => {
    const cases: Array<[string | undefined, string | undefined, string]> = [
      ['max', 'default_claude_max_20x', 'Ultra'],
      ['team', 'default_claude_max_5x', 'Team Premium'],
      ['team', undefined, 'Team'],
      ['enterprise', 'default_claude_max_5x', 'Enterprise Premium'],
      ['pro', 'default_claude_pro', 'Pro'],
      [undefined, 'max_5x', 'Max 5x'],
      [undefined, 'max_20x', 'Ultra'],
      [undefined, 'team', 'Team'],
      [undefined, 'default_claude_max_10x', 'Max 10x'],
      [undefined, 'default_claude_ultra', 'Ultra'],
      [undefined, 'default_claude_foo_bar', 'Foo bar'],
      ['max', '', 'Max'],
      [undefined, 'default_claude_max', 'Max'],
      [undefined, undefined, 'Subscription'],
    ]
    for (const [subscriptionType, rateLimitTier, label] of cases) {
      expect(planLabel({ subscriptionType, rateLimitTier })).toBe(label)
    }
  })

  it('sanitizes newline-corrupted credential JSON and uses exact request headers', async () => {
    const broken = credential.replace('sk-ant-test-secret', 'sk-ant-test-\n    secret')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ seven_day: { utilization: 4, resets_at: '2026-07-19T00:00:00Z' } }), { status: 200 }))
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => broken) })
    expect(result.quota.connection).toBe('connected')
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('https://api.anthropic.com/api/oauth/usage')
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual({
      Authorization: 'Bearer sk-ant-test-secret', Accept: 'application/json',
      'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0',
    })
    expect(init.headers).not.toHaveProperty('anthropic-version')
  })

  it('uses the body retry_after for 429 backoff', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ retry_after: '42' }), { status: 429 }))
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => credential) })
    expect(result).toMatchObject({ quota: { connection: 'transientFailure' }, retryAfterSeconds: 60 })
    expect(result.credentialKey).toBe(claudeCredentialKey('sk-ant-test-secret'))
    expect(result.credentialKey).not.toContain('sk-ant')
  })

  it('never calls an Anthropic refresh endpoint when the token is unchanged after 401', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }))
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => credential) })
    expect(result.quota.connection).toBe('transientFailure')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls as unknown as Array<[string]>).every(call => String(call[0]) === 'https://api.anthropic.com/api/oauth/usage')).toBe(true)
  })

  it('redacts tokens and NUL from diagnostics without surfacing them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = vi.fn(async () => { throw new Error('Bearer rawbearer sk-ant-leak sk-other eyJabc.def.ghi\0tail') })
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => credential) })
    const logged = warn.mock.calls.flat().join(' ')
    expect(result.quota).not.toHaveProperty('error')
    expect(logged).not.toMatch(/rawbearer|sk-ant-leak|sk-other|eyJabc|\0/)
    expect(logged).toContain('[REDACTED]')
  })
})

describe('Claude keychain fallback', () => {
  const originalPlatform = process.platform
  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }))
  afterAll(() => Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true }))

  it('connects from the keychain when the credential file is absent', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ seven_day: { utilization: 4, resets_at: '2026-07-19T00:00:00Z' } }), { status: 200 }))
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null), allowKeychain: true, keychain: vi.fn(async () => ({ status: 'found' as const, value: credential })) })
    expect(result.quota.connection).toBe('connected')
    expect(result.quota.planLabel).toBe('Ultra')
  })

  it('surfaces accessDenied when macOS blocks the keychain read', async () => {
    const fetchMock = vi.fn()
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null), allowKeychain: true, keychain: vi.fn(async () => ({ status: 'accessDenied' as const })) })
    expect(result.quota.connection).toBe('accessDenied')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says whether the keychain prompt was denied or left unanswered', async () => {
    const read = (reason: 'denied' | 'unanswered') => fetchClaudeQuota({ fetch: vi.fn(), readFile: vi.fn(async () => null), allowKeychain: true, keychain: vi.fn(async () => ({ status: 'accessDenied' as const, reason })) })
    expect((await read('denied')).quota.footerLines).toEqual(['Keychain access to the Claude Code login was denied.'])
    expect((await read('unanswered')).quota.footerLines).toEqual(['The Keychain prompt for the Claude Code login was not answered.'])
  })

  it('stays disconnected when the keychain has no matching item', async () => {
    const fetchMock = vi.fn()
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null), allowKeychain: true, keychain: vi.fn(async () => ({ status: 'notFound' as const })) })
    expect(result.quota.connection).toBe('disconnected')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never reads the keychain unless allowKeychain is set, and says so', async () => {
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: credential }))
    const result = await fetchClaudeQuota({ fetch: vi.fn(), readFile: vi.fn(async () => null), keychain })
    // The credential is right there in the keychain. Reporting "disconnected"
    // would be a lie that told the user to log in again; this says we have not
    // looked, so the card can offer the look.
    expect(result.quota.connection).toBe('keychainUnchecked')
    expect(keychain).not.toHaveBeenCalled()
  })

  it('a file credential answers on an unforced poll, with no keychain read', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ seven_day: { utilization: 4, resets_at: '2026-07-19T00:00:00Z' } }), { status: 200 }))
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: credential }))
    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => credential), keychain })
    expect(result.quota.connection).toBe('connected')
    expect(keychain).not.toHaveBeenCalled()
  })
})

// The desktop app reads the same credential the CLI does, and on macOS that is
// normally the Keychain with no credential file at all - which is exactly the
// install the app never writes back to. The 401 re-read has to consult that store.
describe('Claude credential recovery', () => {
  const originalPlatform = process.platform
  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }))
  afterAll(() => Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true }))

  const now = () => 1_760_000_000_000
  const HOUR = 3_600_000
  const usage = JSON.stringify({ seven_day: { utilization: 55, resets_at: '2026-07-19T12:00:00Z' } })
  const stored = (accessToken: string, expiresAt: number) =>
    JSON.stringify({ claudeAiOauth: { accessToken, expiresAt, rateLimitTier: 'max_20x' } })
  const ok = () => new Response(usage, { status: 200 })

  it('re-reads the keychain, not the absent file, when a 401 rejects the token', async () => {
    let reads = 0
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: stored(reads++ === 0 ? 'before' : 'after', now() + HOUR) }))
    let requests = 0
    const fetchMock = vi.fn(async () => (requests++ === 0 ? new Response('', { status: 401 }) : ok()))
    const readFile = vi.fn(async () => null)

    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile, keychain, allowKeychain: true, now })

    expect(result.quota.connection).toBe('connected')
    expect(result.quota.primary?.percent).toBe(0.55)
    expect(keychain).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('calls an expired login terminal when a 401 rejects it and the keychain has nothing newer', async () => {
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: stored('unchanged', now() - HOUR) }))
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }))

    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null), keychain, allowKeychain: true, now })

    expect(result.quota.connection).toBe('terminalFailure')
    expect(result.quota.footerLines[0]).toMatch(/expired/i)
    expect(result.quota.connectable).toBe(true)
    expect(keychain).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a 401 transient while the credential is still within its life', async () => {
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: stored('unchanged', now() + HOUR) }))
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }))

    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile: vi.fn(async () => null), keychain, allowKeychain: true, now })

    expect(result.quota.connection).toBe('transientFailure')
    expect(result.quota.footerLines).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('re-reads the file for a file-backed credential on a background poll and never touches the keychain', async () => {
    let reads = 0
    const readFile = vi.fn(async () => stored(reads++ === 0 ? 'before' : 'after', now() + HOUR))
    let requests = 0
    const fetchMock = vi.fn(async () => (requests++ === 0 ? new Response('', { status: 401 }) : ok()))
    const keychain = vi.fn(async () => ({ status: 'found' as const, value: stored('keychain', now() + HOUR) }))

    const result = await fetchClaudeQuota({ fetch: fetchMock, readFile, keychain, now })

    expect(result.quota.connection).toBe('connected')
    expect(readFile).toHaveBeenCalledTimes(2)
    expect(keychain).not.toHaveBeenCalled()
  })
})

describe('Claude login of a non-default config dir', () => {
  const keychain = vi.mocked(readKeychainPassword)
  const originalPlatform = process.platform
  const originalUser = process.env.USER
  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }))
  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    if (originalUser === undefined) delete process.env.USER
    else process.env.USER = originalUser
  })
  beforeEach(() => {
    keychain.mockReset()
    process.env.USER = 'alice'
  })

  const WORK = '/home/alice/.claude-work'
  const now = () => 1_760_000_000_000
  const HOUR = 3_600_000
  const stored = (accessToken: string, expiresAt: number) =>
    JSON.stringify({ claudeAiOauth: { accessToken, expiresAt, rateLimitTier: 'max_20x' } })

  function run(file: string | null, allowKeychain = true) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ seven_day: { utilization: 40 } }), { status: 200 }))
    const readFile = vi.fn(async (_path: string) => file)
    const done = fetchClaudeQuota({ configDir: WORK, allowKeychain, fetch: fetchMock, readFile, now })
    const bearers = () => (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
      .map(([, init]) => (init.headers as Record<string, string>).Authorization)
    return { done, bearers, readFile }
  }

  it('names the Keychain item the way Claude Code 2.1.314 does', () => {
    expect(claudeKeychainService(path.join(os.homedir(), '.claude'))).toBe('Claude Code-credentials')
    expect(claudeKeychainService(WORK)).toBe('Claude Code-credentials-f0fc2950')
    // The NFD spelling of /Users/rené/.claude-2 hashes as its NFC form.
    expect(claudeKeychainService('/Users/rene\u0301/.claude-2')).toBe('Claude Code-credentials-45281352')
  })

  it("reads that dir's own file and Keychain item, $USER account first", async () => {
    keychain.mockResolvedValue({ status: 'found', value: stored('live', now() + HOUR) })
    const { done, readFile } = run(null)
    expect((await done).quota).toMatchObject({ connection: 'connected', planLabel: 'Ultra' })
    expect(readFile.mock.calls.map(call => call[0])).toEqual([path.join(WORK, '.credentials.json')])
    expect(keychain.mock.calls).toEqual([['Claude Code-credentials-f0fc2950', ['alice', null]]])
  })

  it('prefers a live Keychain login over an expired credential file', async () => {
    keychain.mockResolvedValue({ status: 'found', value: stored('live', now() + HOUR) })
    const { done, bearers } = run(stored('stale', now() - 1))
    expect((await done).quota.connection).toBe('connected')
    expect(bearers()).toEqual(['Bearer live'])
  })

  it('reports the expired file when the Keychain holds no login', async () => {
    keychain.mockResolvedValue({ status: 'notFound' })
    const { done, bearers } = run(stored('stale', now() - 1))
    expect((await done).quota).toMatchObject({ connection: 'terminalFailure', footerLines: [expect.stringMatching(/expired/i)] })
    expect(bearers()).toEqual([])
  })

  it('reports a denied Keychain instead of the expired file', async () => {
    keychain.mockResolvedValue({ status: 'accessDenied' })
    const { done, bearers } = run(stored('stale', now() - 1))
    expect((await done).quota.connection).toBe('accessDenied')
    expect(bearers()).toEqual([])
  })

  it('leaves an expired file unchecked on a background poll, and never reads past a live file', async () => {
    expect((await run(stored('stale', now() - 1), false).done).quota.connection).toBe('keychainUnchecked')
    const live = run(stored('fresh', now() + HOUR))
    expect((await live.done).quota.connection).toBe('connected')
    expect(live.bearers()).toEqual(['Bearer fresh'])
    expect(keychain).not.toHaveBeenCalled()
  })
})

describe('a Keychain login held for the reads of the app itself', () => {
  const originalPlatform = process.platform
  const HOUR = 3_600_000, START = 1_760_000_000_000
  const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`
  let dir: string, now: number, status: number, token: string, file: string | null
  const signIn = (n: number | null) => writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(n === null ? {} : { oauthAccount: { accountUuid: uuid(n) } }))
  const keychain = vi.fn<() => Promise<KeychainOutcome>>()
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(status === 200 ? JSON.stringify({ seven_day: { utilization: 40 } }) : '{}', { status }))
  const read = (options: object = {}) => fetchClaudeQuota({ configDir: dir, keychain, fetch: fetchMock as unknown as typeof fetch, readFile: async () => file, now: () => now, ...options })
  const byItself = (options: object = {}) => read({ background: true, ...options })
  const refresh = () => read({ allowKeychain: true, keepLogin: true })
  const bearers = () => fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>).Authorization)

  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }))
  afterAll(() => Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true }))
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'claude-kept-'))
    ;[now, status, token, file] = [START, 200, 'first', null]
    signIn(1)
    fetchMock.mockClear()
    keychain.mockReset().mockImplementation(async () => ({ status: 'found', value: JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: START + 8 * HOUR } }) }))
  })
  afterEach(() => { forgetClaudeLogin(); rmSync(dir, { recursive: true, force: true }) })

  it('answers until it expires, without opening the Keychain again', async () => {
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    const { account } = await refresh()
    expect(account).toMatch(/^[0-9a-f]{12}$/)
    now = START + 8 * HOUR - 1
    expect(await byItself()).toMatchObject({ quota: { connection: 'connected', primary: { percent: 0.4 } }, account })
    now = START + 8 * HOUR
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    now = START
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(bearers()).toEqual(['Bearer first', 'Bearer first'])
    expect(keychain).toHaveBeenCalledTimes(1)
  })

  it('is kept only when asked for, and never answers a page', async () => {
    await read({ allowKeychain: true })
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    await refresh()
    expect((await read()).quota.connection).toBe('keychainUnchecked')
    expect((await byItself()).quota.connection).toBe('connected')
  })

  it('is not used once another account is signed in, nor while nobody can tell', async () => {
    await refresh()
    signIn(null)
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    signIn(1)
    expect((await byItself()).quota.connection).toBe('connected')
    signIn(2)
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    signIn(1)
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(bearers()).toHaveLength(2)
  })

  it('is not used for another folder, even of the same account', async () => {
    await refresh()
    const work = path.join(dir, 'work')
    mkdirSync(work)
    copyFileSync(path.join(dir, '.claude.json'), path.join(work, '.claude.json'))
    expect((await byItself({ configDir: work })).quota.connection).toBe('keychainUnchecked')
    expect((await byItself()).quota.connection).toBe('connected')
  })

  it.each([401, 403])('is forgotten when the service refuses it with %i, and says so as not checked', async refused => {
    await refresh()
    status = refused
    expect((await byItself()).quota).toMatchObject({ connection: 'keychainUnchecked' })
    status = 200
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(keychain).toHaveBeenCalledTimes(1)
  })

  it.each([401, 403])('is not kept when the refresh itself is refused with %i', async refused => {
    await refresh()
    status = refused
    await refresh()
    status = 200
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('is not kept when the renewed one is refused as well', async () => {
    const refuse = async () => { token = 'renewed'; return new Response('{}', { status: 401 }) }
    fetchMock.mockImplementationOnce(refuse).mockImplementationOnce(refuse)
    await refresh()
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(bearers()).toEqual(['Bearer first', 'Bearer renewed'])
  })

  it('is the renewed one when the first was refused, and none when the second look is denied', async () => {
    fetchMock.mockImplementationOnce(async () => { token = 'renewed'; return new Response('{}', { status: 401 }) })
    await refresh()
    await byItself()
    expect(bearers()).toEqual(['Bearer first', 'Bearer renewed', 'Bearer renewed'])
    fetchMock.mockImplementationOnce(async () => { keychain.mockResolvedValue({ status: 'accessDenied' }); return new Response('{}', { status: 401 }) })
    await refresh()
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
  })

  it.each(['by the refresh', 'by itself'])('waits when told to %s, without stopping the pages', async who => {
    await refresh()
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ retry_after: 3600 }), { status: 429 }))
    const told = await (who === 'by itself' ? byItself() : refresh())
    expect(told.retryAfterSeconds).toBe(who === 'by itself' ? undefined : 3600)
    now += HOUR - 1
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    now += 1
    expect((await byItself()).quota.connection).toBe('connected')
  })

  it('files nothing when somebody else signs in during a read, and drops the login', async () => {
    const switches = async () => { signIn(2); return new Response(JSON.stringify({ seven_day: { utilization: 40 } }), { status: 200 }) }
    for (const reading of [refresh, byItself]) {
      signIn(1)
      await refresh()
      fetchMock.mockImplementationOnce(switches)
      const answer = await reading()
      expect(answer).toMatchObject({ quota: { connection: 'connected' }, partial: true })
      expect(answer).not.toHaveProperty('account')
      signIn(1)
      expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    }
  })

  it('stays when the settings file is just being written as the answer comes, which files nothing', async () => {
    await refresh()
    fetchMock.mockImplementationOnce(async () => { signIn(null); return new Response(JSON.stringify({ seven_day: { utilization: 40 } }), { status: 200 }) })
    expect(await byItself()).toMatchObject({ quota: { connection: 'connected' }, partial: true })
    signIn(1)
    expect((await byItself()).quota.connection).toBe('connected')
  })

  it('is not kept when Claude is turned off while the Keychain asks', async () => {
    keychain.mockImplementationOnce(async () => { forgetClaudeLogin(); return { status: 'found', value: JSON.stringify({ claudeAiOauth: { accessToken: 'first' } }) } })
    expect((await refresh()).quota.connection).toBe('connected')
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
  })

  it('outlives an answer of 500 and a lost connection', async () => {
    await refresh()
    status = 500
    expect((await byItself()).quota.connection).toBe('transientFailure')
    status = 200
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    await refresh()
    expect((await byItself()).quota.connection).toBe('connected')
  })

  it.each([{ status: 'accessDenied' }, { status: 'notFound' }, { status: 'found', value: '{}' }] as KeychainOutcome[])('is forgotten when the Keychain says $status, without a login', async outcome => {
    await refresh()
    keychain.mockResolvedValue(outcome)
    await refresh()
    expect((await byItself()).quota.connection).toBe('keychainUnchecked')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives way to the newer one of the next refresh, and to a live file', async () => {
    await refresh()
    token = 'second'
    await refresh()
    await byItself()
    file = JSON.stringify({ claudeAiOauth: { accessToken: 'file', expiresAt: START + HOUR } })
    await byItself()
    expect(bearers()).toEqual(['Bearer first', 'Bearer second', 'Bearer second', 'Bearer file'])
  })

  describe('and the history', () => {
    const others = ['codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode']
    const setup = () => {
      const codex = vi.fn(async (): Promise<ClaudeResult> => ({ quota: { provider: 'codex', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] } }))
      const service = new QuotaService({
        claude: options => read(options), codex, claudeCredentialKey: async () => null, grokbotInstalled: () => false, now: () => now,
        readFile: async () => null, writeFile: async () => undefined,
      })
      const fresh: FreshQuota[] = []
      const keepHistory = () => { service.onFresh = answers => { fresh.push(...answers) } }
      const watch = (...off: string[]) => service.getQuota({ background: true, disabled: [...others, ...off] })
      const click = () => service.getQuota({ force: true, allowKeychain: true, disabled: others })
      return { service, codex, fresh, keepHistory, watch, click }
    }

    it('goes on by itself, until Claude is turned off', async () => {
      const { fresh, keepHistory, watch, click } = setup()
      await click()
      await watch()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      keepHistory()
      await click()
      now += HOUR / 2
      await watch()
      expect(fresh.map(one => [one.at, one.account === fresh[0]!.account, one.quota.primary?.percent])).toEqual([[START, true, 0.4], [now, true, 0.4]])
      await watch('claude')
      await watch()
      expect(fresh).toHaveLength(2)
      expect(keychain).toHaveBeenCalledTimes(2)
    })

    it('goes on while a page is open, whose answers stay its own', async () => {
      const { service, fresh, keepHistory, watch, click } = setup()
      keepHistory()
      await click()
      now += HOUR / 2
      const page = await service.getQuota({ disabled: others })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await watch()).toBe(page)
      expect(fresh.map(one => one.at)).toEqual([START, now])
      expect(await service.getQuota({ disabled: others })).toBe(page)
      await watch('claude')
      await watch()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('asks for nothing more beside an open page without such a login, or with Claude turned off', async () => {
      const { service, watch } = setup()
      file = JSON.stringify({ claudeAiOauth: { accessToken: 'file', expiresAt: START + HOUR } })
      await service.getQuota({ disabled: others })
      await watch()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      file = null
      await service.getQuota({ disabled: [...others, 'claude'] })
      await refresh()
      await watch('claude')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('goes on when a page is just being answered, but not twice when that is a refresh', async () => {
      const { service, codex, fresh, keepHistory } = setup()
      keepHistory()
      const disabled = others.filter(name => name !== 'codex')
      const during = async (options: object) => {
        let release = (): void => {}
        codex.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve }); return { quota: { provider: 'codex', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] } } })
        const page = service.getQuota({ ...options, disabled })
        await vi.waitFor(() => expect(codex).toHaveBeenCalled())
        const byApp = service.getQuota({ background: true, disabled })
        await new Promise(resolve => setTimeout(resolve, 20))
        release()
        await Promise.all([page, byApp])
        codex.mockClear()
      }
      await during({ force: true, allowKeychain: true })
      expect(fresh.map(one => one.at)).toEqual([START])
      now += HOUR / 2
      await during({})
      expect(fresh.map(one => one.at)).toEqual([START, now])
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('reads once when the page is answered first', async () => {
      const { service, fresh, keepHistory, click } = setup()
      keepHistory()
      await click()
      now += HOUR / 2
      const answer = fetchMock.getMockImplementation()!
      let release = (): void => {}
      fetchMock.mockImplementationOnce(async (...args: Parameters<typeof answer>) => { await new Promise<void>(resolve => { release = resolve }); return answer(...args) })
      const page = service.getQuota({ disabled: others })
      const byApp = service.getQuota({ background: true, disabled: others })
      const shown = await page
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      release()
      expect(await byApp).toBe(shown)
      expect(fresh.map(one => one.at)).toEqual([START, now])
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })
})

describe('the Claude config dir the quota reads', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'claude-config-dir-')) })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })

  it('is the first dir in the CLI order: CLAUDE_CONFIG_DIRS, CLAUDE_CONFIG_DIR, claudeConfigDirs, ~/.claude', () => {
    expect(claudeConfigDir({}, home)).toBe(path.join(home, '.claude'))
    mkdirSync(path.join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(path.join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ claudeConfigDirs: [' ', 7, ' ~/.claude-work ', '/b'] }))
    expect(claudeConfigDir({}, home)).toBe(path.join(home, '.claude-work'))
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/single' }, home)).toBe(path.resolve('/single'))
    // A list of nothing but separators counts as unset.
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIRS: ` ${path.delimiter} `, CLAUDE_CONFIG_DIR: '/single' }, home)).toBe(path.resolve('/single'))
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIRS: ` ${path.delimiter} /first ${path.delimiter}/second`, CLAUDE_CONFIG_DIR: '/single' }, home)).toBe(path.resolve('/first'))
  })
})
