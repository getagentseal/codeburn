// The folders of a request as the old reports have them: every tool lists its own, and those of one path are put together
// (mergeProjectsByCrossProviderKey in src/parser.ts, which does it here too, on the same names, paths and working folders).
import { mergeProjectsByCrossProviderKey, normalizeAbsProjectPathKey, summarizeProject } from '../../parser.js'
import type { SessionSummary } from '../../types.js'
import { claudeOf, nameFolders } from './folders.js'
import { all, close, foldersMove, type Scope, type Slot } from './models.js'

/** A folder as one tool lists it. `place` is its place in a read of everything, `rank` the place of the log of Claude that reaches it first. */
export type Piece = { project: number; tool: number; place: number; rank: number; name: string; path: string; cost: number; idle?: true; unsure?: true }
/** The pieces of one folder, in the order their sessions stand in. `at`: its place before the folders are put in the order of their costs, `places`: those of
 * its pieces with work, `namedBy`: the one that gives it name and path. `byPath`: whether it has one. */
export type Merged = { at: number; name: string; path: string; cost: number; pieces: Piece[]; places: Map<number, number>; namedBy: Piece; byPath: boolean; unsure: boolean }
/** `of` finds the folder of a stored one and a tool by its folderKey. */
export type Folders = { list: Merged[]; of: (key: string) => Merged | undefined }

export const folderKey = (row: { project_id: number; provider_id: number }) => `${row.project_id} ${row.provider_id}`
const NOTHING: never[] = []

/** Undefined when a report of just these days would put a call in another folder than the database, or when nobody can say what it puts together. */
export function readMerged(q: Scope): Folders | undefined {
  if (q.moved || foldersMove(q)) return undefined
  const claude = claudeOf(q)
  const work = new Map<string, { project_id: number; provider_id: number; cost: number }>()
  for (const row of all<Slot & { project_id: number; cost: number }>(q, `SELECT d.project_id, d.provider_id, ${q.routed ? 'd.model_id, d.route, d.billing' : "0 model_id, '' route, '' billing"},
      sum(d.cost_usd) cost FROM day_totals d WHERE ${q.within('d')} GROUP BY 1, 2, 3, 4, 5`)) {
    const there = work.get(folderKey(row)) ?? { project_id: row.project_id, provider_id: row.provider_id, cost: 0 }
    work.set(folderKey(row), there)
    if (q.keep(row)) there.cost += row.cost
  }

  const pieces: Piece[] = []
  const twice = new Map<string, Piece[]>()
  const placeOf = new Map<string, number>()
  for (const row of q.db.prepare(`SELECT j.position place, j.name, j.path, t.project_id project, s.provider_id tool FROM report_projects j
      CROSS JOIN report_slices r ON r.project_position = j.position AND r.position = (SELECT min(x.position) FROM report_slices x WHERE x.project_position = j.position)
      CROSS JOIN sessions s ON s.id = r.session_id CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal ORDER BY 1`).all() as unknown as Array<Omit<Piece, 'rank' | 'cost'>>) {
    const key = folderKey({ project_id: row.project, provider_id: row.tool })
    placeOf.set(key, row.place)
    const there = work.get(key)
    if (!there) continue
    const piece = { ...row, rank: Infinity, cost: there.cost }
    const same = twice.get(key)
    if (same) same.push(piece)
    else twice.set(key, [piece])
    pieces.push(piece)
  }
  if (twice.size !== work.size) return undefined
  for (const same of twice.values()) {
    if (same.length < 2) continue
    // A tool lists a folder twice when it found it by two paths, or by its path and by its name alone. Not every one is in this range.
    const used = new Set(all<{ place: number }>(q, `SELECT DISTINCT r.project_position place FROM (SELECT DISTINCT x.session_id, x.record FROM session_day x
        WHERE ${q.within('x')} AND x.project_id = $project AND x.provider_id = $tool) w CROSS JOIN report_slices r ON r.session_id = w.session_id
      CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = w.record AND t.project_id = $project`,
      { $project: same[0]!.project, $tool: same[0]!.tool }).map(row => row.place))
    for (const piece of same) if (!used.has(piece.place)) pieces.splice(pieces.indexOf(piece), 1)
    for (const piece of same.filter(({ place }) => used.has(place)).slice(1)) piece.cost = 0
  }

  if (q.asks(claude)) {
    const own = new Map(pieces.filter(({ tool }) => tool === claude).map(piece => [piece.project, piece]))
    const pathOf = q.db.prepare('SELECT path FROM projects WHERE id = ?')
    for (const { id, name, rank, sure } of nameFolders(q, claude)) {
      const piece = own.get(id)
      if (piece) Object.assign(piece, sure ? { name, rank } : { unsure: true })
      // A log that only started agents has its folder in the list too.
      else pieces.push({ project: id, tool: claude, place: placeOf.get(folderKey({ project_id: id, provider_id: claude })) ?? -1, rank, name, path: String(pathOf.get(id)!['path']), cost: 0, idle: true, ...(!sure && { unsure: true }) })
    }
  }
  pieces.sort((a, b) => Number(b.tool === claude) - Number(a.tool === claude) || (a.rank === b.rank ? 0 : a.rank - b.rank) || a.place - b.place)

  const worked = workingFolders(q, pieces.filter(({ idle, path }) => !idle && normalizeAbsProjectPathKey(path) === null))
  const list = merge(pieces, worked)
  // Whether the report knows a folder without work hangs on the other logs of its month. It must not change where the others go.
  if (pieces.some(({ idle, unsure }) => idle && unsure)) {
    const told = (folders: Merged[]) => JSON.stringify(folders.flatMap(({ name, path, pieces: [...all] }) => all.filter(({ idle }) => !idle).map(({ place }, i, [first]) => [name, path, place, first!.place, i])))
    if (told(list) !== told(merge(pieces.filter(({ idle, unsure }) => !idle || !unsure), worked))) return undefined
  }
  const byKey = new Map<string, Merged>()
  for (const folder of list) for (const { project, tool } of folder.pieces) {
    const key = folderKey({ project_id: project, provider_id: tool })
    // The stored sums do not tell two folders apart that the tool has under one path.
    if ((byKey.get(key) ?? folder) !== folder) return undefined
    byKey.set(key, folder)
  }
  return { list, of: key => byKey.get(key) }
}

