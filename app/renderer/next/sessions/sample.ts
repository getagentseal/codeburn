import type { SessionDrillRow, SessionWhy, WhyAgent, WhyParts, WhyStep, WhyTokens, WhyTurn } from '../../lib/types'

const PRICES = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }
const partsOf = (tokens: WhyTokens, factor = 1): WhyParts => ({
  input: tokens.input * PRICES.input * factor / 1e6, output: tokens.output * PRICES.output * factor / 1e6, cacheRead: tokens.cacheRead * PRICES.cacheRead * factor / 1e6, cacheWrite: tokens.cacheWrite * PRICES.cacheWrite * factor / 1e6, webSearch: 0,
})
const total = (parts: WhyParts) => parts.input + parts.output + parts.cacheRead + parts.cacheWrite + parts.webSearch
const add = <T extends Record<string, number>>(list: T[], start: T): T => list.reduce((all, one) => Object.fromEntries(Object.keys(all).map(key => [key, all[key]! + one[key]!])) as T, start)
const NO_TOKENS: WhyTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const NO_PARTS: WhyParts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 }

type Model = Extract<WhyStep, { kind: 'model' }>
type Tool = Extract<WhyStep, { kind: 'tool' }>

/** Seconds, and tokens in thousands. */
export const call = (start: number, end: number, [input, output, cacheRead, cacheWrite]: number[], extra: Partial<Model> = {}): Model => {
  const tokens = { input: input! * 1000, output: output! * 1000, cacheRead: cacheRead! * 1000, cacheWrite: cacheWrite! * 1000 }, parts = partsOf(tokens, extra.model === 'Haiku 4.5' ? 0.2 : 1)
  return { kind: 'model', start: start * 1000, end: end * 1000, model: 'Opus 5.5', cost: total(parts), basis: 'calculated', parts, tokens, startedBy: start ? 'tool' : 'prompt', cachedPct: cacheRead! / (input! + cacheRead! + cacheWrite!) * 100, toolCalls: 0, ...extra }
}
export const tool = (start: number, end: number, name: string, label: string, extra: Partial<Tool> = {}): Tool => ({ kind: 'tool', start: start * 1000, end: end * 1000, name, label, isError: false, detail: null, resultChars: 1200, ...extra })

export function turnOf(i: number, ts: string, text: string, steps: WhyStep[], extra: Partial<WhyTurn> = {}): WhyTurn {
  const calls = steps.filter((step): step is Model => step.kind === 'model'), helpers = extra.helpers ?? []
  return {
    i, ts, prompt: { text, kind: 'text' }, cost: calls.reduce((all, one) => all + one.cost, 0), parts: add(calls.map(one => one.parts), NO_PARTS), tokens: add(calls.map(one => one.tokens), NO_TOKENS),
    calls: calls.length, models: [...new Set(calls.map(one => one.model))], helperCost: helpers.reduce((all, one) => all + one.cost, 0), helpers, wallMs: Math.max(0, ...steps.map(step => step.end)), steps, ...extra,
  }
}

export function helperOf(id: string, description: string, from: number, to: number, steps: WhyStep[], extra: Partial<WhyAgent> = {}): WhyAgent {
  const calls = steps.filter((step): step is Model => step.kind === 'model'), when = (seconds: number) => new Date(Date.parse('2026-12-21T10:12:00.000Z') + seconds * 1000).toISOString()
  const parts = add(calls.map(one => one.parts), NO_PARTS)
  return {
    id, description, agentType: 'Explore', models: ['Haiku 4.5'], model: 'Haiku 4.5', calls: calls.length, requests: calls.length, cost: total(parts), nested: false, loose: false, parentId: null, background: false, state: 'done',
    task: `${description}. Read the handlers under src/webhooks and report every place that sets a timeout.\nName the file and the line.`, delegatedAt: when(from), firstCallAt: when(from + 1), lastCallAt: when(to - 1), handedBackAt: when(to), handedBackIn: 3,
    taskTokensEst: 420, reportTokensEst: 1900, handBackCost: 0.0095, cacheSaving: 0.12, toolCalls: steps.length - calls.length, parts, tokens: add(calls.map(one => one.tokens), NO_TOKENS), steps, ...extra,
  }
}

const search = (start: number, end: number, label: string) => tool(start, end, 'Grep', label, { detail: { input: `{\n "pattern": "${label}"\n}`, output: 'src/webhooks/retry.ts:41\nsrc/webhooks/queue.ts:12' } })
const small = { model: 'Haiku 4.5' }
const helpersOf = () => [
  helperOf('h1', 'Find every retry timeout', 14, 96, [call(1, 9, [3, 0.6, 0, 18], small), search(9, 11, 'timeout'), call(11, 40, [0.2, 1.2, 18, 6], small), search(40, 43, 'setTimeout'), call(43, 80, [0.2, 2.1, 24, 5], small)]),
  helperOf('h2', 'Check how the queue drops events and whether the dead letter table is ever read again', 14, 74, [call(1, 12, [3, 0.5, 0, 18], small), search(12, 13, 'deadLetter'), call(13, 58, [0.2, 1.8, 18, 9], small)], { agentType: 'general-purpose' }),
  helperOf('h3', 'Read the queue tests', 30, 66, [call(1, 30, [2, 0.9, 0, 12], small)], { parentId: 'h2', nested: true, handBackCost: 0.002, handedBackIn: null }),
  helperOf('h4', 'Watch the staging log', 20, 210, [call(1, 180, [2, 1.4, 0, 14], small)], { background: true, state: 'stopped', handedBackAt: null, handedBackIn: null, handBackCost: 0, reportTokensEst: 0 }),
]
const OUTPUT = 'Exit code 1\n> vitest run src/webhooks\n FAIL  src/webhooks/retry.test.ts > gives up after five tries\nAssertionError: expected 6 to be 5\n Tests  1 failed | 41 passed'

