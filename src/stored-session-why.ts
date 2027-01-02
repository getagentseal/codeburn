import { win32 } from 'path'

import { getShortModelName } from './models.js'
import { callBillableOutputTokens } from './session-output.js'
import { buildFindings, cacheSavingOf, median, partsOf, priceFor, publicHelper, redact, redactField, shellCommandDetail, sumParts, toolLabel, WHY_RULES, type FindingHelper, type FindingInput, type SessionWhy, type WhyAgent, type WhyDetail, type WhyError, type WhyFinding, type WhyStep, type WhyTurn } from './session-why.js'
import { sessionCacheHitPercent } from './sessions-report.js'
import { estimateTokensFromChars } from './token-estimate.js'
import type { ParsedApiCall, SessionSummary } from './types.js'

// The session view of a provider whose sessions are read from stored data
// only: its served calls with their stored tool steps, times and failures.

const TARGETED = new Set(['Edit', 'Write', 'Read', 'Bash'])
const STILL_RUNNING_MS = 10 * 60_000
const DAY_MS = 86_400_000

/// A helper run as stored: the calls it made. `task` and `state` only where the
/// tool's own files say what it was asked and how it ended.
export type StoredHelperRun = {
  id: string; description: string; agentType: string; calls: ParsedApiCall[]; lastTimestamp: string
  task?: { text: string; chars: number }; state?: WhyAgent['state']
  /// The helper that started it, when another helper did.
  parentId?: string
}

/// What the tool's own files say of one tool call beyond what is stored.
export type StepText = {
  label: string
  detail: WhyDetail | null
  /// The result as the model was given it.
  text: string
  /// What the result says went wrong, for a call that failed.
  error?: WhyError
  /// The helper the call started.
  helper?: { id: string; background: boolean }
  /// The user turned the call down or stopped it.
  userStopped?: boolean
  /// An edited message took the call out of the chat again.
  dropped?: boolean
}

/// What the tool's own files say of one prompt. `pastedChars`: its size, when too long to have been typed.
export type TurnNotes = Pick<WhyTurn, 'mode' | 'attempts'> & { pastedChars?: number }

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
  /// Each call's tools, in the order of its `tools`, where the files still hold them.
  texts?: ReadonlyMap<ParsedApiCall, ReadonlyArray<StepText | undefined>>
  /// A step's detail was left out to keep the view small.
  detailsOmitted?: boolean
  notes?: (turn: SessionSummary['turns'][number]) => TurnNotes
}

// Steps whose start or end the conversation did not record, or recorded
// outside the turn: they get no length, and no time-based finding uses them.
const timesOf = new WeakMap<WhyStep, { start: boolean; end: boolean }>()
// What the files say of a tool step.
const textOf = new WeakMap<WhyStep, StepText>()
const known = (s: WhyStep | undefined) => (s && timesOf.get(s)) ?? { start: false, end: false }

const ms = (iso: string) => Date.parse(iso)
export const shortModels = (calls: ParsedApiCall[]) => [...new Set(calls.map(c => getShortModelName(c.model, c.provider)))]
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
function toolSteps(c: ParsedApiCall, at: number, start: number, limit: number, texts: StoredViewOptions['texts']): Array<Extract<WhyStep, { kind: 'tool' }>> {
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
    const said = texts?.get(c)?.[i]
    const step = {
      kind: 'tool' as const, start: from, end: from + (ended ? recorded.ms! : 0), name: toolName(name), label: said?.label || (path ? win32.basename(path) : redactField(toolLabel('Bash', { command }))),
      isError: !!recorded?.cause, ...(recorded?.cause ? { error: { location: null, secondary: [], ...said?.error, exitCode: recorded.exitCode ?? said?.error?.exitCode ?? null, cause: said?.error?.cause ?? recorded.cause } } : {}),
      detail: said ? said.detail : path ? { path } : command ? { command: shellCommandDetail(command) } : null, parent: -1, resultChars: said?.text.length || recorded?.chars || 0,
    }
    timesOf.set(step, { start: began, end: ended })
    if (said) textOf.set(step, said)
    return step
  })
}