/** A folder known only by a name goes to the one its first session with a working folder names. By place, the sessions with work in the request. */
function workingFolders(q: Scope, pieces: Piece[]): Map<number, SessionSummary[]> {
  const out = new Map<number, SessionSummary[]>()
  if (!pieces.length) return out
  const wanted = new Set(pieces.map(({ place }) => place))
  for (const { place, folder, tool } of all<{ place: number; folder: string; tool: string }>(q, `SELECT DISTINCT r.project_position place, r.position, s.working_directory folder, p.name tool
      FROM (SELECT DISTINCT x.session_id, x.record, x.project_id FROM session_day x WHERE ${q.within('x')} AND x.project_id IN (SELECT value FROM json_each($folders))) w
      CROSS JOIN sessions s ON s.id = w.session_id AND s.working_directory IS NOT NULL CROSS JOIN providers p ON p.id = s.provider_id
      CROSS JOIN report_slices r ON r.session_id = w.session_id CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = w.record AND t.project_id = w.project_id
    ORDER BY 1, 2`, { $folders: JSON.stringify([...new Set(pieces.map(({ project }) => project))]) })) {
    if (!wanted.has(place)) continue
    const session = { workingDirectory: folder, turns: [{ assistantCalls: [{ provider: tool }] }] } as unknown as SessionSummary
    const there = out.get(place)
    if (there) there.push(session)
    else out.set(place, [session])
  }
  return out
}

function merge(pieces: Piece[], worked: Map<number, SessionSummary[]>): Merged[] {
  const pieceOf = new Map<SessionSummary, Piece>()
  const listed = pieces.map(piece => {
    // What stands for the piece goes wherever its sessions go.
    const mark = {} as SessionSummary
    pieceOf.set(mark, piece)
    return { ...summarizeProject(piece.name, piece.path, NOTHING), sessions: worked.get(piece.place) ?? NOTHING, subagentAnchors: [mark] }
  })
  return [...mergeProjectsByCrossProviderKey(listed.map(project => ({ ...project, sessions: [...project.sessions] })))].map(([key, { project, projectPath, subagentAnchors }], at) => {
    const own = subagentAnchors!.map(mark => pieceOf.get(mark)!)
    return {
      at, name: project, path: projectPath, cost: own.reduce((sum, { cost }) => sum + cost, 0), pieces: own,
      places: new Map(own.filter(({ idle }) => !idle).map(({ place }, i) => [place, i])),
      byPath: key.startsWith('path:'),
      namedBy: own.find(piece => piece.path === projectPath && piece.name === project)!,
      unsure: own.some(piece => piece.unsure && !piece.idle),
    }
  })
}

