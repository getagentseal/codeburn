import { behavioralCallCount, behavioralCallWeight } from '../behavioral-weight.js'
import { EDIT_TOOLS } from '../classifier.js'
import { modelRowKey } from '../models.js'
import { callBillableOutputTokens, costBasisSums, sessionBillableOutput, type CostBasisSums } from '../session-output.js'
import type { BranchFacts, ClassifiedTurn, PrFacts, RunFacts, RunPrSignals, SessionFacts, SessionSummary } from '../types.js'
import { matchesCorrection } from '../workflow-insights.js'
import { callCommands, ghPrCommands, isCommit, prNumbersIn, pushes, readPrNumbers, readsCode } from '../pr-signals.js'
import { dateKey } from '../day-aggregator.js'

type Savings = SessionFacts['savings']
type Stored = Omit<SessionSummary, 'turns' | 'archive'>
/// Consecutive turns of one session on one day in one folder. `first` and
/// `last` are the ordinals of its first and last turn, so runs of one session
/// sum in the order the session path walks its turns.
export type SessionRun = { cwd?: string; first: number; last: number; session: Stored; facts: PartFacts }
/// A source's runs on one day, or complex when a turn crosses midnight or folders.
/// A read names the day of a complex part.
export type SessionPart = SessionRun[] | { complex: true; date?: string; pr?: PrFacts }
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
  branches: BranchFacts[]
  run: RunFacts
  pr?: PrFacts
}

function emptySavings(): NonNullable<Savings> {
  return { total: 0, calls: 0, byModel: Object.create(null), byProvider: Object.create(null) }
}

function prFacts(turns: ClassifiedTurn[]): PrFacts | undefined {
  const pr: PrFacts = {}
  const urls = new Set<string>()
  for (const turn of turns) {
    if (turn.prRefs?.length) pr.refs = true
    for (const url of turn.prRefs ?? []) urls.add(url)
    if (!pr.cmds && turn.assistantCalls.some(call => callCommands(call).some(cmd => pushes(cmd).length || ghPrCommands(cmd).length))) pr.cmds = true
  }
  if (urls.size) pr.urls = [...urls].sort()
  return Object.keys(pr).length ? pr : undefined
}

const STATE_VERBS = new Set(['merge', 'close', 'ready', 'reopen'])

/// The PR signals of a run's turns, as the subagent fold and the push and state
/// scan read them from decoded turns.
function runSignals(turns: ClassifiedTurn[]): RunPrSignals {
  const signals: RunPrSignals = { models: {}, categories: {} }
  const readPrs = new Set<number>()
  const prNumbers = new Set<number>()
  for (const turn of turns) {
    let cost = 0
    for (const call of turn.assistantCalls) {
      cost += call.costUSD
      if (call.model) signals.models[call.model] = (signals.models[call.model] ?? 0) + call.costUSD
      const commands = callCommands(call)
      if (!commands.length) continue
      const ms = Date.parse(call.timestamp)
      for (const cmd of commands) {
        for (const branches of pushes(cmd)) (signals.pushes ??= []).push({ ms: Number.isNaN(ms) ? null : ms, branches })
        if (!Number.isNaN(ms)) {
          for (const g of ghPrCommands(cmd)) {
            if (STATE_VERBS.has(g.verb) && g.number !== undefined) {
              (signals.events ??= []).push({ ms, number: g.number, ...(g.repo ? { repo: g.repo } : {}), verb: g.verb as 'merge' })
            }
          }
        }
        if (isCommit(cmd)) signals.committed = true
        if (readsCode(cmd)) signals.reads = true
        for (const n of readPrNumbers(cmd)) readPrs.add(n)
        for (const n of prNumbersIn(cmd)) prNumbers.add(n)
      }
    }
    if (turn.category) signals.categories[turn.category] = (signals.categories[turn.category] ?? 0) + cost
  }
  if (readPrs.size) signals.readPrs = [...readPrs]
  if (prNumbers.size) signals.prNumbers = [...prNumbers]
  return signals
}