// A model step per call, in time order, each followed by its tool steps; times
// are from `start`.
function callSteps(calls: ParsedApiCall[], start: number, { priced, texts }: Pick<StoredViewOptions, 'priced' | 'texts'>): Array<Extract<WhyStep, { kind: 'model' }> | Extract<WhyStep, { kind: 'tool' }>> {
  const steps: WhyStep[] = []
  const limit = Math.max(start, ...calls.map(c => ms(c.timestamp)).filter(Number.isFinite)) + DAY_MS
  calls.forEach((c, j) => {
    // A call with no readable time sits at the start of its prompt.
    const at = Number.isFinite(ms(c.timestamp)) ? ms(c.timestamp) - start : 0
    const u = priced(c).usage
    const tools = toolSteps(c, at, start, limit, texts)
    const cachedPct = sessionCacheHitPercent(u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens)
    const parent = steps.length
    const ended = c.generationMs !== undefined && start + at + c.generationMs <= limit
    const model: WhyStep = {
      kind: 'model', start: at, end: at + (ended ? c.generationMs! : 0), model: getShortModelName(c.model, c.provider), cost: c.costUSD,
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
      const said = textOf.get(s)
      if (said) textOf.set(step, said)
      return step
    }))
  })
  const answer = steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model').at(-1)
  if (answer) answer.answer = true
  return steps
}

export const byTime = (calls: ParsedApiCall[]) => [...calls].sort((a, b) => ms(a.timestamp) - ms(b.timestamp))

type Spawn = { turn: WhyTurn; step: Extract<WhyStep, { kind: 'tool' }>; text: StepText; helper: NonNullable<StepText['helper']> }

// Where the prompt's next call read what a helper handed back, and its price there.
function handBack({ turn, step, text, helper }: Spawn, calls: ParsedApiCall[], priced: StoredViewOptions['priced']): Pick<WhyAgent, 'handedBackAt' | 'handedBackIn' | 'reportTokensEst' | 'handBackCost'> | null {
  if (helper.background || step.isError || !known(step).end) return null
  const reportTokensEst = estimateTokensFromChars(text.text.length)
  const readIn = turn.steps.filter(s => s.kind === 'model').findIndex(s => s.start >= step.end)
  const reader = calls[readIn]
  return {
    handedBackAt: new Date(ms(turn.ts) + step.end).toISOString(), handedBackIn: readIn < 0 ? null : readIn + 1, reportTokensEst,
    handBackCost: reader ? Math.min(reader.costUSD, priceFor(priced(reader), reportTokensEst, 0, 0, 0)) : 0,
  }
}

// Without the step that started it, the helper's own first call is its start:
// the renderer draws its steps from `delegatedAt`.
function helperAgent(child: StoredHelperRun, start: number, opts: Pick<StoredViewOptions, 'priced' | 'texts'>, spawn?: Spawn, back?: ReturnType<typeof handBack>): { run: FindingHelper; agent: WhyAgent } {
  const { priced } = opts
  const calls = byTime(child.calls)
  const callList = calls.map(priced)
  const times = calls.map(c => ms(c.timestamp)).filter(Number.isFinite)
  const first = times.length ? new Date(Math.min(...times)).toISOString() : null
  const from = spawn ? ms(spawn.turn.ts) + spawn.step.start : first ? ms(first) : start
  const steps = callSteps(calls, from, opts)
  // The span the renderer gives the helper ends where its last step does.
  const last = first ? new Date(from + Math.max(0, ...steps.map(s => s.end))).toISOString() : null
  const models = steps.filter(s => s.kind === 'model')
  const helper = { id: child.id, description: child.description, models: shortModels(calls), calls: models.length, nested: child.parentId !== undefined, loose: !spawn && child.parentId === undefined }
  const { parts, tokens } = sumParts(callList)
  return {
    run: { ...helper, callList },
    agent: {
      ...helper, agentType: child.agentType, cost: models.reduce((s, m) => s + m.cost, 0), parentId: child.parentId ?? null, model: helper.models[0] ?? '', background: spawn?.helper.background ?? false,
      state: back ? 'done' : child.state ?? (Date.now() - ms(child.lastTimestamp) < STILL_RUNNING_MS ? 'running' : 'stopped'), task: child.task?.text ?? '',
      delegatedAt: spawn ? new Date(from).toISOString() : first, firstCallAt: first, lastCallAt: last, handedBackAt: null, handedBackIn: null,
      taskTokensEst: estimateTokensFromChars(child.task?.chars ?? 0), reportTokensEst: 0, handBackCost: 0, ...back, cacheSaving: cacheSavingOf(callList),
      requests: models.length, toolCalls: steps.length - models.length, parts, tokens, steps,
    },
  }
}

/// The findings a stored session supports. It keeps no result text (carried
/// results), cache-write split (starting context) or error text (failed steps).
/// Idle gaps are left out of prompts that ran a helper no step is known to have
/// started: the wait for it shows in none.
export const STORED_FINDINGS: ReadonlySet<WhyFinding['kind']> = new Set(['hotspot', 'coordination', 'reread', 'helpers', 'idle', 'slowCall'])
/// Those a session supports whose files still hold its results.
export const TEXT_FINDINGS: ReadonlySet<WhyFinding['kind']> = new Set([...STORED_FINDINGS, 'failed', 'carry'])

