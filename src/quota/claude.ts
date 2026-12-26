import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import { wslHomes } from '../wsl.js'
import { fraction, quotaRequestSignal, readKeychainPassword, readSecureFile, sanitizeError } from './security.js'
import type { KeychainOutcome } from './security.js'
import { DamagedLogin, stepFooter, type QuotaProvider, type QuotaWindow } from './types.js'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'
const KEYCHAIN_SERVICE = 'Claude Code-credentials'
const KEYCHAIN_LOGIN = 'login in the macOS Keychain'
const EXPIRED_FOOTER = stepFooter(['Claude Code login expired. Run Claude Code once, then refresh.'])
const DAMAGED_FOOTER = (where: string) => stepFooter([`The Claude Code ${where} could not be read; it may be damaged. Sign in with Claude Code again, then click Retry.`])
const REFUSED_FOOTER = {
  denied: ['Keychain access to the Claude Code login was denied.'],
  unanswered: ['The Keychain prompt for the Claude Code login was not answered.'],
}

type ClaudeCredential = { accessToken: string; expiresAt?: number; rateLimitTier?: string; subscriptionType?: string }
/** Where the credential in hand came from, so a rejected token is re-read from that same place. */
type CredentialSource = 'file' | 'keychain'
export type ClaudeDeps = {
  fetch: typeof fetch
  credentialPath: string
  /** Credential files inside running WSL distros (#1061); empty off Windows. */
  wslCredentialPaths: () => string[]
  readFile: typeof readSecureFile
  keychain: () => Promise<KeychainOutcome>
  now: () => number
}

const defaults: Omit<ClaudeDeps, 'credentialPath' | 'keychain'> = {
  fetch: globalThis.fetch,
  wslCredentialPaths: () => wslHomes().map(home => `${home}\\.claude\\.credentials.json`),
  readFile: readSecureFile,
  now: Date.now,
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

function expiredLogin(): QuotaProvider {
  return { ...empty('terminalFailure', EXPIRED_FOOTER), loginExpired: true }
}

function isExpired(credential: ClaudeCredential, deps: ClaudeDeps): boolean {
  return credential.expiresAt !== undefined && credential.expiresAt <= deps.now()
}

function parseCredential(raw: string, where = 'login file'): ClaudeCredential | null {
  const clean = raw.replace(/\r/g, '').replace(/\n[ \t]*/g, '')
  let parsed: { claudeAiOauth?: Record<string, unknown> }
  try { parsed = JSON.parse(clean) } catch { throw new DamagedLogin(where) }
  const oauth = parsed.claudeAiOauth
  if (!oauth || typeof oauth.accessToken !== 'string' || oauth.accessToken.length === 0) return null
  return {
    accessToken: oauth.accessToken,
    expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : undefined,
    rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : undefined,
    subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : undefined,
  }
}

async function credentialAt(file: string, deps: ClaudeDeps): Promise<ClaudeCredential | null> {
  const raw = await deps.readFile(file, 64 * 1024)
  return raw ? parseCredential(raw) : null
}

// A 9P share whose distro is going down can stall a read; the quota poll must
// never wait on it. The abandoned read settles (or not) on its own.
const WSL_READ_TIMEOUT_MS = 2000

function wslCredentialAt(file: string, deps: ClaudeDeps): Promise<ClaudeCredential | null> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<null>(resolve => { timer = setTimeout(resolve, WSL_READ_TIMEOUT_MS, null) })
  return Promise.race([credentialAt(file, deps).catch(() => null), timeout]).finally(() => clearTimeout(timer))
}

/**
 * The Windows-home credential plus one per running WSL distro home. A user can
 * be logged in on both sides; the one expiring last is the one Claude Code
 * renewed most recently. A broken WSL file is skipped; a broken Windows file
 * still surfaces its error when nothing else is usable.
 */
async function credentialFromFiles(deps: ClaudeDeps): Promise<{ credential: ClaudeCredential; path: string } | null> {
  let nativeError: unknown
  const native = credentialAt(deps.credentialPath, deps).catch(error => { nativeError = error; return null })
  const paths = [deps.credentialPath, ...deps.wslCredentialPaths()]
  const found = await Promise.all([native, ...paths.slice(1).map(file => wslCredentialAt(file, deps))])
  let best: { credential: ClaudeCredential; path: string } | null = null
  for (const [i, credential] of found.entries()) {
    if (credential && (!best || (credential.expiresAt ?? -Infinity) > (best.credential.expiresAt ?? -Infinity))) {
      best = { credential, path: paths[i]! }
    }
  }
  if (!best && nativeError !== undefined) throw nativeError
  return best
}

/**
 * Re-read whichever store the credential came from. On macOS the credential
 * usually lives in the Keychain and no file exists at all, so re-reading the
 * file after a 401 could never see the token Claude Code has since renewed.
 * A denied Keychain on a re-read needs no state of its own: the first read
 * already decided whether that store is reachable.
 */
