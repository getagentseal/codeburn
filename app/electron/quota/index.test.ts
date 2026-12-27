import { createCipheriv, pbkdf2Sync } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { claudeKeychainService } from './claude'
import { getQuota, QuotaService, quotaService } from './index'
import { forgetKeychainRefusals, readKeychainPassword } from './security'
import type { ProviderName, QuotaProvider } from './types'

// The real Claude fetcher runs in one test; its Keychain lookup is answered here.
vi.mock('./security', async importOriginal => ({
  ...await importOriginal<typeof import('./security')>(),
  readKeychainPassword: vi.fn(),
  forgetKeychainRefusals: vi.fn(),
}))

// The real Grok Bot reader runs behind index.ts's own wiring; only its Cursor
// session, Keychain and network are faked.
const grokbotFakes = vi.hoisted(() => ({ stored: null as string | null, readKeychain: vi.fn(), fetch: vi.fn() }))
vi.mock('./grokbot', async importOriginal => {
  const actual = await importOriginal<typeof import('./grokbot')>()
  return {
    ...actual,
    fetchGrokbotQuota: (options: Parameters<typeof actual.fetchGrokbotQuota>[0] = {}) => actual.fetchGrokbotQuota({
      ...options,
      platform: 'darwin',
      loadSession: async () => ({ token: grokbotFakes.stored, email: null }),
      readKeychain: grokbotFakes.readKeychain,
      fetch: grokbotFakes.fetch as unknown as typeof fetch,
    }),
  }
})

const antigravityFake = vi.hoisted(() => vi.fn())
vi.mock('./antigravity', () => ({ fetchAntigravityQuota: antigravityFake }))

const quota = (provider: ProviderName): QuotaProvider => ({
  provider, connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [],
})

// Every construction stubs all eight fetchers: a missing dep falls back to the
// real fetcher, which would touch disk or the network inside a test. Grok Bot's
// install check is stubbed too, so the row does not depend on the host machine.
const noopFetchers = () => ({
  claude: vi.fn(async (_options: { allowKeychain: boolean }) => ({ quota: quota('claude') })),
  codex: vi.fn(async () => ({ quota: quota('codex') })),
  gemini: vi.fn(async () => ({ quota: quota('gemini') })),
  copilot: vi.fn(async () => ({ quota: quota('copilot') })),
  antigravity: vi.fn(async () => ({ quota: quota('antigravity') })),
  kimi: vi.fn(async () => ({ quota: quota('kimi') })),
  zcode: vi.fn(async () => ({ quota: quota('zcode') })),
  grokbot: vi.fn(async () => ({ quota: quota('grokbot') })),
})

