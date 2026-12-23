import { localeTag, t } from '../../i18n'
import { formatCompact, formatMoney, isEstimatedCost, leastMoney, sessionCacheHitPercent } from '../../lib/format'
import { at, context, formatStepDuration, isSpawn, requestsOf, span, tookOf, type ModelStep, type ToolStep } from '../../lib/story'
import type { SessionDrillRow, SessionWhy, WhyAgent, WhyFinding, WhyParts, WhyStep, WhyTokens, WhyTurn } from '../../lib/types'
import { KIND_COLORS, kindName, tokenKinds } from '../kinds'
import { percentText } from '../text'

export const sum = <T>(list: readonly T[], of: (item: T) => number) => list.reduce((all, item) => all + of(item), 0)
export const tokensText = (count: number) => formatCompact(Math.round(count))
/** One, and nothing in the languages that say "0 call". */
export const single = (count: number) => count === 1 || new Intl.PluralRules(localeTag()).select(count) === 'one'
/** "1 call", "3 calls". */
export const many = (key: string, count: number, rest: Record<string, string | number> = {}) => t(`next.sess.${key}.${single(count) ? 'one' : 'other'}`, { count: count.toLocaleString(localeTag()), ...rest })
/** Money that is there but rounds to nothing says so. */
export const fineMoney = (amount: number) => amount > 0 && formatMoney(amount) === formatMoney(0) ? t('next.sess.under', { amount: leastMoney() }) : formatMoney(amount)

/** What each kind of token is here, in plain words. */
export const paidKinds = () => tokenKinds().map(one => ({ ...one, hint: one.kind === 'input' ? undefined : t(`next.sess.kind.${one.kind}`) }))
export const HELPERS = 'color-mix(in oklab, var(--series-1) 30%, var(--tile))'

// --- why it cost this much ---

export type Reason = {
  id: string
  /** How much of the session it is, where the line doesn't say it. */
  share: string
  turn?: number
  step?: number
  amount: number | null
  time?: number
  /** Worked out from the length of a text. */
  guess: boolean
  title: string
  line: string
  /** The numbers behind it, for the prompt it is about. */
  more: string[]
  /** One word for the list of prompts. */
  word: string
}

const totalOf = (why: SessionWhy) => why.cost + why.helperCost

/** The tool's own share leaves the helpers out, and the page counts them. */
const partOf = (finding: WhyFinding, why: SessionWhy) => totalOf(why) > 0 ? (finding.usd ?? 0) / totalOf(why) : 0
const shareOf = (finding: WhyFinding, why: SessionWhy) => ['hotspot', 'reread'].includes(finding.kind) || partOf(finding, why) < 0.005 ? '' : t('next.sess.why.share', { share: percentText(partOf(finding, why)) })

