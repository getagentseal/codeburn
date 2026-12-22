import { chmod } from 'node:fs/promises'

import { atomicWriteSecureFile, readSecureFile, sanitizeError } from './security'
import type { QuotaProvider } from './types'

const VERSION = 1
const DAY_MS = 24 * 60 * 60_000
const KEEP_MS = 90 * DAY_MS
const MAX_BYTES = 32 * 1024 * 1024
/** A service stamps the same reset a little differently on every read. */
const SAME_RESET_MS = 2 * 60_000
/** Two reads further apart than this say nothing about the time between them. The app reads every 30
 *  minutes, so one read may be missed. */
const STILL_READING_MS = 75 * 60_000

/** The limit stood at `usedFraction` (0 to 1) on every read from `at` to `until`. Nothing is known
 *  about the time between one reading's `until` and the next one's `at`. */
export type LimitReading = { at: number; until: number; usedFraction: number; resetsAt: number | null }
/** `account` is a hash, null when the service does not say whose limit it is. */
export type LimitSeries = { provider: string; account: string | null; window: string; readings: LimitReading[] }
/** An answer that came from the service just now, never one held over from an earlier read. */
export type FreshQuota = { quota: QuotaProvider; account?: string; at: number }

type Io = { readFile: typeof readSecureFile; writeFile: typeof atomicWriteSecureFile }

function isReading(value: unknown): value is LimitReading {
  const r = value as LimitReading | null
  return !!r && Number.isFinite(r.at) && Number.isFinite(r.until) && r.at <= r.until
    && Number.isFinite(r.usedFraction) && r.usedFraction >= 0 && r.usedFraction <= 1
    && (r.resetsAt === null || Number.isFinite(r.resetsAt))
}

function parseSeries(value: unknown): LimitSeries[] {
  const s = value as LimitSeries | null
  if (!s || typeof s.provider !== 'string' || typeof s.window !== 'string' || !Array.isArray(s.readings)) return []
  if (s.account !== null && typeof s.account !== 'string') return []
  return [{ provider: s.provider, account: s.account, window: s.window, readings: s.readings.filter(isReading) }]
}

function resetTime(value: string | null): number | null {
  const ms = value === null ? NaN : Date.parse(value)
  return Number.isFinite(ms) ? Math.round(ms / 60_000) * 60_000 : null
}

function sameReset(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) <= SAME_RESET_MS
}

function add(all: LimitSeries[], { quota, account, at }: FreshQuota): void {
  const done = new Set<string>()
  // Two windows can share a name; the fuller one is the limit that bites.
  for (const row of [...quota.details].sort((a, b) => b.percent - a.percent)) {
    const window = row.name ?? row.label
    if (done.has(window)) continue
    done.add(window)
    let series = all.find(s => s.provider === quota.provider && s.account === (account ?? null) && s.window === window)
    if (!series) all.push(series = { provider: quota.provider, account: account ?? null, window, readings: [] })
    // Not simply the last one: a clock that ran ahead leaves readings later than now.
    const before = series.readings.findLastIndex(r => r.at <= at)
    const last = series.readings[before]
    const usedFraction = Math.round(row.percent * 10_000) / 10_000
    const reset = resetTime(row.resetsAt)
    const resetsAt = last && sameReset(last.resetsAt, reset) ? last.resetsAt : reset
    if (last && at - last.until <= STILL_READING_MS && last.usedFraction === usedFraction && last.resetsAt === resetsAt) last.until = Math.max(last.until, at)
    else series.readings.splice(before + 1, 0, { at, until: at, usedFraction, resetsAt })
  }
}

/** A copy put back from a backup can be readable by others, which `readSecureFile` refuses. */
async function readPrivate(file: string, maxBytes?: number): Promise<string | null> {
  await chmod(file, 0o600).catch(() => undefined)
  return readSecureFile(file, maxBytes)
}

/** Keeps 90 days of plan limits in one file of the desktop app's own folder. The app's single instance
 *  lock covers that folder, so this process is the only writer. */
export class LimitHistory {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly file: string, private readonly io: Io = { readFile: readPrivate, writeFile: atomicWriteSecureFile }) {}

  /** Never rejects: a history that cannot be kept must not cost the reading on screen. */
  record(fresh: FreshQuota[]): Promise<void> {
    this.queue = this.queue
      .then(() => this.append(fresh))
      .catch(error => console.warn(`Limit history not saved: ${sanitizeError(error)}`))
    return this.queue
  }

  private async append(fresh: FreshQuota[]): Promise<void> {
    if (fresh.length === 0) return
    // From the file every time, so that deleting it deletes the history.
    let series = await this.load()
    if (!series) return
    const now = Math.max(...fresh.map(one => one.at))
    let previous = -Infinity
    for (const s of series) for (const r of s.readings) if (r.until <= now) previous = Math.max(previous, r.until)
    for (const one of fresh) add(series, one)
    // Only once two reads agree on the day: a clock that jumps ahead would drop everything.
    if (now - previous <= DAY_MS) {
      for (const s of series) s.readings = s.readings.filter(r => r.until >= now - KEEP_MS)
      series = series.filter(s => s.readings.length > 0)
    }
    await this.io.writeFile(this.file, `${JSON.stringify({ version: VERSION, series })}\n`)
  }

  /** Null for a file a newer app wrote, which is left alone. A file that cannot be read throws, so it
   *  is tried again next time instead of being written over; one that is not JSON holds no history. */
  private async load(): Promise<LimitSeries[] | null> {
    const raw = await this.io.readFile(this.file, MAX_BYTES)
    let saved: { version?: unknown; series?: unknown } | null = null
    try { saved = raw === null ? null : JSON.parse(raw) } catch { /* damaged */ }
    if (typeof saved?.version === 'number' && saved.version > VERSION) return null
    return saved?.version === VERSION && Array.isArray(saved.series) ? saved.series.flatMap(parseSeries) : []
  }
}
