import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'

export type StoredWindow = { label: string; usedPct: number; resetsAt?: string }
/** Figures, window names, plan, reset times and the label only: never a token, email or account id. */
export type LastReading = { at: string; label?: string; plan?: string; windows: StoredWindow[] }
export type LastReadings = Record<string, LastReading>

/** Claude readings filed under the tool's account marker (a hash from the identity log), not the folder. */
export const CLAUDE_ACCOUNT_KEY = 'claude-account:'

type Live = { label?: string; plan?: string; windows: StoredWindow[] }

function storePath(): string {
  return join(getCodeburnCacheDir(), 'quota-last-readings.json')
}

export async function loadLastReadings(): Promise<LastReadings> {
  try {
    const parsed = JSON.parse(await readFile(storePath(), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function toLastReading(live: Live, at: Date): LastReading {
  return {
    at: at.toISOString(),
    ...(live.label ? { label: live.label } : {}),
    ...(live.plan ? { plan: live.plan } : {}),
    windows: live.windows.map(({ label, usedPct, resetsAt }) => ({ label, usedPct, ...(resetsAt ? { resetsAt } : {}) })),
  }
}

export async function saveLastReadings(store: LastReadings): Promise<void> {
  const file = storePath()
  await mkdir(getCodeburnCacheDir(), { recursive: true })
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8')
  await rename(tmp, file)
}
