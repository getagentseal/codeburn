import { isBehavioralCall } from '../behavioral-weight.js'
import { pricingModelAt } from '../models.js'
import type { SessionWhy, WhyFinding, WhyTurn } from '../session-why.js'
import { callBillableOutputTokens } from '../session-output.js'
import { byTime, storedSessionWhy, type StoredHelperRun } from '../stored-session-why.js'
import type { ParsedApiCall, SessionSummary } from '../types.js'

// The Antigravity view's findings, which the stored Copilot data supports too:
// no result text, cache-write split or error text is stored for it either.
const FINDINGS = new Set<WhyFinding['kind']>(['hotspot', 'coordination', 'reread', 'helpers', 'idle', 'slowCall'])

// The call as its stored cost was priced: its model at its time, reasoning in output.
const priced = (c: ParsedApiCall): ParsedApiCall => ({
  ...c,
  model: pricingModelAt(c.model, c.timestamp),
  usage: { ...c.usage, outputTokens: callBillableOutputTokens(c) },
})

// A user abort stopped the steps of its call that started and never ended.
const stopped = (c: ParsedApiCall): ParsedApiCall => (c.interrupted && c.toolSteps
  ? { ...c, toolSteps: c.toolSteps.map(s => (s.at !== undefined && s.ms === undefined && !s.cause ? { ...s, cause: 'interrupted' as const } : s)) }
  : c)

// A store row that pairs with a call of the same prompt is that call's record:
// the two show as one request, the row's tokens and cost on the call.
function withTwins(calls: ParsedApiCall[]): ParsedApiCall[] {
  const own = new Map(calls.filter(c => !c.twinOf).map(c => [c.deduplicationKey, { ...stopped(c), usage: { ...c.usage } }]))
  const out: ParsedApiCall[] = []
  for (const c of calls) {
    const into = c.twinOf ? own.get(c.twinOf) : undefined
    if (!into) {
      out.push(own.get(c.deduplicationKey) ?? c)
      continue
    }
    for (const k of Object.keys(into.usage) as Array<keyof ParsedApiCall['usage']>) into.usage[k] += c.usage[k]
    if (into.listCostUSD !== undefined || c.listCostUSD !== undefined) into.listCostUSD = (into.listCostUSD ?? into.costUSD) + (c.listCostUSD ?? c.costUSD)
    if (c.costUSD > 0 && c.costBasis) into.costBasis = c.costBasis
    into.costUSD += c.costUSD
  }
  return out
}

// A Copilot CLI helper's calls sit in the prompt that started it, each naming
// its run; the prompt draws the rest as its own steps.
const ownCalls = (calls: ParsedApiCall[]) => withTwins(calls).filter(c => !c.helperRun)

function helperRuns(session: SessionSummary, turns: WhyTurn[]): Array<{ turn: WhyTurn; run: StoredHelperRun }> {
  return session.turns.flatMap((t, ti) => {
    const byRun = new Map<string, ParsedApiCall[]>()
    for (const c of byTime(withTwins(t.assistantCalls))) if (c.helperRun) byRun.set(c.helperRun, [...(byRun.get(c.helperRun) ?? []), c])
    return [...byRun].map(([id, calls]) => ({
      turn: turns[ti]!,
      run: {
        id, description: '', agentType: calls.find(c => c.subagentTypes[0])?.subagentTypes[0] ?? '', calls,
        lastTimestamp: calls.reduce((last, c) => (Date.parse(c.timestamp) > Date.parse(last) ? c.timestamp : last), calls[0]!.timestamp),
      },
    }))
  })
}

export function copilotSessionWhy(session: SessionSummary): SessionWhy {
  const why = storedSessionWhy(session, {
    priced,
    // A summarization row is stored, but its `initiator` label is not on the served call.
    isCompaction: () => false,
    findings: FINDINGS,
    ownCalls,
    countsAsCall: isBehavioralCall,
    helpers: turns => helperRuns(session, turns),
  })
  // The session starts where the list starts it, at its first call of any kind.
  return { ...why, startedAt: session.firstTimestamp }
}
