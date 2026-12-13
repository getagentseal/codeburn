import { pricingModelAt } from '../models.js'
import { redactField, type SessionWhy, type WhyFinding } from '../session-why.js'
import { callBillableOutputTokens } from '../session-output.js'
import { storedSessionWhy, type StoredHelperRun } from '../stored-session-why.js'
import type { ParsedApiCall, SessionSummary } from '../types.js'
import type { WhyTurn } from '../session-why.js'
import { normalizePricingModel } from './antigravity.js'

// Stored sessions keep no result text (carried results), cache-write split
// (starting context) or error text (failed steps), so only these findings can
// be told from them. Idle gaps are left out of prompts that ran a helper, whose
// wait is not a recorded step.
const FINDINGS = new Set<WhyFinding['kind']>(['hotspot', 'coordination', 'reread', 'helpers', 'idle', 'slowCall'])

const ms = (iso: string) => Date.parse(iso)
const isCompaction = (c: ParsedApiCall) => c.deduplicationKey.includes(':checkpoint:')

// The call as its stored cost was priced: the pricing model, reasoning in output.
const priced = (c: ParsedApiCall): ParsedApiCall => ({
  ...c,
  model: pricingModelAt(normalizePricingModel(c.model), c.timestamp),
  usage: { ...c.usage, outputTokens: callBillableOutputTokens(c) },
})

export function antigravitySessionWhy(session: SessionSummary, stored: SessionSummary[]): SessionWhy {
  return storedSessionWhy(session, {
    priced,
    isCompaction,
    findings: FINDINGS,
    ownCalls: calls => calls,
    // A helper is a conversation of its own, placed on the last prompt that
    // started before it.
    helpers: (turns: WhyTurn[]) => stored.filter(s => s.lineage?.parentSessionId === session.sessionId && s.sessionId !== session.sessionId).flatMap(child => {
      const turn = [...turns].reverse().find(x => ms(x.ts) <= ms(child.firstTimestamp)) ?? turns[0]
      if (!turn) return []
      const run: StoredHelperRun = { id: child.sessionId, description: redactField(child.title ?? ''), agentType: '', calls: child.turns.flatMap(t => t.assistantCalls), lastTimestamp: child.lastTimestamp }
      return [{ turn, run }]
    }),
  })
}
