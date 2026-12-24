import type { DatabaseSync } from 'node:sqlite'
import { gitOriginKey } from '../git-origin.js'
import { spendProjectIdentity } from '../spend-flow.js'
import type { ProjectSummary } from '../types.js'

/** Capture the branch report's literal path lookup during publication. A
 * missing origin is data, never an instruction to query Git at read time. */
export function indexBranchOrigins(db: DatabaseSync, projects: ProjectSummary[]): void {
  const kept = db.prepare(`SELECT DISTINCT j.name AS project, j.path AS projectPath FROM sessions s JOIN report_slices r ON r.session_id = s.id
    JOIN report_projects j ON j.position = r.project_position WHERE s.retained_since IS NOT NULL`).all() as Array<{ project: string; projectPath: string }>
  const origins = new Map<string, string | null>()
  for (const project of [...projects, ...kept]) {
    const { id } = spendProjectIdentity(project)
    if (!origins.has(id)) origins.set(id, gitOriginKey(id))
  }
  const stored = readBranchOrigins(db)!
  const drop = db.prepare('DELETE FROM report_branch_origins WHERE project_key = ?')
  const put = db.prepare('INSERT OR REPLACE INTO report_branch_origins(project_key, origin_key) VALUES (?, ?)')
  for (const id of stored.keys()) if (!origins.has(id)) drop.run(id)
  for (const [id, origin] of origins) if (stored.get(id) !== origin) put.run(id, origin)
}

/** The frozen draft databases predate explicit branch origin capture. */
export function readBranchOrigins(db: DatabaseSync): Map<string, string | null> | undefined {
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='report_branch_origins'").get()) return
  const rows = db.prepare('SELECT project_key, origin_key FROM report_branch_origins').all() as Array<{
    project_key: string
    origin_key: string | null
  }>
  return new Map(rows.map((row) => [row.project_key, row.origin_key]))
}
