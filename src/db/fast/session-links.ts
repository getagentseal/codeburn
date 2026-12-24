// The pull requests of the sessions list with contributions. The sessions carry what the old way reads from their logs: the links they
// name, those in force when they launched an agent, and for the sessions of other tools their first long prompt and the command that holds
// it. Who belongs to which pull request is then decided by the old way itself, correlateCrossProviderPrSessions.
import type { DatabaseSync } from 'node:sqlite'
import type { ClassifiedTurn, ParsedApiCall, SessionSummary } from '../../types.js'
import { each } from '../rows.js'
import type { Scope } from './models.js'
import type { LightTurn, Slice } from './sessions.js'

/** The prompt of a launched session is looked for this long before and after its start, from this length on and by its beginning. */
const LAUNCH_WINDOW_MS = 15 * 60_000
const PROMPT_MIN = 80
const PROMPT_PREFIX = 160
/** A link another session lent is found again for every period. */
const OWN_LINKS = "how NOT IN ('working-directory', 'launcher-prompt', 'cross-tool')"
const oneSpace = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The sessions that name a pull request themselves. */
export const sessionsWithLinks = (db: DatabaseSync): Set<number> => new Set(db.prepare(`SELECT session_id id FROM pr_links WHERE turn_id IS NOT NULL AND ${OWN_LINKS}
  UNION SELECT r.session_id FROM report_prs p JOIN report_slices r ON r.project_position = p.project_position AND r.position = p.position WHERE p.spawn_key = ''`).all().map(row => Number(row.id)))

/** A parent without usage in the range. */
export type Anchor = Pick<Slice, 'session' | 'record' | 'project' | 'place' | 'position' | 'split' | 'id'>

