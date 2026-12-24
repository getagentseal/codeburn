// The folders of a request, and the names a report of just these days gives them.
import { normalizeAbsProjectPathKey } from '../../parser.js'
import { spendProjectIdentity } from '../../spend-flow.js'
import { toolOf } from '../../tools.js'
import { prepareNames } from '../reader/names.js'
import { byCost, callCost, folderKey, placeKnown, readMerged, type Folders, type Merged } from './merged.js'
import { all, close, type Scope } from './models.js'

export const claudeOf = (q: Scope) => [...q.tools].find(([, name]) => name === 'claude')?.[0] ?? -1

/** Several readers of one tool, asked for alone: the old way names their folders together. */
function mergedOf(q: Scope): Folders | undefined {
  const [asked, left] = [...q.tools].reduce<[string[], string[]]>((sides, [id, name]) => { sides[q.asks(id) ? 0 : 1].push(toolOf(name)); return sides }, [[], []])
  return left.length && asked.some((tool, i) => left.includes(tool) || asked.indexOf(tool) !== i) ? undefined : q.folders ??= readMerged(q)
}

/** The folder of a stored one and a tool, by its folderKey, with the path and the name by which the Spend screens tell folders apart. */
export const readPaths = (q: Scope): ((key: string) => { projectPath: string; project: string }) | undefined => {
  const folders = mergedOf(q)
  const names = new Map(folders?.list.map(folder => [folder, { projectPath: folder.path, project: folder.name }]))
  return folders && (key => names.get(folders.of(key)!)!)
}

/** `idle`: without a session. */
export type RangeFolder = { id: number; path: string; name: string; cost: number; idle?: true }
/** The work of one log in one stored folder. `folder` is the id of the RangeFolder it is in, `name` the project its session is listed under. */
export type RangeSlice = {
  folder: number; session_id: number; record: number; project_id: number; provider_id: number; native_id: string; title: string | null; name: string; cost: number; calls: number
}

/** The logs a report of this range reads (monthScopeForRange in src/session-cache.ts): those begun in a month whose logs reach into the month
 * before the range or a later one. A log that ends before `floor` is only there because of another one of its month. */
export function monthsOf(q: Scope, claude: number): { floor: number; months: string[] } {
  const { start, end } = q.range
  const floor = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1)
  const months = q.db.prepare(`SELECT strftime('%Y-%m', first_ts / 1000, 'unixepoch') month FROM sessions WHERE provider_id = ? AND first_ts < ?
    GROUP BY 1 HAVING max(last_ts) >= ? ORDER BY 1`).all(claude, Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1), floor).map(row => String(row['month']))
  return { floor, months }
}

/** Lays the names Claude's logs give the folders of the range into temp.rn, and tells of each folder whether it is `sure`: a log that only started
 * agents names its folder too, but whether a report reads it can hang on the other logs of its month. */
export function nameFolders(q: Scope, claude: number): Array<{ id: number; name: string; rank: number; sure: number }> {
  const { floor, months } = monthsOf(q, claude)
  prepareNames(q.db, q.from, q.to, claude, months)
  return q.db.prepare(`SELECT n.project_id id, n.name, n.rank, s.last_ts >= ? OR EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = n.session_id
      AND x.record = n.record AND x.day BETWEEN ? AND ?) sure FROM temp.rn n JOIN sessions s ON s.id = n.session_id WHERE n.provider_id = ?`)
    .all(floor, q.from, q.to, claude) as unknown as Array<{ id: number; name: string; rank: number; sure: number }>
}

/** Whether a helper with work in this range was started by a log that ended before `floor` and is read all the same, because of another one of its month. A report
 * right after another one can have dropped it, so nobody can say whether it knows the pull requests of the helper. */