function linesOf(finding: WhyFinding, why: SessionWhy): Pick<Reason, 'title' | 'line' | 'more'> {
  const share = percentText(partOf(finding, why))
  const amount = formatMoney(finding.usd ?? 0)
  const cheaper = (key: 'helpers' | 'prompt' | 'steps', alt: { model: string; cost: number } | null) => alt ? [t(`next.sess.alt.${key}`, { model: alt.model, amount: formatMoney(alt.cost) })] : []
  switch (finding.kind) {
    case 'helpers': {
      const count = finding.direct + finding.loose + finding.nested, read = finding.calls > 0 ? context(finding.tokens) / finding.calls : 0
      const known = why.turns[(finding.turn ?? 0) - 1]?.helpers ?? []
      const top = known.reduce<WhyAgent | null>((best, helper) => helper.cost > (best?.cost ?? 0) ? helper : best, null)
      return {
        title: many('why.helpers', count),
        line: !top ? '' : count === 1 ? t('next.sess.why.helpers.only', { name: helperName(top), time: formatStepDuration(tookOf(top)) }) : t('next.sess.why.helpers.most', { name: helperName(top), amount: formatMoney(top.cost), time: formatStepDuration(tookOf(top)) }),
        more: [
          [
            count === 1 ? many('why.helpers.alone', finding.calls) : many('why.helpers.calls', finding.maxCalls, { range: finding.minCalls === finding.maxCalls ? String(finding.minCalls) : t('next.sess.range', { from: finding.minCalls, to: finding.maxCalls }) }),
            read > 0 ? t('next.sess.why.helpers.read', { tokens: tokensText(read) }) : '',
          ].filter(Boolean).join(' '),
          ...cheaper('helpers', finding.alt),
        ],
      }
    }
    case 'hotspot': {
      const times = fineMoney(finding.median) === formatMoney(finding.median) && finding.median > 0 ? (finding.usd ?? 0) / finding.median : 0
      return {
        title: why.turns.length === 1 ? t('next.sess.why.hotspot.only') : times >= 2 ? t('next.sess.why.hotspot.times', { times: Math.round(times), median: formatMoney(finding.median) }) : t('next.sess.why.hotspot.most'),
        line: many('why.hotspot.line', finding.calls, { share }),
        more: [...finding.toolCalls && finding.calls > 1 ? [many('why.hotspot.tools', finding.calls, { tools: finding.toolCalls })] : [], ...cheaper('prompt', finding.alt)],
      }
    }
    case 'coordination':
      return { title: t('next.sess.why.coordination'), line: t('next.sess.why.coordination.line', { tools: finding.toolCalls, calls: finding.calls, model: finding.model }), more: cheaper('steps', finding.alt) }
    case 'reread':
      return { title: t('next.sess.why.reread'), line: many('why.reread.line', finding.calls, { tokens: tokensText(finding.avgTokens), share }), more: [t('next.sess.why.reread.less')] }
    case 'failed': {
      const what = (finding.description || finding.label || finding.tool).slice(0, 80)
      if (finding.userStopped) return { title: t('next.sess.why.stopped'), line: what, more: [] }
      const { cause, location, exitCode, secondary } = finding.error
      return {
        title: finding.tool === 'Bash' ? t('next.sess.why.failed') : t('next.sess.why.failed.tool', { tool: finding.tool }),
        line: cause ? `${what}: ${cause}${location ? ` (${location})` : ''}` : what,
        more: [
          ...exitCode !== null ? [t('next.sess.why.failed.code', { code: exitCode })] : [],
          ...secondary.length ? [t('next.sess.why.failed.also', { lines: secondary.slice(-2).join('; ') })] : [],
          ...finding.afterCalls !== null ? [many('why.failed.after', finding.afterCalls, { amount })] : [],
        ],
      }
    }
    case 'carry': {
      const later = finding.calls - 1
      return {
        title: t(`next.sess.why.carry.${finding.source}`, { tokens: tokensText(finding.tokens) }),
        line: later === 0 ? t('next.sess.why.carry.last') : finding.label ? many('why.carry.named', later, { what: finding.label }) : many('why.carry.again', later),
        more: [t(finding.asInput ? 'next.sess.why.carry.input' : 'next.sess.why.carry.saved', { first: formatMoney(finding.writeUsd), again: formatMoney(finding.readUsd) }), t('next.sess.why.carry.less')],
      }
    }
    case 'prefix':
      return {
        title: t('next.sess.why.prefix', { tokens: tokensText(finding.tokens) }),
        line: many('why.prefix.line', finding.readCalls),
        more: [t('next.sess.why.prefix.cost', { uncached: tokensText(finding.uncached), first: formatMoney(finding.writeUsd), again: formatMoney(finding.readUsd) }), t('next.sess.why.prefix.less')],
      }
    case 'idle':
      return { title: t(finding.endedBy === 'helper' ? 'next.sess.why.idle.helpers' : 'next.sess.why.idle', { time: formatStepDuration(finding.timeMs) }), line: t(`next.sess.why.idle.${finding.endedBy}.end`), more: [] }
    case 'slowCall':
      return { title: t('next.sess.why.slowCall', { time: formatStepDuration(finding.timeMs) }), line: t('next.sess.why.slowCall.line', { model: finding.model, tokens: tokensText(finding.outputTokens) }), more: [] }
  }
}

export function reasonsOf(why: SessionWhy): Reason[] {
  // The only prompt is always the costliest: that alone is no reason.
  const findings = why.findings.filter(finding => !(finding.kind === 'hotspot' && why.turns.length === 1 && !finding.alt))
  return [...findings.map(finding => ({
    id: finding.id, share: shareOf(finding, why), turn: finding.turn, step: finding.step, amount: finding.usd || null, time: 'timeMs' in finding ? finding.timeMs : undefined,
    guess: 'estimate' in finding, word: t(`next.sess.word.${finding.kind}`), ...linesOf(finding, why),
  })), ...littleCache(why)]
}

