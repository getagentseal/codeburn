// The sessions of a request, only as heavy as a report needs them. A part of a log is what one session did in one folder. The parts stand
// in the order the old reports walk them, and what is made of them goes through the code of those reports.
import { normalizeAbsProjectPathKey, summarizeProject } from '../../parser.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../../types.js'
import { byCost, readMerged } from './merged.js'
import { all, type Scope } from './models.js'

export type Part = {
  /** Place of the folder and of the log in it, in the order of a read of everything. */
  folder: number; place: number
  session: number; native: string; tool: string; record: number
  /** The turns of the session this part holds. */
  first: number; turns: number
  name: string; title: string | null; cwd: string | null
  project: string; path: string
  /** Whether the folder is the one the log lies in, and the agent whose log it is. */
  own: number; agent: string | null
}

/** The parts of these sessions, in walking order. */
export function readParts(q: Scope, sessions: Iterable<number>): Part[] {
  return all<Part>({ ...q, args: {} }, `SELECT r.project_position folder, r.position place, r.session_id session, s.native_id native, p.name tool, coalesce(t.record, 0) record,
      r.first_ordinal first, r.turn_count turns, r.name, sr.title, s.working_directory cwd, j.name project, j.path,
      coalesce(sl.own, 0) own, r.agent_id agent
    FROM json_each($sessions) x CROSS JOIN report_slices r ON r.session_id = x.value CROSS JOIN sessions s ON s.id = r.session_id
    CROSS JOIN providers p ON p.id = s.provider_id CROSS JOIN report_projects j ON j.position = r.project_position
    LEFT JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal
    LEFT JOIN session_records sr ON sr.session_id = r.session_id AND sr.record = t.record
    LEFT JOIN session_slices sl ON sl.session_id = r.session_id AND sl.record = t.record AND sl.project_id = t.project_id
    ORDER BY 1, 2`, { $sessions: JSON.stringify([...new Set(sessions)]) })
}

/** Finds the part a turn belongs to. */
export function partFinder<P extends Pick<Part, 'session' | 'first' | 'turns'>>(parts: P[]): (session: number, ordinal: number) => P | undefined {
  const bySession = new Map<number, P[]>()
  for (const part of parts) {
    const list = bySession.get(part.session)
    if (list) list.push(part)
    else bySession.set(part.session, [part])
  }
  return (session, ordinal) => bySession.get(session)?.find(({ first, turns }) => ordinal >= first && ordinal < first + turns)
}

const NOTHING: never[] = []
const NO_TOKENS: ParsedApiCall['usage'] = {
  inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, webSearchRequests: 0,
}

/** A call, or several of them added up. */
export const thinCall = (call: Pick<ParsedApiCall, 'provider' | 'model' | 'timestamp' | 'costUSD'> & Partial<ParsedApiCall>): ParsedApiCall => ({
  usage: NO_TOKENS, tools: NOTHING, mcpTools: NOTHING, skills: NOTHING, subagentTypes: NOTHING, bashCommands: NOTHING,
  hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', deduplicationKey: '', ...call,
})

const EMPTY = Object.freeze({})
export const thinSession = (session: Pick<SessionSummary, 'sessionId' | 'project' | 'turns' | 'totalCostUSD'> & Partial<SessionSummary>): SessionSummary => ({
  firstTimestamp: '', lastTimestamp: '', totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, totalCacheReadTokens: 0,
  totalCacheWriteTokens: 0, apiCalls: 0, modelBreakdown: EMPTY, toolBreakdown: EMPTY, mcpBreakdown: EMPTY, bashBreakdown: EMPTY,
  categoryBreakdown: EMPTY as SessionSummary['categoryBreakdown'], skillBreakdown: EMPTY, subagentBreakdown: EMPTY, ...session,
})

/** The folders with their sessions, put together across tools, the dearest first. Undefined when nobody can say where a session belongs or which folder
 * comes first. `anchors`: sessions without work here that others hang on, by folder. */
export function thinProjects<P extends Part>(q: Scope, parts: P[], sessionOf: (part: P) => SessionSummary | undefined, anchors?: Map<number, SessionSummary[]>): ProjectSummary[] | undefined {
  const sessions = new Map<number, SessionSummary[]>()
  for (const part of parts) {
    const session = sessionOf(part)
    if (!session) continue
    const there = sessions.get(part.folder)
    if (there) there.push(session)
    else sessions.set(part.folder, [session])
  }
  const folders = readMerged(q)
  const ranked = folders && byCost(q, folders.list)
  if (!ranked) return undefined
  const list = ranked.map(({ name, path, pieces }) => ({ name, path, places: pieces.map(({ place }) => place) }))
  const listed = new Set(list.flatMap(({ places }) => places))
  if ([...sessions.keys()].some(place => !listed.has(place))) return undefined
  // A session that others hang on can stand in a folder in which nobody worked in the request.
  for (const place of anchors?.keys() ?? []) {
    if (listed.has(place)) continue
    const { project, path } = parts.find(({ folder }) => folder === place)!
    const key = normalizeAbsProjectPathKey(path)
    const same = key === null ? undefined : list.find(folder => normalizeAbsProjectPathKey(folder.path) === key)
    if (same) same.places.push(place)
    else list.push({ name: project, path, places: [place] })
  }
  return list.map(({ name, path, places }) =>
    summarizeProject(name, path, places.flatMap(place => sessions.get(place) ?? []), places.flatMap(place => anchors?.get(place) ?? [])))
}
