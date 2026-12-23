import os from 'node:os'
import path from 'node:path'

import { fetchAntigravityQuota } from './antigravity'
import { claudeConfigDir, currentClaudeCredentialKey, fetchClaudeQuota } from './claude'
import { fetchCodexQuota } from './codex'
import { fetchCopilotQuota } from './copilot'
import { fetchGeminiQuota } from './gemini'
import { fetchGrokbotQuota, grokbotInstalled } from './grokbot'
import { fetchKimiQuota } from './kimi'
import { atomicWriteSecureFile, forgetKeychainRefusals, readSecureFile, sanitizeError } from './security'
import type { ProviderName, QuotaProvider } from './types'
import { fetchZcodeQuota } from './zcode'

export type { QuotaProvider, QuotaWindow } from './types'
export { sanitizeError } from './security'

type Blocked = Partial<Record<ProviderName, string>> & { claudeCredential?: string }
type FetchResult = { quota: QuotaProvider; retryAfterSeconds?: number; credentialKey?: string }
type FetcherOptions = { signal: AbortSignal; allowKeychain: boolean }
type QuotaDeps = {
  claude: (options: FetcherOptions) => Promise<FetchResult>
  codex: (options: FetcherOptions) => Promise<FetchResult>
  gemini: (options: FetcherOptions) => Promise<FetchResult>
  copilot: (options: FetcherOptions) => Promise<FetchResult>
  antigravity: (options: FetcherOptions) => Promise<FetchResult>
  kimi: (options: FetcherOptions) => Promise<FetchResult>
  zcode: (options: FetcherOptions) => Promise<FetchResult>
  grokbot: (options: FetcherOptions) => Promise<FetchResult>
  grokbotInstalled: () => boolean
  claudeCredentialKey: () => Promise<string | null>
  statePath: string
  readFile: typeof readSecureFile
  writeFile: typeof atomicWriteSecureFile
  now: () => number
  refreshMs: number
  antigravityWaitMs: number
}

const PROVIDERS: ProviderName[] = ['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot']

const defaultDeps: QuotaDeps = {
  claude: options => fetchClaudeQuota({ ...options, configDir: claudeConfigDir() }),
  codex: fetchCodexQuota,
  gemini: fetchGeminiQuota,
  copilot: fetchCopilotQuota,
  // Antigravity is read from localhost or through `codeburn quota`, neither of which
  // opens the keychain, so it ignores the abort/keychain options entirely.
  antigravity: async () => ({ quota: await fetchAntigravityQuota() }),
  kimi: fetchKimiQuota,
  zcode: fetchZcodeQuota,
  grokbot: fetchGrokbotQuota,
  grokbotInstalled,
  claudeCredentialKey: () => currentClaudeCredentialKey(claudeConfigDir()),
  statePath: path.join(os.homedir(), '.codeburn', 'quota-backoff.json'),
  readFile: readSecureFile,
  writeFile: atomicWriteSecureFile,
  now: Date.now,
  // Politeness floor: quota stays gentle regardless of the app refresh cadence.
  // A user-initiated force refresh still bypasses this (invalidate()).
  refreshMs: 5 * 60_000,
  // `codeburn quota` answers in about a second, but can take 13 when agy hangs, or wait for a free slot.
  antigravityWaitMs: 3_000,
}

function unavailable(provider: ProviderName, connection: QuotaProvider['connection']): QuotaProvider {
  return { provider, connection, primary: null, details: [], planLabel: null, footerLines: [] }
}

/**
 * The Codex live gauge needs read-write access to the Codex CLI's own
 * `~/.codex/auth.json`, because refreshing the OAuth grant rotates the token
 * and writes it back. A store-distributed snap should not hold write access to
 * another vendor's credential file, so the snap's personal-files declaration
 * requests neither that file nor a Codex root, and the gauge is disabled here
 * to match. Codex usage and cost analytics are unaffected: those come from the
 * session rollouts under `~/.codex/sessions`, which the snap does read.
 */
function codexQuotaSupported(): boolean {
  return !process.env['SNAP']
}

export class QuotaService {
  private readonly deps: QuotaDeps
  private cache: { at: number; value: QuotaProvider[]; disabledKey: string } | null = null
  private flight: Promise<QuotaProvider[]> | null = null
  /** Whether `flight` was allowed to read the keychain, so a later call can tell
   *  whether that run can answer it. */
  private flightAllowKeychain = false
  /** The disabled-provider set `flight` was started for; a different set never joins it. */
  private flightDisabledKey = ''
  private generations: Record<ProviderName, number> = Object.fromEntries(PROVIDERS.map(p => [p, 0])) as Record<ProviderName, number>
  private controllers: Partial<Record<ProviderName, AbortController>> = {}

