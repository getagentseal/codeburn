// The pull requests of the status payload with their totals. Sessions with links of their own are read turn by turn. Of every other session
// only the sums, the commands that say something about a pull request and its first long prompt are read. The rules are the ones of the
// old way, on the same objects: correlateCrossProviderPrSessions and buildPrAttribution.
// Null: there are none. Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import type { PullRequestsPayload } from '../../menubar-json.js'
import { buildSessionSummary, correlateCrossProviderPrSessions, mergeProjectSplits, normalizeProjectPathKey } from '../../parser.js'
import { ghPrCommands } from '../../pr-signals.js'
import { buildPrAttribution, pullRequestsPayload } from '../../sessions-report.js'
import type { ClassifiedTurn, ParsedApiCall, SessionSummary } from '../../types.js'
import { each } from '../rows.js'
import { claudeOf, parentUnsure } from './folders.js'
import { all, foldersMove, openScope, type FastRequest, type Scope } from './models.js'
import { keptCommands, readCommands, type Command } from './pr-commands.js'
import { partFinder, readParts, thinCall, thinProjects, thinSession, type Part } from './parts.js'

/** One kind of work of one model in one part of a log. */
type Sum = {
  session: number; model: number; category: string; calls: number; cost: number; savings: number
  ordinal: number; call: number; at: number; last: number
}
type Told = Part & { sums: Sum[]; commands: Command[]; summary?: SessionSummary; times?: Times }
/** The first and the last time of a part as its tool wrote them, where that is not the usual way. */
type Times = { first: string; last: string }
type Header = {
  session: number; record: number; tool: string; native: string; parent: string | null; sidechain: number; type: string | null
  description: string | null; anchor: number; ownName: string | null; ownKey: string | null; first: number; last: number
}

const MINUTE_MS = 60_000
const LAUNCH_WINDOW_MS = 15 * MINUTE_MS
const PROMPT_MIN = 80
const PROMPT_PREFIX = 160
/** A link another session lent is found again for every period. */
const OWN_LINKS = "how NOT IN ('working-directory', 'launcher-prompt', 'cross-tool')"
const iso = (ms: number) => new Date(ms).toISOString()
const list = (ids: Iterable<unknown>) => JSON.stringify([...ids])
const oneSpace = (text: string) => text.replace(/\s+/g, ' ').trim()

