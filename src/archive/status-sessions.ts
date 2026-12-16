import { behavioralCallWeight } from '../behavioral-weight.js'
import { EDIT_TOOLS } from '../classifier.js'
import { modelRowKey } from '../models.js'
import { callBillableOutputTokens, costBasisSums, sessionBillableOutput, type CostBasisSums } from '../session-output.js'
import type { ClassifiedTurn, SessionFacts, SessionSummary } from '../types.js'
import { matchesCorrection } from '../workflow-insights.js'

type Savings = SessionFacts['savings']
type Stored = Omit<SessionSummary, 'turns' | 'archive'>
/// One session's turns on one day, from one batch of a source. `first` and
/// `last` are the ordinals of its first and last turn, so parts of one session
/// sum in the order the session path walks its turns.
export type SessionPart = { first: number; last: number; session: Stored; facts: PartFacts } | { complex: true }
type PartFacts = {
  output: SessionFacts['output']
  basis: CostBasisSums
  prompts: number
  corrections: number
  firstCorrection?: boolean
  start?: string
  edit?: string
  files: Record<string, number>
  savings?: Savings
}

function emptySavings(): NonNullable<Savings> {
  return { total: 0, calls: 0, byModel: Object.create(null), byProvider: Object.create(null) }
}

function partFacts(session: SessionSummary): PartFacts {
  const facts: PartFacts = {
    output: sessionBillableOutput(session), basis: costBasisSums([]), prompts: 0, corrections: 0, files: Object.create(null),
    start: session.turns[0]?.timestamp,
  }
  for (const turn of session.turns) {
    const message = turn.userMessage
    if (message && message.trim()) {
      if (facts.prompts++ === 0) facts.firstCorrection = matchesCorrection(message)
      else if (matchesCorrection(message)) facts.corrections++
    }
    costBasisSums(turn.assistantCalls, facts.basis)
    for (const call of turn.assistantCalls) {
      if (facts.edit === undefined && call.tools.some(tool => EDIT_TOOLS.has(tool))) facts.edit = call.timestamp
      for (const step of call.toolSequence ?? []) for (const use of step) {
        if (!EDIT_TOOLS.has(use.tool) || !use.file) continue
        const file = use.file.replace(/\\/g, '/')
        facts.files[file] = (facts.files[file] ?? 0) + 1
      }
      if (!call.savingsUSD || call.savingsUSD <= 0) continue
      const savings = facts.savings ??= emptySavings()
      const weight = behavioralCallWeight(call)
      savings.total += call.savingsUSD
      savings.calls += weight
      const key = modelRowKey(call.model, call.route)
      const model = savings.byModel[key] ??= { calls: 0, actualUSD: 0, savingsUSD: 0, baselineModel: call.savingsBaselineModel ?? '', inputTokens: 0, outputTokens: 0 }
      model.calls += weight
      model.actualUSD += call.costUSD
      model.savingsUSD += call.savingsUSD
      model.baselineModel = model.baselineModel || (call.savingsBaselineModel ?? '')
      model.inputTokens += call.usage.inputTokens
      model.outputTokens += callBillableOutputTokens(call)
      const provider = savings.byProvider[call.provider] ??= { calls: 0, savingsUSD: 0 }
      provider.calls += weight
      provider.savingsUSD += call.savingsUSD
    }
  }
  return facts
}

/// Splits a source's single session by the day of its calls. A session the
/// period changes the shape of (folders split by period, turns over midnight)
/// is marked complex and read from its turns instead.
export function sessionParts(
  sessions: SessionSummary[], first: number, moved: boolean, dateOf: (iso: string) => string,
  build: (session: SessionSummary, turns: ClassifiedTurn[]) => SessionSummary,
): Map<string, SessionPart> {
  const parts = new Map<string, SessionPart>()
  const byDay = new Map<string, { first: number; last: number; turns: ClassifiedTurn[] }>()
  const dates = new Set<string>()
  let complex = moved || sessions.length > 1 || !!sessions[0]?.projectSplit
  for (const session of sessions) for (const [index, turn] of session.turns.entries()) {
    const days = new Set(turn.assistantCalls.map(call => dateOf(call.timestamp)))
    for (const day of days) dates.add(day)
    if (days.size > 1) complex = true
    if (complex || days.size !== 1) continue
    const day = [...days][0]!
    const group = byDay.get(day) ?? { first: first + index, last: first + index, turns: [] }
    group.last = first + index
    group.turns.push(turn)
    byDay.set(day, group)
  }
  if (complex) {
    for (const day of dates) parts.set(day, { complex: true })
    return parts
  }
  const session = sessions[0]
  if (!session) return parts
  for (const [day, group] of byDay) {
    const summary = build(session, group.turns)
    const facts = partFacts(summary)
    const { turns: _, archive: __, mcpInventory: ___, ...stored } = summary
    parts.set(day, { first: group.first, last: group.last, session: stored, facts })
  }
  return parts
}