  constructor(deps: Partial<QuotaDeps> = {}) { this.deps = { ...defaultDeps, ...deps } }

  invalidate(provider?: ProviderName): void {
    const providers: ProviderName[] = provider ? [provider] : PROVIDERS
    for (const p of providers) {
      this.generations[p] += 1
      this.controllers[p]?.abort()
      this.controllers[p] = undefined
    }
    this.cache = null
  }

  async getQuota(options: { force?: boolean; allowKeychain?: boolean; disabled?: string[] } = {}): Promise<QuotaProvider[]> {
    const allowKeychain = Boolean(options.allowKeychain)
    // IPC names are untrusted strings; only known providers may be skipped.
    const disabled = new Set((options.disabled ?? []).filter((p): p is ProviderName => PROVIDERS.includes(p as ProviderName)))
    // A provider switched back on is not in a cache built without it, and the
    // switch is no keychain consent, so a changed set re-reads unforced.
    const disabledKey = [...disabled].sort().join(',')
    if (!options.force && this.cache && this.cache.disabledKey === disabledKey && this.deps.now() - this.cache.at < this.deps.refreshMs) return this.cache.value
    // Join an in-flight run only when it can already answer this call. A
    // keychain-allowed call may not join a keychain-less poll, and must not
    // invalidate its way past one either: invalidate() aborts that poll, every
    // provider in it then fails its generation check and resolves
    // `disconnected`, so the click would repaint every card as logged out
    // without the keychain it asked for ever being read. A second forced click
    // on top of a forced run does join it — same answer, and no second macOS
    // keychain prompt.
    if (this.flight && this.flightDisabledKey === disabledKey && (!allowKeychain || this.flightAllowKeychain)) return this.flight
    if (options.force) this.invalidate()
    // A keychain-allowed run is the user acting again, so an earlier refusal may ask once more.
    if (allowKeychain) forgetKeychainRefusals()
    let flight: Promise<QuotaProvider[]>
    flight = this.fetchAll(allowKeychain, disabled)
      // Superseded: this run was aborted by the one that replaced it, so its
      // rows are abort artefacts rather than an answer. Hand the caller the
      // replacement instead of a card that falsely reads "not connected".
      .then(value => (this.flight !== flight && this.flight && this.flightDisabledKey === disabledKey) ? this.flight : value)
      .finally(() => { if (this.flight === flight) this.flight = null })
    this.flight = flight
    this.flightAllowKeychain = allowKeychain
    this.flightDisabledKey = disabledKey
    return flight
  }

  private async readBlocked(): Promise<Blocked> {
    try {
      const raw = await this.deps.readFile(this.deps.statePath, 16 * 1024)
      return raw ? JSON.parse(raw) as Blocked : {}
    } catch (error) {
      console.warn(`Quota backoff state unavailable: ${sanitizeError(error)}`)
      return {}
    }
  }

  private async writeBlocked(blocked: Blocked): Promise<void> {
    try { await this.deps.writeFile(this.deps.statePath, `${JSON.stringify(blocked, null, 2)}\n`) }
    catch (error) { console.warn(`Quota backoff state not saved: ${sanitizeError(error)}`) }
  }