export function fastPullRequests(db: DatabaseSync, request: FastRequest, now = new Date()): PullRequestsPayload | null | undefined {
  // The list is for all tools together. With one chosen the payload has none.
  if ((request.provider ?? 'all') !== 'all') return null
  if (request.days || request.moved) return undefined
  const q = openScope(db, request)
  if (!q) return undefined
  const { range } = request

  const linked = new Set(all<{ id: number }>({ ...q, args: {} }, `SELECT session_id id FROM pr_links WHERE turn_id IS NOT NULL AND ${OWN_LINKS}
    UNION SELECT r.session_id FROM report_slices r WHERE EXISTS (SELECT 1 FROM report_prs p WHERE p.project_position = r.project_position AND p.position = r.position)`).map(row => row.id))
  if (!linked.size) return null

  const sums = all<Sum>(q, `SELECT d.session_id session, d.model_id model, d.category, sum(d.calls) calls, sum(d.cost_usd) cost, sum(d.savings_usd) savings,
      min(d.first_ordinal) ordinal, min(d.first_call_id) call, min(d.first_ts) at, max(d.last_ts) last
    FROM session_day d WHERE ${q.within('d')} GROUP BY d.session_id, d.record, d.project_id, d.model_id, d.category`)
  if (!sums.length) return null
  // A call from the future is in the sums and not in the report.
  if (sums.some(sum => sum.last > now.getTime()) || foldersMove(q) || parentUnsure(q, claudeOf(q))) return undefined
  const active = new Set(sums.map(({ session }) => session))
  const said = keptCommands(q, active)

  // A parent without work in the period still lends its links. The caches of the old way hold whole months, and it reads one more on each side.
  const headers = readHeaders(q, new Set([...active, ...linked]))
  const from = Date.UTC(range.start.getUTCFullYear(), range.start.getUTCMonth() - 1, 1)
  const to = Date.UTC(range.end.getUTCFullYear(), range.end.getUTCMonth() + 1, 1)
  const parts: Told[] = readParts(q, new Set([...active, ...linked])).map(part => ({ ...part, sums: [], commands: [] }))
  const partOf = partFinder(parts)
  for (const sum of sums) {
    const part = partOf(sum.session, sum.ordinal)
    if (!part) return undefined
    part.sums.push(sum)
  }
  const headerOf = (part: Part) => headers.get(`${part.session} ${part.record}`)!
  const present = new Set(parts.filter(part => part.sums.length).map(part => `${part.session} ${part.record}`))
  // It stands in the folder its log lies in, also when it never worked there.
  const anchors = [...groups(parts.filter(part => linked.has(part.session) && !present.has(`${part.session} ${part.record}`)
    && headerOf(part).anchor && headerOf(part).last >= from && headerOf(part).first < to)).values()].map(group => group.find(part => part.own) ?? group[0]!)
  const own = parts.filter(part => part.sums.length && linked.has(part.session))
  if (!own.length && !anchors.length) return null

  readTimes(q, said.filter(({ otherTimes }) => otherTimes).map(({ session }) => session), partOf)
  for (const row of readCommands(q, said)) partOf(row.session, row.ordinal)?.commands.push(row)
  const links = readLinks(q, [...own, ...anchors])
  const real = readTurns(q, own.map(part => part.session))
  for (const group of groups(own).values()) linkedSessions(group, q, links, real, headerOf(group[0]!))
  for (const part of parts) if (part.sums.length && !part.summary) part.summary = plainSession(part, q, headerOf(part))
  splitSessions(parts)
  if (parts.some(part => part.times && part.summary?.projectSplit)) return undefined

  // Who launched whom: another tool's first long prompt stands in a command of a session that works on a pull request.
  const parents = new Set([...own, ...anchors].map(part => part.native))
  const evidence = parts.filter(part => part.summary && (part.summary.prLinks?.length || (part.summary.parentSessionId && parents.has(part.summary.parentSessionId))))
  readLaunches(q, parts, evidence, partOf)

  const lent = new Map<number, SessionSummary[]>()
  for (const part of anchors) {
    const anchor = anchorSession(part, q, links, headerOf(part))
    if (!anchor) continue
    const { folder } = part.own ? part : parts.find(({ path }) => normalizeProjectPathKey(path) === headerOf(part).ownKey) ?? part
    const there = lent.get(folder)
    if (there) there.push(anchor)
    else lent.set(folder, [anchor])
  }
  const projects = thinProjects(q, parts, part => part.summary, lent)
  if (!projects) return undefined
  correlateCrossProviderPrSessions(projects)

  // The parts of one session are put in order by their turns, so all of them are read when one has joined.
  const joined = [...groups(parts.filter(part => part.summary && !linked.has(part.session))).values()].filter(group => group.some(part => part.summary!.prLinks?.length)).flat()
  const turns = readTurns(q, joined.map(part => part.session))
  for (const part of joined) {
    const { summary } = part
    summary!.turns = turnsOf(part, turns)
    if (!summary!.turns.length) return undefined
    if (summary!.prLinks?.length) summary!.turns[0]!.prRefs = summary!.prLinks
  }
  const sessions = mergeProjectSplits(projects)
  if (!openedAlone(q, sessions)) return undefined
  return pullRequestsPayload(buildPrAttribution(sessions)) ?? null
}