/** An invented session with everything a session can have. */
export function whySample(): SessionWhy {
  const helpers = helpersOf(), turns = [
    turnOf(1, '2026-12-21T10:00:00.000Z', 'Webhooks from the payment provider are sometimes handled twice. Find out why and fix it without changing the public API', [
      call(0, 12, [4, 0.7, 12, 32], { toolCalls: 2 }), tool(12, 13, 'Read', 'retry.ts', { parent: 0, parallel: { index: 1, of: 2 }, resultChars: 52_000, detail: { path: 'src/webhooks/retry.ts', lines: 1240, output: 'export async function retry(event: WebhookEvent) {\n  // …' } }),
      tool(12, 14, 'Glob', 'src/webhooks/**', { parent: 0, parallel: { index: 2, of: 2 } }), call(14, 38, [0.3, 2.1, 44, 14], { toolCalls: 1 }),
      tool(38, 39, 'Edit', 'retry.ts', { parent: 3, detail: { path: 'src/webhooks/retry.ts', diff: '@@ -41,3 +41,4 @@\n-  await handle(event)\n+  if (await seen(event.id)) return\n+  await handle(event)' } }), call(39, 60, [0.2, 0.9, 58, 1], { answer: true }),
    ]),
    turnOf(2, '2026-12-21T10:04:00.000Z', 'Run the tests', [
      call(0, 6, [0.2, 0.2, 59, 1], { toolCalls: 1 }), tool(6, 48, 'Bash', 'npm test -- src/webhooks', { parent: 0, isError: true, resultChars: 9000, error: { exitCode: 1, cause: 'AssertionError: expected 6 to be 5', location: 'src/webhooks/retry.test.ts:88', secondary: ['1 failed'] }, detail: { command: 'npm test -- src/webhooks', description: 'Run the webhook tests', output: OUTPUT } }),
      call(48, 70, [0.2, 1.1, 60, 3], { toolCalls: 1 }), tool(70, 71, 'Edit', 'retry.ts', { parent: 2 }), call(71, 75, [0.2, 0.1, 63, 1], { toolCalls: 1 }), tool(75, 110, 'Bash', 'npm test -- src/webhooks', { parent: 4, detail: { command: 'npm test -- src/webhooks', output: '' } }), call(110, 118, [0.2, 0.4, 64, 1], { answer: true }),
    ], { mode: 'plan' }),
    turnOf(3, '2026-12-21T10:12:00.000Z', 'Send out helpers to check every other place with a timeout, then write down what you found. The queue has its own retry, and I am not sure the two know about each other: if they do not, say so and propose one place that decides', [
      call(0, 14, [0.4, 1.4, 65, 2], { toolCalls: 2 }), ...[96, 74].map((end, i) => { const { id, description, agentType, models, calls, cost, nested, loose } = helpers[i]!; return tool(14, end, 'Task', description, { parent: 0, helperCost: cost, detail: { helper: { id, description, agentType, models, calls, cost, nested, loose } } }) }),
      call(96, 130, [0.3, 2.4, 67, 5], { toolCalls: 1 }), tool(130, 131, 'mcp__linear__create_issue', 'One place that decides', { parent: 3, detail: { input: '{\n "title": "One place that decides"\n}', output: 'ACME-412' } }), call(131, 150, [0.2, 1.2, 72, 1], { answer: true }),
    ], { helpers }),
    turnOf(4, '2026-12-21T10:21:00.000Z', '', [call(0, 9, [0.2, 0.3, 73, 1], { answer: true })], { prompt: { text: '', kind: 'pasted' } }),
    turnOf(5, '2026-12-21T10:30:00.000Z', 'Now do the same for the email queue and open a pull request', [
      call(0, 95, [0.4, 6.2, 74, 3], { toolCalls: 1 }), tool(95, 97, 'Skill', 'ship', { parent: 0 }), call(180, 200, [0.3, 1.2, 9, 22], { toolCalls: 1 }), tool(200, 220, 'Bash', 'gh pr create --fill', { parent: 2, detail: { command: 'gh pr create --fill', output: 'https://github.com/acme/api/pull/512' } }), call(220, 236, [0.2, 0.8, 31, 1], { answer: true }),
    ], { compactions: ['2026-12-21T10:32:30.000Z'] }),
  ]
  const [first, second, third, , fifth] = turns, cost = turns.reduce((all, one) => all + one.cost, 0) + 0.12, helperCost = third!.helperCost
  const failed = second!.steps[1] as Tool, share = (amount: number) => amount / cost
  return {
    sessionId: '7f3c2a91-4be0-4d1e-9a55-2c8e01d4b6aa', title: 'Handle every webhook once', project: '/Users/alex/code/api', startedAt: turns[0]!.ts, endedAt: '2026-12-21T10:33:56.000Z',
    cost, backgroundCost: 0.12, calls: turns.reduce((all, one) => all + one.calls, 0) + 2, parts: add(turns.map(one => one.parts), NO_PARTS), tokens: add(turns.map(one => one.tokens), NO_TOKENS), models: [{ model: 'Opus 5.5', cost }], helperCost, helperCount: helpers.length, median: 0.13, turns,
    findings: [
      { id: 'f1', kind: 'helpers', turn: 3, usd: helperCost, share: share(helperCost), direct: 3, nested: 1, loose: 0, models: ['Haiku 4.5'], descriptions: helpers.map(one => one.description), parts: NO_PARTS, tokens: add(helpers.map(one => one.tokens), NO_TOKENS), calls: 7, minCalls: 1, maxCalls: 3, alt: null },
      { id: 'f2', kind: 'hotspot', turn: 1, usd: first!.cost, share: share(first!.cost), calls: 3, toolCalls: 2, models: ['Opus 5.5'], median: 0.13, parts: first!.parts, tokens: first!.tokens, alt: { model: 'Sonnet 5', cost: first!.cost * 0.6 } },
      { id: 'f3', kind: 'prefix', estimate: true, turn: 1, usd: 0.24, share: share(0.24), tokens: 48_000, cached: 44_000, uncached: 32_000, writeUsd: 0.16, readUsd: 0.08, laterCalls: 14, readCalls: 12 },
      { id: 'f4', kind: 'carry', estimate: true, turn: 1, step: 1, usd: 0.12, share: share(0.12), source: 'tool', tool: 'Read', label: 'retry.ts', chars: 52_000, tokens: 13_000, calls: 13, writeUsd: 0.065, readUsd: 0.055 },
      { id: 'f5', kind: 'failed', turn: 2, step: 1, usd: 0.09, share: share(0.09), tool: 'Bash', label: failed.label, description: 'Run the webhook tests', error: failed.error!, userStopped: false, afterCalls: 2 },
      { id: 'f6', kind: 'slowCall', turn: 5, step: 0, usd: null, share: null, timeMs: 95_000, model: 'Opus 5.5', outputTokens: 6200 },
      { id: 'f7', kind: 'idle', turn: 5, step: 2, usd: null, share: null, timeMs: 83_000, endedBy: 'message' },
    ].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0)) as SessionWhy['findings'],
    rules: { hotspotTopShare: 0.2, hotspotMedianX: 3, hotspotMinShare: 0.1, helperShare: 0.1, coordinationMinCalls: 5, coordinationToolShare: 0.75, rereadShare: 0.5, rereadMinCalls: 10, carryTokens: 10_000, prefixTokens: 40_000, idleMs: 60_000, slowCallMs: 75_000 },
    detailsOmitted: false,
    prWork: {
      opened: [{ url: 'https://github.com/acme/api/pull/512', at: fifth!.ts, head: 'fix/webhooks-once', followUpRounds: 2, followUpPushes: 3 }],
      reviewRuns: [{ helperId: 'h2', description: 'Review the queue change', models: ['Haiku 4.5'], cost: 0.05, pr: 512 }], reviewCost: 0.05,
    },
  }
}