/** The dearest folder first. Undefined when the database cannot tell which of two comes first. */
export function byCost(q: Scope, folders: Merged[]): Merged[] | undefined {
  const ranked = [...folders].sort((a, b) => b.cost - a.cost || a.at - b.at)
  for (let i = 0; i < ranked.length;) {
    let end = i + 1
    while (end < ranked.length && close(ranked[end]!.cost, ranked[end - 1]!.cost)) end++
    if (end - i > 1) {
      const level = settleCosts(q, ranked.slice(i, end))
      if (!level) return undefined
      ranked.splice(i, level.length, ...level)
    }
    i = end
  }
  return ranked
}

/** Folders of nearly one cost in the order of the old reports. Those add call by call, which decides here too. Of one sum the folder that is read first
 * comes first, if that is known. */
export function settleCosts(q: Scope, level: Merged[]): Merged[] | undefined {
  if (q.routed) return undefined
  const known = placeKnown(q)
  const sums = new Map(level.map(folder => [folder, callCost(q, folder.pieces)]))
  const placed = [...level].sort((a, b) => sums.get(b)! - sums.get(a)! || a.at - b.at)
  return placed.some((folder, i) => i > 0 && sums.get(folder) === sums.get(placed[i - 1]!) && !known(placed[i - 1]!, folder)) ? undefined : placed
}

/** Whether a report of just these days reads two folders in the order of a read of everything. A folder of another tool with work outside of them can come
 * later there. Two that one log of Claude reaches first stand in the order of its turns on these days, which can be another one than before. */
export function placeKnown(q: Scope): (a: Merged, b: Merged) => boolean {
  const claude = claudeOf(q)
  const outside = q.db.prepare(`SELECT 1 FROM session_day x WHERE x.project_id = $project AND x.provider_id = $provider AND NOT (${q.within('x')}) LIMIT 1`)
  const whole = (folder: Merged) => folder.pieces.every(({ idle, project, tool }) => idle || !outside.get({ ...q.args, $project: project, $provider: tool }))
  // Its first piece gives a folder its place. Those of Claude come first, and folders with a path before those with a name alone.
  const ofClaude = ({ pieces: [first] }: Merged) => first!.tool === claude
  return (a, b) => ![a, b].some(({ unsure, pieces: [first] }) => unsure || first!.unsure) && (a.byPath !== b.byPath
    || (ofClaude(a) && ofClaude(b) ? a.pieces[0]!.rank !== b.pieces[0]!.rank : ofClaude(a) || ofClaude(b)) || whole(a) && whole(b))
}

/** What the calls of these pieces cost, added up like a report does: call by call to sessions, those to pieces and all together. With `byTurn` like the
 * report by branch does: to turns, those to sessions and all together. */
export function callCost(q: Scope, pieces: Piece[], byTurn = false): number {
  const calls = q.db.prepare(`SELECT r.position, ${byTurn ? 't.ordinal' : '0'} turn, c.cost_usd cost FROM report_slices r
    CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal >= r.first_ordinal AND t.ordinal < r.first_ordinal + r.turn_count
    CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = t.id WHERE r.project_position = $place AND c.counted = 1 AND ${q.within('c')} ORDER BY r.position, t.ordinal, c.id`)
  let total = 0
  for (const { idle, place } of pieces) {
    if (idle) continue
    let folder = 0
    let session = 0
    let turn = 0
    let last: { position: number; turn: number } | undefined
    for (const row of [...calls.all({ ...q.args, $place: place }), undefined] as Array<{ position: number; turn: number; cost: number } | undefined>) {
      if (last && (row?.position !== last.position || row.turn !== last.turn)) {
        session += turn
        turn = 0
      }
      if (last && row?.position !== last.position) {
        if (byTurn) total += session
        else folder += session
        session = 0
      }
      if (row) turn += row.cost
      last = row
    }
    if (!byTurn) total += folder
  }
  return total
}
