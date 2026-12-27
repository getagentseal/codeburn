import { randomBytes } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'
import { acquireCacheRefreshLock, type RefreshLockOutcome } from '../cache-refresh-lock.js'
import { replaceFile } from '../fs-utils.js'
import { cleanLabel, cleanText } from './security.js'

export type StoredWindow = { label: string; usedPct: number; resetsAt?: string }
/** Figures, window names, plan and reset times only: never a token, email, name, label, path or account id. */
/** `started` is written before agy runs and replaced when it ends, so a run that never ended still counts. */
export type CliOutcome = 'ok' | 'timedOut' | 'failed' | 'signedOut' | 'unreadable' | 'started'
export type LastReading = {
  at: string; plan?: string; windows: StoredWindow[]; /** Source id of the folder an account was last read in. */ folder?: string
  /** Antigravity only: which source gave the reading. Absent means unknown. */ source?: 'cli' | 'local'
  /** The Antigravity CLI attempt entry only: how that attempt ended. */ outcome?: CliOutcome
  /** A started attempt: a hash of the agy path and, once started, its process id. */ run?: { agy: string; pid?: number }
  /** A signed-out attempt: how many signed-out answers came in a row. */ signedOut?: number
}

const SOURCES = new Set(['cli', 'local'])
const OUTCOMES = new Set(['ok', 'timedOut', 'failed', 'signedOut', 'unreadable', 'started'])
export type LastReadings = Record<string, LastReading>

/** Claude readings filed under the account marker (a hash), not the folder. */
export const CLAUDE_ACCOUNT_KEY = 'claude-account:'

/** No plan window is longer than a month, so a reading older than the longest month says nothing current. */
export const MAX_READING_AGE_MS = 31 * 24 * 60 * 60_000

const VERSION = 1

function storePath(): string {
  return join(getCodeburnCacheDir(), 'quota-last-readings.json')
}

function storedLabel(label: string): string {
  // `group · window`: each part is capped on its own, so a long group does not cut the window off.
  const cut = label.lastIndexOf(' · ')
  return cut < 0 ? cleanLabel(label) : [label.slice(0, cut), label.slice(cut + 3)].map(part => cleanLabel(part)).filter(Boolean).join(' · ')
}

/// Shown again as a fresh reading would be, so it is cleaned and capped the same way; a number out of range drops the reading.
function validWindow(value: unknown): StoredWindow | undefined {
  const w = value as StoredWindow
  if (!w || typeof w !== 'object' || typeof w.label !== 'string' || !Number.isFinite(w.usedPct) || w.usedPct < 0 || w.usedPct > 100) return undefined
  if (w.resetsAt === undefined) return { label: storedLabel(w.label), usedPct: w.usedPct }
  const resetsAt = typeof w.resetsAt === 'string' ? cleanText(w.resetsAt) : ''
  if (Number.isNaN(Date.parse(resetsAt))) return undefined
  return { label: storedLabel(w.label), usedPct: w.usedPct, resetsAt }
}

function validReading(value: unknown): LastReading | undefined {
  const r = value as LastReading
  if (!r || typeof r !== 'object' || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return undefined
  if (r.plan !== undefined && typeof r.plan !== 'string') return undefined
  if (r.folder !== undefined && !/^claude-config:[0-9a-f]+$/.test(String(r.folder))) return undefined
  if (!Array.isArray(r.windows)) return undefined
  if (r.run !== undefined && (!r.run || typeof r.run.agy !== 'string' || !/^[0-9a-f]{16}$/.test(r.run.agy)
    || (r.run.pid !== undefined && (!Number.isSafeInteger(r.run.pid) || r.run.pid < 2)))) return undefined
  if (r.signedOut !== undefined && (!Number.isSafeInteger(r.signedOut) || r.signedOut < 1)) return undefined
  const windows = r.windows.map(validWindow)
  if (windows.includes(undefined)) return undefined
  return toLastReading({
    plan: r.plan === undefined ? undefined : cleanLabel(r.plan), windows: windows as StoredWindow[], folder: r.folder,
    source: SOURCES.has(r.source as string) ? r.source : undefined,
    outcome: OUTCOMES.has(r.outcome as string) ? r.outcome : undefined,
    run: r.run && { agy: r.run.agy, ...(r.run.pid !== undefined ? { pid: r.run.pid } : {}) },
    signedOut: r.signedOut,
  }, new Date(r.at))
}

/** `writable` is false for a store written by a newer version: it is read as empty and left alone.
 *  `unreadable` marks a store that is there but could not be read, as opposed to missing or not JSON. */
export async function loadLastReadings(): Promise<{ readings: LastReadings; writable: boolean; unreadable?: true }> {
  let parsed: { version?: unknown; readings?: unknown }
  try {
    parsed = JSON.parse(await readFile(storePath(), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return { readings: {}, writable: true }
    return { readings: {}, writable: true, unreadable: true }
  }
  if (typeof parsed?.version === 'number' && parsed.version > VERSION) return { readings: {}, writable: false }
  const readings: LastReadings = {}
  if (parsed?.version === VERSION && parsed.readings && typeof parsed.readings === 'object') {
    for (const [key, value] of Object.entries(parsed.readings)) {
      const reading = validReading(value)
      if (reading) readings[key] = reading
    }
  }
  return { readings, writable: true }
}

export function toLastReading(live: Omit<LastReading, 'at'>, at: Date): LastReading {
  return {
    at: at.toISOString(),
    ...(live.plan ? { plan: live.plan } : {}),
    windows: live.windows.map(({ label, usedPct, resetsAt }) => ({ label, usedPct, ...(resetsAt ? { resetsAt } : {}) })),
    ...(live.folder ? { folder: live.folder } : {}),
    ...(live.source ? { source: live.source } : {}),
    ...(live.outcome ? { outcome: live.outcome } : {}),
    ...(live.run ? { run: live.run } : {}),
    ...(live.signedOut ? { signedOut: live.signedOut } : {}),
  }
}

const LOCK_WAIT_MS = 2_000
// Held for a few milliseconds, so one left by a killed CodeBurn is taken over long before the default 90 s.
const LOCK_STALE_MS = 5_000

/** Holds the store until it is released, so no other CodeBurn saves between this one's read and its save.
 *  `held` is false once another took it over, as after the computer slept. Null when it cannot be held: a
 *  cache folder that cannot be written, or one held too long. */
export async function lockLastReadings(): Promise<{ held: () => Promise<boolean>; release: () => Promise<void> } | null> {
  const deadline = Date.now() + LOCK_WAIT_MS
  let lock: RefreshLockOutcome
  try {
    await mkdir(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
    do {
      lock = await acquireCacheRefreshLock({ lockFile: 'quota-last-readings.lock', waitMs: LOCK_WAIT_MS, pollMs: 10, staleMs: LOCK_STALE_MS, heartbeatMs: 1_000, signalCleanup: false })
    } while (lock.outcome === 'completed-by-other' && Date.now() < deadline)
  } catch {
    return null
  }
  return lock.outcome === 'acquired' ? { held: lock.handle.verifyStillOwner, release: lock.handle.release } : null
}

export async function saveLastReadings(readings: LastReadings): Promise<void> {
  const file = storePath()
  await mkdir(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify({ version: VERSION, readings }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try {
    await replaceFile(tmp, file)
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
}