/** The rows show a time as the tool wrote it, and the first of such texts is the first by letters. The sums do not have them. */
function readTimes(q: Scope, sessions: number[], partOf: (session: number, ordinal: number) => Told | undefined): void {
  if (!sessions.length) return
  for (const row of each(q.db.prepare(`SELECT c.session_id session, t.ordinal, coalesce(c.ts_text, c.ts) at FROM json_each($sessions) x CROSS JOIN calls c INDEXED BY calls_session ON c.session_id = x.value
      CROSS JOIN turns t ON t.id = c.turn_id WHERE c.counted = 1 AND ${q.within('c')}`), { ...q.args, $sessions: list(sessions) })) {
    const part = partOf(row.session as number, row.ordinal as number)
    if (!part) continue
    const at = typeof row.at === 'number' ? iso(row.at) : row.at as string
    if (!part.times) part.times = { first: at, last: at }
    else if (at < part.times.first) part.times.first = at
    else if (at > part.times.last) part.times.last = at
  }
}

function readHeaders(q: Scope, sessions: Set<number>): Map<string, Header> {
  const rows = all<Header>({ ...q, args: {} }, `SELECT s.id session, sr.record, p.name tool, s.native_id native, sr.parent_native_id parent, s.is_sidechain sidechain, sr.agent_type type,
      s.agent_description description, sr.spawn_anchor anchor, sr.own_name ownName, sr.own_key ownKey, s.first_ts first, s.last_ts last
    FROM json_each($sessions) x CROSS JOIN sessions s ON s.id = x.value CROSS JOIN session_records sr ON sr.session_id = s.id CROSS JOIN providers p ON p.id = s.provider_id`, { $sessions: list(sessions) })
  return new Map(rows.map(row => [`${row.session} ${row.record}`, row]))
}

/** What a session is to others: the same for a session read turn by turn and for one of sums. */
function family(part: Part, header: Header): Partial<SessionSummary> {
  return {
    ...(part.cwd && { workingDirectory: part.cwd }),
    ...(part.agent && { agentId: part.agent }),
    ...(header.type && { agentType: header.type }),
    ...(header.sidechain && { isSidechain: true, agentDescription: (header.description ?? '').trim() }),
    ...(header.sidechain && header.parent && { parentSessionId: header.parent }),
  }
}

/** Commands in the order they ran, one list for each call. */
function byCall(commands: Command[]): Command[][] {
  commands.sort((a, b) => a.ordinal - b.ordinal || a.call - b.call || a.step - b.step || a.position - b.position)
  const calls: Command[][] = []
  for (const row of commands) {
    if (calls.at(-1)?.[0]!.call === row.call) calls.at(-1)!.push(row)
    else calls.push([row])
  }
  return calls
}

/** A turn that carries commands or a time, and no work of its own. */
const silentTurn = (tool: string, native: string, turnAt: number, at: number, commands: Command[]): ClassifiedTurn => ({
  userMessage: '', timestamp: iso(turnAt), sessionId: native, category: '' as ClassifiedTurn['category'], retries: 0, hasEdits: false,
  assistantCalls: [thinCall({ provider: tool, model: '', timestamp: iso(at), costUSD: 0, supplementaryAccounting: true, ...(commands.length > 0 && { toolSequence: [commands.map(({ item }) => item)] }) })],
})

function plainSession(part: Told, q: Scope, header: Header): SessionSummary {
  const { tool, native } = part
  part.sums.sort((a, b) => a.ordinal - b.ordinal || a.call - b.call)
  let first = Infinity
  let last = -Infinity
  let cost = 0
  let savings = 0
  let calls = 0
  const turns = part.sums.map((sum): ClassifiedTurn => {
    first = Math.min(first, sum.at)
    last = Math.max(last, sum.last)
    cost += sum.cost
    savings += sum.savings
    calls += sum.calls
    return {
      userMessage: '', timestamp: iso(sum.at), sessionId: native, category: sum.category as ClassifiedTurn['category'], retries: 0, hasEdits: false,
      assistantCalls: [thinCall({
        provider: tool, model: q.models.get(sum.model)!, timestamp: iso(sum.at), costUSD: sum.cost, savingsUSD: sum.savings,
        ...(sum.calls > 0 ? { requestCount: sum.calls } : { supplementaryAccounting: true }),
      })],
    }
  })
  for (const rows of byCall(part.commands)) turns.push(silentTurn(tool, native, rows[0]!.turnAt, rows[0]!.at, rows))
  // The parts of a session that worked in several folders are added up from their turns.
  turns.push(silentTurn(tool, native, last, last, []))
  return thinSession({
    sessionId: native, project: part.name, turns, totalCostUSD: cost, totalSavingsUSD: savings, apiCalls: calls,
    firstTimestamp: part.times?.first ?? iso(first), lastTimestamp: part.times?.last ?? iso(last), ...family(part, header),
  })
}