/** What Optimize lists a session for (LOW_CACHE_HIT in src/optimize.ts): neither page may call fine what the other doesn't. */
export const LITTLE_CACHE = { share: 0.8, calls: 5, tokens: 75_000 }

function littleCache({ calls, tokens }: SessionWhy): Reason[] {
  const share = (sessionCacheHitPercent(tokens.input, tokens.cacheRead, tokens.cacheWrite) ?? 100) / 100
  if (calls < LITTLE_CACHE.calls || context(tokens) < LITTLE_CACHE.tokens || share >= LITTLE_CACHE.share) return []
  return [{ id: 'cache', share: '', amount: null, guess: false, title: t('next.sess.why.cache'), line: t('next.sess.why.cache.line', { share: percentText(share) }), more: [], word: t('next.sess.word.cache') }]
}

// --- what each prompt took ---

type Part = { name: string; hint?: string; color: string; hatched?: boolean; values: number[] }

/** The money of every prompt by what it was paid for. What a tool doesn't split has a part of its own. */
export function costParts(turns: WhyTurn[]): Part[] {
  const known = (parts: WhyParts) => parts.input + parts.output + parts.cacheRead + parts.cacheWrite + parts.webSearch
  return [
    ...paidKinds().map(({ kind, ...one }) => ({ ...one, values: turns.map(turn => turn.parts[kind]) })),
    { name: kindName('web'), color: KIND_COLORS.web, values: turns.map(turn => turn.parts.webSearch) },
    { name: t('next.sess.kind.helpers'), color: HELPERS, values: turns.map(turn => turn.helperCost) },
    { name: t('next.sess.kind.unsplit'), color: 'var(--series-rest)', hatched: true, values: turns.map(turn => { const rest = turn.cost - known(turn.parts); return rest > Math.max(0.005, turn.cost * 0.01) ? rest : 0 }) },
  ].filter(part => part.values.some(value => value > 0))
}

type Stretch = [from: number, to: number]

/** How much of the first `end` milliseconds is in at least one of these. */
function covered(list: Stretch[], end: number): number {
  let all = 0, reached = 0
  for (const [from, to] of [...list].sort((a, b) => a[0] - b[0])) {
    const start = Math.max(from, reached), stop = Math.min(to, end)
    if (stop > start) { all += stop - start; reached = stop }
  }
  return all
}

/** When a helper ran, from the start of its prompt. */
export function helperTime(turn: WhyTurn, helper: WhyAgent): Stretch {
  const from = Math.max(0, at(helper.delegatedAt ?? helper.firstCallAt) - at(turn.ts)) || 0
  return [from, from + tookOf(helper)]
}

/** The helper each step sent out. A very large session comes without the details that say so: then it is the one that began with the step. */
function sentBy(turn: WhyTurn): Map<number, WhyAgent> {
  const byId = new Map(turn.helpers.map(helper => [helper.id, helper])), out = new Map<number, WhyAgent>(), found = new Set<WhyAgent>()
  const put = (k: number, helper: WhyAgent | undefined) => { if (helper && !found.has(helper)) { found.add(helper); out.set(k, helper) } }
  turn.steps.forEach((step, k) => { if (step.kind === 'tool') put(k, byId.get(step.detail?.helper?.id ?? '')) })
  turn.steps.forEach((step, k) => {
    if (step.kind === 'tool' && !step.detail && isSpawn(step)) put(k, turn.helpers.find(helper => !found.has(helper) && Math.abs(helperTime(turn, helper)[0] - step.start) < 1000))
  })
  return out
}

