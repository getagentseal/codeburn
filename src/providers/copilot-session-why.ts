import { isBehavioralCall } from '../behavioral-weight.js'
import { pricingModelAt } from '../models.js'
import { viewStampsOf } from '../parser.js'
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
  const rows = calls.filter(isStoreRow).flatMap(c => viewStampsOf(c).compactions ?? [])
  const journal = [...new Set(calls.filter(c => !isStoreRow(c)).flatMap(c => viewStampsOf(c).compactions ?? []))]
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
  // A prompt starts at the earlier of its send time and its turn's start. A
  // compaction belongs to the prompt owning the first call after it (its own
  // or its helpers'), if that prompt had started by then; else to the last
  // prompt started by then; else to the first. A turn of store rows and
  // accounting calls only is no prompt: an unpaired row forms it.
  const all = why.turns.map((turn, i) => {
    const calls = session.turns[i]!.assistantCalls
    const sent = calls.map(c => Date.parse(viewStampsOf(c).promptAt ?? '')).filter(Number.isFinite)
    return { turn, start: Math.min(Date.parse(turn.ts), ...sent), calls: calls.map(c => Date.parse(c.timestamp)).filter(Number.isFinite), isPrompt: calls.some(c => !isStoreRow(c) && !c.supplementaryAccounting) }
  })
  const prompts = all.some(p => p.isPrompt) ? all.filter(p => p.isPrompt) : all
  const byStart = [...prompts].sort((a, b) => a.start - b.start)
  for (const c of compactionTimes(session)) {
    const at = Date.parse(c)
    const next = prompts.map(p => ({ p, call: Math.min(...p.calls.filter(ts => ts > at)) })).sort((a, b) => a.call - b.call)[0]
    const owner = next && next.call < Infinity && next.p.start <= at ? next.p : [...byStart].reverse().find(p => p.start <= at) ?? byStart[0]
    owner?.turn.compactions.push(c)
  }
  // The session starts where the list starts it, at its first call of any kind.
  return { ...why, startedAt: session.firstTimestamp }
}
