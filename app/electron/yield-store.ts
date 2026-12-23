import fs from 'node:fs'
import path from 'node:path'

/** The last answer of a git check. Usage and repositories go on after it, so
 *  whoever shows it says from when it is and never calls it the answer of now. */
export type SavedYield = {
  /** The exact argv it answered: period, tool, project filter, dates. */
  scope: string
  at: string
  appVersion: string
  report: unknown
}

const FILE = 'yield-results.json'
const MAX_ENTRIES = 6

const isSaved = (value: unknown): value is SavedYield => {
  const row = value as Partial<SavedYield> | null
  return typeof row?.scope === 'string' && typeof row.at === 'string' && typeof row.appVersion === 'string' && !!row.report
}

function readAll(dir: string, file: string): SavedYield[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter(isSaved) : []
  } catch {
    return []
  }
}

export function readYield(dir: string, scope: string, appVersion: string, file = FILE): SavedYield | null {
  return readAll(dir, file).find(row => row.scope === scope && row.appVersion === appVersion) ?? null
}

export function writeYield(dir: string, saved: SavedYield, file = FILE): void {
  try {
    const rows = [saved, ...readAll(dir, file).filter(row => row.scope !== saved.scope && row.appVersion === saved.appVersion)].slice(0, MAX_ENTRIES)
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, file), tmp = `${target}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rows), 'utf8')
    fs.renameSync(tmp, target)
  } catch {
    // Without it the check is only asked for again.
  }
}
