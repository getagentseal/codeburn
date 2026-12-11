import { win32 } from 'path'

import { getShortModelName, pricingModelAt } from '../models.js'
import { buildFindings, cacheSavingOf, median, partsOf, redact, sumParts, WHY_RULES, type FindingHelper, type FindingInput, type SessionWhy, type WhyAgent, type WhyFinding, type WhyStep, type WhyTurn } from '../session-why.js'
import { callBillableOutputTokens } from '../session-output.js'
import { sessionCacheHitPercent } from '../sessions-report.js'
import type { ParsedApiCall, SessionSummary } from '../types.js'
import { normalizePricingModel } from './antigravity.js'

// Stored sessions keep no result text (carried results), cache-write split
// (starting context) or error text (failed steps), so only these findings can
// be told from them. Idle gaps are left out of prompts that ran a helper, whose
// wait is not a recorded step.
const FINDINGS = new Set<WhyFinding['kind']>(['hotspot', 'coordination', 'reread', 'helpers', 'idle', 'slowCall'])
const TARGETED = new Set(['Edit', 'Write', 'Read', 'Bash'])
const STILL_RUNNING_MS = 10 * 60_000

const ms = (iso: string) => Date.parse(iso)
const isCompaction = (c: ParsedApiCall) => c.deduplicationKey.includes(':checkpoint:')
const shortModels = (calls: ParsedApiCall[]) => [...new Set(calls.map(c => getShortModelName(c.model)))]
const costOf = (calls: ParsedApiCall[]) => calls.reduce((s, c) => s + c.costUSD, 0)
// The secret patterns start at a word boundary, which an underscore hides, so
// each part of an `mcp__server__tool` name is checked on its own as well.
const toolName = (name: string) => redact(name).split('__').map(redact).join('__')

// The call as its stored cost was priced: the pricing model, reasoning in output.
const priced = (c: ParsedApiCall): ParsedApiCall => ({
  ...c,
  model: pricingModelAt(normalizePricingModel(c.model), c.timestamp),
  usage: { ...c.usage, outputTokens: callBillableOutputTokens(c) },
})

// One step per tool in the order `tools` lists them; the edit, write, read and
// shell ones take their target from `toolSequence`, which lists those in the
// same order. A step runs from its recorded start for its recorded time, else
// it sits at the call's start with no length. Failures are counted per call,
// so a step is marked only when the count leaves no doubt which steps failed.
function toolSteps(c: ParsedApiCall, at: number, start: number): Array<Extract<WhyStep, { kind: 'tool' }>> {
  const targets = (c.toolSequence ?? []).flat()
  let next = 0
  const steps = c.tools.map((name, i) => {
    const target = TARGETED.has(name) && targets[next]?.tool === name ? targets[next++] : undefined
    const command = target?.command ? redact(target.command) : ''
    const path = target?.file ? redact(target.file) : ''
    const recorded = c.toolSteps?.[i]
    const from = recorded?.at !== undefined ? recorded.at - start : at
    return {
      kind: 'tool' as const, start: from, end: from + (recorded?.ms ?? 0), name: toolName(name), label: path ? win32.basename(path) : command, isError: false,
      detail: path ? { path } : command ? { command } : null, parent: -1, resultChars: recorded?.chars ?? 0, targeted: !!target,
    }
  })
  const targeted = steps.filter(s => s.targeted)
  const errors = c.toolErrors ?? 0
  const sure = targeted.length > 0 && (errors >= targeted.length || (targeted.length === 1 && c.interrupted === true))
  return steps.map(({ targeted: t, ...s }) => (sure && t ? { ...s, isError: true } : s))
}

// A model step per call, in time order, each followed by its tool steps; times
// are from `start`.
function callSteps(calls: ParsedApiCall[], start: number): Array<Extract<WhyStep, { kind: 'model' }> | Extract<WhyStep, { kind: 'tool' }>> {
  const steps: WhyStep[] = []
  calls.forEach((c, j) => {
    const at = ms(c.timestamp) - start
    const u = priced(c).usage
    const tools = toolSteps(c, at, start)
    const cachedPct = sessionCacheHitPercent(u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens)
    const parent = steps.length
    steps.push({
      kind: 'model', start: at, end: at + (c.generationMs ?? 0), model: getShortModelName(c.model), cost: c.costUSD,
      ...(c.costBasis && c.costBasis !== 'calculated' ? { basis: c.costBasis } : {}), parts: partsOf(priced(c)),
      startedBy: j === 0 ? 'prompt' : calls[j - 1]!.tools.length > 0 ? 'tool' : 'message',
      tokens: { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadInputTokens, cacheWrite: u.cacheCreationInputTokens },
      cachedPct: cachedPct === null ? null : Math.round(cachedPct * 10) / 10, toolCalls: tools.length,
    }, ...tools.map(s => ({ ...s, parent })))
  })
  const answer = steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model').at(-1)
  if (answer) answer.answer = true
  return steps
}