async function credentialFrom(source: CredentialSource, file: string, deps: ClaudeDeps): Promise<ClaudeCredential | null> {
  if (source === 'file') return file === deps.credentialPath ? credentialAt(file, deps) : wslCredentialAt(file, deps)
  const outcome = await deps.keychain()
  return outcome.status === 'found' ? parseCredential(outcome.value, KEYCHAIN_LOGIN) : null
}

export async function readClaudeKeychain(service: string): Promise<KeychainOutcome> {
  // Claude Code has written the item under both `$USER` (2.1.x) and the older
  // hardcoded "agentseal" account; a user-scoped miss must fall through to the
  // service-only lookup rather than reporting disconnected.
  const user = process.env.USER
  return readKeychainPassword(service, user ? [user, null] : [null])
}

function windowOf(label: string, value: unknown): QuotaWindow | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const percent = fraction(row.utilization)
  if (percent === null) return null
  const resetsAt = typeof row.resets_at === 'string' && !Number.isNaN(Date.parse(row.resets_at))
    ? new Date(row.resets_at).toISOString() : null
  return { label, percent, resetsAt }
}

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
  return readable ? readable[0].toUpperCase() + readable.slice(1) : 'Subscription'
}

export async function readClaudePlan(configDir: string): Promise<string | undefined> {
  try {
    const raw = await readSecureFile(path.join(configDir, '.credentials.json'))
    const credential = raw ? parseCredential(raw) : null
    return credential ? planLabel(credential) : undefined
  } catch {
    return undefined
  }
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
  const five = windowOf('5-hour', data.five_hour)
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
      scoped.push({ label: `Weekly · ${display}`, percent, resetsAt })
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

export type ClaudeResult = { quota: QuotaProvider; retryAfterSeconds?: number }

export async function fetchClaudeQuota(options: Partial<ClaudeDeps> & { signal?: AbortSignal; allowKeychain?: boolean; configDir?: string } = {}): Promise<ClaudeResult> {
  const configDir = options.configDir ?? path.join(os.homedir(), '.claude')
  const deps = { ...defaults, credentialPath: path.join(configDir, '.credentials.json'), keychain: () => readClaudeKeychain(claudeKeychainService(configDir)), ...options }
  try {
    const fromFile = await credentialFromFiles(deps)
    let credential = fromFile?.credential ?? null
    let source: CredentialSource = 'file'
    // A file left from before Claude Code moved the login into the Keychain keeps an
    // expired token: the Keychain's login wins, and without one the file still answers.
    const fileExpired = credential?.expiresAt !== undefined && credential.expiresAt <= deps.now()
    if ((!credential || fileExpired) && options.allowKeychain && process.platform === 'darwin') {
      const outcome = await deps.keychain()
      if (outcome.status === 'accessDenied') return { quota: empty('accessDenied', outcome.reason ? REFUSED_FOOTER[outcome.reason] : []) }
      const fromKeychain = outcome.status === 'found' ? parseCredential(outcome.value, KEYCHAIN_LOGIN) : null
      if (fromKeychain) {
        credential = fromKeychain
        source = 'keychain'
      }
    }
    if (!credential) return { quota: empty('disconnected') }

    let response = await request(credential.accessToken, deps, options.signal)
    if (response.status === 401) {
      const reread = await credentialFrom(source, fromFile?.path ?? deps.credentialPath, deps)
      if (!reread || reread.accessToken === credential.accessToken) {
        // Nothing but a fresh login can clear a 401 on a credential whose life is
        // already over, so it is reported as terminal rather than as the blip its
        // consumers are meant to retry and to keep their last numbers through. A
        // token that has not expired is a real blip and keeps that backoff.
        return { quota: isExpired(credential, deps) ? expiredLogin() : { ...empty('transientFailure'), unauthorized: true } }
      }
      credential = reread
      response = await request(credential.accessToken, deps, options.signal)
    }
    // A 429 or other refusal of an expired token says nothing about the account;
    // the fix is a fresh login, not waiting.
    if (!response.ok && isExpired(credential, deps)) return { quota: expiredLogin() }
    if (response.status === 429) {
      let hint: unknown
      try { hint = (await response.json() as Record<string, unknown>).retry_after } catch { hint = undefined }
      const parsed = typeof hint === 'number' ? hint : typeof hint === 'string' ? Number(hint) : NaN
      return { quota: { ...empty('transientFailure'), rateLimited: true }, retryAfterSeconds: Math.max(Number.isFinite(parsed) ? parsed : 300, 60) }
    }
    if (!response.ok) return { quota: empty(response.status >= 400 && response.status < 500 ? 'terminalFailure' : 'transientFailure') }
    return { quota: decodeClaudeUsage(await response.json(), credential) }
  } catch (error) {
    // Deliberately sanitize before the only diagnostic sink. Tokens are never returned.
    console.warn(`Claude quota unavailable: ${sanitizeError(error)}`)
    if (error instanceof DamagedLogin) return { quota: empty('transientFailure', DAMAGED_FOOTER(error.message)) }
    return { quota: error instanceof SyntaxError ? { ...empty('transientFailure'), reason: 'unreadableAnswer' as const } : empty('transientFailure') }
  }
}