export function linkReader(q: Scope) {
  const turnLinks = q.db.prepare(`SELECT turn_id turn, url FROM pr_links WHERE session_id = ? AND turn_id IS NOT NULL AND ${OWN_LINKS} ORDER BY id`)
  const transcript = q.db.prepare("SELECT url FROM report_prs WHERE project_position = ? AND position = ? AND spawn_key = '' ORDER BY ordinal")
  const inForce = q.db.prepare('SELECT json_group_array(url) urls FROM (SELECT url FROM report_prs WHERE project_position = ? AND position = ? AND spawn_key = ? ORDER BY ordinal)')
  const started = q.db.prepare(`SELECT t.id, x.ts at FROM (SELECT c.turn_id turn, c.ts, min(c.id) FROM calls c INDEXED BY calls_session WHERE c.session_id = ? AND c.ts BETWEEN ? AND ? AND c.counted = 1 GROUP BY 1) x
    CROSS JOIN turns t ON t.id = x.turn WHERE t.ordinal >= ? AND t.ordinal < ? ORDER BY t.ordinal`)
  const agents = q.db.prepare('SELECT agent_id agent, tool_use_id launch, ambiguous FROM agent_spawn_links WHERE parent_session_id = ?')
  const start = +q.range.start

  /** The pull requests in force when the range began: those of the last turn that named one before the first turn that began in the range or
   * after it. The parts of a log that worked in several folders are stored one after the other, so there the times tell the order. */
  const carried = (session: number, record: number, split: boolean): string[] => {
    const named = `SELECT l.url FROM pr_links l WHERE l.turn_id = (SELECT t.id FROM pr_links k JOIN turns t ON t.id = k.turn_id WHERE k.session_id = ? AND t.record = ? AND k.${OWN_LINKS}`
    if (!split) {
      const first = q.db.prepare(`SELECT t.ordinal FROM turns t WHERE t.session_id = ? AND t.record = ?
        AND (SELECT c.ts FROM calls c WHERE c.turn_id = t.id AND c.counted = 1 ORDER BY c.id LIMIT 1) >= ? ORDER BY t.ordinal LIMIT 1`).get(session, record, start)
      return !first ? [] : q.db.prepare(`${named} AND t.ordinal < ? ORDER BY t.ordinal DESC LIMIT 1) ORDER BY l.id`).all(session, record, first.ordinal!).map(row => String(row.url))
    }
    // The piece that is no continuation holds the first call of its turn.
    const first = q.db.prepare(`SELECT t.ts at FROM calls c INDEXED BY calls_session CROSS JOIN turns t ON t.id = c.turn_id
      WHERE c.session_id = ? AND c.ts >= ? AND c.counted = 1 AND t.record = ? AND t.project_continuation = 0
        AND NOT EXISTS (SELECT 1 FROM calls k WHERE k.turn_id = t.id AND k.ts < ? AND k.counted = 1) ORDER BY c.ts, c.id LIMIT 1`).get(session, start, record, start) as { at: number } | undefined
    return !first ? [] : q.db.prepare(`${named} AND t.ts < ? ORDER BY t.ts DESC, t.project_continuation DESC, t.ordinal DESC LIMIT 1) ORDER BY l.id`).all(session, record, first.at).map(row => String(row.url))
  }

  // One launch after the other mostly finds the same long list in force.
  const lists = new Map<string, string[]>()
  const listOf = (text: string) => {
    let urls = lists.get(text)
    if (!urls) lists.set(text, urls = (JSON.parse(text) as Array<string | null>).filter(url => url !== null))
    return urls
  }

  /** What a log says of the pull requests in force at its launches, for the agents that worked in the range. */
  const family = (session: SessionSummary, at: Pick<Anchor, 'session' | 'place' | 'position'>, children: ReadonlySet<string> | undefined) => {
    if (!children) return
    for (const { agent, launch, ambiguous } of agents.all(at.session) as Array<{ agent: string; launch: string; ambiguous: number }>) {
      if (!children.has(agent)) continue
      if (ambiguous) { (session.ambiguousSpawnAgentIds ??= []).push(agent); continue }
      (session.agentSpawnLinks ??= Object.create(null) as Record<string, string>)[agent] = launch
      const urls = String(inForce.get(at.place, at.position, launch)!.urls)
      if (urls !== '[]') (session.spawnPrSets ??= Object.create(null) as Record<string, string[]>)[launch] = listOf(urls)
    }
  }

  return {
    /** The turns of a session in the range, each with the time of its first call and nothing else. */
    starts: (slice: Slice, provider: string): Array<ClassifiedTurn & { id: number }> => (started.all(slice.session, start, +q.range.end, slice.ordinal, slice.ordinal + slice.turnCount) as Array<{ id: number; at: number }>)
      .map(({ id, at }) => ({ id, ...silentTurn(provider, at) })),
    /** Gives the turns of a session the links they name. */
    turns(session: number, turns: Array<Pick<LightTurn, 'id' | 'prRefs'>>): void {
      const byId = new Map(turns.map(turn => [turn.id, turn]))
      for (const { turn, url } of each(turnLinks, session) as unknown as Iterable<{ turn: number; url: string }>) {
        const named = byId.get(turn)
        if (named) (named.prRefs ??= []).push(url)
      }
    },
    /** The parts of one log, one for each folder it worked in. */
    log(parts: Array<{ slice: Slice; session: SessionSummary }>, tool: string, childrenOf: (parent: string) => ReadonlySet<string> | undefined): void {
      const { session, record, place, position, split, id } = parts[0]!.slice
      const links = [...new Set([
        ...transcript.all(place, position).map(row => String(row.url)), ...parts.flatMap(part => part.session.turns.flatMap(turn => turn.prRefs ?? [])),
      ])].sort()
      // Only Claude's reader looks at the turns before the range.
      const before = tool === 'claude' ? carried(session, record, split !== null) : []
      for (const part of parts) {
        if (links.length) part.session.prLinks = links
        if (before.length) part.session.prRefsAtRangeStart = before
        family(part.session, part.slice, childrenOf(id))
      }
    },
    /** A parent without work in the range. Its agents in the range still belong to its pull requests. */
    anchor(at: Omit<Anchor, 'project'>, session: SessionSummary, childrenOf: (parent: string) => ReadonlySet<string> | undefined): SessionSummary {
      session.prLinks = transcript.all(at.place, at.position).map(row => String(row.url))
      const before = carried(at.session, at.record, at.split !== null)
      if (before.length) session.prRefsAtRangeStart = before
      family(session, at, childrenOf(at.id))
      return session
    },
  }
}

export type Told = { slice: Slice; session: SessionSummary; tool: string }
type Command = { turn: number; ordinal: number; at: number; text: string }

