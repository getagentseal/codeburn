// The page of a Claude Code session whose log is deleted: what the database holds of it, laid out as that of a tool with stored sessions only.
import type { DatabaseSync } from 'node:sqlite'
import { isBackgroundKey } from '../claude-background.js'
import { costByModel, costOf, fitWhyJson, promptOf, redactField, sumParts, type SessionWhy } from '../session-why.js'
import { STORED_FINDINGS, storedSessionWhy, type StoredHelperRun } from '../stored-session-why.js'
import type { SessionSummary } from '../types.js'
import { turnReader } from './projects.js'
import type { StoredSession } from './session-page.js'

/** With the start of the context, which needs only the first call. */
const FINDINGS = new Set([...STORED_FINDINGS, 'prefix' as const])
const own = (calls: SessionSummary['turns'][number]['assistantCalls']) => calls.filter(call => !isBackgroundKey(call.deduplicationKey))

export function deletedSession(db: DatabaseSync, { id, native, title, project, last }: StoredSession): SessionWhy {
  const read = turnReader(db)
  // A turn of nothing but what was billed beyond the log is no prompt.
  const stored = read(id, native)
  const turns = stored.filter(turn => own(turn.assistantCalls).length > 0)
  const background = stored.flatMap(turn => turn.assistantCalls).filter(call => isBackgroundKey(call.deduplicationKey))
  const helpers = db.prepare(`SELECT s.id, s.native_id native, s.agent_description description, s.agent_type type, s.first_ts first, s.last_ts last, l.tool_use_id tool, l.parent_session_id starter, p.native_id starterName
    FROM sessions s LEFT JOIN agent_spawn_links l INDEXED BY spawn_links_child ON l.child_session_id = s.id LEFT JOIN sessions p ON p.id = l.parent_session_id
    WHERE s.parent_session_id = ? AND s.is_sidechain = 1 GROUP BY s.id ORDER BY s.native_id`).all(id) as Array<{ id: number; native: string; description: string | null; type: string | null; first: number; last: number; tool: string | null; starter: number | null; starterName: string | null }>
  const turnOf = new Map(turns.flatMap((turn, i) => (turn.spawnToolUseIds ?? []).map(tool => [tool, i] as const)))
  const placeOf = new Map(helpers.map(helper => [helper.id, helper]))

  const session = { sessionId: native, title: title ?? '', project: project ?? '', lastTimestamp: new Date(last).toISOString(), turns } as unknown as SessionSummary
  const why = storedSessionWhy(session, {
    priced: call => call,
    isCompaction: () => false,
    findings: FINDINGS,
    ownCalls: own,
    helpers: laid => helpers.flatMap(helper => {
      // One started by another helper stands under the prompt that one was started by.
      let first = helper
      for (let i = 0; i < helpers.length && first.starter !== null && first.starter !== id && placeOf.has(first.starter); i++) first = placeOf.get(first.starter)!
      const at = first.tool === null ? undefined : turnOf.get(first.tool)
      const turn = at === undefined ? [...laid].reverse().find(t => Date.parse(t.ts) <= helper.first) ?? laid[0] : laid[at]
      if (!turn) return []
      const run: StoredHelperRun = {
        id: helper.native, description: redactField(helper.description ?? ''), agentType: helper.type ?? '', calls: read(helper.id, helper.native).flatMap(t => t.assistantCalls),
        lastTimestamp: new Date(helper.last).toISOString(), ...(helper.starter !== null && helper.starter !== id && helper.starterName ? { parentId: helper.starterName } : {}),
      }
      return [{ turn, run }]
    }),
  })
  why.turns.forEach((turn, i) => { turn.prompt = promptOf(turns[i]!.userMessage, false) })
  const billed = [...turns.flatMap(turn => own(turn.assistantCalls)), ...background]
  return fitWhyJson({
    ...why, textGone: true, cost: costOf(billed), ...(background.length > 0 && { backgroundCost: costOf(background) }), ...sumParts(billed), models: costByModel(billed),
  })
}
