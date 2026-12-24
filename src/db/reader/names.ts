// Folder names for one date range, the way the old app picks them.
// The old app reads log files in a fixed order. The first file that reaches a folder inside the range
// names it: with its own folder name when the folder is the file's own, else with the name it resolved.
// A parent log with linked agent work reaches its own folder even in a range where it has no turns, and also when it never worked there.
// Every later slice in a foreign folder takes that name; a slice in its file's own folder keeps the file's name.
// A file reaching a folder from outside labels it after the first of its in-range calls that lands there:
// that call's working folder label (a worktree path has its own label, the plain path its slug). When the call
// was folded into the folder from a path inside it, the label is the folder's representative: the last working
// folder (in order of first use) that maps to the folder.
// A session whose log is gone keeps the place it had: before the log that moved up to its rank, and kept ones in
// their order in the reports.
// The answer goes into the temp table rn(project_id, name, rank) and stays until the range changes.
import type { DatabaseSync } from 'node:sqlite'
import { each } from '../rows.js'

const current = new WeakMap<DatabaseSync, string>()

/** For Claude only. Other tools keep the names their reader gave. `months`: the stored sums are filled, and say faster than the calls who worked
 * where; and a log that only started agents is one of a month (UTC, 2026-09) of this list. */
export function prepareNames(db: DatabaseSync, A: number, B: number, claudeId: number, months?: string[]): void {
  const revision = db.prepare('PRAGMA main.data_version').get()!.data_version
  const key = `${A}-${B}:${revision}:${months ?? ''}`
  if (current.get(db) === key) return
  current.delete(db)
  db.exec('DROP TABLE IF EXISTS temp.rn')
  db.exec(`CREATE TEMP TABLE rn (provider_id INTEGER NOT NULL, project_id INTEGER NOT NULL, name TEXT NOT NULL, rank INTEGER NOT NULL, session_id INTEGER, record INTEGER,
    own INTEGER, folder_key TEXT, PRIMARY KEY (provider_id, project_id))`)
  fillNames(db, A, B, claudeId, months)
  current.set(db, key)
}

// Restrict claims to Claude even when the report includes all providers.
function fillNames(db: DatabaseSync, A: number, B: number, claudeId: number, months: string[] | undefined): void {
  db.prepare(
    `
    WITH reach AS MATERIALIZED (
      ${months ? `SELECT DISTINCT session_id, record, project_id FROM session_day WHERE provider_id = ${claudeId} AND day BETWEEN ? AND ?`
        : `SELECT DISTINCT c.session_id, t.record, t.project_id FROM calls c JOIN turns t ON t.id = c.turn_id
      WHERE +c.provider_id = ${claudeId} AND c.counted = 1 AND c.day BETWEEN ? AND ?`}
    ),
    anchors AS MATERIALIZED (
      SELECT sr.session_id, sr.record, sr.file_rank, sr.own_name, sr.own_key FROM session_records sr
      WHERE sr.spawn_anchor = 1 AND sr.session_id IN (SELECT id FROM main.sessions WHERE provider_id = ${claudeId}
          ${months ? "AND strftime('%Y-%m', first_ts / 1000, 'unixepoch') IN (SELECT value FROM json_each(?))" : ''}) AND NOT EXISTS (
        SELECT 1 FROM reach WHERE reach.session_id = sr.session_id AND reach.record = sr.record)
    ),
    claims AS (
      SELECT r.project_id, sr.file_rank rank, CASE WHEN sl.own = 1 THEN sr.own_name ELSE sl.resolved END name, r.session_id, r.record, sl.own, sl.folder_key
      FROM reach r JOIN session_records sr ON sr.session_id = r.session_id AND sr.record = r.record
      JOIN session_slices sl ON sl.session_id = r.session_id AND sl.record = r.record AND sl.project_id = r.project_id
      UNION ALL
      SELECT sl.project_id, a.file_rank, a.own_name, a.session_id, a.record, 1, sl.folder_key
      FROM anchors a JOIN session_slices sl ON sl.session_id = a.session_id AND sl.record = a.record AND sl.own = 1
      UNION ALL
      SELECT f.project_id, a.file_rank, a.own_name, a.session_id, a.record, 1, f.folder_key
      FROM anchors a CROSS JOIN (SELECT DISTINCT folder_key, project_id FROM session_slices) f ON f.folder_key = a.own_key
      WHERE NOT EXISTS (SELECT 1 FROM session_slices sl WHERE sl.session_id = a.session_id AND sl.record = a.record AND sl.own = 1)
    )
    INSERT INTO rn (provider_id, project_id, name, rank, session_id, record, own, folder_key)
    SELECT ${claudeId}, project_id, name, rank, session_id, record, own, folder_key FROM (
      SELECT x.*, row_number() OVER (PARTITION BY x.project_id ORDER BY x.rank, s.retained_since IS NULL, CASE WHEN s.retained_since IS NOT NULL THEN
        (SELECT min(p.project_position * 4294967296 + p.position) FROM main.report_slices p WHERE p.session_id = s.id) END) k
      FROM claims x JOIN main.sessions s ON s.id = x.session_id WHERE x.rank IS NOT NULL AND x.name IS NOT NULL
    ) WHERE k = 1`,
  ).run(A, B, ...months ? [JSON.stringify(months)] : [])
  // A turn over midnight is cut for the first call, but all its calls say which working folder is the representative.
  const inRange = 'EXISTS (SELECT 1 FROM calls k WHERE k.turn_id = t.id AND k.day BETWEEN ? AND ?)'
  const firstCall = db.prepare(`SELECT f.folder_key cwd_key, f.name cwd_name FROM turns t CROSS JOIN session_slices sl ON sl.session_id = t.session_id
      AND sl.record = t.record AND sl.project_id = t.project_id CROSS JOIN calls c ON c.turn_id = t.id LEFT JOIN cwd_folders f ON f.cwd = c.cwd
    WHERE t.session_id = ? AND t.record = ? AND sl.folder_key = ? AND c.cwd IS NOT NULL AND c.day BETWEEN ? AND ? ORDER BY t.ordinal, c.id LIMIT 1`)
  const callsOf = db.prepare(`SELECT c.cwd, f.folder_key cwd_key, f.name cwd_name FROM turns t CROSS JOIN calls c ON c.turn_id = t.id
    LEFT JOIN cwd_folders f ON f.cwd = c.cwd WHERE t.session_id = ? AND t.record = ? AND c.cwd IS NOT NULL AND ${inRange} ORDER BY t.ordinal, c.id`)
  const rename = db.prepare(`UPDATE rn SET name = ? WHERE project_id = ? AND provider_id = ${claudeId}`)
  for (const w of db
    .prepare(`SELECT project_id, session_id, record, folder_key FROM rn WHERE own = 0 AND provider_id = ${claudeId}`)
    .all() as Array<{ project_id: number; session_id: number; record: number; folder_key: string }>) {
    const first = firstCall.get(w.session_id, w.record, w.folder_key, A, B) as { cwd_key: string | null; cwd_name: string | null } | undefined
    if (!first) continue
    let label = first.cwd_name ?? undefined
    if (first.cwd_key !== w.folder_key) {
      const seen = new Set<string>()
      label = undefined
      for (const x of each(callsOf, w.session_id, w.record, A, B) as Iterable<unknown> as Iterable<{ cwd: string; cwd_key: string | null; cwd_name: string | null }>) {
        if (seen.has(x.cwd)) continue
        seen.add(x.cwd)
        if (x.cwd_key === w.folder_key && x.cwd_name) label = x.cwd_name
      }
    }
    if (label) rename.run(label, w.project_id)
  }
}
