import { win32 } from 'path'

import { getShortModelName } from './models.js'
import { buildFindings, cacheSavingOf, median, partsOf, redact, redactField, shellCommandDetail, sumParts, toolLabel, WHY_RULES, type FindingHelper, type FindingInput, type SessionWhy, type WhyAgent, type WhyFinding, type WhyStep, type WhyTurn } from './session-why.js'
import { sessionCacheHitPercent } from './sessions-report.js'
import type { ParsedApiCall, SessionSummary } from './types.js'

// The session view of a provider whose sessions are read from stored data
// only: its served calls with their stored tool steps, times and failures.

const TARGETED = new Set(['Edit', 'Write', 'Read', 'Bash'])
const STILL_RUNNING_MS = 10 * 60_000
const DAY_MS = 86_400_000

/// A helper run as stored: the calls it made, without its task.
export type StoredHelperRun = { id: string; description: string; agentType: string; calls: ParsedApiCall[]; lastTimestamp: string }

export type StoredViewOptions = {
  /// The call as its stored cost was priced.
  priced: (c: ParsedApiCall) => ParsedApiCall
  isCompaction: (c: ParsedApiCall) => boolean
  /// The finding kinds the stored data supports.
  findings: ReadonlySet<WhyFinding['kind']>
  /// The calls a prompt drew as its own steps; the rest belong to its helpers.
  ownCalls: (calls: ParsedApiCall[]) => ParsedApiCall[]
  /// Each helper run with the prompt it appears on, in the order they are listed.
  helpers: (turns: WhyTurn[]) => Array<{ turn: WhyTurn; run: StoredHelperRun }>
  /// Which own calls count as calls; every one when absent.
  countsAsCall?: (c: ParsedApiCall) => boolean
}

// Steps whose start or end the conversation did not record, or recorded
// outside the turn: they get no length, and no time-based finding uses them.
const timesOf = new WeakMap<WhyStep, { start: boolean; end: boolean }>()
const known = (s: WhyStep | undefined) => (s && timesOf.get(s)) ?? { start: false, end: false }

const ms = (iso: string) => Date.parse(iso)
export const shortModels = (calls: ParsedApiCall[]) => [...new Set(calls.map(c => getShortModelName(c.model)))]
const costOf = (calls: ParsedApiCall[]) => calls.reduce((s, c) => s + c.costUSD, 0)
// The secret patterns start at a word boundary, which an underscore hides, so
// each part of an `mcp__server__tool` name is checked on its own as well.
const toolName = (name: string) => redact(name).split('__').map(redact).join('__')

// One step per tool in the order `tools` lists them; the edit, write, read and
// shell ones take their target (a file, or a command shown as the Claude Code
// view shows one) from `toolSequence`, the next of its entries for those tools. A step runs from its recorded start for its recorded time, else
// it sits at the call's start with no length; a time before `start` or more
// than a day after `limit` counts as not recorded. A failed or stopped step
// shows its recorded exit code and a fixed cause.
function toolSteps(c: ParsedApiCall, at: number, start: number, limit: number): Array<Extract<WhyStep, { kind: 'tool' }>> {
  const targets = (c.toolSequence ?? []).flat()
  let next = 0
  return c.tools.map((name, i) => {
    if (TARGETED.has(name)) while (next < targets.length && !TARGETED.has(targets[next]!.tool)) next++
    const target = TARGETED.has(name) && targets[next]?.tool === name ? targets[next++] : undefined
    const command = target?.command ?? ''
    const path = target?.file ? redact(target.file) : ''
    const recorded = c.toolSteps?.[i]
    const began = recorded?.at !== undefined && recorded.at >= start && recorded.at <= limit
    const ended = began && recorded.ms !== undefined && recorded.at! + recorded.ms <= limit
    const from = began ? recorded.at! - start : at
    const step = {
      kind: 'tool' as const, start: from, end: from + (ended ? recorded.ms! : 0), name: toolName(name), label: path ? win32.basename(path) : redactField(toolLabel('Bash', { command })),
      isError: !!recorded?.cause, ...(recorded?.cause ? { error: { exitCode: recorded.exitCode ?? null, cause: recorded.cause, location: null, secondary: [] } } : {}),
      detail: path ? { path } : command ? { command: shellCommandDetail(command) } : null, parent: -1, resultChars: recorded?.chars ?? 0,
    }
    timesOf.set(step, { start: began, end: ended })
    return step
  })
}