describe('QuotaService', () => {
  it('fetches and returns every registered provider', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const results = await service.getQuota({ force: true })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot'])
    for (const fetcher of Object.values(fetchers)) expect(fetcher).toHaveBeenCalledTimes(1)
    // Antigravity is local-only; it must not receive keychain permission.
    expect(fetchers.antigravity).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), allowKeychain: false, background: false, keepLogin: false })
  })

  describe('answers passed on for the history', () => {
    const service = (extra: object) => {
      const made = new QuotaService({
        ...noopFetchers(), grokbotInstalled: () => false, now: () => 1000,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined), ...extra,
      })
      const seen: unknown[][] = []
      made.onFresh = fresh => { for (const one of fresh) seen.push([one.quota.provider, one.account, one.accountName, one.at]) }
      return { made, seen }
    }
    const only = (...on: ProviderName[]) => (['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode'] as ProviderName[]).filter(p => !on.includes(p))

    it('passes on what the services answered, once, with the account and the time, and tells a page nobody\'s name', async () => {
      const { made, seen } = service({ codex: vi.fn(async () => ({ quota: quota('codex'), account: 'abc', accountName: 'someone@example.com' })) })
      expect(JSON.stringify(await made.getQuota({ disabled: only('codex', 'kimi') }))).not.toMatch(/abc|someone/)
      await made.getQuota({ disabled: only('codex', 'kimi') })
      expect(seen).toEqual([['codex', 'abc', 'someone@example.com', 1000], ['kimi', undefined, undefined, 1000]])
    })

    it('says when a row was read, and goes on saying so while later readings fail', async () => {
      let now = 1000, answer: object = { quota: quota('codex') }
      const { made } = service({ codex: vi.fn(async () => answer), refreshMs: 0, now: () => now })
      const row = async () => (await made.getQuota({ disabled: only('codex') }))[0]!
      expect(await row()).toEqual({ ...quota('codex'), readAt: 1000 })
      now = 5000
      answer = { quota: { ...quota('codex'), connection: 'transientFailure' as const } }
      expect(await row()).toMatchObject({ connection: 'transientFailure', readAt: 1000 })
      answer = { quota: quota('codex'), partial: true }
      expect(await row()).toMatchObject({ connection: 'connected', readAt: 5000, partial: true })
      answer = { quota: { ...quota('codex'), connection: 'disconnected' as const, connectable: true } }
      expect(await row()).not.toHaveProperty('readAt')
    })

    it('never passes on numbers held over from an earlier read, a failure or a rate limit', async () => {
      const answers = [
        { quota: quota('codex') },
        { quota: { ...quota('codex'), connection: 'transientFailure' as const } },
        { quota: { ...quota('codex'), connection: 'disconnected' as const } },
        { quota: quota('codex'), partial: true },
        { quota: quota('codex'), retryAfterSeconds: 60 },
      ]
      const { made, seen } = service({ codex: vi.fn(async () => answers.shift()!), refreshMs: 0 })
      for (let i = 0; i < 5; i++) {
        const [row] = await made.getQuota({ disabled: only('codex') })
        expect(row!.provider).toBe('codex')
      }
      expect(seen).toHaveLength(1)
    })

    it('drops what an overtaken read still brings', async () => {
      const release: Array<() => void> = []
      const codex = vi.fn(async () => { await new Promise<void>(resolve => { release.push(resolve) }); return { quota: quota('codex') } })
      const { made, seen } = service({ codex })
      for (const options of [{}, { background: true }]) {
        const overtaken = made.getQuota({ ...options, disabled: only('codex') })
        await vi.waitFor(() => expect(release).toHaveLength(1))
        const forced = made.getQuota({ force: true, allowKeychain: true, disabled: only('codex') })
        await vi.waitFor(() => expect(release).toHaveLength(2))
        for (const go of release.splice(0)) go()
        await Promise.all([overtaken, forced])
        made.invalidate()
      }
      expect(seen).toHaveLength(2)
    })
  })

  it('answers a page with its own read, not with one the app started itself', async () => {
    const codex = vi.fn(async (options: { background: boolean }) => ({ quota: options.background ? { ...quota('codex'), connection: 'transientFailure' as const } : quota('codex') }))
    const service = new QuotaService({
      ...noopFetchers(), codex, grokbotInstalled: () => false, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const codexOf = (rows: QuotaProvider[]) => rows.find(row => row.provider === 'codex')!.connection
    const background = service.getQuota({ background: true })
    expect(codexOf(await service.getQuota())).toBe('connected')
    await background
    expect(codexOf(await service.getQuota())).toBe('connected')
    await service.getQuota({ background: true })
    expect(codex).toHaveBeenCalledTimes(2)
  })

  it.each([['refused for now', 3600], ['offline', undefined]])('keeps the numbers of a page when a read of the app itself fails: %s', async (_name, retryAfterSeconds) => {
    let now = Date.parse('2026-12-18T18:00:00Z')
    let up = true
    let state: string | null = null
    const service = new QuotaService({
      ...noopFetchers(), grokbotInstalled: () => false, now: () => now, claudeCredentialKey: async () => null,
      codex: async () => up ? { quota: { ...quota('codex'), planLabel: 'Plus' } } : { quota: { ...quota('codex'), connection: 'transientFailure' as const }, retryAfterSeconds },
      readFile: vi.fn(async () => state), writeFile: vi.fn(async (_path, value) => { state = value }),
    })
    await service.getQuota()
    up = false
    now += 30 * 60_000
    await service.getQuota({ background: true })
    now += 6 * 60_000
    expect((await service.getQuota()).find(row => row.provider === 'codex')).toMatchObject({ connection: 'transientFailure', planLabel: 'Plus' })
  })

  it('leaves the answer a page got when a read of the app itself ends after it', async () => {
    let release = (): void => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const codex = vi.fn(async (options: { background: boolean }) => {
      if (options.background) { await gate; return { quota: { ...quota('codex'), connection: 'transientFailure' as const } } }
      return { quota: quota('codex') }
    })
    const service = new QuotaService({
      ...noopFetchers(), codex, grokbotInstalled: () => false, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const background = service.getQuota({ background: true })
    await service.getQuota()
    release()
    await background
    expect((await service.getQuota()).find(row => row.provider === 'codex')!.connection).toBe('connected')
    expect(codex).toHaveBeenCalledTimes(2)
  })

  it('passes on that a read is the app\'s own', async () => {
    const asked = vi.spyOn(quotaService, 'getQuota').mockResolvedValue([])
    await getQuota({ background: true, disabled: ['kimi'] })
    expect(asked).toHaveBeenCalledWith({ background: true, disabled: ['kimi'], force: undefined, allowKeychain: false })
    asked.mockRestore()
  })

  it('never opens the keychain on a read of the app itself, whatever else is asked', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    await service.getQuota({ background: true, force: true, allowKeychain: true })
    for (const fetcher of [fetchers.claude, fetchers.codex, fetchers.gemini]) {
      expect(fetcher).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal), allowKeychain: false, background: true, keepLogin: false })
    }
  })

  it('reads again after the clock was set back', async () => {
    let now = 10 * 86_400_000
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => false, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    await service.getQuota()
    now -= 2 * 86_400_000
    await service.getQuota()
    expect(fetchers.codex).toHaveBeenCalledTimes(2)
  })

  it('keeps the pause another read saved meanwhile', async () => {
    let state: string | null = null
    let release = (): void => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const pause = (provider: ProviderName) => ({ quota: { ...quota(provider), connection: 'transientFailure' as const }, retryAfterSeconds: 3600 })
    const service = new QuotaService({
      ...noopFetchers(), grokbotInstalled: () => false, now: () => 1000, claudeCredentialKey: async () => null,
      kimi: async options => options.background ? pause('kimi') : { quota: quota('kimi') },
      codex: async options => { if (options.background) return { quota: quota('codex') }; await gate; return pause('codex') },
      readFile: vi.fn(async () => state), writeFile: vi.fn(async (_path, value) => { state = value }),
    })
    const page = service.getQuota()
    await new Promise(resolve => setTimeout(resolve, 0))
    await service.getQuota({ background: true, disabled: ['zcode'] })
    release()
    await page
    expect(Object.keys(JSON.parse(state!)).sort()).toEqual(['codex', 'kimi'])
  })

  it('starts agy for a page, never by itself', async () => {
    antigravityFake.mockResolvedValue({ quota: quota('antigravity') })
    const { antigravity: _own, ...fetchers } = noopFetchers()
    const service = new QuotaService({ ...fetchers, grokbotInstalled: () => false, readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined) })
    await service.getQuota({ background: true })
    expect(antigravityFake.mock.lastCall![0].hasAgy()).toBe(false)
    await service.getQuota({ force: true })
    expect(antigravityFake.mock.lastCall![0].hasAgy).toBeUndefined()
  })

  it('lets a keychain-allowed refresh ask again after an earlier refusal, and a background poll not', async () => {
    const service = new QuotaService({
      ...noopFetchers(), grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    vi.mocked(forgetKeychainRefusals).mockClear()
    await service.getQuota({ force: true })
    expect(forgetKeychainRefusals).not.toHaveBeenCalled()
    await service.getQuota({ force: true, allowKeychain: true })
    expect(forgetKeychainRefusals).toHaveBeenCalledTimes(1)
  })

  // A forced refresh is the ONLY thing that reads the keychain, and Plans keeps
  // polling in the background while it paints from the durable memo — so the
  // click routinely lands on top of an in-flight unforced fetch.
  describe('a forced refresh landing on an in-flight background poll', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void
      return { promise: new Promise<T>(r => { resolve = r }), resolve }
    }

    function service() {
      const gate = deferred<void>()
      const keychainReads: boolean[] = []
      const fetchers = noopFetchers()
      fetchers.claude = vi.fn(async (options: { allowKeychain: boolean }) => {
        keychainReads.push(options.allowKeychain)
        if (keychainReads.length === 1) await gate.promise
        return { quota: { ...quota('claude'), planLabel: options.allowKeychain ? 'Max 20x' : null } }
      })
      const svc = new QuotaService({
        ...fetchers, grokbotInstalled: () => true, now: () => 1000,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
      })
      return { svc, gate, keychainReads }
    }

    it('reads the keychain and never reports the providers it aborted as disconnected', async () => {
      const { svc, gate, keychainReads } = service()
      const background = svc.getQuota({})
      await Promise.resolve()
      const forced = svc.getQuota({ force: true, allowKeychain: true })
      gate.resolve()

      const forcedRows = await forced
      expect(keychainReads).toEqual([false, true])
      expect(forcedRows.find(row => row.provider === 'claude')).toMatchObject({ connection: 'connected', planLabel: 'Max 20x' })
      expect(forcedRows.filter(row => row.connection === 'disconnected')).toEqual([])
      // The background caller is handed the run that replaced it, never the
      // all-disconnected artefact of its own abort.
      expect(await background).toEqual(forcedRows)
    })

    it('joins a second forced click onto the first, with no second keychain read', async () => {
      const { svc, gate, keychainReads } = service()
      const first = svc.getQuota({ force: true, allowKeychain: true })
      await Promise.resolve()
      const second = svc.getQuota({ force: true, allowKeychain: true })
      gate.resolve()

      const rows = await second
      // One run, one keychain read: a double click must not raise a second
      // macOS prompt, and must not abort the answer the first click is owed.
      expect(keychainReads).toEqual([true])
      expect(rows.find(row => row.provider === 'claude')).toMatchObject({ connection: 'connected', planLabel: 'Max 20x' })
      expect(rows.filter(row => row.connection === 'disconnected')).toEqual([])
      expect(await first).toEqual(rows)
    })
  })

  it('holds a live connection through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // Forced: the keychain was read, Claude is connected.
    await service.getQuota({ force: true, allowKeychain: true })
    // The next background poll cannot see a keychain-only credential, so it
    // reports "not checked". That must not flap a live card to the check-now
    // state — only a forced refresh can change the answer.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('connected')
  })

  it('drops an earlier Antigravity reading once agy says it is signed out, without a forced refresh', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const antigravity = async () => (await service.getQuota({})).find(row => row.provider === 'antigravity')?.connection
    expect(await antigravity()).toBe('connected')
    // No answer at all still keeps the reading; "signed out" is an answer.
    fetchers.antigravity.mockResolvedValue({ quota: { ...quota('antigravity'), connection: 'disconnected' } })
    now += 10 * 60_000
    expect(await antigravity()).toBe('connected')
    fetchers.antigravity.mockResolvedValue({ quota: { ...quota('antigravity'), connection: 'disconnected', connectable: true } })
    now += 10 * 60_000
    expect(await antigravity()).toBe('disconnected')
  })

  it('does not hold the other cards for a slow Antigravity, and shows its answer on the next poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now, antigravityWaitMs: 20,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const slow = () => {
      let answer!: (planLabel: string) => void
      fetchers.antigravity.mockReturnValueOnce(new Promise(resolve => { answer = planLabel => resolve({ quota: { ...quota('antigravity'), planLabel } }) }))
      return async (planLabel: string) => { answer(planLabel); await new Promise(resolve => setTimeout(resolve)) }
    }
    const antigravity = async (force = false) => {
      const rows = await service.getQuota({ force })
      expect(rows.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot'])
      const row = rows.find(item => item.provider === 'antigravity')!
      return [row.connection, row.planLabel]
    }

    const first = slow()
    expect(await antigravity()).toEqual(['transientFailure', null])
    await first('first')
    expect(await antigravity()).toEqual(['connected', 'first'])
    expect(fetchers.antigravity).toHaveBeenCalledTimes(1)

    now += 10 * 60_000
    const second = slow()
    expect(await antigravity()).toEqual(['transientFailure', 'first'])
    // A refresh since then has a newer answer, which the late one must not replace.
    fetchers.antigravity.mockResolvedValueOnce({ quota: { ...quota('antigravity'), planLabel: 'third' } })
    expect(await antigravity(true)).toEqual(['connected', 'third'])
    await second('second')
    expect(await antigravity()).toEqual(['connected', 'third'])
  })

  it('holds the keychain-denied guidance through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // The user pressed Check now and denied the macOS prompt.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'accessDenied' } })
    await service.getQuota({ force: true, allowKeychain: true })
    // One background poll later the card must still say how to fix it, not drop
    // back to "Check now" as if nothing had been tried.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('accessDenied')
  })

  it('holds an expired login\'s reconnect prompt through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'terminalFailure', connectable: true } })
    await service.getQuota({ force: true, allowKeychain: true })
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('terminalFailure')
  })

  // The snap declares no Codex credential path, because the live gauge would
  // need write access to the Codex CLI's own auth.json to rotate the token.
  // Under $SNAP the Codex fetch must not run at all; Claude is unaffected.
  it('skips the Codex live gauge under snap confinement', async () => {
    const previous = process.env['SNAP']
    process.env['SNAP'] = '/snap/codeburn/current'
    try {
      const fetchers = noopFetchers()
      const service = new QuotaService({
        ...fetchers, grokbotInstalled: () => true, now: () => Date.parse('2026-08-14T00:00:00Z'),
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => {}),
        statePath: '/mock/backoff.json',
      })
      const results = await service.getQuota({ force: true })
      expect(fetchers.codex).not.toHaveBeenCalled()
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(results.find(row => row.provider === 'codex')?.connection).toBe('disconnected')
      expect(results.find(row => row.provider === 'claude')?.connection).toBe('connected')
    } finally {
      if (previous === undefined) delete process.env['SNAP']
      else process.env['SNAP'] = previous
    }
  })

  // Grok Bot is an optional desktop app: with it absent there is no row to
  // show, only someone else's Cursor allowance under a Grok Bot label.
  it('omits Grok Bot entirely when the app is not installed', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => false, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const results = await service.getQuota({ force: true })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode'])
    expect(fetchers.grokbot).not.toHaveBeenCalled()
  })

  it('omits disabled providers from polling and results', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // Unknown names are ignored rather than throwing.
    const results = await service.getQuota({ force: true, disabled: ['gemini', 'copilot', 'bogus' as ProviderName] })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'antigravity', 'kimi', 'zcode', 'grokbot'])
    expect(fetchers.gemini).not.toHaveBeenCalled()
    expect(fetchers.copilot).not.toHaveBeenCalled()
  })

  it('persists provider 429 blocked-until and gates the next forced fetch', async () => {
    const writes: string[] = []
    const fetchers = noopFetchers()
    fetchers.claude.mockImplementation(async () => ({ quota: quota('claude'), retryAfterSeconds: 60 }))
    fetchers.gemini.mockImplementation(async () => ({ quota: quota('gemini'), retryAfterSeconds: 120 }))
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => Date.parse('2026-07-12T00:00:00Z'),
      claudeCredentialKey: async () => null,
      readFile: vi.fn(async () => writes.at(-1) ?? null),
      writeFile: vi.fn(async (_path, value) => { writes.push(value) }),
      statePath: '/mock/backoff.json',
    })
    await service.getQuota({ force: true })
    const saved = JSON.parse(writes.at(-1)!)
    expect(saved.claude).toBe('2026-07-12T00:01:00.000Z')
    expect(saved.gemini).toBe('2026-07-12T00:02:00.000Z')
    await service.getQuota({ force: true })
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(fetchers.codex).toHaveBeenCalledTimes(2)
  })

  it('a keychain-allowed refresh clears only the Claude block and probes at once', async () => {
    const until = '2026-07-12T00:40:00.000Z'
    const writes: string[] = [JSON.stringify({ claude: until, claudeCredential: 'login-a', gemini: until })]
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, claudeCredentialKey: async () => 'login-a', grokbotInstalled: () => true, now: () => Date.parse('2026-07-12T00:00:00Z'),
      readFile: vi.fn(async () => writes.at(-1) ?? null),
      writeFile: vi.fn(async (_path, value) => { writes.push(value) }),
      statePath: '/mock/backoff.json',
    })
    await service.getQuota({ force: true })
    expect(fetchers.claude).not.toHaveBeenCalled()
    await service.getQuota({ force: true, allowKeychain: true })
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    expect(fetchers.gemini).not.toHaveBeenCalled()
    expect(JSON.parse(writes.at(-1)!)).toEqual({ gemini: until })
  })

  it('drops the Claude block once the login it was taken under changes', async () => {
    const writes: string[] = []
    const fetchers = noopFetchers()
    let login = 'login-a'
    fetchers.claude.mockImplementation(async () => ({ quota: quota('claude'), retryAfterSeconds: 2400, credentialKey: login }))
    const service = new QuotaService({
      ...fetchers, claudeCredentialKey: async () => login,
      grokbotInstalled: () => true, now: () => Date.parse('2026-07-12T00:00:00Z'),
      readFile: vi.fn(async () => writes.at(-1) ?? null),
      writeFile: vi.fn(async (_path, value) => { writes.push(value) }),
      statePath: '/mock/backoff.json',
    })
    await service.getQuota({ force: true })
    expect(JSON.parse(writes.at(-1)!)).toMatchObject({ claude: '2026-07-12T00:40:00.000Z', claudeCredential: 'login-a' })
    await service.getQuota({ force: true })
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    login = 'login-b'
    await service.getQuota({ force: true })
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    expect(JSON.parse(writes.at(-1)!)).toMatchObject({ claudeCredential: 'login-b' })
  })

  it('re-reads a changed provider set without the keychain, keeping the cache for the same set', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    vi.mocked(forgetKeychainRefusals).mockClear()
    await service.getQuota({ disabled: ['codex'] })
    const enabled = await service.getQuota({ disabled: [] }) // switched back on
    expect(enabled.map(row => row.provider)).toContain('codex')
    expect(fetchers.codex).toHaveBeenCalledTimes(1)
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    await service.getQuota({ disabled: [] })
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    for (const call of fetchers.claude.mock.calls) expect(call[0].allowKeychain).toBe(false)
    expect(forgetKeychainRefusals).not.toHaveBeenCalled()
  })

  it('grants the keychain and forgets earlier refusals only on a forced IPC call', async () => {
    // Only the provider fan-out is stubbed, so the real IPC wrapper and service run.
    const fetchAll = vi.spyOn(quotaService as unknown as { fetchAll: (allowKeychain: boolean, disabled: Set<ProviderName>) => Promise<QuotaProvider[]> }, 'fetchAll').mockResolvedValue([])
    vi.mocked(forgetKeychainRefusals).mockClear()
    try {
      await getQuota({ disabled: ['codex'] })
      await getQuota({ force: false, disabled: ['gemini'] })
      expect(forgetKeychainRefusals).not.toHaveBeenCalled()
      expect(fetchAll.mock.calls.map(call => call[0])).toEqual([false, false])
      await getQuota({ force: true })
      expect(forgetKeychainRefusals).toHaveBeenCalledTimes(1)
      expect(fetchAll.mock.calls.at(-1)![0]).toBe(true)
    } finally {
      fetchAll.mockRestore()
    }
  })

  it('does not hand a poll for one provider set the in-flight rows of another', async () => {
    const fetchers = noopFetchers()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    fetchers.claude.mockImplementation(async () => { await gate; return { quota: quota('claude') } })
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const withoutCodex = service.getQuota({ disabled: ['codex'] })
    const withCodex = service.getQuota({ disabled: [] }) // switched back on mid-flight
    release()
    expect((await withoutCodex).map(row => row.provider)).not.toContain('codex')
    expect((await withCodex).map(row => row.provider)).toContain('codex')
    expect((await service.getQuota({ disabled: [] })).map(row => row.provider)).toContain('codex')
  })

  it('force re-fetches within the cache window by invalidating first', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    await service.getQuota()
    await service.getQuota() // fresh cache, no re-fetch
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    await service.getQuota({ force: true }) // force clears the still-fresh cache
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
  })

  it('reads the Claude login of the first configured config dir', async () => {
    const dir = path.join(os.tmpdir(), 'codeburn-no-such-claude-dir')
    const saved = { dirs: process.env.CLAUDE_CONFIG_DIRS, platform: process.platform }
    process.env.CLAUDE_CONFIG_DIRS = dir
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    vi.mocked(readKeychainPassword).mockResolvedValue({ status: 'notFound' })
    try {
      const { claude: _real, ...fetchers } = noopFetchers()
      const service = new QuotaService({
        ...fetchers, grokbotInstalled: () => false, now: () => 1000,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
      })
      const results = await service.getQuota({ force: true, allowKeychain: true })
      expect(results.find(row => row.provider === 'claude')?.connection).toBe('disconnected')
      expect(vi.mocked(readKeychainPassword).mock.calls.map(call => call[0])).toEqual([claudeKeychainService(dir)])
    } finally {
      if (saved.dirs === undefined) delete process.env.CLAUDE_CONFIG_DIRS
      else process.env.CLAUDE_CONFIG_DIRS = saved.dirs
      Object.defineProperty(process, 'platform', { value: saved.platform, configurable: true })
    }
  })

  it('single-flights simultaneous callers', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const fetchers = noopFetchers()
    fetchers.claude.mockImplementation(async () => { await pending; return { quota: quota('claude') } })
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const first = service.getQuota({ force: true })
    const second = service.getQuota({ force: true })
    release()
    expect(await first).toEqual(await second)
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
  })

  describe('Grok Bot with a wrapped Cursor session', () => {
    const wrap = (jwt: string, password: string) => {
      const cipher = createCipheriv('aes-128-cbc', pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'), Buffer.alloc(16, 0x20))
      return `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10'), cipher.update(jwt, 'utf8'), cipher.final()]).toString('base64')}`
    }
    const usage = (percent: number) => async () => new Response(JSON.stringify({ usagePercent: percent, hasNonZeroIncludedLimit: true }), { status: 200 })
    const sentBearer = () => (grokbotFakes.fetch.mock.calls.at(-1) as [string, { headers: Record<string, string> }])[1].headers.Authorization
    function service(clock: { now: number }) {
      const { grokbot: _grokbot, ...others } = noopFetchers()
      return new QuotaService({
        ...others, grokbotInstalled: () => true, now: () => clock.now,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
      })
    }
    const grokbotRow = (rows: QuotaProvider[]) => rows.find(row => row.provider === 'grokbot')

    it('hands the forced refresh\'s Keychain permission to the Grok Bot reader, and a poll none', async () => {
      const clock = { now: 1000 }
      const svc = service(clock)
      grokbotFakes.stored = wrap('forward.header.signature', 'pw-forward')
      grokbotFakes.readKeychain.mockReset().mockResolvedValue({ status: 'found', value: 'pw-forward\n' })
      grokbotFakes.fetch.mockReset().mockImplementation(usage(25))
      expect(grokbotRow(await svc.getQuota({}))?.connection).toBe('keychainUnchecked')
      expect(grokbotFakes.readKeychain).not.toHaveBeenCalled()
      expect(grokbotRow(await svc.getQuota({ force: true, allowKeychain: true }))?.connection).toBe('connected')
      expect(grokbotFakes.readKeychain).toHaveBeenCalledTimes(1)
    })

    it('shows the renewed session\'s reading on the next poll without reading the Keychain', async () => {
      const clock = { now: 1000 }
      const svc = service(clock)
      grokbotFakes.stored = wrap('first.header.signature', 'pw-renewal')
      grokbotFakes.readKeychain.mockReset().mockResolvedValue({ status: 'found', value: 'pw-renewal\n' })
      grokbotFakes.fetch.mockReset().mockImplementation(usage(40))
      expect(grokbotRow(await svc.getQuota({ force: true, allowKeychain: true }))?.primary?.percent).toBeCloseTo(0.4)
      expect(sentBearer()).toBe('Bearer first.header.signature')

      grokbotFakes.stored = wrap('renewed.header.signature', 'pw-renewal')
      grokbotFakes.readKeychain.mockClear()
      grokbotFakes.fetch.mockImplementation(usage(70))
      clock.now += 10 * 60_000
      const row = grokbotRow(await svc.getQuota({}))
      expect(row?.connection).toBe('connected')
      expect(row?.primary?.percent).toBeCloseTo(0.7)
      expect(sentBearer()).toBe('Bearer renewed.header.signature')
      expect(grokbotFakes.readKeychain).not.toHaveBeenCalled()
    })
  })
})