/** The parts of a session of one log that worked in several folders in this period belong together. The dearest is the first. */
function splitSessions(parts: Told[]): void {
  for (const group of groups(parts.filter(part => part.summary)).values()) {
    for (const { summary } of group) delete summary!.projectSplit
    if (group.length < 2) continue
    const best = group.reduce((a, b) => b.summary!.totalCostUSD > a.summary!.totalCostUSD ? b : a)
    for (const part of group) part.summary!.projectSplit = { primaryProject: best.name, primaryProjectPath: best.path, primary: part === best }
  }
}

function groups<P extends Part>(parts: P[]): Map<string, P[]> {
  const out = new Map<string, P[]>()
  for (const part of parts) {
    const key = `${part.session} ${part.record}`
    const group = out.get(key)
    if (group) group.push(part)
    else out.set(key, [part])
  }
  return out
}

type Links = { transcript: string[]; spawns?: Record<string, string[]>; agents?: Record<string, string>; unpaired?: string[] }

/** The links the log of a session holds, those that were in force when it launched each agent, and its agents. */
function readLinks(q: Scope, parts: Part[]): Map<string, Links> {
  const out = new Map<string, Links>()
  const prs = q.db.prepare('SELECT spawn_key, url FROM report_prs WHERE project_position = ? AND position = ? ORDER BY spawn_key, ordinal')
  const agents = q.db.prepare('SELECT agent_id, tool_use_id, ambiguous FROM agent_spawn_links WHERE parent_session_id = ?')
  // Every part of a log holds the same.
  for (const [key, [part]] of groups(parts)) {
    const links: Links = { transcript: [] }
    for (const { spawn_key: spawn, url } of prs.all(part!.folder, part!.place) as Array<{ spawn_key: string; url: string | null }>) {
      if (!spawn) links.transcript.push(url!)
      else {
        const urls = (links.spawns ??= Object.create(null) as Record<string, string[]>)[spawn] ??= []
        if (url !== null) urls.push(url)
      }
    }
    for (const { agent_id: agent, tool_use_id: launch, ambiguous } of agents.all(part!.session) as Array<{ agent_id: string; tool_use_id: string; ambiguous: number }>) {
      if (ambiguous) (links.unpaired ??= []).push(agent)
      else (links.agents ??= Object.create(null) as Record<string, string>)[agent] = launch
    }
    out.set(key, links)
  }
  return out
}

const linkFields = (links: Links): Partial<SessionSummary> => ({
  ...(links.spawns && { spawnPrSets: links.spawns }), ...(links.agents && { agentSpawnLinks: links.agents }), ...(links.unpaired && { ambiguousSpawnAgentIds: links.unpaired }),
})

type Turns = Map<number, Array<{ ordinal: number; turn: ClassifiedTurn }>>
type TurnRow = { id: number; session: number; ordinal: number; at: number; text: string | null; category: string; continued: number; message: string | null }