/** Where the time of one prompt went. Whatever ran at the same time counts once: for the model first, then for commands. */
export function timeOf(turn: WhyTurn): { model: number; tools: number; helpers: number; idle: number } {
  const of = (steps: WhyStep[]): Stretch[] => steps.map(step => [step.start, step.end])
  const sent = sentBy(turn), model = of(turn.steps.filter(step => step.kind === 'model')), tools = of(turn.steps.filter((step, k) => step.kind === 'tool' && !sent.has(k)))
  const helpers = [...of(turn.steps.filter((_, k) => sent.has(k))), ...turn.helpers.map(helper => helperTime(turn, helper))]
  const a = covered(model, turn.wallMs), b = covered([...model, ...tools], turn.wallMs), c = covered([...model, ...tools, ...helpers], turn.wallMs)
  return { model: a, tools: b - a, helpers: c - b, idle: Math.max(0, turn.wallMs - c) }
}

/** Some tools say when a step was, not how long it took, and very large sessions come without some of their steps. Either would look like waiting. */
const timed = (turns: WhyTurn[]) => !turns.some(turn => turn.truncatedSteps) && turns.some(turn => turn.steps.some(step => step.end > step.start))

/** How long anything ran, without the waiting. Null when that can't be told. */
export const workedIn = (turns: WhyTurn[]): number | null => timed(turns) ? sum(turns, turn => turn.wallMs - timeOf(turn).idle) : null

export function timeParts(turns: WhyTurn[]): Part[] {
  if (!timed(turns)) return [{ name: t('next.sess.time.all'), color: 'var(--series-1)', values: turns.map(turn => turn.wallMs) }]
  const times = turns.map(timeOf)
  return ([['model', 'var(--series-1)'], ['tools', 'var(--series-2)'], ['helpers', HELPERS], ['idle', 'var(--series-rest)']] as const)
    .map(([key, color]) => ({ name: t(`next.sess.time.${key}`), color, hatched: key === 'idle', values: times.map(time => time[key]) }))
    .filter(part => part.values.some(value => value > 0))
}

const modelSteps = (steps: WhyStep[]) => steps.filter((step): step is ModelStep => step.kind === 'model')

/** The most tokens the conversation held in this prompt, null without a call of its own. */
export function sizeOf(turn: WhyTurn): number | null {
  const calls = modelSteps(turn.steps)
  return calls.length ? Math.max(...calls.map(call => context(call.tokens))) : null
}

/** What was in the conversation at the last call, and what of it was there from the start. Shortening it leaves no way to tell. */
export function roomOf(why: SessionWhy): { used: number; start: number | null; shortened: number } | null {
  const calls = why.turns.flatMap(turn => modelSteps(turn.steps))
  if (!calls.length || why.turns.some(turn => turn.truncatedSteps)) return null
  // A call that was refused read nothing.
  const used = context((calls.findLast(call => context(call.tokens) > 0) ?? calls.at(-1)!).tokens)
  const start = context(calls[0]!.tokens), shortened = sum(why.turns, turn => turn.compactions?.length ?? 0)
  return used > 0 ? { used, start: shortened || start > used ? null : start, shortened } : null
}

// --- the steps of one prompt ---

/** What a tool does, by the names the tools of different makers have for it. */
export const VERBS: Record<string, string> = {
  read: 'read', view: 'read', read_file: 'read', grep: 'searched', glob: 'looked', edit: 'edited', multiedit: 'edited', notebookedit: 'edited', apply_patch: 'edited', write: 'wrote',
  bash: 'ran', shell: 'ran', exec_command: 'ran', skill: 'skill', agent: 'helper', task: 'helper', webfetch: 'opened', websearch: 'web',
}

export type StepRow =
  | { key: string; from: number; to: number; k: number; step: WhyStep; helper?: undefined }
  /** With the step that sent it out, when that is known. */
  | { key: string; from: number; to: number; k?: number; step?: ToolStep; helper: WhyAgent; inside: boolean }

/** Steps and helpers on one time axis, in the order they began. A helper takes the place of the step that sent it out. */
export function rowsOf(turn: WhyTurn): StepRow[] {
  const sent = sentBy(turn), placed = new Set(sent.values())
  const row = (helper: WhyAgent): StepRow & { helper: WhyAgent } => {
    const [from, to] = helperTime(turn, helper)
    return { key: `helper ${helper.id}`, from, to, helper, inside: !!helper.parentId && turn.helpers.some(other => other.id === helper.parentId) }
  }
  const rows = turn.steps.map((step, k): StepRow => {
    const helper = sent.get(k)
    return helper && step.kind === 'tool' ? { ...row(helper), key: String(k), k, step } : { key: String(k), from: step.start, to: step.end, k, step }
  })
  return [...rows, ...turn.helpers.filter(helper => !placed.has(helper)).map(row)].sort((a, b) => a.from - b.from)
}

