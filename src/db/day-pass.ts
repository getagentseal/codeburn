/** The saved days made from the rows of the database, when the logs have nothing the rows do not have: on a new day, for
 * lines of a day that is saved already, or after another process wrote the file the days are saved in. The days come out as
 * the pass over every log makes them. Where that is not certain FullScanRequired says why, before anything is written. */
import type { DatabaseSync } from 'node:sqlite'
import type { DailyCache } from '../daily-cache.js'
import { normalizeAbsProjectPathKey } from '../parser.js'
import type { ClassifiedTurn, DateRange, ParsedApiCall, ProjectSummary, SessionSummary } from '../types.js'
import { hydrateDailyCache } from '../usage-aggregator.js'
import { FullScanRequired } from './full-pass.js'
import { KEPT_BY_WRITER } from './kept.js'
import { sharedNames } from './names.js'
import { tuples } from './projects.js'
import { dayKey } from './reader/range.js'

/** As far back as the days are made from rows. The machine was asleep longer, or the file of the days is gone. */
const REACH_DAYS = 14
const READ_THOUGH_KEPT = 'snapshot:read-though-kept'

/** The kept sessions of which the last pass over every log still read something. What it read is not in the rows. */
export function noteReadThoughKept(db: DatabaseSync, sessions: readonly number[]): void {
  db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)').run(READ_THOUGH_KEPT, JSON.stringify(sessions))
}

export function savedDaysFromRows(db: DatabaseSync, changedDays: ReadonlySet<number>): Promise<DailyCache> {
  return hydrateDailyCache(async range => projectsIn(db, range), true, changedDays)
}

type CallRow = [
  id: number, turn: number, provider: string, model: string, route: string | null, tsText: string | null, ts: number, input: number, output: number, reasoning: number,
  cacheWrite: number, cacheRead: number, cost: number, savings: number, supplementary: number, requests: number,
]
type TurnRow = [id: number, session: number, project: number, ordinal: number, tsText: string | null, ts: number, category: string, retries: number, hasEdits: number, continuation: number, calls: number]
type Placed = ProjectSummary & { positions: number[]; label: boolean }
type SliceRow = [project: number, position: number, session: number, first: number, turns: number, name: string, primaryProject: string | null, primaryPath: string | null, primary: number | null, nativeId: string, path: string]

/** The sessions with a call in the range, in the order of the parse and with as much of each as the day history adds up. */
function projectsIn(db: DatabaseSync, range: DateRange): ProjectSummary[] {
  const today = new Date()
  if (range.start < new Date(today.getFullYear(), today.getMonth(), today.getDate() - REACH_DAYS)) throw new FullScanRequired('days of long ago')
  const days = [dayKey(range.start), dayKey(range.end)] as const
  const left = leftToOthers(db, days)

  const calls = new Map<number, Array<[id: number, call: ParsedApiCall]>>()
  for (const [id, turn, provider, model, route, tsText, ts, inputTokens, outputTokens, reasoningTokens, cacheCreationInputTokens, cacheReadInputTokens, costUSD, savingsUSD, supplementary, requestCount]
    of tuples<CallRow>(db, `SELECT c.id, c.turn_id, p.name AS provider, m.name AS model, c.route, c.ts_text, c.ts, c.input_tokens, c.output_tokens, c.reasoning_tokens,
      c.cache_write_tokens, c.cache_read_tokens, c.cost_usd, c.savings_usd, c.supplementary, c.request_count
      FROM calls c INDEXED BY calls_day CROSS JOIN providers p ON p.id = c.provider_id CROSS JOIN models m ON m.id = c.model_id WHERE c.counted = 1 AND c.day BETWEEN ? AND ?`)(...days)) {
    const call = {
      provider, model, timestamp: tsText ?? new Date(ts).toISOString(), costUSD, savingsUSD, requestCount,
      usage: { inputTokens, outputTokens, reasoningTokens, cacheCreationInputTokens, cacheReadInputTokens },
      ...(route ? { route } : {}), ...(supplementary ? { supplementaryAccounting: true } : {}),
    } as ParsedApiCall
    const list = calls.get(turn)
    if (list) list.push([id, call])
    else calls.set(turn, [[id, call]])
  }

  const turns = new Map<number, Array<{ ordinal: number; project: number; turn: ClassifiedTurn }>>()
  for (const [id, session, project, ordinal, tsText, ts, category, retries, hasEdits, continuation, all] of tuples<TurnRow>(db, `SELECT id, session_id, project_id, ordinal, ts_text, ts,
    category, retries, has_edits, project_continuation, calls FROM turns WHERE id IN (SELECT value FROM json_each(?)) ORDER BY session_id, ordinal`)(JSON.stringify([...calls.keys()]))) {
    if (left.has(session)) continue
    // The index gives them by day, and the parse as they stood in the log.
    const assistantCalls = calls.get(id)!.sort((a, b) => a[0] - b[0]).map(([, call]) => call)
    const turn = {
      assistantCalls, category, retries, hasEdits: !!hasEdits, ...(continuation ? { projectContinuation: true } : {}),
      // Cut to the range as the parse cuts one that goes over its edge.
      timestamp: assistantCalls.length < all ? assistantCalls[0]!.timestamp : tsText ?? new Date(ts).toISOString(),
    } as ClassifiedTurn
    const list = turns.get(session)
    if (list) list.push({ ordinal, project, turn })
    else turns.set(session, [{ ordinal, project, turn }])
  }

  const shared = sharedNames(db)
  const projects = new Map<number, Placed>()
  const slices = tuples<SliceRow>(db, `SELECT r.project_position, r.position, r.session_id, r.first_ordinal, r.turn_count, r.name, r.primary_project, r.primary_path, r.is_primary, s.native_id, j.path
    FROM report_slices r JOIN sessions s ON s.id = r.session_id JOIN report_projects j ON j.position = r.project_position
    WHERE r.session_id IN (SELECT value FROM json_each(?)) ORDER BY r.project_position, r.position`)(JSON.stringify([...turns.keys()]))
  // A project known by its name alone joins the one with a folder after all of those.
  for (const label of [false, true]) for (const [, , id, first, count, name, primaryProject, primaryPath, primary, sessionId, path] of slices) {
    if (label !== !normalizeAbsProjectPathKey(path)) continue
    const own = turns.get(id)!.filter(({ ordinal }) => ordinal >= first && ordinal < first + count)
    if (!own.length) continue
    const folder = shared.get(own[0]!.project)
    if (!folder || own.some(({ project }) => project !== own[0]!.project)) throw new FullScanRequired('a project of no log')
    let project = projects.get(own[0]!.project)
    if (!project) {
      project = { ...folder.names, sessions: [], totalCostUSD: 0, positions: folder.positions, label } as unknown as Placed
      projects.set(own[0]!.project, project)
    }
    let firstTimestamp = ''
    let totalCostUSD = 0
    for (const { turn } of own) for (const { timestamp, costUSD } of turn.assistantCalls) {
      if (!firstTimestamp || timestamp < firstTimestamp) firstTimestamp = timestamp
      totalCostUSD += costUSD
    }
    project.totalCostUSD += totalCostUSD
    project.sessions.push({
      sessionId, project: name, firstTimestamp, totalCostUSD, turns: own.map(({ turn }) => turn),
      ...(primary === null ? {} : { projectSplit: { primaryProject: primaryProject!, primaryProjectPath: primaryPath!, primary: !!primary } }),
    } as SessionSummary)
  }
  return inOrder(db, [...projects.values()])
}

