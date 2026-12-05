// Live Kimi Code quota via the CLI's own usage endpoint (ported from the
// menubar's KimiSubscriptionService.swift):
//
// - GET https://api.kimi.com/coding/v1/usages
//     Headers mirror observed Kimi Code client responses (X-Msh-Platform /
//     X-Msh-Device-Id). Numeric fields have shipped as both JSON numbers and
//     strings, and the reset stamp under several spellings, so decode leniently.
//
// Credential: the Kimi CLI's OAuth file under ~/.kimi-code/credentials/
// (resolved from ~/.kimi-code/config.toml, legacy kimi-code.json, or
// kimi-code-env-*.json), read-only. Access tokens live ~15 minutes and ONLY
// the Kimi CLI refreshes them — we never refresh and never write, so an
// expired or rejected token is a terminal state whose footer tells the user
// to run the Kimi CLI once.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { fraction, quotaRequestSignal, readSecureFile, sanitizeError } from './security'
import type { QuotaProvider, QuotaWindow } from './types'

const USAGE_ENDPOINT = 'https://api.kimi.com/coding/v1/usages'
const EXPIRED_FOOTER = ['Login expired. Run the Kimi CLI once, then refresh.']
const CREDENTIAL_MAX_BYTES = 64 * 1024
const CONFIG_MAX_BYTES = 64 * 1024
const SAFE_KEY_STEM_RE = /^[A-Za-z0-9._-]+$/
const ENV_CREDENTIAL_FILE_RE = /^kimi-code-env-[A-Za-z0-9._-]+\.json$/
const MANAGED_OAUTH_SECTION_RE = /^providers\s*\.\s*(?:"managed:kimi-code"|'managed:kimi-code')\s*\.\s*oauth$/

export type ReadConfigFileFn = (filePath: string) => Promise<string | null>
export type ListCredentialsDirFn = (dirPath: string) => Promise<string[]>

export type KimiDeps = {
  fetch: typeof fetch
  credentialPath?: string
  deviceIdPath: string
  readFile: typeof readSecureFile
  readConfigFile: ReadConfigFileFn
  listCredentialsDir: ListCredentialsDirFn
  now: () => number
}

function resolveKimiHome(): string {
  const envHome = process.env['KIMI_CODE_HOME']?.trim()
  return envHome || path.join(os.homedir(), '.kimi-code')
}

async function defaultReadConfigFile(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > CONFIG_MAX_BYTES) return null
    return await fs.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function defaultListCredentialsDir(dirPath: string): Promise<string[]> {
  try {
    return await fs.readdir(dirPath)
  } catch {
    return []
  }
}

function stripTomlComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (escaped) { escaped = false; continue }
    if (inDouble && ch === '\\') { escaped = true; continue }
    if (!inDouble && ch === "'") { inSingle = !inSingle; continue }
    if (!inSingle && ch === '"') { inDouble = !inDouble; continue }
    if (!inSingle && !inDouble && ch === '#') return line.slice(0, i)
  }
  return line
}

function parseTomlStringScalar(rawValue: string): string | null {
  const trimmed = rawValue.trim()
  if (trimmed.length < 2) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      return typeof parsed === 'string' ? parsed : null
    } catch {
      return null
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1)
  return null
}

/** Extracts `key` from `[providers."managed:kimi-code".oauth]`. */
export function parseManagedOAuthKey(tomlContent: string): string | null {
  let inTargetSection = false
  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inTargetSection = MANAGED_OAUTH_SECTION_RE.test(line.slice(1, -1).trim())
      continue
    }
    if (!inTargetSection) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex === -1) continue
    if (line.slice(0, eqIndex).trim() !== 'key') continue
    return parseTomlStringScalar(line.slice(eqIndex + 1))
  }
  return null
}

/** Converts an OAuth `key` (e.g. `"oauth/kimi-code-env-abc"`) into a safe
 *  single filename inside `credentials/`, rejecting path traversal. */
export function resolveCredentialFilenameFromKey(rawKey: string): string | null {
  if (!rawKey || rawKey.includes('\0') || rawKey.includes('\\')) return null
  const normalized = rawKey.startsWith('oauth/') ? rawKey.slice('oauth/'.length) : rawKey
  if (!normalized || normalized.includes('/') || normalized.includes('\\') || normalized.includes('..')) return null
  const stem = normalized.endsWith('.json') ? normalized.slice(0, -'.json'.length) : normalized
  if (!stem || stem === '.' || stem === '..' || !SAFE_KEY_STEM_RE.test(stem)) return null
  return `${stem}.json`
}

