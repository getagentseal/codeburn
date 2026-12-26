import { chmod, lstat } from 'node:fs/promises'

import { UNNAMED_PLAN } from './claude'
import { atomicWriteSecureFile, readSecureFile, sanitizeError } from './security'
import type { QuotaProvider } from './types'

const VERSION = 1
const DAY_MS = 24 * 60 * 60_000
const KEEP_MS = 90 * DAY_MS
/** One write drops no more than this beyond the oldest reading: a clock that is wrong for a while costs
 *  hours of the history, not all of it. */
const FORGET_MS = 6 * 60 * 60_000
/** Above this the oldest readings go first. It reads back more than it writes, so a file never locks itself out. */
const WRITE_BYTES = 16 * 1024 * 1024
const READ_BYTES = 4 * WRITE_BYTES
const MAX_NAME = 80
const MAX_ACCOUNT_NAME = 320
/** Per service, so that a window named differently on every read cannot fill the file. */
const MAX_SERIES = 100
/** A service stamps the same reset a little differently on every read. */
const SAME_RESET_MS = 2 * 60_000
/** Two reads further apart than this say nothing about the time between them. The app reads every 30
 *  minutes, so one read may be missed. */
const STILL_READING_MS = 75 * 60_000

/** The limit stood at `usedFraction` (0 to 1) on every read from `at` to `until`. Nothing is known
 *  about the time between one reading's `until` and the next one's `at`. `plan` is the name
 *  the tool gave it then, absent when it gave none. Claude's comes from the login, so it changes when that is renewed. */
export type LimitReading = { at: number; until: number; usedFraction: number; resetsAt: number | null; plan?: string }
/** `account` is a hash, null when the service does not say whose limit it is. `accountName` is the email or
 *  user name it last gave for that account. */
export type LimitSeries = { provider: string; account: string | null; accountName?: string; window: string; readings: LimitReading[] }
/** A series as the pages get it: accounts are told apart by a number, and nobody is named. */
export type LimitCourse = Pick<LimitSeries, 'provider' | 'window' | 'readings'> & { account: number }
/** An answer that came from the service just now, never one held over from an earlier read. */
export type FreshQuota = { quota: QuotaProvider; account?: string; accountName?: string; at: number }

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
  const accountName = typeof s.accountName === 'string' ? s.accountName : undefined
  const readings = s.readings.filter(isReading)
  for (const r of readings) if (typeof r.plan !== 'string') delete r.plan
  return [{ provider: s.provider, account: s.account, accountName, window: s.window, readings }]
}

function resetTime(value: string | null): number | null {
  const ms = value === null ? NaN : Date.parse(value)
  return Number.isFinite(ms) ? Math.round(ms / 60_000) * 60_000 : null
}

function sameReset(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) <= SAME_RESET_MS
}

const cleanName = (name: string, max = MAX_NAME): string => name.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max)

function add(all: LimitSeries[], { quota, account, accountName, at }: FreshQuota): void {
  const plan = quota.planLabel && quota.planLabel !== UNNAMED_PLAN ? cleanName(quota.planLabel) || undefined : undefined
  const done = new Set<string>()
  // Two windows can share a name; the fuller one is the limit that bites.
  for (const row of [...quota.details].sort((a, b) => b.percent - a.percent)) {
    const window = cleanName(row.name ?? row.label)
    if (done.has(window) || !Number.isFinite(row.percent)) continue
    done.add(window)
    let series = all.find(s => s.provider === quota.provider && s.account === (account ?? null) && s.window === window)
    if (!series) {
      if (all.filter(s => s.provider === quota.provider).length >= MAX_SERIES) continue
      all.push(series = { provider: quota.provider, account: account ?? null, window, readings: [] })
    }
    // Not simply the last one: a clock that ran ahead leaves readings later than now.
    const before = series.readings.findLastIndex(r => r.at <= at)
    const last = series.readings[before]
    const usedFraction = Math.min(1, Math.max(0, Math.round(row.percent * 10_000) / 10_000))
    const reset = resetTime(row.resetsAt)
    const resetsAt = last && sameReset(last.resetsAt, reset) ? last.resetsAt : reset
    if (last && at - last.until <= STILL_READING_MS && last.usedFraction === usedFraction && last.resetsAt === resetsAt && (!plan || last.plan === plan)) last.until = Math.max(last.until, at)
    else series.readings.splice(before + 1, 0, { at, until: at, usedFraction, resetsAt, plan })
  }
  const name = accountName && cleanName(accountName, MAX_ACCOUNT_NAME)
  if (!name) return
  // Cursor keeps the email beside the login, so for a moment it can still be that of whoever was signed in before.
  if (quota.provider === 'grokbot' && all.some(s => s.provider === 'grokbot' && s.account !== account && s.accountName === name)) return
  // An answer without a marker names no series: that history may be several people's.
  for (const s of all) if (s.provider === quota.provider && s.account === account) s.accountName = name
}

/** A copy put back from a backup can be readable by others, which `readSecureFile` refuses. */
async function readPrivate(file: string, maxBytes?: number): Promise<string | null> {
  // Not through a link: that would change the rights of whatever it points at.
  if ((await lstat(file).catch(() => null))?.isFile()) await chmod(file, 0o600).catch(() => undefined)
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

  /** What was kept so far, the reading being saved now included. Never rejects either: without a history
   *  the pages still show what they read themselves. */
  async read(): Promise<LimitCourse[]> {
    await this.queue
    const series = await this.load().catch(error => console.warn(`Limit history not read: ${sanitizeError(error)}`)) ?? []
    const accounts = [...new Set(series.map(s => s.account))]
    return series.map(({ provider, account, window, readings }) => ({ provider, account: accounts.indexOf(account), window, readings }))
  }

  private async append(fresh: FreshQuota[]): Promise<void> {
    if (fresh.length === 0) return
    // From the file every time, so that deleting it deletes the history.
    let series = await this.load()
    if (!series) return
    for (const one of fresh) add(series, one)
    const oldest = Math.min(...series.map(s => s.readings[0]?.until ?? Infinity))
    const from = Math.min(Math.max(...fresh.map(one => one.at)) - KEEP_MS, oldest + FORGET_MS)
    for (const s of series) s.readings = s.readings.filter(r => r.until >= from)
    series = series.filter(s => s.readings.length > 0)
    const write = (): string => `${JSON.stringify({ version: VERSION, series })}\n`
    let text = write()
    while (Buffer.byteLength(text) > WRITE_BYTES && series.some(s => s.readings.length >= 10)) {
      for (const s of series) s.readings.splice(0, Math.floor(s.readings.length / 10))
      text = write()
    }
    await this.io.writeFile(this.file, text)
  }

  /** Null for a file a newer app wrote, which is left alone. A file that cannot be read throws, so it
   *  is tried again next time instead of being written over. One that is not JSON holds no history, and
   *  is set aside for somebody who wants to look. */
  private async load(): Promise<LimitSeries[] | null> {
    const raw = await this.io.readFile(this.file, READ_BYTES)
    let saved: { version?: unknown; series?: unknown } | null = null
    try { saved = raw === null ? null : JSON.parse(raw) } catch { await this.io.writeFile(`${this.file}.damaged`, raw!) }
    if (typeof saved?.version === 'number' && saved.version > VERSION) return null
    return saved?.version === VERSION && Array.isArray(saved.series) ? saved.series.flatMap(parseSeries) : []
  }
}
