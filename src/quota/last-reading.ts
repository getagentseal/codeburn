import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'

export type StoredWindow = { label: string; usedPct: number; resetsAt?: string }
/** Figures, window names, plan and reset times only: never a token, email, name, label, path or account id. */
export type CliOutcome = 'ok' | 'timedOut' | 'failed' | 'signedOut' | 'unreadable'
export type LastReading = {
  at: string; plan?: string; windows: StoredWindow[]; /** Source id of the folder an account was last read in. */ folder?: string
  /** Antigravity only: which source gave the reading. Absent means unknown. */ source?: 'cli' | 'local'
  /** The Antigravity CLI attempt entry only: how that attempt ended. */ outcome?: CliOutcome
}

const SOURCES = new Set(['cli', 'local'])
const OUTCOMES = new Set(['ok', 'timedOut', 'failed', 'signedOut', 'unreadable'])
export type LastReadings = Record<string, LastReading>

/** Claude readings filed under the account marker (a hash), not the folder. */
export const CLAUDE_ACCOUNT_KEY = 'claude-account:'

const VERSION = 1
const RENAME_RETRIES = 5

function storePath(): string {
  return join(getCodeburnCacheDir(), 'quota-last-readings.json')
}

function validWindow(value: unknown): value is StoredWindow {
  const w = value as StoredWindow
  return !!w && typeof w === 'object' && typeof w.label === 'string' && Number.isFinite(w.usedPct)
    && (w.resetsAt === undefined || (typeof w.resetsAt === 'string' && !Number.isNaN(Date.parse(w.resetsAt))))
}

function validReading(value: unknown): LastReading | undefined {
  const r = value as LastReading
  if (!r || typeof r !== 'object' || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return undefined
  if (r.plan !== undefined && typeof r.plan !== 'string') return undefined
  if (r.folder !== undefined && !/^claude-config:[0-9a-f]+$/.test(String(r.folder))) return undefined
  if (!Array.isArray(r.windows) || !r.windows.every(validWindow)) return undefined
  return toLastReading({
    plan: r.plan, windows: r.windows, folder: r.folder,
    source: SOURCES.has(r.source as string) ? r.source : undefined,
    outcome: OUTCOMES.has(r.outcome as string) ? r.outcome : undefined,
  }, new Date(r.at))
}

/** `writable` is false for a store written by a newer version: it is read as empty and left alone. */
export async function loadLastReadings(): Promise<{ readings: LastReadings; writable: boolean }> {
  let parsed: { version?: unknown; readings?: unknown }
  try {
    parsed = JSON.parse(await readFile(storePath(), 'utf8'))
  } catch {
    return { readings: {}, writable: true }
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
  }
}

export async function saveLastReadings(readings: LastReadings): Promise<void> {
  const file = storePath()
  await mkdir(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify({ version: VERSION, readings }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  // Windows refuses a rename over a file another run has open at that instant, so it is tried again there.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file)
      return
    } catch (error) {
      const refused = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')
      if (!refused || attempt >= RENAME_RETRIES) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt))
    }
  }
}