export function rowSample(why = whySample()): SessionDrillRow {
  const cost = why.cost + why.helperCost, helpers = why.turns.flatMap(turn => turn.helpers), tokens = add([why.tokens, ...helpers.map(helper => helper.tokens)], NO_TOKENS)
  const segment = (part: number, category: string, branch: string, prs: string[]) => ({ day: '2026-12-21', category, branch, models: { 'Opus 5.5': (cost - why.helperCost) * part, 'Haiku 4.5': why.helperCost * part }, prs, cost: cost * part, savingsUSD: 0, calls: 4, turns: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  return {
    sessionId: why.sessionId, title: why.title, project: '-Users-alex-code-api', place: { key: 'api', name: 'api' }, provider: 'claude', models: ['Opus 5.5', 'Haiku 4.5'], cost, savingsUSD: 0, calls: why.calls + 7, turns: why.turns.length, branches: ['main', 'fix/webhooks-once'],
    inputTokens: tokens.input, outputTokens: tokens.output, cacheReadTokens: tokens.cacheRead, cacheWriteTokens: tokens.cacheWrite, cacheHitPercent: tokens.cacheRead / (tokens.input + tokens.cacheRead + tokens.cacheWrite) * 100,
    startedAt: why.startedAt, endedAt: why.endedAt, durationMs: Date.parse(why.endedAt) - Date.parse(why.startedAt),
    contributions: { segments: [segment(0.6, 'debugging', 'main', []), segment(0.4, 'coding', 'fix/webhooks-once', ['https://github.com/acme/api/pull/512'])] },
  } as SessionDrillRow
}