/** Gives the sessions another tool can have launched their first long prompt, and the sessions that work on a pull request the commands that
 * hold its beginning. */
export function readLaunches(q: Scope, parts: Told[]): void {
  const parents = new Set(parts.filter(({ session }) => session.prLinks?.length).map(({ session }) => session.sessionId))
  const evidence = parts.filter(({ session }) => session.prLinks?.length || session.parentSessionId && parents.has(session.parentSessionId))
  const spans = evidence.map(part => ({ ...part, first: Date.parse(part.session.firstTimestamp), last: Date.parse(part.session.lastTimestamp) }))
  const candidates = parts.flatMap(part => {
    if (part.session.prLinks?.length || part.session.parentSessionId) return []
    const at = Date.parse(part.session.firstTimestamp)
    const near = spans.filter(span => span.tool !== part.tool && span.last >= at - LAUNCH_WINDOW_MS && span.first <= at + LAUNCH_WINDOW_MS)
    return near.length ? [{ ...part, at, near }] : []
  })
  const prompts = q.db.prepare(`SELECT t.user_message text FROM turns t WHERE t.session_id = ? AND t.ordinal >= ? AND t.ordinal < ? AND length(t.user_message) >= ${PROMPT_MIN}
    AND EXISTS (SELECT 1 FROM calls c WHERE c.turn_id = t.id AND c.counted = 1 AND c.ts BETWEEN ? AND ?) ORDER BY t.ordinal`)
  const search = q.db.prepare(`SELECT t.id turn, t.ordinal, c.ts at, tc.command text
    FROM calls c INDEXED BY calls_session CROSS JOIN tool_calls tc ON tc.call_id = c.id AND tc.kind = 'seq' CROSS JOIN turns t ON t.id = c.turn_id
    WHERE c.session_id = ? AND c.ts BETWEEN ? AND ? AND c.counted = 1 AND length(tc.command) >= ${PROMPT_MIN} AND instr(tc.command, ?)`)
  const [from, to] = [+q.range.start, +q.range.end]
  for (const { slice, session, at, near } of candidates) {
    let prompt: string | undefined
    for (const { text } of each(prompts, slice.session, slice.ordinal, slice.ordinal + slice.turnCount, from, to) as unknown as Iterable<{ text: string }>) {
      const line = oneSpace(text)
      if (line.length < PROMPT_MIN) continue
      prompt = line
      break
    }
    if (prompt === undefined) continue
    session.turns[0]!.userMessage = prompt
    const beginning = prompt.slice(0, PROMPT_PREFIX)
    const word = beginning.split(' ').reduce((a, b) => b.length > a.length ? b : a)
    for (const id of new Set(near.map(span => span.slice.session))) {
      for (const row of each(search, id, Math.max(at - LAUNCH_WINDOW_MS, from), Math.min(at + LAUNCH_WINDOW_MS, to), word) as unknown as Iterable<Command>) {
        if (!oneSpace(row.text).includes(beginning)) continue
        const by = evidence.find(({ slice: s }) => s.session === id && row.ordinal >= s.ordinal && row.ordinal < s.ordinal + s.turnCount)
        if (!by) continue
        // It says what its turn worked on, so it goes to that turn where the turns are there.
        const command = [{ tool: 'Bash', command: row.text }]
        const turn = by.session.turns.find(turn => (turn as Partial<LightTurn>).id === row.turn)
        const call = turn?.assistantCalls.find(({ timestamp }) => Date.parse(timestamp) === row.at)
        const launch = silentTurn(by.tool, row.at, [command])
        if (call) (call.toolSequence ??= []).push(command)
        else if (turn) turn.assistantCalls.push(...launch.assistantCalls)
        else by.session.turns.push(launch)
      }
    }
  }
}

/** A turn that carries a time or a command and nothing else, for a session read from its sums. */
function silentTurn(provider: string, at: number, toolSequence?: ParsedApiCall['toolSequence']): ClassifiedTurn {
  const timestamp = new Date(at).toISOString()
  return {
    userMessage: '', timestamp, sessionId: '', category: 'general', retries: 0, hasEdits: false,
    assistantCalls: [{ provider, timestamp, costUSD: 0, supplementaryAccounting: true, ...(toolSequence && { toolSequence }) } as ParsedApiCall],
  }
}