export function parentUnsure(q: Scope, claude: number): boolean {
  const { floor, months } = monthsOf(q, claude)
  return q.db.prepare(`SELECT 1 FROM (SELECT DISTINCT session_id, record FROM session_day WHERE provider_id = $claude AND day BETWEEN $from AND $to) d
      JOIN session_records k ON k.session_id = d.session_id AND k.record = d.record JOIN sessions s ON s.provider_id = $claude AND s.native_id = k.parent_native_id
      JOIN session_records a ON a.session_id = s.id AND a.spawn_anchor = 1
    WHERE s.last_ts < $floor AND strftime('%Y-%m', s.first_ts / 1000, 'unixepoch') IN (SELECT value FROM json_each($months)) LIMIT 1`)
    .get({ $claude: claude, $from: q.from, $to: q.to, $floor: floor, $months: JSON.stringify(months) }) !== undefined
}

/** The folders of the Claude logs in this range, those without a session too, with the place of the log that reaches each first. Undefined when nobody can say
 * the name of one of `used`, or, without `used`, of any. */
export function claudeNames(q: Scope, claude: number, used?: Set<number>): Map<number, { name: string; rank: number }> | undefined {
  const rows = nameFolders(q, claude)
  if (rows.some(row => !row.sure && (!used || used.has(row.id)))) return undefined
  return new Map(rows.filter(row => row.sure).map(row => [row.id, row]))
}

/** The folders with their names, most expensive first, and what each log did in them, in the order of the logs. Without `named` the names can be the
 * ones of the whole history, and folders without a session are left out: for sums that show neither. Folders of nearly one
 * cost can stand in another order: placeRows tells. `listed`: the stored folders that Claude has in its list. `merged`: the folders by their id. */
export function readRange(q: Scope, named = true): { folders: Map<number, RangeFolder>; slices: RangeSlice[]; listed: Set<number>; merged: Merged[] } | undefined {
  const merged = mergedOf(q)
  if (!merged) return undefined
  const claude = claudeOf(q)
  const pieces = merged.list.flatMap(folder => folder.pieces)
  if (named && pieces.some(piece => piece.unsure)) return undefined
  const names = new Map(pieces.filter(({ tool }) => tool === claude).map(({ project, name }) => [project, name]))
  // A log of other months that only started agents names its folder as well when those months were read before, and nobody knows whether they were.
  if (named && names.size && (q.db.prepare(`SELECT DISTINCT f.project_id id, r.own_name name FROM session_records r JOIN session_slices f ON f.folder_key = r.own_key
      WHERE r.spawn_anchor = 1`).all() as Array<{ id: number; name: string }>).some(({ id, name }) => (names.get(id) ?? name) !== name)) return undefined
  const rows = all<RangeSlice & { place: number; source: number | null; own: number | null; own_name: string | null; pieces: number; slice_name: string }>(q, `
    WITH work AS MATERIALIZED (SELECT x.session_id, x.record, x.project_id, x.provider_id, sum(x.cost_usd) cost, sum(x.calls) calls, min(x.first_ordinal) first
      FROM session_day x WHERE ${q.within('x')} GROUP BY 1, 2, 3, 4)
    SELECT w.session_id, w.record, w.project_id, w.provider_id, s.native_id, s.source_id source, sr.title, w.cost, w.calls, sl.own, sr.own_name, r.project_position place,
      (SELECT count(*) FROM report_slices o WHERE o.session_id = w.session_id AND o.project_position = r.project_position) pieces, r.name slice_name
    FROM work w CROSS JOIN sessions s ON s.id = w.session_id
      LEFT JOIN session_records sr ON sr.session_id = w.session_id AND sr.record = w.record
      LEFT JOIN session_slices sl ON sl.session_id = w.session_id AND sl.record = w.record AND sl.project_id = w.project_id
      JOIN report_slices r ON r.session_id = w.session_id AND w.first BETWEEN r.first_ordinal AND r.first_ordinal + r.turn_count - 1
    ORDER BY r.project_position, r.position`)
  const logs = q.db.prepare('SELECT count(DISTINCT record) logs FROM turns WHERE session_id = ? AND project_id = ?')
  const called = new Map<number, { name: string; several: boolean; sources: Array<number | null> }>()
  for (const row of rows) {
    // One log can have two pieces in one folder, each under a name of its own. The stored sums do not tell them apart.
    if (row.pieces > 1 && Number(logs.get(row.session_id, row.project_id)!['logs']) !== row.pieces) return undefined
    const folder = merged.of(folderKey(row))
    if (!folder?.places.has(row.place)) return undefined
    row.folder = folder.at
    row.name = row.provider_id !== claude ? row.slice_name : row.own ? row.own_name ?? row.slice_name : names.get(row.project_id)!
    // Of another tool the first session of the range names the folder.
    if (row.provider_id === claude) continue
    const first = called.get(row.place) ?? { name: row.slice_name, several: false, sources: [] }
    called.set(row.place, first)
    first.several ||= first.name !== row.slice_name
    first.sources.push(row.source)
  }
  // One store lists its sessions as their first turns in the range come in it, so the first of them can be another one here.
  if (named && [...called.values()].some(({ several, sources }) => several && (sources.includes(null) || new Set(sources).size < sources.length))) return undefined
  // The sessions that come to a folder by its name stand behind those that know its path.
  const late = (row: typeof rows[number]) => merged.list[row.folder]!.places.get(row.place)!
  const within = new Map<number, typeof rows>()
  for (const row of rows) {
    const there = within.get(row.folder)
    if (there) there.push(row)
    else within.set(row.folder, [row])
  }
  const slices = [...within.values()].flatMap(of => of.sort((a, b) => late(a) - late(b)))
  const folders = new Map<number, RangeFolder>()
  for (const { at, path, cost, pieces, namedBy, places } of byCost(q, merged.list) ?? [...merged.list].sort((a, b) => b.cost - a.cost || a.at - b.at)) {
    const idle = !places.size
    if (idle && !named) continue
    folders.set(at, { id: at, path, name: called.get(namedBy.place)?.name ?? namedBy.name, cost, ...(idle && { idle }) })
    if (idle && pieces.some(piece => normalizeAbsProjectPathKey(piece.path) === null)) return undefined
  }
  return { folders, slices, listed: new Set(names.keys()), merged: merged.list }
}

