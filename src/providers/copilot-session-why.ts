import { isBehavioralCall } from '../behavioral-weight.js'
import { pricingModelAt } from '../models.js'
import { compactionsOf } from '../parser.js'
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

// The store's compaction rows, and each successful compaction the journal
// records that no row stands for. A row is written when its compaction
// completes, so it stands for the nearest journal stamp within the window, one to one.
const PAIR_WINDOW_MS = 2 * 60_000
const isStoreRow = (c: ParsedApiCall) => c.deduplicationKey.startsWith('copilot-store:')
function compactionTimes(session: SessionSummary): string[] {
  const calls = session.turns.flatMap(t => t.assistantCalls)
  const rows = calls.filter(isStoreRow).flatMap(compactionsOf)
  const journal = [...new Set(calls.filter(c => !isStoreRow(c)).flatMap(compactionsOf))]
  const pairs = rows.flatMap((r, ri) => journal.map((j, ji) => ({ ri, ji, gap: Math.abs(Date.parse(r) - Date.parse(j)) })))
    .filter(p => p.gap <= PAIR_WINDOW_MS).sort((a, b) => a.gap - b.gap)
  const usedRows = new Set<number>()
  const paired = new Set<number>()
  for (const { ri, ji } of pairs) if (!usedRows.has(ri) && !paired.has(ji)) { usedRows.add(ri); paired.add(ji) }
  return [...rows, ...journal.filter((_, ji) => !paired.has(ji))].sort((a, b) => Date.parse(a) - Date.parse(b))
}

export function copilotSessionWhy(session: SessionSummary): SessionWhy {
  const why = storedSessionWhy(session, {
    priced,
    // Placed by time below, with the journal's compactions.
    isCompaction: () => false,
    findings: FINDINGS,
    ownCalls,
    countsAsCall: isBehavioralCall,
    helpers: turns => helperRuns(session, turns),
  })
  // A compaction belongs to the last prompt that started by its time (the turns
  // are not in time order), one before every prompt to the first. A turn of
  // store rows and accounting calls only is no prompt: an unpaired row forms it.
  const prompted = why.turns.filter((_, i) => session.turns[i]!.assistantCalls.some(c => !isStoreRow(c) && !c.supplementaryAccounting))
  const byStart = [...(prompted.length ? prompted : why.turns)].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  for (const c of compactionTimes(session)) ([...byStart].reverse().find(t => Date.parse(t.ts) <= Date.parse(c)) ?? byStart[0])?.compactions.push(c)
  // The session starts where the list starts it, at its first call of any kind.
  return { ...why, startedAt: session.firstTimestamp }
}
