import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { fraction, quotaRequestSignal, readKeychainPassword, readSecureFile, sanitizeError } from './security'
import type { KeychainOutcome } from './security'
import { FIVE_HOURS, WEEK, type QuotaProvider, type QuotaWindow } from './types'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'
const KEYCHAIN_SERVICE = 'Claude Code-credentials'
const EXPIRED_FOOTER = ['Claude Code login expired. Run Claude Code once, then refresh.']
const REFUSED_FOOTER = {
  denied: ['Keychain access to the Claude Code login was denied.'],
  unanswered: ['The Keychain prompt for the Claude Code login was not answered.'],
}

type ClaudeCredential = { accessToken: string; expiresAt?: number; rateLimitTier?: string; subscriptionType?: string }
/** Where the credential in hand came from, so a rejected token is re-read from that same place. */
type CredentialSource = 'file' | 'keychain' | 'held'
export type ClaudeDeps = {
  fetch: typeof fetch
  credentialPath: string
  readFile: typeof readSecureFile
  now: () => number
  keychain: () => Promise<KeychainOutcome>
}

const defaults: Omit<ClaudeDeps, 'credentialPath' | 'keychain'> = {
  fetch: globalThis.fetch,
  readFile: readSecureFile,
  now: Date.now,
}

/** The first config dir in the CLI's order (src/providers/claude.ts): CLAUDE_CONFIG_DIRS,
 *  CLAUDE_CONFIG_DIR, the menubar's `claudeConfigDirs` in config.json, ~/.claude. Read here
 *  because bridge-handlers, which has a config reader, imports the quota module. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const expand = (dir: string) => path.resolve(dir === '~' ? home : dir.startsWith('~/') || dir.startsWith('~\\') ? path.join(home, dir.slice(2)) : dir)
  const multi = (env.CLAUDE_CONFIG_DIRS ?? '').split(path.delimiter).map(dir => dir.trim()).find(dir => dir.length > 0)
  if (multi) return expand(multi)
  if (env.CLAUDE_CONFIG_DIR) return expand(env.CLAUDE_CONFIG_DIR)
  let dirs: unknown
  try { dirs = (JSON.parse(readFileSync(path.join(home, '.config', 'codeburn', 'config.json'), 'utf8')) as { claudeConfigDirs?: unknown }).claudeConfigDirs } catch { /* no config: ~/.claude */ }
  const first = Array.isArray(dirs) ? dirs.find((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0) : undefined
  return first ? expand(first.trim()) : path.join(home, '.claude')
}

/** Claude Code keeps the login of any config dir but ~/.claude under its own Keychain
 *  item, suffixed with the first 8 hex chars of the SHA-256 of the dir's NFC path. */
export function claudeKeychainService(configDir: string): string {
  if (path.resolve(configDir) === path.resolve(os.homedir(), '.claude')) return KEYCHAIN_SERVICE
  return `${KEYCHAIN_SERVICE}-${createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)}`
}

function empty(connection: QuotaProvider['connection'], footerLines: string[] = []): QuotaProvider {
  return { provider: 'claude', connection, primary: null, details: [], planLabel: null, footerLines }
}