/** The end of the time axis: background helpers go on after the answer. */
export const lengthOf = (turn: WhyTurn, rows: StepRow[]) => Math.max(1, turn.wallMs, ...rows.map(row => row.to))

/** "stopped" is a guess when nothing came back and nothing happens any more: not every tool records a report. */
export const stateOf = (helper: WhyAgent) => helper.state === 'stopped' && !helper.handedBackAt ? 'silent' as const : helper.state

export const helperName = (helper: Pick<WhyAgent, 'description' | 'agentType'>) => helper.description || helper.agentType || t('next.sess.helper')

/** What one agent cost on its own, without reading the reports of the helpers it sent out. */
export function costByAgent(turn: WhyTurn): { main: number; helpers: Map<string, number>; reports: number } {
  const read = (id: string | null) => sum(turn.helpers.filter(helper => helper.parentId === id), helper => helper.handBackCost)
  return { main: turn.cost - read(null), helpers: new Map(turn.helpers.map(helper => [helper.id, helper.cost - read(helper.id)])), reports: sum(turn.helpers, helper => helper.handBackCost) }
}

/** Helpers with the ones they sent out behind them. */
export function helperTree(helpers: WhyAgent[]): Array<{ helper: WhyAgent; depth: number }> {
  const ids = new Set(helpers.map(helper => helper.id)), out: Array<{ helper: WhyAgent; depth: number }> = []
  const walk = (parent: string | null, depth: number) => {
    for (const helper of helpers) if ((helper.parentId && ids.has(helper.parentId) ? helper.parentId : null) === parent) { out.push({ helper, depth }); walk(helper.id, depth + 1) }
  }
  walk(null, 0)
  return out
}

/** A helper's own work, as if it were a prompt. */
export const asTurn = (turn: WhyTurn, helper: WhyAgent): WhyTurn => ({
  ...turn, ts: helper.delegatedAt ?? helper.firstCallAt ?? turn.ts, prompt: { text: '', kind: 'text' }, cost: helper.cost, parts: helper.parts, tokens: helper.tokens,
  calls: helper.requests, models: helper.models, helperCost: 0, helpers: [], wallMs: tookOf(helper), steps: helper.steps, truncatedSteps: helper.truncatedSteps, compactions: undefined,
})

// --- over the whole session ---

const toolSteps = (why: SessionWhy) => why.turns.flatMap(turn => [...turn.steps, ...turn.helpers.flatMap(helper => helper.steps)]).filter((step): step is ToolStep => step.kind === 'tool')

export type Used = Array<[name: string, count: number]>

/** Commands, skills and servers by how often they were used. Null when some steps weren't loaded. */
export function usedIn(why: SessionWhy): { commands: Used; skills: Used; servers: Used; firstEdit: number | null } | null {
  if (why.turns.some(turn => turn.truncatedSteps || turn.helpers.some(helper => helper.truncatedSteps))) return null
  const commands = new Map<string, number>(), skills = new Map<string, number>(), servers = new Map<string, number>()
  const add = (map: Map<string, number>, name: string) => map.set(name, (map.get(name) ?? 0) + 1)
  for (const step of toolSteps(why)) {
    const server = /^mcp__(.+?)__/.exec(step.name)?.[1]
    if (server) add(servers, server)
    else if (step.name === 'Skill' && step.label) add(skills, step.label)
    else add(commands, step.name)
  }
  let firstEdit: number | null = null
  for (const turn of why.turns.flatMap(turn => [turn, ...turn.helpers.map(helper => asTurn(turn, helper))])) for (const step of turn.steps) {
    if (step.kind !== 'tool' || step.isError || !['edited', 'wrote'].includes(VERBS[step.name.toLowerCase()] ?? '')) continue
    const after = at(turn.ts) + step.end - at(why.startedAt)
    if (firstEdit === null || after < firstEdit) firstEdit = after
  }
  const most = (map: Map<string, number>): Used => [...map].sort((a, b) => b[1] - a[1])
  return { commands: most(commands), skills: most(skills), servers: most(servers), firstEdit: firstEdit !== null && firstEdit >= 0 ? firstEdit : null }
}