/** The turns of these sessions that worked in the period, with their calls in it. */
function readTurns(q: Scope, ids: number[]): Turns {
  const out: Turns = new Map()
  if (!ids.length) return out
  const sessions = { $sessions: list(new Set(ids)) }
  const rows = new Map<number, ClassifiedTurn>()
  for (const row of all<TurnRow>(q, `SELECT t.id, t.session_id session, t.ordinal, t.ts at, t.ts_text text, t.category, t.project_continuation continued,
      CASE WHEN instr(t.user_message, '/pull/') THEN t.user_message END message
    FROM turns t WHERE t.session_id IN (SELECT value FROM json_each($sessions)) AND EXISTS (SELECT 1 FROM calls c WHERE c.turn_id = t.id AND c.counted = 1 AND ${q.within('c')})
    ORDER BY t.session_id, t.ordinal`, sessions)) {
    const turn: ClassifiedTurn = {
      userMessage: row.message ?? '', timestamp: row.text ?? iso(row.at), sessionId: '', category: row.category as ClassifiedTurn['category'], retries: 0, hasEdits: false,
      assistantCalls: [], ...(row.continued && { projectContinuation: true }),
    }
    rows.set(row.id, turn)
    const there = out.get(row.session)
    if (there) there.push({ ordinal: row.ordinal, turn })
    else out.set(row.session, [{ ordinal: row.ordinal, turn }])
  }
  type Call = [turn: number, id: number, at: number, text: string | null, model: number, cost: number, savings: number, supplementary: number, requests: number]
  const statement = q.db.prepare(`SELECT c.turn_id turn, c.id, c.ts at, c.ts_text text, c.model_id model, c.cost_usd cost, c.savings_usd savings, c.supplementary, c.request_count requests
    FROM calls c WHERE c.session_id IN (SELECT value FROM json_each($sessions)) AND c.counted = 1 AND ${q.within('c')} ORDER BY c.turn_id, c.id`)
  statement.setReturnArrays?.(true)
  for (const row of statement.all({ ...q.args, ...sessions }) as unknown as Call[]) {
    const [turn, id, at, text, model, cost, savings, supplementary, requests] = Array.isArray(row) ? row : Object.values(row) as Call
    rows.get(turn)!.assistantCalls.push(thinCall({
      provider: '', model: q.models.get(model)!, timestamp: text ?? iso(at), costUSD: cost, savingsUSD: savings, deduplicationKey: String(id),
      ...(supplementary ? { supplementaryAccounting: true } : requests !== 1 && { requestCount: requests }),
    }))
  }
  // A turn that began before the period, or goes on after it, begins with its first call in it.
  const before = q.db.prepare('SELECT turn_id turn FROM calls WHERE session_id = ? AND ts < ? AND counted = 1 ORDER BY ts DESC LIMIT 1')
  const after = q.db.prepare('SELECT turn_id turn FROM calls WHERE session_id = ? AND ts > ? AND counted = 1 ORDER BY ts LIMIT 1')
  for (const session of out.keys()) for (const cut of [before.get(session, q.range.start.getTime()), after.get(session, q.range.end.getTime())]) {
    const turn = cut && rows.get(cut.turn as number)
    if (turn) turn.timestamp = turn.assistantCalls[0]!.timestamp
  }
  for (const { turn, url } of all<{ turn: number; url: string }>({ ...q, args: {} }, `SELECT turn_id turn, url FROM pr_links WHERE session_id IN (SELECT value FROM json_each($sessions))
    AND turn_id IS NOT NULL AND ${OWN_LINKS} ORDER BY id`, sessions)) {
    const named = rows.get(turn)
    if (named) (named.prRefs ??= []).push(url)
  }
  return out
}

/** The pull requests in force when the period began: those of the last turn that named one before the first turn that began in the period or
 * after it. The parts of a log that worked in several folders are stored one after the other, so the times tell the order. */