function parseCredential(raw: string): ClaudeCredential | null {
  const clean = raw.replace(/\r/g, '').replace(/\n[ \t]*/g, '')
  const oauth = (JSON.parse(clean) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth
  if (!oauth || typeof oauth.accessToken !== 'string' || oauth.accessToken.length === 0) return null
  return {
    accessToken: oauth.accessToken,
    expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : undefined,
    rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : undefined,
    subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : undefined,
  }
}

async function credentialFromFile(deps: ClaudeDeps): Promise<ClaudeCredential | null> {
  const raw = await deps.readFile(deps.credentialPath, 64 * 1024)
  return raw ? parseCredential(raw) : null
}

/**
 * Re-read whichever store the credential came from. On macOS the credential
 * usually lives in the Keychain and no file exists at all, so re-reading the
 * file could never see the token Claude Code has since renewed - and the
 * desktop app never writes that Keychain item itself. A denied Keychain on a
 * re-read needs no state of its own: the first read already decided whether
 * that store is reachable.
 */
async function credentialFrom(source: CredentialSource, deps: ClaudeDeps): Promise<ClaudeCredential | null> {
  if (source === 'file') return credentialFromFile(deps)
  const outcome = await deps.keychain()
  return outcome.status === 'found' ? parseCredential(outcome.value) : null
}

/**
 * What a credential the endpoint will not honour, and which its own store cannot
 * replace, should be reported as. An expired login is terminal: nothing but a
 * fresh `claude` run can clear it, and a transient failure would leave the quota
 * card holding the last connected numbers (`stabilizeQuota` in Plans.tsx) as
 * though they were current. A credential still within its life is a real blip
 * and keeps its backoff.
 */
function unrecoverable(credential: ClaudeCredential, deps: ClaudeDeps): QuotaProvider {
  const expired = isExpired(credential, deps.now())
  // An expired login is connectable here the way Kimi's and Gemini's are: the
  // Plans card turns that flag into the reconnect affordance that clears it.
  return expired ? { ...empty('terminalFailure', EXPIRED_FOOTER), connectable: true } : empty('transientFailure')
}

export async function readClaudeKeychain(service: string): Promise<KeychainOutcome> {
  // Claude Code has written the item under both `$USER` (2.1.x) and the older
  // hardcoded "agentseal" account; a user-scoped miss must fall through to the
  // service-only lookup rather than reporting disconnected.
  const user = process.env.USER
  return readKeychainPassword(service, user ? [user, null] : [null])
}

function windowOf(label: string, value: unknown, windowSeconds = WEEK): QuotaWindow | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const percent = fraction(row.utilization)
  if (percent === null) return null
  const resetsAt = typeof row.resets_at === 'string' && !Number.isNaN(Date.parse(row.resets_at))
    ? new Date(row.resets_at).toISOString() : null
  return { label, percent, resetsAt, windowSeconds }
}

/** Shown when the login names no plan. */
export const UNNAMED_PLAN = 'Subscription'

export function planLabel(credential: Pick<ClaudeCredential, 'subscriptionType' | 'rateLimitTier'>): string {
  const subscriptionType = credential.subscriptionType?.toLowerCase() ?? ''
  const tier = credential.rateLimitTier?.toLowerCase() ?? ''
  const multiplier = tier.match(/max[_-]?(\d+)x/)?.[1]
  const hasMax = tier.includes('max')
  if (subscriptionType === 'team' || (subscriptionType === '' && tier.includes('team'))) {
    return hasMax ? 'Team Premium' : 'Team'
  }
  if (subscriptionType === 'enterprise' || (subscriptionType === '' && tier.includes('enterprise'))) {
    return hasMax ? 'Enterprise Premium' : 'Enterprise'
  }
  if (tier.includes('ultra')) return 'Ultra'
  if (multiplier === '20') return 'Ultra'
  if (multiplier) return `Max ${multiplier}x`
  if (subscriptionType === 'max' || hasMax) return 'Max'
  if (subscriptionType === 'pro' || tier.includes('pro')) {
    return 'Pro'
  }
  const readable = tier.replace(/^default_claude_/, '').replace(/_/g, ' ')
  return readable ? readable[0].toUpperCase() + readable.slice(1) : UNNAMED_PLAN
}

function extraUsageLine(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (row.is_enabled !== true) return null
  const used = row.used_credits
  const limit = row.monthly_limit
  const currency = row.currency
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null
  if (limit !== null && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0)) return null
  if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) return null
  try {
    const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() })
    const scale = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2)
    const spent = format.format(used / scale)
    return limit === null ? `Extra usage · ${spent} · no limit` : `Extra usage · ${spent} of ${format.format(limit / scale)}`
  } catch {
    return null
  }
}

export function decodeClaudeUsage(body: unknown, credential: ClaudeCredential): QuotaProvider {
  const data = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const five = windowOf('5-hour', data.five_hour, FIVE_HOURS)
  const weekly = windowOf('Weekly', data.seven_day)
  const opus = windowOf('Weekly · Opus', data.seven_day_opus)
  const sonnet = windowOf('Weekly · Sonnet', data.seven_day_sonnet)
  const scoped: QuotaWindow[] = []
  if (Array.isArray(data.limits)) {
    for (const item of data.limits) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, any>
      const display = row.scope?.model?.display_name
      const percent = fraction(row.percent)
      if (row.kind !== 'weekly_scoped' || typeof display !== 'string' || percent === null) continue
      const resetsAt = typeof row.resets_at === 'string' && !Number.isNaN(Date.parse(row.resets_at))
        ? new Date(row.resets_at).toISOString() : null
      scoped.push({ label: `Weekly · ${display}`, percent, resetsAt, windowSeconds: WEEK })
    }
  }
  return {
    provider: 'claude', connection: 'connected', primary: weekly,
    details: [five, weekly, opus, sonnet].filter((row): row is QuotaWindow => row !== null).concat(scoped),
    planLabel: planLabel(credential), footerLines: [extraUsageLine(data.extra_usage)].filter((line): line is string => line !== null),
  }
}