export function allOf(why: SessionWhy): WhyTokens {
  const every = [why.tokens, ...why.turns.flatMap(turn => turn.helpers.map(helper => helper.tokens))]
  return { input: sum(every, x => x.input), output: sum(every, x => x.output), cacheRead: sum(every, x => x.cacheRead), cacheWrite: sum(every, x => x.cacheWrite) }
}

/** How much of the input came from the cache, over the same calls as the tokens. Null when nothing was recorded. */
export function cacheOf(row: SessionDrillRow, why: SessionWhy | null): number | null {
  if (!why) return row.cacheHitPercent ?? null
  const all = allOf(why)
  return sessionCacheHitPercent(all.input, all.cacheRead, all.cacheWrite)
}

/** The list has only a part of what the file holds, or more than it. */
export const listDiffers = (row: SessionDrillRow, why: SessionWhy | null): why is SessionWhy => why !== null && Math.abs(why.cost + why.helperCost - row.cost) > 0.005

/** What a prompt cost with its helpers: "~" for a guess, words where there is no price. */
export function paidText(turn: WhyTurn): string {
  const cost = turn.cost + turn.helperCost, calls = modelSteps([...turn.steps, ...turn.helpers.flatMap(helper => helper.steps)])
  const without = cost > 0 ? undefined : (['unpriced', 'included'] as const).find(basis => calls.some(call => call.basis === basis))
  if (without) return t(`next.sess.${without}`)
  return `${isEstimatedCost(cost, sum(calls, call => call.basis === 'estimated' ? call.cost : 0)) ? '~' : ''}${formatMoney(cost)}`
}

/** Calls to a model, with those of helpers. */
export const callsOf = (turn: WhyTurn) => turn.calls + sum(turn.helpers, helper => helper.requests)

/** Under a thousand tokens nothing was added worth a line. */
const ADDED_CHARS = 4000

/** Lines about what stands out in one prompt. Each belongs to a step. */
export type Standout = { key: string; value: string; note: string; k: number; alert?: true }

export function standoutsOf(turn: WhyTurn): Standout[] {
  const sent = sentBy(turn), calls = requestsOf(turn), tools = turn.steps.flatMap((step, k) => step.kind === 'tool' && !sent.has(k) ? [{ step, k }] : [])
  if (calls.length < 2) return []
  const slow = calls.reduce((a, b) => span(b.s) > span(a.s) ? b : a), dear = calls.reduce((a, b) => b.s.cost > a.s.cost ? b : a)
  const nth = (n: number) => t('next.sess.nth', { n }), name = (step: ToolStep) => step.label || step.name
  const out: Standout[] = []
  const failed = tools.filter(({ step }) => step.isError)
  if (failed.length) out.push({ key: 'problems', value: many('failed', failed.length), note: name(failed[0]!.step), k: failed[0]!.k, alert: true })
  out.push({ key: 'slowest', value: formatStepDuration(span(slow.s)), note: nth(slow.n), k: slow.k })
  if (dear.s.cost > 0) out.push({ key: 'costliest', value: t('next.sess.stood.cost', { amount: fineMoney(dear.s.cost), share: percentText(turn.cost > 0 ? dear.s.cost / turn.cost : 0) }), note: nth(dear.n), k: dear.k })
  const big = tools.reduce<{ step: ToolStep; k: number } | null>((best, tool) => (tool.step.resultChars ?? 0) > (best?.step.resultChars ?? 0) ? tool : best, null)
  if (big && (big.step.resultChars ?? 0) >= ADDED_CHARS) out.push({ key: 'added', value: t('next.sess.about.tokens', { tokens: tokensText(Math.ceil((big.step.resultChars ?? 0) / 4)) }), note: name(big.step), k: big.k })
  if (tools.length) {
    const groups = calls.filter(call => call.tools.some(tool => !sent.has(tool.k))).length
    out.push({ key: 'commands', value: groups >= tools.length ? many('alone', tools.length) : many('batches', groups, { tools: tools.length }), note: '', k: tools[0]!.k })
  }
  return out
}