function createDeps(options: Partial<KimiDeps> = {}): KimiDeps {
  const kimiHome = resolveKimiHome()
  return {
    fetch: options.fetch ?? globalThis.fetch,
    credentialPath: options.credentialPath,
    deviceIdPath: options.deviceIdPath ?? path.join(kimiHome, 'device_id'),
    readFile: options.readFile ?? readSecureFile,
    readConfigFile: options.readConfigFile ?? defaultReadConfigFile,
    listCredentialsDir: options.listCredentialsDir ?? defaultListCredentialsDir,
    now: options.now ?? Date.now,
  }
}

function empty(connection: QuotaProvider['connection'], footerLines: string[] = []): QuotaProvider {
  return { provider: 'kimi', connection, primary: null, details: [], planLabel: null, footerLines }
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

type TokenInspectResult = { status: 'valid'; token: string } | { status: 'expired' } | { status: 'missing' }

async function inspectCredentialFile(filePath: string, deps: KimiDeps): Promise<TokenInspectResult> {
  const raw = await deps.readFile(filePath, CREDENTIAL_MAX_BYTES)
  if (!raw) return { status: 'missing' }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { status: 'missing' }
  }
  const token = parsed.access_token
  if (typeof token !== 'string' || !token) return { status: 'missing' }
  const expiresAt = num(parsed.expires_at)
  // 60s skew, matching the menubar: a token about to die is already useless.
  if (expiresAt === null || expiresAt <= deps.now() / 1000 + 60) return { status: 'expired' }
  return { status: 'valid', token }
}

/** `null` = no usable credential; `'expired'` = present but past its life. */
async function freshToken(deps: KimiDeps): Promise<string | null | 'expired'> {
  if (deps.credentialPath) {
    const res = await inspectCredentialFile(deps.credentialPath, deps)
    return res.status === 'valid' ? res.token : res.status === 'expired' ? 'expired' : null
  }

  const kimiHome = resolveKimiHome()
  const credentialsDir = path.join(kimiHome, 'credentials')

  // 1. OAuth key configured in <kimiHome>/config.toml.
  const configRaw = await deps.readConfigFile(path.join(kimiHome, 'config.toml'))
  if (configRaw) {
    const oauthKey = parseManagedOAuthKey(configRaw)
    const filename = oauthKey !== null ? resolveCredentialFilenameFromKey(oauthKey) : null
    if (filename) {
      const res = await inspectCredentialFile(path.join(credentialsDir, filename), deps)
      if (res.status === 'valid') return res.token
      if (res.status === 'expired') return 'expired'
    }
  }

  // 2. Legacy fixed filename.
  const legacyRes = await inspectCredentialFile(path.join(credentialsDir, 'kimi-code.json'), deps)
  if (legacyRes.status === 'valid') return legacyRes.token
  if (legacyRes.status === 'expired') return 'expired'

  // 3. Fallback discovery for dynamically named kimi-code-env-*.json files.
  const envFiles = (await deps.listCredentialsDir(credentialsDir))
    .filter(entry => ENV_CREDENTIAL_FILE_RE.test(entry))
    .sort()

  let sawExpired = false
  for (const file of envFiles) {
    const res = await inspectCredentialFile(path.join(credentialsDir, file), deps)
    if (res.status === 'valid') return res.token
    if (res.status === 'expired') sawExpired = true
  }

  return sawExpired ? 'expired' : null
}

async function deviceId(deps: KimiDeps): Promise<string | null> {
  try {
    const raw = await deps.readFile(deps.deviceIdPath, 4 * 1024)
    return raw?.trim() || null
  } catch {
    return null
  }
}

/** Reset stamps arrive as ISO-8601 or as epoch seconds (string or number). */
function resetsAt(value: unknown): string | null {
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null
  if (!raw) return null
  // Bare digits are epoch seconds; Date.parse would misread them as a year.
  if (/^\d+(\.\d+)?$/.test(raw)) return new Date(Number(raw) * 1000).toISOString()
  const iso = Date.parse(raw)
  return Number.isFinite(iso) ? new Date(iso).toISOString() : null
}

function windowOf(label: string, detail: unknown): QuotaWindow | null {
  if (!detail || typeof detail !== 'object') return null
  const row = detail as Record<string, unknown>
  const limit = num(row.limit)
  if (limit === null || limit <= 0) return null
  const remaining = num(row.remaining)
  // Rate-limit windows report only limit + remaining — derive used.
  const used = num(row.used) ?? Math.max(0, limit - (remaining ?? limit))
  return {
    label,
    // Over-limit usage clamps to 100% rather than overflowing the bar.
    percent: fraction(used / limit * 100)!,
    resetsAt: resetsAt(row.resetTime ?? row.resetAt ?? row.reset_time ?? row.reset_at),
  }
}