type Range = NonNullable<ReturnType<typeof readRange>>
/** The folders behind an id of the Spend screens. */
export function foldersById(range: Range): (id: string) => number[] {
  const byId = new Map<string, number[]>()
  for (const { id, name, path } of range.folders.values()) {
    const key = spendProjectIdentity({ project: name, projectPath: path }).id
    byId.set(key, [...(byId.get(key) ?? []), id])
  }
  return id => byId.get(id)!
}

/** Puts rows of folders, the dearest first, in the order of the old reports where their sums are nearly one: by what their calls add up to, and those of one
 * sum as they are read. `byTurn` as in callCost. Undefined when nobody can tell. */
export function placeRows<T>(q: Scope, range: Range, rows: T[], cost: (row: T) => number, foldersOf: (row: T) => number[], byTurn = false): T[] | undefined {
  const near = (i: number) => cost(rows[i]!) === cost(rows[i - 1]!) || close(cost(rows[i]!), cost(rows[i - 1]!))
  const known = placeKnown(q)
  const out: T[] = []
  for (let from = 0, to = 1; from < rows.length; from = to++) {
    while (to < rows.length && near(to)) to++
    if (to - from === 1) {
      out.push(rows[from]!)
      continue
    }
    const level = rows.slice(from, to).map(row => ({ row, folders: foldersOf(row) }))
    // Two folders under one id are one row, or two that look the same.
    if (q.routed || level.some(({ folders }) => folders.length > 1)) return undefined
    const placed = level.map(({ row, folders: [at] }) => ({ row, folder: range.merged[at!]!, sum: callCost(q, range.merged[at!]!.pieces, byTurn) })).sort((a, b) => b.sum - a.sum || a.folder.at - b.folder.at)
    if (placed.some(({ folder, sum }, i) => i > 0 && sum === placed[i - 1]!.sum && !known(placed[i - 1]!.folder, folder))) return undefined
    out.push(...placed.map(({ row }) => row))
  }
  return out
}