const byTime = (calls: ParsedApiCall[]) => [...calls].sort((a, b) => ms(a.timestamp) - ms(b.timestamp))

// No stored call of the parent names the helper it started, so the helper's own
// first call is its start: the renderer draws its steps from `delegatedAt`.
function helperAgent(child: SessionSummary, start: number): { run: FindingHelper; agent: WhyAgent } {
  const calls = byTime(child.turns.flatMap(t => t.assistantCalls))
  const callList = calls.map(priced)
  const times = calls.map(c => ms(c.timestamp)).filter(Number.isFinite)
  const first = times.length ? new Date(Math.min(...times)).toISOString() : null
  const steps = callSteps(calls, first ? ms(first) : start)
  // The span the renderer gives the helper ends where its last step does.
  const last = first ? new Date(ms(first) + Math.max(0, ...steps.map(s => s.end))).toISOString() : null
  const models = steps.filter(s => s.kind === 'model')
  const helper = { id: child.sessionId, description: redact(child.title ?? ''), models: shortModels(calls), calls: models.length, nested: false, loose: true }
  const { parts, tokens } = sumParts(callList)
  return {
    run: { ...helper, callList },
    agent: {
      ...helper, agentType: '', cost: models.reduce((s, m) => s + m.cost, 0), parentId: null, model: helper.models[0] ?? '', background: false,
      state: Date.now() - ms(child.lastTimestamp) < STILL_RUNNING_MS ? 'running' : 'stopped', task: '',
      delegatedAt: first, firstCallAt: first, lastCallAt: last, handedBackAt: null, handedBackIn: null,
      taskTokensEst: 0, reportTokensEst: 0, handBackCost: 0, cacheSaving: cacheSavingOf(callList),
      requests: models.length, toolCalls: steps.length - models.length, parts, tokens, steps,
    },
  }
}

export function antigravitySessionWhy(session: SessionSummary, stored: SessionSummary[]): SessionWhy {
  const allCalls: FindingInput['allCalls'] = []
  const pricedTurns: ParsedApiCall[][] = []
  const turns: WhyTurn[] = session.turns.map((t, ti) => {
    const calls = byTime(t.assistantCalls)
    const start = Math.min(...[t.timestamp, ...calls.map(c => c.timestamp)].map(ms).filter(Number.isFinite))
    for (const c of calls) allCalls.push({ call: priced(c), ts: ms(c.timestamp), turn: ti + 1, toolUse: c.tools.length > 0 })
    const steps = callSteps(calls, start)
    const end = Math.max(start, ...calls.map(c => ms(c.timestamp)), ...steps.map(s => start + s.end))
    pricedTurns.push(calls.map(priced))
    return {
      i: ti + 1, ts: new Date(start).toISOString(), prompt: { text: redact(t.userMessage), kind: 'text' }, cost: costOf(calls), ...sumParts(pricedTurns[ti]!),
      calls: calls.length, models: shortModels(calls), helperCost: 0, helpers: [], wallMs: end - start, steps,
      compactions: calls.filter(isCompaction).map(c => c.timestamp),
    }
  })
  allCalls.sort((a, b) => a.ts - b.ts)

  const helpers: FindingHelper[] = []
  const turnOfHelper = new Map<string, number>()
  for (const child of stored.filter(s => s.lineage?.parentSessionId === session.sessionId && s.sessionId !== session.sessionId)) {
    const t = [...turns].reverse().find(x => ms(x.ts) <= ms(child.firstTimestamp)) ?? turns[0]
    if (!t) continue
    const { run, agent } = helperAgent(child, ms(t.ts))
    helpers.push(run)
    turnOfHelper.set(run.id, t.i)
    t.helpers.push(agent)
    t.helperCost += agent.cost
  }

  const calls = session.turns.flatMap(t => t.assistantCalls)
  const total = costOf(calls)
  const helperCost = turns.reduce((s, t) => s + t.helperCost, 0)
  const med = median(turns.map(t => t.cost))
  const byModel = new Map<string, number>()
  for (const c of calls) byModel.set(getShortModelName(c.model), (byModel.get(getShortModelName(c.model)) ?? 0) + c.costUSD)
  const findings = buildFindings({
    read: { turns: session.turns.map((t, i) => ({ ...t, assistantCalls: pricedTurns[i]! })), compactions: calls.filter(isCompaction).map(c => ms(c.timestamp)), pastes: new Map() },
    turns, helpers, turnOfHelper, allCalls, stepResult: new Map(), total, helperCost, median: med, kinds: FINDINGS,
  }).filter(f => f.kind !== 'idle' || !turns[(f.turn ?? 0) - 1]?.helpers.length)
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
    calls: calls.length,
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