// A model step per call, in time order, each followed by its tool steps; times
// are from `start`.
function callSteps(calls: ParsedApiCall[], start: number, priced: StoredViewOptions['priced']): Array<Extract<WhyStep, { kind: 'model' }> | Extract<WhyStep, { kind: 'tool' }>> {
  const steps: WhyStep[] = []
  const limit = Math.max(start, ...calls.map(c => ms(c.timestamp)).filter(Number.isFinite)) + DAY_MS
  calls.forEach((c, j) => {
    // A call with no readable time sits at the start of its prompt.
    const at = Number.isFinite(ms(c.timestamp)) ? ms(c.timestamp) - start : 0
    const u = priced(c).usage
    const tools = toolSteps(c, at, start, limit)
    const cachedPct = sessionCacheHitPercent(u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens)
    const parent = steps.length
    const ended = c.generationMs !== undefined && start + at + c.generationMs <= limit
    const model: WhyStep = {
      kind: 'model', start: at, end: at + (ended ? c.generationMs! : 0), model: getShortModelName(c.model), cost: c.costUSD,
      ...(c.costBasis && c.costBasis !== 'calculated' ? { basis: c.costBasis } : {}), parts: partsOf(priced(c)),
      startedBy: j === 0 ? 'prompt' : calls[j - 1]!.tools.length > 0 ? 'tool' : 'message',
      tokens: { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadInputTokens, cacheWrite: u.cacheCreationInputTokens },
      cachedPct: cachedPct === null ? null : Math.round(cachedPct * 10) / 10, toolCalls: tools.length,
      ...(c.failure ? { failure: c.failure } : {}),
    }
    timesOf.set(model, { start: true, end: ended })
    steps.push(model, ...tools.map(s => {
      const step = { ...s, parent }
      timesOf.set(step, known(s))
      return step
    }))
  })
  const answer = steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model').at(-1)
  if (answer) answer.answer = true
  return steps
}

export const byTime = (calls: ParsedApiCall[]) => [...calls].sort((a, b) => ms(a.timestamp) - ms(b.timestamp))

// No stored call of the parent names the helper it started, so the helper's own
// first call is its start: the renderer draws its steps from `delegatedAt`.
function helperAgent(child: StoredHelperRun, start: number, priced: StoredViewOptions['priced']): { run: FindingHelper; agent: WhyAgent } {
  const calls = byTime(child.calls)
  const callList = calls.map(priced)
  const times = calls.map(c => ms(c.timestamp)).filter(Number.isFinite)
  const first = times.length ? new Date(Math.min(...times)).toISOString() : null
  const steps = callSteps(calls, first ? ms(first) : start, priced)
  // The span the renderer gives the helper ends where its last step does.
  const last = first ? new Date(ms(first) + Math.max(0, ...steps.map(s => s.end))).toISOString() : null
  const models = steps.filter(s => s.kind === 'model')
  const helper = { id: child.id, description: child.description, models: shortModels(calls), calls: models.length, nested: false, loose: true }
  const { parts, tokens } = sumParts(callList)
  return {
    run: { ...helper, callList },
    agent: {
      ...helper, agentType: child.agentType, cost: models.reduce((s, m) => s + m.cost, 0), parentId: null, model: helper.models[0] ?? '', background: false,
      state: Date.now() - ms(child.lastTimestamp) < STILL_RUNNING_MS ? 'running' : 'stopped', task: '',
      delegatedAt: first, firstCallAt: first, lastCallAt: last, handedBackAt: null, handedBackIn: null,
      taskTokensEst: 0, reportTokensEst: 0, handBackCost: 0, cacheSaving: cacheSavingOf(callList),
      requests: models.length, toolCalls: steps.length - models.length, parts, tokens, steps,
    },
  }
}