function partFacts(session: SessionSummary): PartFacts {
  const facts: PartFacts = {
    output: sessionBillableOutput(session), basis: costBasisSums([]), prompts: 0, corrections: 0, files: Object.create(null),
    start: session.turns[0]?.timestamp, branches: [],
    run: { firstTs: session.firstTimestamp, lastTs: session.lastTimestamp, cost: 0, calls: 0, signals: runSignals(session.turns) },
  }
  let branch: string | null = null
  for (const turn of session.turns) {
    if (turn.gitBranch) branch = turn.gitBranch
    if (turn.assistantCalls.length) {
      const row = facts.branches.find(entry => entry.branch === branch)
        ?? facts.branches[facts.branches.push({ branch, cost: 0, calls: 0 }) - 1]!
      row.cost += turn.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0)
      row.calls += behavioralCallCount(turn.assistantCalls)
    }
    const message = turn.userMessage
    if (message && message.trim()) {
      if (facts.prompts++ === 0) facts.firstCorrection = matchesCorrection(message)
      else if (matchesCorrection(message)) facts.corrections++
    }
    costBasisSums(turn.assistantCalls, facts.basis)
    for (const call of turn.assistantCalls) {
      facts.run.cost += call.costUSD
      facts.run.calls += behavioralCallWeight(call)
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
  const pr = prFacts(session.turns)
  if (pr) facts.pr = pr
  return facts
}

function addBranches(into: BranchFacts[], from: BranchFacts[] | undefined) {
  for (const entry of from ?? []) {
    const held = into.find(row => row.branch === entry.branch)
    if (held) {
      held.cost += entry.cost
      held.calls += entry.calls
    } else into.push({ ...entry })
  }
}

function addPr(into: PrFacts, from: PrFacts | undefined) {
  if (from?.refs) into.refs = true
  if (from?.cmds) into.cmds = true
  if (from?.urls) into.urls = [...new Set([...into.urls ?? [], ...from.urls])].sort()
}

/// Splits a source's session by the day and folder of its calls. `cwds` holds
/// each turn's folder, null when its calls ran in several.
export function sessionParts(
  turns: ClassifiedTurn[], cwds: (string | undefined | null)[], first: number, dateOf: (iso: string) => string,
  build: (turns: ClassifiedTurn[]) => SessionSummary,
): Map<string, SessionPart> {
  const groups = new Map<string, { cwd?: string; first: number; last: number; turns: ClassifiedTurn[] }[]>()
  const complex = new Set<string>()
  for (const [index, turn] of turns.entries()) {
    const days = [...new Set(turn.assistantCalls.map(call => dateOf(call.timestamp)))]
    const cwd = cwds[index]
    if (days.length > 1 || cwd === null) for (const day of days) complex.add(day)
    if (days.length !== 1) continue
    const runs = groups.get(days[0]!) ?? []
    const run = runs.at(-1)
    if (run && run.cwd === cwd) {
      run.last = first + index
      run.turns.push(turn)
    } else runs.push({ ...(cwd ? { cwd } : {}), first: first + index, last: first + index, turns: [turn] })
    groups.set(days[0]!, runs)
  }
  const parts = new Map<string, SessionPart>()
  for (const day of complex) {
    const pr = prFacts(turns.filter(turn => turn.assistantCalls.some(call => dateOf(call.timestamp) === day)))
    parts.set(day, { complex: true, ...(pr ? { pr } : {}) })
  }
  for (const [day, runs] of groups) {
    if (complex.has(day)) continue
    parts.set(day, runs.map(({ turns, ...run }) => {
      const summary = build(turns)
      const facts = partFacts(summary)
      const { turns: _, archive: __, mcpInventory: ___, ...session } = summary
      return { ...run, session, facts }
    }))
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

// A lone session is shared, not copied: readers of summed sessions never write into them.
function sumSessions(sessions: Stored[]): Stored {
  if (sessions.length === 1) return { ...sessions[0]! }
  const session = structuredClone(sessions[0]!)
  for (const next of sessions.slice(1)) {
    for (const key of totals) session[key] = (session[key] ?? 0) + (next[key] ?? 0)
    for (const key of breakdowns) addRecords(session[key] as Record<string, object>, next[key] as Record<string, object>)
    if (next.firstTimestamp && (!session.firstTimestamp || next.firstTimestamp < session.firstTimestamp)) session.firstTimestamp = next.firstTimestamp
    if (next.lastTimestamp && (!session.lastTimestamp || next.lastTimestamp > session.lastTimestamp)) session.lastTimestamp = next.lastTimestamp
  }
  return session
}

/// The folder slices of one session as one row. Only the totals are exact: the
/// rows this feeds (top sessions, PRs, branches) read no turn-order facts.
export function sumSlices(slices: SessionSummary[]): Omit<SessionSummary, 'turns'> & { archive: SessionFacts } {
  const session = sumSessions(slices.map(({ turns: _, archive: __, ...rest }) => rest))
  const output = { total: 0, byModel: Object.create(null) as Record<string, number> }
  const basis = costBasisSums([])
  const files: Record<string, number> = Object.create(null)
  const days: SessionFacts['days'] = Object.create(null)
  const branches: BranchFacts[] = []
  const runs: RunFacts[] = []
  const pr: PrFacts = {}
  let prompts = 0
  let corrections = 0
  for (const { archive } of slices) {
    addBranches(branches, archive!.branches)
    runs.push(...archive!.runs ?? [])
    addPr(pr, archive!.pr)
    addRecords(days, archive!.days)
    output.total += archive!.output.total
    for (const [model, tokens] of Object.entries(archive!.output.byModel)) output.byModel[model] = (output.byModel[model] ?? 0) + tokens
    addNumbers(basis.shares, archive!.basis.shares)
    basis.total += archive!.basis.total
    for (const [file, edits] of Object.entries(archive!.files)) files[file] = (files[file] ?? 0) + edits
    prompts += archive!.prompts
    corrections += archive!.corrections
  }
  runs.sort((a, b) => a.firstTs.localeCompare(b.firstTs))
  return { ...session, archive: { output, basis, prompts, corrections, firstEditMs: null, files, days, branches, runs, ...(Object.keys(pr).length ? { pr } : {}) } }
}

function firstEditMs(start?: string, edit?: string): number | null {
  const startMs = Date.parse(start ?? '')
  if (Number.isNaN(startMs) || edit === undefined) return null
  const editMs = Date.parse(edit)
  return Number.isNaN(editMs) ? null : Math.max(0, editMs - startMs)
}

/// One session over a period from its day parts, or undefined when the parts
/// interleave and the turn order cannot be recovered from them.
export function mergeParts(parts: SessionRun[]): Omit<SessionSummary, 'turns'> & { archive: SessionFacts } | undefined {
  parts.sort((a, b) => a.first - b.first)
  for (let i = 1; i < parts.length; i++) if (parts[i]!.first <= parts[i - 1]!.last) return undefined
  const head = parts[0]!
  const session = sumSessions(parts.map(part => part.session))
  const output = { total: 0, byModel: Object.create(null) as Record<string, number> }
  const basis = costBasisSums([])
  const files: Record<string, number> = Object.create(null)
  const days: SessionFacts['days'] = Object.create(null)
  let savings: Savings
  const branches: BranchFacts[] = []
  const pr: PrFacts = {}
  let prompts = 0
  let corrections = 0
  let sawPrompt = false
  let edit: string | undefined
  for (const { facts, session: run } of parts) {
    const day = days[dateKey(run.firstTimestamp)] ??= { cost: 0, calls: 0, savingsUSD: 0 }
    day.cost += run.totalCostUSD
    day.calls += run.apiCalls
    day.savingsUSD += run.totalSavingsUSD
    output.total += facts.output.total
    for (const [model, tokens] of Object.entries(facts.output.byModel)) output.byModel[model] = (output.byModel[model] ?? 0) + tokens
    addNumbers(basis.shares, facts.basis.shares)
    basis.total += facts.basis.total
    for (const [file, edits] of Object.entries(facts.files)) files[file] = (files[file] ?? 0) + edits
    addBranches(branches, facts.branches)
    addPr(pr, facts.pr)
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
    archive: {
      output, basis, prompts, corrections, firstEditMs: firstEditMs(head.facts.start, edit), start: head.facts.start, files, days, savings,
      branches, runs: parts.map(part => part.facts.run), ...(Object.keys(pr).length ? { pr } : {}),
    },
  }
}