function addNumbers(into: Record<string, unknown>, from: Record<string, unknown>) {
  for (const [key, value] of Object.entries(from)) {
    if (typeof value === 'number') into[key] = ((into[key] as number | undefined) ?? 0) + value
    else if (value && typeof value === 'object') addNumbers((into[key] ??= {}) as Record<string, unknown>, value as Record<string, unknown>)
  }
}

function addRecords<T extends object>(into: Record<string, T>, from: Record<string, T>) {
  for (const [key, value] of Object.entries(from)) {
    const held = into[key]
    if (held) addNumbers(held as Record<string, unknown>, value as Record<string, unknown>)
    else into[key] = structuredClone(value)
  }
}

const breakdowns = ['modelBreakdown', 'toolBreakdown', 'mcpBreakdown', 'bashBreakdown', 'categoryBreakdown', 'skillBreakdown', 'subagentBreakdown'] as const
const totals = ['totalCostUSD', 'totalSavingsUSD', 'totalEstimatedCostUSD', 'totalInputTokens', 'totalOutputTokens',
  'totalReasoningTokens', 'totalCacheReadTokens', 'totalCacheWriteTokens', 'apiCalls'] as const

function firstEditMs(start?: string, edit?: string): number | null {
  const startMs = Date.parse(start ?? '')
  if (Number.isNaN(startMs) || edit === undefined) return null
  const editMs = Date.parse(edit)
  return Number.isNaN(editMs) ? null : Math.max(0, editMs - startMs)
}

/// One session over a period from its day parts, or undefined when the parts
/// interleave and the turn order cannot be recovered from them.
export function mergeParts(parts: Exclude<SessionPart, { complex: true }>[]): Omit<SessionSummary, 'turns'> & { archive: SessionFacts } | undefined {
  parts.sort((a, b) => a.first - b.first)
  for (let i = 1; i < parts.length; i++) if (parts[i]!.first <= parts[i - 1]!.last) return undefined
  const head = parts[0]!
  const session = structuredClone(head.session) as Stored
  for (const part of parts.slice(1)) {
    const next = part.session
    for (const key of totals) session[key] = (session[key] ?? 0) + (next[key] ?? 0)
    for (const key of breakdowns) addRecords(session[key] as Record<string, object>, next[key] as Record<string, object>)
    if (next.firstTimestamp && (!session.firstTimestamp || next.firstTimestamp < session.firstTimestamp)) session.firstTimestamp = next.firstTimestamp
    if (next.lastTimestamp && (!session.lastTimestamp || next.lastTimestamp > session.lastTimestamp)) session.lastTimestamp = next.lastTimestamp
  }
  const output = { total: 0, byModel: Object.create(null) as Record<string, number> }
  const basis = costBasisSums([])
  const files: Record<string, number> = Object.create(null)
  let savings: Savings
  let prompts = 0
  let corrections = 0
  let sawPrompt = false
  let edit: string | undefined
  for (const { facts } of parts) {
    output.total += facts.output.total
    for (const [model, tokens] of Object.entries(facts.output.byModel)) output.byModel[model] = (output.byModel[model] ?? 0) + tokens
    addNumbers(basis.shares, facts.basis.shares)
    basis.total += facts.basis.total
    for (const [file, edits] of Object.entries(facts.files)) files[file] = (files[file] ?? 0) + edits
    if (facts.savings) {
      const into = savings ??= emptySavings()
      into.total += facts.savings.total
      into.calls += facts.savings.calls
      for (const [key, row] of Object.entries(facts.savings.byModel)) {
        const held = into.byModel[key]
        if (!held) into.byModel[key] = { ...row }
        else {
          held.calls += row.calls
          held.actualUSD += row.actualUSD
          held.savingsUSD += row.savingsUSD
          held.baselineModel ||= row.baselineModel
          held.inputTokens += row.inputTokens
          held.outputTokens += row.outputTokens
        }
      }
      addRecords(into.byProvider, facts.savings.byProvider)
    }
    prompts += facts.prompts
    corrections += facts.corrections
    if (facts.prompts) {
      if (sawPrompt && facts.firstCorrection) corrections++
      sawPrompt = true
    }
    edit ??= facts.edit
  }
  return {
    ...session,
    archive: { output, basis, prompts, corrections, firstEditMs: firstEditMs(head.facts.start, edit), files, savings },
  }
}