export function storedSessionWhy(session: SessionSummary, opts: StoredViewOptions): SessionWhy {
  const { priced, isCompaction, ownCalls } = opts
  const counted = (calls: ParsedApiCall[]) => (opts.countsAsCall ? calls.filter(opts.countsAsCall).length : calls.length)
  const allCalls: FindingInput['allCalls'] = []
  const pricedTurns: ParsedApiCall[][] = []
  const turns: WhyTurn[] = session.turns.map((t, ti) => {
    const calls = byTime(ownCalls(t.assistantCalls))
    const times = [t.timestamp, ...calls.map(c => c.timestamp)].map(ms).filter(Number.isFinite)
    const start = times.length ? Math.min(...times) : 0
    for (const c of calls) allCalls.push({ call: priced(c), ts: Number.isFinite(ms(c.timestamp)) ? ms(c.timestamp) : start, turn: ti + 1, toolUse: c.tools.length > 0 })
    const steps = callSteps(calls, start, priced)
    const end = Math.max(start, ...calls.map(c => ms(c.timestamp)).filter(Number.isFinite), ...steps.map(s => start + s.end))
    pricedTurns.push(calls.map(priced))
    return {
      i: ti + 1, ts: new Date(start).toISOString(), prompt: { text: redact(t.userMessage), kind: 'text' }, cost: costOf(calls), ...sumParts(pricedTurns[ti]!),
      calls: counted(calls), models: shortModels(calls), helperCost: 0, helpers: [], wallMs: end - start, steps,
      compactions: calls.filter(isCompaction).map(c => c.timestamp),
    }
  })
  allCalls.sort((a, b) => a.ts - b.ts)

  const helpers: FindingHelper[] = []
  const turnOfHelper = new Map<string, number>()
  for (const { turn: t, run: child } of opts.helpers(turns)) {
    const { run, agent } = helperAgent(child, ms(t.ts), priced)
    helpers.push(run)
    turnOfHelper.set(run.id, t.i)
    t.helpers.push(agent)
    t.helperCost += agent.cost
  }

  const calls = session.turns.flatMap(t => ownCalls(t.assistantCalls))
  const total = costOf(calls)
  const helperCost = turns.reduce((s, t) => s + t.helperCost, 0)
  const med = median(turns.map(t => t.cost))
  const byModel = new Map<string, number>()
  for (const c of calls) byModel.set(getShortModelName(c.model), (byModel.get(getShortModelName(c.model)) ?? 0) + c.costUSD)
  const findings = buildFindings({
    read: { turns: session.turns.map((t, i) => ({ ...t, assistantCalls: pricedTurns[i]! })), compactions: calls.filter(isCompaction).map(c => ms(c.timestamp)), pastes: new Map() },
    turns, helpers, turnOfHelper, allCalls, stepResult: new Map(), total, helperCost, median: med, kinds: opts.findings,
  }).filter(f => {
    // A time-based finding stands only on times the conversation recorded.
    const turn = turns[(f.turn ?? 0) - 1]
    const k = f.step ?? -1
    if (f.kind === 'slowCall') return known(turn?.steps[k]).end
    if (f.kind !== 'idle') return true
    return !!turn && !turn.helpers.length && known(turn.steps[k]).start && turn.steps.slice(0, k).every(s => known(s).end)
  })
  findings.forEach((f, i) => { f.id = `f${i + 1}` })
  const parentId = session.lineage?.parentSessionId === session.sessionId ? undefined : session.lineage?.parentSessionId
  return {
    sessionId: session.sessionId,
    ...(parentId ? { parentId } : {}),
    title: redact(session.title ?? ''),
    project: session.project,
    startedAt: turns[0]?.ts ?? '',
    endedAt: session.lastTimestamp,
    cost: total,
    calls: counted(calls),
    ...sumParts(pricedTurns.flat()),
    models: [...byModel].map(([model, cost]) => ({ model, cost })).sort((a, b) => b.cost - a.cost),
    helperCost,
    helperCount: helpers.length,
    median: med,
    turns,
    findings,
    rules: WHY_RULES,
    detailsOmitted: false,
    prWork: { opened: [], reviewRuns: [], reviewCost: 0 },
  }
}
