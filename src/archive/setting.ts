import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readConfig, saveConfig } from '../config.js'
import { archivePath } from './database.js'

/// Bytes in the archive folder: the database, its journal and anything beside them.
export function archiveBytes(dir = dirname(archivePath())): number {
  let names: string[]
  try { names = readdirSync(dir) } catch { return 0 }
  let total = 0
  for (const name of names) {
    try {
      const info = statSync(join(dir, name))
      if (info.isFile()) total += info.size
    } catch { /* removed while listing */ }
  }
  return total
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/// Reads, and with a mode sets, whether status answers come from the archive.
/// Off clears the key (the default); turning it off keeps the archive on disk.
export async function historyArchiveSetting(mode?: 'on' | 'off'): Promise<{ on: boolean; bytes: number }> {
  const config = await readConfig()
  if (mode !== undefined) {
    config.experimentalArchiveRead = mode === 'on' ? true : undefined
    await saveConfig(config)
  }
  return { on: config.experimentalArchiveRead === true, bytes: archiveBytes() }
}