  private async fetchAll(allowKeychain: boolean, disabled: Set<ProviderName>): Promise<QuotaProvider[]> {
    const startingGenerations = { ...this.generations }
    const prior = this.cache?.value ?? []
    const blocked = await this.readBlocked()
    // A keychain-allowed run is the user retrying, and a block taken under a
    // since-replaced login is about a request that can no longer be reproduced.
    if (blocked.claude) {
      const current = allowKeychain ? null : await this.deps.claudeCredentialKey()
      if (allowKeychain || (current !== null && current !== blocked.claudeCredential)) {
        delete blocked.claude
        delete blocked.claudeCredential
        await this.writeBlocked(blocked)
      }
    }
    const run = async (provider: ProviderName): Promise<QuotaProvider> => {
      const retainOnFailure = (next: QuotaProvider): QuotaProvider => {
        const previous = prior.find(item => item.provider === provider)
        // A keychain-less poll reporting `keychainUnchecked` is saying "I did not
        // look", which is never news: it must not overwrite what a forced check
        // established — neither a live connection nor the keychain-denied
        // guidance, which would otherwise be replaced by "Check now" one poll
        // after the user denied it, nor an expired login's reconnect prompt.
        if (!allowKeychain && next.connection === 'keychainUnchecked'
          && (previous?.connection === 'connected' || previous?.connection === 'accessDenied'
            || previous?.connection === 'terminalFailure')) return previous
        if (previous?.connection !== 'connected') return next
        // Keychain-only credentials are invisible to a background (keychain-less)
        // poll; keep showing the live connection rather than flapping to
        // disconnected. A forced refresh re-reads the keychain and reveals truth.
        // `connectable` is the tool itself saying it is signed out, which is an answer.
        if (!allowKeychain && !next.connectable && (next.connection === 'disconnected' || next.connection === 'accessDenied')) return previous
        if (next.connection === 'transientFailure') return { ...previous, connection: 'transientFailure', rateLimited: next.rateLimited }
        return next
      }
      const until = blocked[provider] ? Date.parse(blocked[provider]!) : NaN
      if (Number.isFinite(until) && until > this.deps.now()) return retainOnFailure({ ...unavailable(provider, 'transientFailure'), rateLimited: true })
      const generation = this.generations[provider]
      const controller = new AbortController()
      this.controllers[provider] = controller
      const result = await this.deps[provider]({ signal: controller.signal, allowKeychain })
      if (generation !== this.generations[provider] || controller.signal.aborted) return unavailable(provider, 'disconnected')
      if (result.retryAfterSeconds !== undefined) {
        blocked[provider] = new Date(this.deps.now() + result.retryAfterSeconds * 1000).toISOString()
        if (provider === 'claude') blocked.claudeCredential = result.credentialKey
        await this.writeBlocked(blocked)
        if (this.controllers[provider] === controller) this.controllers[provider] = undefined
        return retainOnFailure({ ...result.quota, rateLimited: true })
      } else if (blocked[provider]) {
        delete blocked[provider]
        await this.writeBlocked(blocked)
      }
      if (this.controllers[provider] === controller) this.controllers[provider] = undefined
      return retainOnFailure(result.quota)
    }
    // The other cards do not wait for a slow agy. Its row is the last one, or unknown, until the answer
    // is put in the cache for the next poll.
    const late: Promise<QuotaProvider>[] = []
    const runAntigravity = async (): Promise<QuotaProvider> => {
      const answer = run('antigravity')
      let timer: NodeJS.Timeout | undefined
      const waited = new Promise<null>(resolve => { timer = setTimeout(resolve, this.deps.antigravityWaitMs, null) })
      const row = await Promise.race([answer, waited]).finally(() => clearTimeout(timer))
      if (row) return row
      late.push(answer)
      const previous = prior.find(item => item.provider === 'antigravity' && item.connection === 'connected')
      return { ...(previous ?? unavailable('antigravity', 'transientFailure')), connection: 'transientFailure' }
    }
    // Grok Bot is an optional desktop app rather than a signed-in account: with
    // the app absent there is no row to show, only someone else's Cursor
    // allowance under a Grok Bot label.
    const pollable = PROVIDERS.filter(provider => provider !== 'grokbot' || this.deps.grokbotInstalled())
    const value = await Promise.all(pollable.filter(provider => !disabled.has(provider)).map(provider =>
      provider === 'codex' && !codexQuotaSupported()
        ? Promise.resolve(unavailable('codex', 'disconnected'))
        : provider === 'antigravity' ? runAntigravity()
        : run(provider),
    ))
    if (PROVIDERS.every(p => startingGenerations[p] === this.generations[p])) {
      this.cache = { at: this.deps.now(), value, disabledKey: [...disabled].sort().join(',') }
    }
    for (const answer of late) {
      void answer.then(row => {
        if (this.cache?.value === value) this.cache = { ...this.cache, value: value.map(item => item.provider === row.provider ? row : item) }
      }, () => {})
    }
    return value
  }
}

export const quotaService = new QuotaService()
// Keychain reads can raise a one-time macOS permission dialog, so only attempt
// them on a user-initiated forced refresh (the Connect / Refresh affordance).
// Background polls skip the keychain and lean on retainOnFailure to hold a
// live connection steady between forced refreshes.
export const getQuota = (options: { force?: boolean; disabled?: string[] } = {}): Promise<QuotaProvider[]> =>
  quotaService.getQuota({ force: options.force, allowKeychain: Boolean(options.force), disabled: options.disabled })
