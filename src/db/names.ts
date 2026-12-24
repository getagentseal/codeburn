import type { DatabaseSync } from 'node:sqlite'
import { normalizeAbsProjectPathKey } from '../parser.js'
import { each } from './rows.js'

type Names = { project: string; projectPath: string }

/** The name and path of every folder once the tools share it: those of the first project of the list in it. `positions`:
 * the places in the list of all that are in it. */
export function sharedNames(db: DatabaseSync): Map<number, { names: Names; positions: number[] }> {
  const folders = new Map<number, { names: Names; positions: number[] }>()
  for (const row of each(db.prepare(`SELECT j.position, j.name, j.path, t.project_id AS id FROM report_projects j JOIN report_slices r ON r.project_position = j.position
    AND r.position = (SELECT x.position FROM report_slices x JOIN sessions s ON s.id = x.session_id WHERE x.project_position = j.position AND s.retained_since IS NULL LIMIT 1)
    JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal ORDER BY j.position`))) {
    const id = Number(row['id'])
    const names = { project: String(row['name']), projectPath: String(row['path']) }
    const known = folders.get(id)
    if (!known) folders.set(id, { names, positions: [Number(row['position'])] })
    else {
      known.positions.push(Number(row['position']))
      if (!normalizeAbsProjectPathKey(known.names.projectPath) && normalizeAbsProjectPathKey(names.projectPath)) known.names = names
    }
  }
  return folders
}