/** The kept sessions, which the parse does not return. It does return something of one that lost a log and has another,
 * and all of one of which a kept session counts some calls: neither can be told from the rows. */
function leftToOthers(db: DatabaseSync, days: readonly [number, number]): Set<number> {
  const kept = db.prepare(`SELECT s.id FROM sessions s JOIN providers p ON p.id = s.provider_id WHERE s.retained_since IS NOT NULL AND ${KEPT_BY_WRITER}`).all().map(row => Number(row['id']))
  if (!kept.length) return new Set()
  const noted = db.prepare('SELECT value FROM state WHERE key = ?').get(READ_THOUGH_KEPT)?.['value']
  const active = db.prepare('SELECT 1 FROM calls WHERE session_id = ? AND day BETWEEN ? AND ? LIMIT 1')
  if ((noted === undefined ? kept : JSON.parse(String(noted)) as number[]).some(id => active.get(id, ...days))) throw new FullScanRequired('a session that lost one of its logs')
  const all = new Set(kept)
  const copies = Number(db.prepare('SELECT (SELECT count(*) FROM calls) - (SELECT count(*) FROM calls WHERE counted = 1) AS n').get()!['n'])
  if (copies && db.prepare('SELECT DISTINCT session_id AS id FROM calls WHERE counted = 0 AND day BETWEEN ? AND ?').all(...days).some(row => !all.has(Number(row['id'])))) {
    throw new FullScanRequired('calls a deleted log had first')
  }
  return all
}

/** The project that cost most comes first, and of two that cost the same the one that cost more over all time. */
function inOrder(db: DatabaseSync, projects: Placed[]): ProjectSummary[] {
  const times = new Map<number, number>()
  for (const { totalCostUSD } of projects) times.set(totalCostUSD, (times.get(totalCostUSD) ?? 0) + 1)
  const cost = db.prepare(`SELECT total(t.cost_usd) AS cost FROM report_slices r JOIN sessions s ON s.id = r.session_id
    JOIN turns t ON t.session_id = r.session_id AND t.ordinal >= r.first_ordinal AND t.ordinal < r.first_ordinal + r.turn_count WHERE r.project_position = ?`)
  const ever = new Map(projects.filter(({ totalCostUSD }) => times.get(totalCostUSD)! > 1)
    .map(project => [project, project.positions.reduce((sum, position) => sum + Number(cost.get(position)!['cost']), 0)]))
  return projects.sort((a, b) => b.totalCostUSD - a.totalCostUSD || (ever.get(b) ?? 0) - (ever.get(a) ?? 0) || Number(a.label) - Number(b.label))
}
