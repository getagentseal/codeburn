/** Where a log that was not there before belongs. Claude's logs are read folder by folder, and a session keeps the place
 * of its log in that order (`file_rank`). The lists of a report follow it. */
import { sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { collectJsonlFiles, normalizeAbsProjectPathKey } from '../parser.js'
import type { SessionSummary } from '../types.js'
import { FullScanRequired } from './full-pass.js'
import { KEPT_BY_WRITER } from './kept.js'

/** `at`: the place in the order as it is stored. `rank`: the place once every added log is in. */
export type Place = { path: string; added: boolean; at: number; rank: number }

/** The places of `logs`, in the order they are read. `folders`: every folder of Claude, in that order. */
export async function placesOf(db: DatabaseSync, provider: number, folders: readonly string[], logs: ReadonlySet<string>, added: ReadonlySet<string>): Promise<Map<string, Place>> {
  const ranked = db.prepare(`SELECT s.path, min(r.file_rank) AS rank FROM sources s JOIN sessions x ON x.source_id = s.id JOIN session_records r ON r.session_id = x.id
    WHERE s.provider_id = ? AND s.path > ? AND s.path < ? AND r.file_rank IS NOT NULL AND x.retained_since IS NULL GROUP BY x.id HAVING count(*) = 1`)
  const places = new Map<string, Place>()
  let before = 0
  for (const folder of folders) {
    if (![...logs].some(path => path.startsWith(folder + sep))) continue
    const list = await collectJsonlFiles(folder)
    const ranks = new Map(ranked.all(provider, folder + sep, folder + String.fromCharCode(sep.charCodeAt(0) + 1)).map(row => [String(row['path']), Number(row['rank'])]))
    // The logs that were there follow each other without a gap, also those without a session.
    const old = list.filter(path => !added.has(path))
    const known = old.findIndex(path => ranks.has(path))
    if (known < 0) throw new FullScanRequired('claude: a log in a new folder')
    const start = ranks.get(old[known]!)! - known
    if (old.some((path, i) => ranks.has(path) && ranks.get(path) !== start + i)) throw new FullScanRequired('claude: logs in another order')
    let at = start
    for (const path of list) {
      if (logs.has(path)) places.set(path, { path, added: added.has(path), at, rank: at + before })
      if (added.has(path)) before++
      else at++
    }
  }
  if (places.size !== logs.size) throw new FullScanRequired('claude: a log that is not listed')
  return places
}

/** Moves the logs behind the added ones on. */
export function makeRoom(db: DatabaseSync, provider: number, places: Iterable<Place>, created: readonly number[]): void {
  const added = [...places].filter(place => place.added).map(({ at }) => at)
  if (!added.length) return
  db.prepare(`UPDATE session_records SET file_rank = file_rank + (SELECT count(*) FROM json_each(?) WHERE value <= file_rank)
    WHERE file_rank >= ? AND session_id IN (SELECT s.id FROM sessions s JOIN providers p ON p.id = s.provider_id WHERE s.provider_id = ? AND NOT ${KEPT_BY_WRITER})
      AND session_id NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(added), Math.min(...added), provider, JSON.stringify(created))
}

/** The sessions of a folder in the order they are read: the first one names it, and the last one before `at` is the neighbour. */
export function neighbours(db: DatabaseSync, provider: number, folder: string, at: number) {
  const list = db.prepare(`SELECT r.session_id, r.first_ordinal, r.name, l.project_id, f.file_rank AS rank FROM session_slices l
    JOIN sessions s ON s.id = l.session_id JOIN session_records f ON f.session_id = l.session_id AND f.record = l.record
    JOIN report_slices r ON r.session_id = l.session_id JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = l.record AND t.project_id = l.project_id
    WHERE l.folder_key = ? AND s.provider_id = ? AND s.retained_since IS NULL AND f.file_rank IS NOT NULL ORDER BY f.file_rank`).all(folder, provider)
  const before = list.filter(row => Number(row['rank']) < at).at(-1)
  // The first log of a folder gives it its name and its place among the projects.
  if (!before) throw new FullScanRequired('claude: a log before the others of its folder')
  return { name: String(list[0]!['name']), project: Number(before['project_id']), before: { id: Number(before['session_id']), ordinal: Number(before['first_ordinal']) } }
}

/** The session of Codex a new one follows in the list of its folder. `at`: the place of its first log in the order the logs
 * are read, `order` says that of the others. */
export function codexNeighbours(db: DatabaseSync, provider: number, session: SessionSummary, at: number, order: ReadonlyMap<string, number>) {
  const folder = normalizeAbsProjectPathKey(session.workingDirectory ?? '')
  if (!folder) throw new FullScanRequired('codex: a new session without a folder')
  // The sessions of a worktree are a list of their own, under the name of the repository.
  const list = db.prepare(`SELECT r.project_position, r.session_id, r.first_ordinal, t.project_id, s.working_directory,
    (SELECT f.path FROM calls c JOIN sources f ON f.id = c.source_id WHERE c.turn_id = t.id LIMIT 1) AS path
    FROM report_slices r JOIN sessions s ON s.id = r.session_id JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal
    WHERE s.provider_id = :tool AND s.retained_since IS NULL AND r.project_position IN (SELECT x.project_position FROM report_slices x JOIN sessions y ON y.id = x.session_id
      WHERE y.provider_id = :tool AND y.retained_since IS NULL AND y.working_directory = :folder) ORDER BY r.project_position, r.position`).all({ tool: provider, folder: session.workingDirectory! })
  if (!list.length) throw new FullScanRequired('codex: a new session in a new folder')
  if (new Set(list.map(row => row['project_position'])).size > 1 || list.some(row => normalizeAbsProjectPathKey(String(row['working_directory'] ?? '')) !== folder)) throw new FullScanRequired('codex: a new session in a folder of two lists')
  const places = list.map(row => order.get(String(row['path'])) ?? -1)
  if (places.some((place, i) => place <= (places[i - 1] ?? -1))) throw new FullScanRequired('codex: sessions in another order')
  const before = list[places.filter(place => place < at).length - 1]
  // The first session of a folder gives it its name and its place among the projects.
  if (!before) throw new FullScanRequired('codex: a new session before the others of its folder')
  return { project: Number(before['project_id']), before: { id: Number(before['session_id']), ordinal: Number(before['first_ordinal']) } }
}

/** Puts a session into the list of its project, behind `before` and the sessions kept without a log that follow it. Returns its place. */
export function insertSlice(db: DatabaseSync, before: { id: number; ordinal: number }, id: number, session: SessionSummary, account: number | null): readonly [number, number] {
  const at = db.prepare('SELECT project_position AS project, position FROM report_slices WHERE session_id = ? AND first_ordinal = ?').get(before.id, before.ordinal)!
  const project = Number(at['project'])
  const next = db.prepare(`SELECT min(r.position) AS position FROM report_slices r JOIN sessions s ON s.id = r.session_id
    WHERE r.project_position = ? AND r.position > ? AND s.retained_since IS NULL`).get(project, at['position']!)?.['position']
  const position = Number(next ?? db.prepare('SELECT max(position) + 1 AS position FROM report_slices WHERE project_position = ?').get(project)!['position'])
  db.exec('PRAGMA defer_foreign_keys = ON')
  for (const table of ['report_slices', 'report_prs']) {
    // By way of places no session has, because each is there only once.
    db.prepare(`UPDATE ${table} SET position = -1 - position WHERE project_position = ? AND position >= ?`).run(project, position)
    db.prepare(`UPDATE ${table} SET position = -position WHERE project_position = ? AND position < 0`).run(project)
  }
  db.prepare(`INSERT INTO report_slices(project_position, position, session_id, first_ordinal, turn_count, name, account_id, agent_id, source_kind, source_key, source_label, source_path)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`).run(project, position, id, session.turns.length, session.project, account, session.agentId ?? null,
    session.source?.kind ?? null, session.source?.id ?? null, session.source?.label ?? null, session.source?.path ?? null)
  return [project, position]
}