/** Window size → human label. The API sends enum-style units
 *  ("TIME_UNIT_MINUTE", duration 300) as well as plain ones ("hour"), so
 *  normalize first; exact sub-day durations roll up (300 minutes → 5-hour). */
function windowLabel(duration: unknown, timeUnit: unknown): string {
  let value = num(duration)
  if (value === null || typeof timeUnit !== 'string' || !timeUnit) return 'Rate Limit'
  let unit = timeUnit.toLowerCase().replace(/^time_unit_/, '').replace(/s$/, '')
  if (unit === 'minute' && value >= 60 && value % 60 === 0) { value /= 60; unit = 'hour' }
  const count = Math.trunc(value)
  switch (unit) {
    case 'minute': return count === 1 ? 'Minutely' : `${count}-min`
    case 'hour': return count === 1 ? 'Hourly' : `${count}-hour`
    case 'day': return count === 1 ? 'Daily' : count === 7 ? 'Weekly' : `${count}-day`
    case 'week': return count === 1 ? 'Weekly' : `${count}-week`
    case 'month': return count === 1 ? 'Monthly' : `${count}-month`
    default: return `${count} ${unit}`
  }
}

/** "LEVEL_INTERMEDIATE" → "Intermediate"; unknown/missing → null so the UI
 *  falls back to the plain "Kimi Code" title. */
function planLabel(level: unknown): string | null {
  if (typeof level !== 'string' || !level.trim()) return null
  return level.trim().replace(/^LEVEL_/i, '').replace(/_/g, ' ').toLowerCase()
    .replace(/(^|\s)\w/g, match => match.toUpperCase())
}

/** `null` when the payload carries no usable window at all. */
export function decodeKimiUsage(body: unknown): QuotaProvider | null {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  // The top-level usage envelope is the account's weekly quota (its reset lands
  // ~7 days out), so label it the way the menubar does.
  const primary = windowOf('Weekly', data.usage)
  const rest = (Array.isArray(data.limits) ? data.limits : [])
    .map((limit: any) => windowOf(windowLabel(limit?.window?.duration, limit?.window?.timeUnit), limit?.detail))
    .filter((window: QuotaWindow | null): window is QuotaWindow => window !== null)
  const details = primary ? [primary, ...rest] : rest
  if (details.length === 0) return null
  const parallel = num(data.parallel?.limit)
  return {
    provider: 'kimi', connection: 'connected',
    primary: primary ?? details[0]!,
    details,
    planLabel: planLabel(data.user?.membership?.level),
    footerLines: parallel !== null && parallel > 0 ? [`Parallel sessions: ${Math.trunc(parallel)}`] : [],
  }
}

export type KimiResult = { quota: QuotaProvider; retryAfterSeconds?: number }

export async function fetchKimiQuota(options: Partial<KimiDeps> & { signal?: AbortSignal } = {}): Promise<KimiResult> {
  const deps = createDeps(options)
  try {
    const token = await freshToken(deps)
    if (token === null) return { quota: empty('disconnected') }
    if (token === 'expired') return { quota: { ...empty('terminalFailure', EXPIRED_FOOTER), connectable: true } }

    const device = await deviceId(deps)
    const response = await deps.fetch(USAGE_ENDPOINT, {
      method: 'GET', signal: quotaRequestSignal(options.signal),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'CodeBurn',
        'X-Msh-Platform': 'kimi_code_cli',
        ...(device ? { 'X-Msh-Device-Id': device } : {}),
      },
    })
    // We never self-refresh, so a rejected token is terminal until the CLI runs.
    if (response.status === 401 || response.status === 403) return { quota: { ...empty('terminalFailure', EXPIRED_FOOTER), connectable: true } }
    if (response.status === 429) {
      const raw = response.headers.get('Retry-After')
      const seconds = raw === null ? NaN : Number(raw)
      return { quota: empty('transientFailure'), retryAfterSeconds: Math.max(Number.isFinite(seconds) ? Math.ceil(seconds) : 300, 60) }
    }
    if (!response.ok) return { quota: empty(response.status >= 400 && response.status < 500 ? 'terminalFailure' : 'transientFailure') }
    // Never log the body — it carries account data.
    const quota = decodeKimiUsage(await response.json())
    return { quota: quota ?? empty('transientFailure') }
  } catch (error) {
    console.warn(`Kimi quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}