function carriedInto(q: Scope, session: number, record: number): string[] {
  // A turn that goes on in another folder is stored in parts, which have its time in common.
  const start = q.range.start.getTime()
  const first = (but: number) => q.db.prepare(`SELECT t.ts at FROM calls c INDEXED BY calls_session CROSS JOIN turns t ON t.id = c.turn_id
    WHERE c.session_id = ? AND c.ts >= ? AND c.counted = 1 AND t.record = ? AND t.ts <> ? ORDER BY c.ts, c.id LIMIT 1`).get(session, start, record, but) as { at: number } | undefined
  let next = first(-1)
  if (next && q.db.prepare(`SELECT 1 FROM turns t CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = t.id
    WHERE t.session_id = ? AND t.record = ? AND t.ts = ? AND c.ts < ? AND c.counted = 1 LIMIT 1`).get(session, record, next.at, start)) next = first(next.at)
  if (!next) return []
  return q.db.prepare(`SELECT l.url FROM pr_links l WHERE l.turn_id = (SELECT t.id FROM pr_links k JOIN turns t ON t.id = k.turn_id
    WHERE k.session_id = ? AND t.record = ? AND t.ts < ? AND k.${OWN_LINKS} ORDER BY t.ts DESC, t.project_continuation DESC, t.ordinal DESC LIMIT 1) ORDER BY l.id`).all(session, record, next.at).map(row => row.url as string)
}

/** The turns of one part, with the tool and the commands of its calls. */
function turnsOf(part: Told, turns: Turns): ClassifiedTurn[] {
  const commands = new Map(byCall(part.commands).map(rows => [String(rows[0]!.call), rows.map(({ item }) => item)]))
  const out: ClassifiedTurn[] = []
  for (const { ordinal, turn } of turns.get(part.session) ?? []) {
    if (ordinal < part.first || ordinal >= part.first + part.turns) continue
    turn.sessionId = part.native
    for (const call of turn.assistantCalls) {
      call.provider = part.tool
      const told = commands.get(call.deduplicationKey)
      if (told) call.toolSequence = [told]
    }
    out.push(turn)
  }
  return out
}

/** The sessions of one log that names pull requests, one for each folder it worked in. */
function linkedSessions(group: Told[], q: Scope, links: Map<string, Links>, turns: Turns, header: Header): void {
  const { session, record } = group[0]!
  const found = links.get(`${session} ${record}`)!
  const named = new Set(found.transcript)
  // Of the other tools the reports know only the pull requests named in the period.
  const carried = header.tool === 'claude' ? carriedInto(q, session, record) : []
  for (const part of group) {
    part.summary = buildSessionSummary(part.native, part.name, turnsOf(part, turns))
    for (const turn of part.summary.turns) for (const url of turn.prRefs ?? []) named.add(url)
  }
  const prLinks = [...named].sort()
  for (const part of group) Object.assign(part.summary!, family(part, header), linkFields(found), prLinks.length > 0 && { prLinks }, carried.length > 0 && { prRefsAtRangeStart: carried })
}

/** A parent without work in the period. Undefined when its log names no pull request or launched nobody. */
function anchorSession(part: Told, q: Scope, links: Map<string, Links>, header: Header): SessionSummary | undefined {
  const found = links.get(`${part.session} ${part.record}`)!
  if (!found.transcript.length || !found.spawns) return undefined
  const carried = carriedInto(q, part.session, part.record)
  return thinSession({
    sessionId: part.native, project: part.own ? part.name : header.ownName ?? part.name, totalCostUSD: 0, turns: [], prLinks: found.transcript, ...linkFields(found), ...family(part, header),
    ...(carried.length > 0 && { prRefsAtRangeStart: carried }),
  })
}

