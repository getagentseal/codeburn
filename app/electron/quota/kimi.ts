// Live Kimi Code quota via the CLI's own usage endpoint (ported from the
// menubar's KimiSubscriptionService.swift):
//
// - GET https://api.kimi.com/coding/v1/usages
//     Headers mirror observed Kimi Code client responses (X-Msh-Platform /
//     X-Msh-Device-Id). Numeric fields have shipped as both JSON numbers and
//     strings, and the reset stamp under several spellings, so decode leniently.
//
// Credential: the Kimi CLI's own file in ~/.kimi-code/credentials/ (kimi-code.json
// or the per-install kimi-code-env-<id>.json, newest first), read-only. Access tokens live ~15 minutes and ONLY the Kimi CLI refreshes
// them — we never refresh and never write, so an expired or rejected token is a
// terminal state whose footer tells the user to run the Kimi CLI once.
import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { accountMarker, tokenEmail, tokenSubject } from './account'
import { fraction, quotaRequestSignal, readSecureFile, sanitizeError } from './security'
import { WEEK, type QuotaProvider, type QuotaWindow } from './types'

const USAGE_ENDPOINT = 'https://api.kimi.com/coding/v1/usages'
const EXPIRED_FOOTER = ['Login expired. Run the Kimi CLI once, then refresh.']

const kimiHome = process.env['KIMI_CODE_HOME'] ?? path.join(os.homedir(), '.kimi-code')

export type KimiDeps = {
  fetch: typeof fetch
  credentialsDir: string
  listCredentials: (dir: string) => Promise<string[]>
  deviceIdPath: string
  readFile: typeof readSecureFile
  now: () => number
}

// A single path component by construction: no separator can match.
const CREDENTIAL_NAME = /^kimi-code(-env-[\w.-]+)?\.json$/

async function newestFirst(dir: string): Promise<string[]> {
  try {
    const names = (await readdir(dir)).filter(name => CREDENTIAL_NAME.test(name))
    const stamped = await Promise.all(names.map(async name => ({ name, mtime: await stat(path.join(dir, name)).then(s => s.mtimeMs, () => 0) })))
    return stamped.sort((a, b) => b.mtime - a.mtime).map(entry => entry.name)
  } catch {
    return []
  }
}

const defaults: KimiDeps = {
  fetch: globalThis.fetch,
  credentialsDir: path.join(kimiHome, 'credentials'),
  listCredentials: newestFirst,
  deviceIdPath: path.join(kimiHome, 'device_id'),
  readFile: readSecureFile,
  now: Date.now,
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

/** `null` = no usable credential; `'expired'` = present but past its life. */
async function freshToken(deps: KimiDeps): Promise<string | null | 'expired'> {
  const listed = (await deps.listCredentials(deps.credentialsDir)).filter(name => CREDENTIAL_NAME.test(name))
  let expired = false
  for (const name of listed.length ? listed : ['kimi-code.json']) {
    const raw = await deps.readFile(path.join(deps.credentialsDir, name), 64 * 1024)
    if (!raw) continue
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(raw) as Record<string, unknown> } catch { continue }
    const token = parsed.access_token
    if (typeof token !== 'string' || !token) continue
    const expiresAt = num(parsed.expires_at)
    // 60s skew, matching the menubar: a token about to die is already useless.
    if (expiresAt !== null && expiresAt > deps.now() / 1000 + 60) return token
    expired = true
  }
  return expired ? 'expired' : null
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

function windowOf(label: string, detail: unknown, windowSeconds?: number): QuotaWindow | null {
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
    ...(windowSeconds ? { windowSeconds } : {}),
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

const UNIT_SECONDS: Record<string, number> = { minute: 60, hour: 3600, day: 86_400, week: WEEK }

/** Undefined for months, which have no one length. */
function lengthOf(duration: unknown, timeUnit: unknown): number | undefined {
  const unit = typeof timeUnit === 'string' ? timeUnit.toLowerCase().replace(/^time_unit_/, '').replace(/s$/, '') : ''
  const seconds = (num(duration) ?? 0) * (UNIT_SECONDS[unit] ?? 0)
  return seconds > 0 ? seconds : undefined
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
  const primary = windowOf('Weekly', data.usage, WEEK)
  const rest = (Array.isArray(data.limits) ? data.limits : [])
    .map((limit: any) => windowOf(windowLabel(limit?.window?.duration, limit?.window?.timeUnit), limit?.detail, lengthOf(limit?.window?.duration, limit?.window?.timeUnit)))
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

export type KimiResult = { quota: QuotaProvider; retryAfterSeconds?: number; account?: string; accountName?: string }

export async function fetchKimiQuota(options: Partial<KimiDeps> & { signal?: AbortSignal } = {}): Promise<KimiResult> {
  const deps = { ...defaults, ...options }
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
    return { quota: quota ?? empty('transientFailure'), account: accountMarker(tokenSubject(token)), accountName: tokenEmail(token) }
  } catch (error) {
    console.warn(`Kimi quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}