async function request(token: string, deps: ClaudeDeps, parent?: AbortSignal): Promise<Response> {
  return deps.fetch(ENDPOINT, {
    method: 'GET', signal: quotaRequestSignal(parent),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.0',
    },
  })
}

export type ClaudeResult = { quota: QuotaProvider; retryAfterSeconds?: number; credentialKey?: string; account?: string; accountName?: string; partial?: boolean }

/** Identifies a login without storing any part of its token, so a 429 block can
 *  be dropped once the user logs in again instead of being waited out. */
export function claudeCredentialKey(accessToken: string): string {
  return createHash('sha256').update(accessToken).digest('hex').slice(0, 16)
}

/** The key of the file login, read silently. Null for a Keychain-only login,
 *  which a background poll may not read; a forced refresh clears the block anyway. */
export async function currentClaudeCredentialKey(configDir: string): Promise<string | null> {
  try {
    const raw = await readSecureFile(path.join(configDir, '.credentials.json'), 64 * 1024)
    const credential = raw ? parseCredential(raw) : null
    return credential ? claudeCredentialKey(credential.accessToken) : null
  } catch {
    return null
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The account Claude Code's settings file names for this folder, in the organization it is used in:
 *  the login itself carries neither. The same marker as the CLI's identity id (src/claude-identity.ts),
 *  so a name given to an account there fits here too. */
async function claudeLogin(configDir: string, home = os.homedir()): Promise<{ account?: string; accountName?: string }> {
  const files = path.resolve(configDir) === path.resolve(home, '.claude')
    ? [path.join(home, '.claude.json'), path.join(configDir, '.claude.json')]
    : [path.join(configDir, '.claude.json')]
  for (const file of files) {
    try {
      const account = (JSON.parse(await readFile(file, 'utf8')) as { oauthAccount?: Record<string, unknown> }).oauthAccount
      const [org, user] = [account?.organizationUuid, account?.accountUuid].map(id => typeof id === 'string' && UUID.test(id.trim())
        ? createHash('sha256').update(id.trim().toLowerCase()).digest('hex').slice(0, 12) : undefined)
      if (!user) continue
      const [email, organization] = [account?.emailAddress, account?.organizationName].map(name => typeof name === 'string' ? name.trim() : '')
      // The organization of a personal plan is only the email again.
      const accountName = email && organization && !organization.startsWith(email) ? `${email} (${organization})` : email || organization || undefined
      return { account: org ? org.slice(0, 6) + user.slice(0, 6) : user, accountName }
    } catch { /* missing or unreadable: the next place */ }
  }
  return {}
}

export const claudeAccount = async (configDir: string, home?: string): Promise<string | undefined> => (await claudeLogin(configDir, home)).account

/** The Keychain login of the last refresh the user asked for, held for the app's own reads, which may not open
 *  the Keychain. It is only ever in memory. `account` is who was signed in before it was read. */
let held: { configDir: string; account: string | undefined; credential: ClaudeCredential; pausedUntil: number } | null = null
let forgotten = 0

export function forgetClaudeLogin(): void {
  held = null
  forgotten += 1
}

export function holdsClaudeLogin(): boolean { return held !== null }

const isExpired = (credential: ClaudeCredential, now: number): boolean => credential.expiresAt !== undefined && credential.expiresAt <= now

/** `background`: a read of the app itself, the only kind that uses a held login. What the pages show stays what
 *  their own reads found. `keepLogin`: hold the login a refresh finds in the Keychain. */
export async function fetchClaudeQuota(options: Partial<ClaudeDeps> & { signal?: AbortSignal; allowKeychain?: boolean; background?: boolean; keepLogin?: boolean; configDir?: string } = {}): Promise<ClaudeResult> {
  const configDir = options.configDir ?? path.join(os.homedir(), '.claude')
  const deps = { ...defaults, credentialPath: path.join(configDir, '.credentials.json'), keychain: () => readClaudeKeychain(claudeKeychainService(configDir)), ...options }
  const forgottenBefore = forgotten
  const drop = (credential: ClaudeCredential): void => { if (held?.credential === credential) held = null }
  try {
    if (held && isExpired(held.credential, deps.now())) held = null
    const { account, accountName } = await claudeLogin(configDir)
    // Not when Claude was turned off while the Keychain was asking.
    const keep = (credential: ClaudeCredential): void => { if (options.keepLogin && forgotten === forgottenBefore) held = { configDir, account, credential, pausedUntil: 0 } }
    let credential = await credentialFromFile(deps)
    let source: CredentialSource = 'file'
    // A file left from before Claude Code moved the login into the Keychain keeps an
    // expired token: the Keychain's login wins, and without one the file still answers.
    if ((!credential || isExpired(credential, deps.now())) && process.platform === 'darwin') {
      if (options.allowKeychain) {
        const outcome = await deps.keychain()
        held = null
        if (outcome.status === 'accessDenied') return { quota: empty('accessDenied', outcome.reason ? REFUSED_FOOTER[outcome.reason] : []) }
        const fromKeychain = outcome.status === 'found' ? parseCredential(outcome.value) : null
        if (fromKeychain) {
          credential = fromKeychain
          source = 'keychain'
          keep(credential)
        }
      } else {
        // No account can also be a settings file that is just being written.
        if (held && held.configDir === configDir && account && account !== held.account) held = null
        const usable = options.background && held && held.configDir === configDir && held.account === account && held.pausedUntil <= deps.now()
        // A Claude Code 2.x login lives only in the macOS keychain: no credentials
        // file at all, or an expired one it has since replaced. Since a background
        // poll never reads the keychain, that is not evidence of being logged out:
        // say we have not looked yet, and let the card offer the forced check.
        if (!usable) return { quota: empty('keychainUnchecked') }
        credential = held!.credential
        source = 'held'
      }
    }
    if (!credential) return { quota: empty('disconnected') }

    let response: Response
    // A keychain read can raise a macOS prompt, so a keychain credential is only
    // re-read after the endpoint has actually rejected it.
    if (source === 'file' && credential.expiresAt !== undefined && credential.expiresAt - deps.now() <= 5 * 60_000) {
      const reread = await credentialFromFile(deps)
      if (!reread || reread.accessToken === credential.accessToken) return { quota: unrecoverable(credential, deps) }
      credential = reread
    }
    const isRefused = (): boolean => response.status === 401 || response.status === 403
    response = await request(credential.accessToken, deps, options.signal)
    if (isRefused()) drop(credential)
    // Claude Code has most likely renewed the login since, and only the Keychain knows.
    if (source === 'held' && isRefused()) return { quota: empty('keychainUnchecked') }
    if (response.status === 401) {
      const reread = await credentialFrom(source, deps)
      if (!reread || reread.accessToken === credential.accessToken) return { quota: unrecoverable(credential, deps) }
      credential = reread
      if (source === 'keychain') keep(credential)
      response = await request(credential.accessToken, deps, options.signal)
      if (isRefused()) drop(credential)
    }
    if (response.status === 429) {
      let hint: unknown
      try { hint = (await response.json() as Record<string, unknown>).retry_after } catch { hint = undefined }
      const parsed = typeof hint === 'number' ? hint : typeof hint === 'string' ? Number(hint) : NaN
      const retryAfterSeconds = Math.max(Number.isFinite(parsed) ? parsed : 300, 60)
      if (held?.credential === credential) held.pausedUntil = deps.now() + retryAfterSeconds * 1000
      // A pause of its own: the saved one would also stop the pages, which had nothing to do with it.
      if (source === 'held') return { quota: empty('keychainUnchecked') }
      return { quota: empty('transientFailure'), retryAfterSeconds, credentialKey: claudeCredentialKey(credential.accessToken) }
    }
    if (!response.ok) return { quota: { ...empty(response.status >= 400 && response.status < 500 ? 'terminalFailure' : 'transientFailure'), ...(response.status === 401 || response.status === 403 ? { connectable: true } : {}) } }
    const quota = decodeClaudeUsage(await response.json(), credential)
    // Somebody else signed in meanwhile: good enough to show, but nobody can say whose it is. No account
    // can be a settings file that is just being written.
    const accountNow = await claudeAccount(configDir)
    if (accountNow !== account) {
      if (accountNow) drop(credential)
      return { quota, partial: true }
    }
    return { quota, account, accountName }
  } catch (error) {
    // Deliberately sanitize before the only diagnostic sink. Tokens are never returned.
    console.warn(`Claude quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}