/** Gives the sessions of other tools their first long prompt, and the evidence the commands that hold its beginning. */
function readLaunches(q: Scope, parts: Told[], evidence: Told[], partOf: (session: number, ordinal: number) => Told | undefined): void {
  const tools = new Set(evidence.map(part => part.tool))
  const candidates = parts.filter(({ summary, tool }) => summary && !summary.prLinks?.length && !summary.parentSessionId && (tools.size > 1 || !tools.has(tool)))
  if (!candidates.length || !evidence.length) return
  const spans = evidence.map(({ session, tool, summary }) => ({ session, tool, first: Date.parse(summary!.firstTimestamp), last: Date.parse(summary!.lastTimestamp) }))
  const prompts = q.db.prepare(`SELECT t.user_message message FROM turns t WHERE t.session_id = $session AND t.ordinal >= $first AND t.ordinal < $end
    AND length(t.user_message) >= ${PROMPT_MIN} AND EXISTS (SELECT 1 FROM calls c WHERE c.turn_id = t.id AND c.counted = 1 AND ${q.within('c')}) ORDER BY t.ordinal`)
  const search = q.db.prepare(`SELECT c.session_id session, t.ordinal, t.ts turnAt, c.id call, c.ts at, tc.step, tc.position, tc.command text
    FROM calls c INDEXED BY calls_session CROSS JOIN tool_calls tc ON tc.call_id = c.id AND tc.kind = 'seq' CROSS JOIN turns t ON t.id = c.turn_id
    WHERE c.session_id = ? AND c.ts BETWEEN ? AND ? AND c.counted = 1 AND length(tc.command) >= ${PROMPT_MIN} AND instr(tc.command, ?)`)
  const given = new Set<string>()
  for (const { session, first, turns, summary, tool } of candidates) {
    const start = Date.parse(summary!.firstTimestamp)
    const low = Math.max(start - LAUNCH_WINDOW_MS, q.range.start.getTime())
    const high = Math.min(start + LAUNCH_WINDOW_MS, q.range.end.getTime())
    const near = spans.filter(span => span.tool !== tool && span.last >= low && span.first <= high)
    if (!near.length) continue
    let prompt = ''
    for (const row of each(prompts, { ...q.args, $session: session, $first: first, $end: first + turns })) {
      prompt = oneSpace(row.message as string)
      if (prompt.length >= PROMPT_MIN) break
    }
    if (prompt.length < PROMPT_MIN) continue
    summary!.turns[0]!.userMessage = prompt
    const prefix = prompt.slice(0, PROMPT_PREFIX)
    const word = prefix.split(' ').reduce((a, b) => b.length > a.length ? b : a)
    const asked = new Set<number>()
    for (const { session: launcher } of near) {
      if (asked.has(launcher)) continue
      asked.add(launcher)
      for (const row of search.all(launcher, low, high, word) as unknown as Command[]) {
        const key = `${row.call} ${row.step} ${row.position}`
        if (given.has(key) || !oneSpace(row.text).includes(prefix)) continue
        given.add(key)
        launchCommand(partOf(row.session, row.ordinal), row)
      }
    }
  }
}

/** Puts a whole command where it ran, in place of the words of it that are there. */
function launchCommand(part: Told | undefined, row: Command): void {
  if (!part?.summary) return
  const there = part.commands.find(({ call, step, position }) => call === row.call && step === row.step && position === row.position)
  if (there) { there.item.command = row.text; return }
  const item = { tool: 'Bash', command: row.text }
  const call = part.summary.turns.flatMap(turn => turn.assistantCalls).find(({ deduplicationKey }) => deduplicationKey === String(row.call))
  if (call) (call.toolSequence ??= []).push([item])
  else part.summary.turns.push(silentTurn(part.tool, part.native, row.turnAt, row.at, [{ ...row, item }]))
}

/** A row says a turn opened a pull request when any command of it ran in the same millisecond. Those that say nothing were not read. */
function openedAlone(q: Scope, projects: ReturnType<typeof mergeProjectSplits>): boolean {
  const opened = new Set<number>()
  const silent = new Map<number, ParsedApiCall[]>()
  for (const { sessions } of projects) for (const session of sessions) if (session.prLinks?.length) for (const { assistantCalls } of session.turns) for (const call of assistantCalls) {
    const at = Date.parse(call.timestamp)
    if (call.toolSequence?.some(step => step.some(({ command: text }) => text && ghPrCommands(text).some(({ verb }) => verb === 'create')))) opened.add(at)
    else if (!call.toolSequence) {
      const there = silent.get(at)
      if (there) there.push(call)
      else silent.set(at, [call])
    }
  }
  const has = q.db.prepare("SELECT 1 FROM tool_calls WHERE call_id = ? AND kind = 'seq' AND command IS NOT NULL LIMIT 1")
  return ![...opened].some(at => silent.get(at)?.some(({ deduplicationKey: id }) => id && has.get(Number(id))))
}
