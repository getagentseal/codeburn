import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'

export type StoredWindow = { label: string; usedPct: number; resetsAt?: string }
/** Figures, window names, plan and reset times only: never a token, email, name, label, path or account id. */
export type LastReading = { at: string; plan?: string; windows: StoredWindow[]; /** Source id of the folder an account was last read in. */ folder?: string }
export type LastReadings = Record<string, LastReading>

/** Claude readings filed under the account marker (a hash), not the folder. */
export const CLAUDE_ACCOUNT_KEY = 'claude-account:'

const VERSION = 1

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
  return toLastReading({ plan: r.plan, windows: r.windows, folder: r.folder }, new Date(r.at))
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

export function toLastReading(live: { plan?: string; windows: StoredWindow[]; folder?: string }, at: Date): LastReading {
  return {
    at: at.toISOString(),
    ...(live.plan ? { plan: live.plan } : {}),
    windows: live.windows.map(({ label, usedPct, resetsAt }) => ({ label, usedPct, ...(resetsAt ? { resetsAt } : {}) })),
    ...(live.folder ? { folder: live.folder } : {}),
  }
}

export async function saveLastReadings(readings: LastReadings): Promise<void> {
  const file = storePath()
  await mkdir(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify({ version: VERSION, readings }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, file)
}