/// The call with its reasoning counted in its output, as its cost was priced.
export const pricedWithReasoning = (c: ParsedApiCall): ParsedApiCall => ({ ...c, usage: { ...c.usage, outputTokens: callBillableOutputTokens(c) } })

/// A helper that is a session of its own.
export const childRun = (child: SessionSummary): StoredHelperRun =>
  ({ id: child.sessionId, description: redactField(child.title ?? ''), agentType: '', calls: child.turns.flatMap(t => t.assistantCalls), lastTimestamp: child.lastTimestamp })

/// Helpers that are sessions of their own, each placed on the last prompt that
/// started before it.
export function childSessionHelpers(session: SessionSummary, stored: SessionSummary[]): StoredViewOptions['helpers'] {
  return turns => stored.filter(s => s.lineage?.parentSessionId === session.sessionId && s.sessionId !== session.sessionId).flatMap(child => {
    const turn = [...turns].reverse().find(x => ms(x.ts) <= ms(child.firstTimestamp)) ?? turns[0]
    return turn ? [{ turn, run: childRun(child) }] : []
  })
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
    const steps = callSteps(calls, start, opts)
    const { mode, attempts } = opts.notes?.(t) ?? {}
    const end = Math.max(start, ...calls.map(c => ms(c.timestamp)).filter(Number.isFinite), ...steps.map(s => start + s.end))
    pricedTurns.push(calls.map(priced))
    return {
      i: ti + 1, ts: new Date(start).toISOString(), prompt: { text: redact(t.userMessage), kind: 'text' }, cost: costOf(calls), ...sumParts(pricedTurns[ti]!),
      calls: counted(calls), models: shortModels(calls), helperCost: 0, helpers: [], wallMs: end - start, steps,
      compactions: calls.filter(isCompaction).map(c => c.timestamp),
      ...(mode ? { mode } : {}), ...(attempts ? { attempts } : {}),
    }
  })
  allCalls.sort((a, b) => a.ts - b.ts)

  const helpers: FindingHelper[] = []
  const turnOfHelper = new Map<string, number>()
  const stepResult: FindingInput['stepResult'] = new Map()
  const spawns = new Map<string, Spawn>()
  for (const turn of turns) for (const step of turn.steps) {
    const text = textOf.get(step)
    if (step.kind !== 'tool' || !text) continue
    stepResult.set(step, { ts: ms(turn.ts) + step.end, isError: step.isError, text: text.text, tur: {}, chars: text.text.length, userStopped: text.userStopped, dropped: text.dropped })
    if (text.helper) spawns.set(text.helper.id, { turn, step, text, helper: text.helper })
  }
  for (const { turn, run: child } of opts.helpers(turns)) {
    const spawn = spawns.get(child.id)
    const t = spawn?.turn ?? turn
    const { run, agent } = helperAgent(child, ms(t.ts), opts, spawn, spawn && handBack(spawn, byTime(ownCalls(session.turns[t.i - 1]!.assistantCalls)), priced))
    if (spawn) {
      spawn.step.helperCost = agent.cost
      if (spawn.step.detail) spawn.step.detail.helper = publicHelper(agent)
    }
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
  for (const c of calls) byModel.set(getShortModelName(c.model, c.provider), (byModel.get(getShortModelName(c.model, c.provider)) ?? 0) + c.costUSD)
  const pastes = new Map(session.turns.flatMap((t, i) => {
    const chars = opts.notes?.(t).pastedChars
    return chars ? [[ms(turns[i]!.ts), chars] as const] : []
  }))
  const findings = buildFindings({
    read: { turns: session.turns.map((t, i) => ({ ...t, assistantCalls: pricedTurns[i]! })), compactions: calls.filter(isCompaction).map(c => ms(c.timestamp)), pastes },
    turns, helpers, turnOfHelper, allCalls, stepResult, total, helperCost, median: med, kinds: opts.findings,
    asInput: !allCalls.some(c => c.call.usage.cacheCreationInputTokens > 0),
  }).filter(f => {
    // A time-based finding stands only on times the conversation recorded.
    const turn = turns[(f.turn ?? 0) - 1]
    const k = f.step ?? -1
    if (f.kind === 'slowCall') return known(turn?.steps[k]).end
    if (f.kind !== 'idle') return true
    return !!turn && !turn.helpers.some(h => h.loose) && known(turn.steps[k]).start && turn.steps.slice(0, k).every(s => known(s).end)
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
    detailsOmitted: opts.detailsOmitted ?? false,
    prWork: { opened: [], reviewRuns: [], reviewCost: 0 },
  }
}
