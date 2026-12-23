import type { AuditRow } from './audit-report.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { findUnpricedModels } from './models.js'
import type { ModelReportRow } from './models-report.js'
import { folderOf, idsOf, round, workLabel, type Call, type OverviewAmount, type OverviewInput, type OverviewRow, type OverviewTotals, type Row, type SplitName, type Splits, type Sum } from './overview-block.js'
import { sessionName } from './session-name.js'
import { helperKinds, sessionTool } from './session-output.js'
import type { SessionSummary } from './types.js'

/// What is in every name of every split: the Breakdown page of the desktop app. The amounts of a split come from
/// the stored days, as in the Overview. What is in a name is known only from sessions that still exist.

const MAX_ROWS = 300
const TOP = 4

export const BREAKDOWN_SPLITS = ['project', 'folder', 'branch', 'model', 'work', 'account', 'tool'] as const satisfies readonly SplitName[]
export const BREAKDOWN_USES = ['command', 'skill', 'server', 'helper'] as const
type SplitBy = (typeof BREAKDOWN_SPLITS)[number]
type UseBy = (typeof BREAKDOWN_USES)[number]
type PartBy = 'project' | 'folder' | 'branch' | 'model' | 'work'

const PARTS: Record<SplitBy | 'use', readonly PartBy[]> = {
  project: ['model', 'work', 'branch', 'folder'],
  folder: ['model', 'work', 'branch'],
  branch: ['model', 'work', 'folder'],
  model: ['project', 'work'],
  work: ['project', 'model'],
  account: ['project', 'model', 'work'],
  tool: ['project', 'model', 'work'],
  use: ['project', 'model'],
}

/// [index, value]. The value is a cost, or tokens for a row that cost nothing, or uses.
type Pair = [number, number]
export type BreakdownDetail = {
  /// Of the sessions that still exist. A helper counts as part of the session that started it.
  sessions: number
  calls: number
  /// What those sessions account for, in the same unit as the pairs.
  known: number
  /// By bucket.
  over: Pair[]
  /// By index in `names`, -1 where nothing was recorded. `more` is how many others there are, and their sum.
  in: Partial<Record<PartBy, { top: Pair[]; more?: Pair }>>
  /// By index in `sessions`.
  top: Pair[]
}
export type BreakdownRow = OverviewRow & BreakdownDetail
/// `cost` is that of the prompts a skill was used in, or of the work of a helper's own sessions.
export type BreakdownUseRow = BreakdownDetail & { name: string; uses: number; cost?: number }
/// [id, tool, project as the session list knows it, project and model by index in `names` or -1, start in minutes
/// since 1970, cost, name, account where another one has a session of the same id]
export type BreakdownSession = [string, string, string, number, number, number, number, string?, string?]
export type BreakdownModel = {
  tool: string
  toolName: string
  name: string
  calls: number
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
  cost: number
  estimated: number
  saved: number
  /// It cost nothing because nobody knows its price.
  unpriced?: true
  /// Tokens spent thinking, part of `output`. Missing when it can't be told apart.
  thinking?: number
  /// What each kind of token costs by the model's rates: new input, added to the cache, read from it, output, web
  /// searches. Missing without a price.
  parts?: [number, number, number, number, number]
}
export type BreakdownWork = { tool: string; name: string; work: string; key: string; calls: number; tokens: number; cost: number; estimated: number }
export type BreakdownBlock = {
  names: string[]
  sessions: BreakdownSession[]
  splits: Partial<Record<SplitBy, { rows: BreakdownRow[]; others?: OverviewAmount & { count: number } }>>
  uses: Record<UseBy, { rows: BreakdownUseRow[]; others?: { count: number; uses: number } }>
  models: BreakdownModel[]
  work: BreakdownWork[]
}

/// What only the caller can know.
export type BreakdownReports = {
  models: ModelReportRow[]
  work: ModelReportRow[]
  audit: AuditRow[]
  /// The account a session ran under. Missing when there is only one.
  accountOf?: (session: SessionSummary) => { key: string; name: string } | undefined
}

type Unit = 'cost' | 'tokens' | 'uses'
type Tally = Record<Unit, number>
type Held = Tally & { calls: number; over: Map<number, Tally>; in: Map<PartBy, Map<string, Tally>>; sessions: Map<number, Tally> }

const tally = (): Tally => ({ cost: 0, tokens: 0, uses: 0 })
const held = (): Held => ({ ...tally(), calls: 0, over: new Map(), in: new Map(), sessions: new Map() })

function add<K>(into: Map<K, Tally>, key: K, by: Tally): void {
  let sum = into.get(key)
  if (!sum) into.set(key, sum = tally())
  sum.cost += by.cost
  sum.tokens += by.tokens
  sum.uses += by.uses
}

/// What several calls of one session share.
type Group = Tally & { calls: number; at: number | null; session: number; ids: Record<SplitName, string>; name: Record<PartBy, string>; call: Call }

export function buildBreakdown(input: OverviewInput, reports: BreakdownReports, calls: Call[], splits: Splits, total: Sum & Pick<OverviewTotals, 'calls'>, bucketOf: (call: Call) => number | null): BreakdownBlock {
  const names: string[] = [], indexes = new Map<string, number>()
  const nameAt = (name: string): number => {
    if (!name) return -1
    let at = indexes.get(name)
    if (at === undefined) indexes.set(name, at = names.push(name) - 1)
    return at
  }
  // A copy of a session in another project or account keeps its id. One whose folder changed stays one session.
  const identityOf = (session: SessionSummary): string => [sessionTool(session), session.source?.id, session.projectSplit?.primaryProject ?? session.project, session.sessionId].join('\0')
  const place = new Map<string, number>(), places = new Map<SessionSummary, number>()
  const listed = (row: (typeof input.sessions)[number]): string => [row.provider, row.project, row.sessionId].join('\0'), copies = new Map<string, number>()
  input.sessions.forEach((row, i) => {
    copies.set(listed(row), (copies.get(listed(row)) ?? 0) + 1)
    for (const { session } of [row, ...(row.subagents ?? []) as typeof input.sessions]) place.set(identityOf(session), i)
  })

  const put = (into: Held, parts: readonly PartBy[], group: Pick<Group, 'at' | 'session' | 'name' | 'calls'>, by: Tally): void => {
    into.cost += by.cost
    into.tokens += by.tokens
    into.uses += by.uses
    into.calls += group.calls
    if (group.at !== null) add(into.over, group.at, by)
    add(into.sessions, group.session, by)
    for (const part of parts) {
      let own = into.in.get(part)
      if (!own) into.in.set(part, own = new Map())
      add(own, group.name[part], by)
    }
  }
  const partsOf = (call: Call): Record<PartBy, string> => ({ project: call.project?.name ?? '', folder: folderOf(call.project, call.folder), branch: call.branch ?? '', model: call.model, work: workLabel(call.category) })
  const sessionOf = ({ session }: Call): number => {
    let at = places.get(session)
    if (at === undefined) places.set(session, at = place.get(identityOf(session)) ?? -1)
    return at
  }

  const groups = new Map<string, Group>()
  const uses = Object.fromEntries(BREAKDOWN_USES.map(by => [by, new Map<string, Held>()])) as Record<UseBy, Map<string, Held>>
  const prompts = new Map<string, number>(), helpers = new Map<string, number>(), started = new Set<SessionSummary>()
  for (const call of calls) {
    if (call.tool === input.excludedTool) continue
    const at = bucketOf(call), session = sessionOf(call), weight = behavioralCallWeight(call.source)
    const key = [session, at, call.tool, call.folder, call.branch, call.model, call.category, call.account?.key].join('\0')
    const group = groups.get(key)
    if (group) {
      group.cost += call.cost
      group.tokens += call.tokens
      group.calls += weight
    } else groups.set(key, { at, session, cost: call.cost, tokens: call.tokens, uses: 0, calls: weight, ids: idsOf(call), name: partsOf(call), call })

    const use = (by: UseBy, name: string, count: number): void => {
      let own = uses[by].get(name)
      if (!own) uses[by].set(name, own = held())
      put(own, PARTS.use, { at, session, name: partsOf(call), calls: 0 }, { cost: 0, tokens: 0, uses: count })
    }
    for (const name of call.source.tools ?? []) if (!name.startsWith('mcp__') && !name.startsWith('lang:')) use('command', name, 1)
    for (const name of call.source.mcpTools ?? []) use('server', name.split('__')[1] ?? name, 1)
    for (const name of helperKinds(call.source)) use('helper', name, 1)
    const skill = call.turn.subCategory
    if (skill) {
      // One prompt is one use, on the day the skill was called.
      use('skill', skill, weight > 0 && call.turn.assistantCalls.find(one => one.skills?.includes(skill)) === call.source ? 1 : 0)
      prompts.set(skill, (prompts.get(skill) ?? 0) + call.cost)
    }
    const helper = call.session.agentType ?? (call.source.provider === 'omp' ? call.session.agentName : undefined)
    // OMP keeps a helper's own session and not the call that started it.
    if (helper) use('helper', helper, !call.session.agentType && !started.has(call.session) ? 1 : 0)
    started.add(call.session)
    if (helper) helpers.set(helper, (helpers.get(helper) ?? 0) + call.cost)
  }

  const known = Object.fromEntries(BREAKDOWN_SPLITS.map(by => [by, new Map<string, Held>()])) as Record<SplitBy, Map<string, Held>>
  const live = tally(), empty: Group[] = []
  for (const group of groups.values()) {
    if (!group.cost && !group.tokens) { empty.push(group); continue }
    live.cost += group.cost
    live.tokens += group.tokens
    for (const by of BREAKDOWN_SPLITS) {
      const { rows } = splits[by], id = group.ids[by]
      // Use without any cost is in no split of the Overview. Here it has a row of its own.
      if (!rows.has(id)) rows.set(id, rowOf(by, group, input.toolNames))
      const own = known[by].get(id) ?? held()
      known[by].set(id, own)
      put(own, PARTS[by], group, group)
    }
  }
  // A call without cost and tokens gets no row of its own, and counts in the rows there are.
  for (const group of empty) for (const by of BREAKDOWN_SPLITS) { const own = known[by].get(group.ids[by]); if (own) put(own, PARTS[by], group, group) }

  const sessions: BreakdownSession[] = [], packed = new Map<number, number>()
  const sessionAt = (index: number): number => {
    let at = packed.get(index)
    if (at !== undefined) return at
    const row = input.sessions[index]!, own = row.session
    const model = Object.entries(own.modelBreakdown).sort(([, a], [, b]) => b.costUSD - a.costUSD)[0]?.[0] ?? row.models[0]
    const name = sessionName(row.title, own)
    const session: BreakdownSession = [row.sessionId, row.provider, row.project, nameAt(input.period.liveProject(row.summary)?.name ?? ''), nameAt(model ?? ''), Math.floor((Date.parse(row.startedAt) || 0) / 60_000), round(row.cost)]
    const twin = copies.get(listed(row))! > 1
    if (name || twin) session.push(name ?? '')
    if (twin && own.source) session.push(own.source.id)
    at = sessions.push(session) - 1
    packed.set(index, at)
    return at
  }
  const value = (n: number, unit: Unit): number => unit === 'cost' ? round(n) : Math.round(n)
  const ranked = <K>(sums: Map<K, Tally>, unit: Unit): Array<[K, number]> => [...sums].map(([key, sum]): [K, number] => [key, sum[unit]]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  const detail = (own: Held | undefined, unit: Unit, over = own?.over): BreakdownDetail => {
    const parts: BreakdownDetail['in'] = {}
    for (const [part, sums] of own?.in ?? []) {
      const list = ranked(sums, unit)
      if (!list.length) continue
      // One more name takes no more room than "1 other".
      const top = list.slice(0, list.length === TOP + 1 ? TOP + 1 : TOP), rest = list.slice(top.length)
      parts[part] = { top: top.map(([name, n]) => [nameAt(name), value(n, unit)]), ...(rest.length ? { more: [rest.length, value(rest.reduce((a, [, n]) => a + n, 0), unit)] } : {}) }
    }
    return {
      sessions: own ? [...own.sessions.keys()].filter(index => index >= 0).length : 0,
      calls: own?.calls ?? 0,
      known: value(own?.[unit] ?? 0, unit),
      over: [...over ?? []].map(([at, sum]): Pair => [at, value(sum[unit], unit)]).filter(([, n]) => n > 0).sort((a, b) => a[0] - b[0]),
      in: parts,
      top: ranked(own?.sessions ?? new Map<number, Tally>(), unit).filter(([index]) => index >= 0).slice(0, TOP).map(([index, n]) => [sessionAt(index), value(n, unit)]),
    }
  }

  // Tokens of a project or a kind of work are in no stored day. They are whole only while every session is still here.
  const whole = total.cost - live.cost <= Math.max(0.005, total.cost / 1000) && total.tokens - live.tokens <= total.tokens / 1000
  const split = (by: SplitBy): BreakdownBlock['splits'][SplitBy] => {
    const { rows } = splits[by], own = new Map<Row, string>()
    for (const [id, row] of rows) {
      if (row.cost > 0 || row.tokens > 0 || known[by].has(id)) own.set(row, id)
      else rows.delete(id)
    }
    const stored = by === 'model' || by === 'branch' || by === 'account' || (by === 'tool' && !input.projectFilter)
    const { cells: _, others, ...out } = splits[by].out(stored, MAX_ROWS, row => {
      const mine = known[by].get(own.get(row)!), unit = row.cost > 0 ? 'cost' : 'tokens'
      // A kind of work with no cost has its tokens in no split.
      const over = unit === 'tokens' && !row.tokens ? mine?.over : new Map([...row.cells].map(([at, sum]) => [at, { ...sum, uses: 0 }]))
      return { ...(!stored && whole ? { tokens: Math.round(mine?.tokens ?? 0) } : {}), ...detail(mine, unit, over) }
    })
    return { rows: out.rows as BreakdownRow[], ...(others ? { others } : {}) }
  }
  const useRows = (by: UseBy): BreakdownBlock['uses'][UseBy] => {
    const costs = by === 'skill' ? prompts : by === 'helper' ? helpers : null
    // One that was started the day before still costs something today.
    const all = [...uses[by]].filter(([name, own]) => own.uses > 0 || (costs?.get(name) ?? 0) > 0).sort((a, b) => b[1].uses - a[1].uses || a[0].localeCompare(b[0])), rest = all.slice(MAX_ROWS)
    return {
      rows: all.slice(0, MAX_ROWS).map(([name, own]) => ({ name, uses: own.uses, ...(costs?.has(name) ? { cost: round(costs.get(name)!) } : {}), ...detail(own, 'uses') })),
      ...(rest.length ? { others: { count: rest.length, uses: rest.reduce((a, [, own]) => a + own.uses, 0) } } : {}),
    }
  }
  return {
    splits: Object.fromEntries(BREAKDOWN_SPLITS.filter(by => by !== 'account' || reports.accountOf).map(by => [by, split(by)])),
    uses: { command: useRows('command'), skill: useRows('skill'), server: useRows('server'), helper: useRows('helper') },
    models: modelsOf(reports, input.excludedTool),
    work: reports.work.filter(row => row.provider !== input.excludedTool).map(row => ({ tool: row.provider, name: row.modelDisplayName, work: workLabel(row.category!), key: row.category!, calls: row.calls, tokens: row.totalTokens, cost: round(row.costUSD), estimated: round(row.estimatedCostUSD) })),
    names, sessions,
  }
}

function rowOf(by: SplitBy, { call, ids }: Group, toolNames: ReadonlyMap<string, string>): Row {
  const empty = { cost: 0, tokens: 0, cells: new Map() }, key = ids[by], project = call.project ? { project: call.project.name } : {}
  if (!key) return { name: null, ...empty }
  if (by === 'branch') return { name: call.branch, ...project, folders: new Set([call.folder]), ...empty }
  if (by === 'folder') return { name: key, ...project, ...empty }
  if (by === 'account') return { name: call.account!.name, key, ...empty }
  return { name: by === 'project' ? call.project!.name : by === 'work' ? workLabel(key) : by === 'tool' ? toolNames.get(key) ?? key : key, key, ...empty }
}

function modelsOf({ models, audit }: BreakdownReports, excludedTool: string | null): BreakdownModel[] {
  return models.filter(row => row.provider !== excludedTool).map(row => {
    // The audit doesn't know through which door a call went. A model used through two has one row there.
    const alone = !models.some(other => other !== row && other.provider === row.provider && other.rawModels.some(raw => row.rawModels.includes(raw)))
    const own = alone ? audit.filter(entry => entry.provider === row.provider && row.rawModels.includes(entry.model)) : []
    const sum = (pick: (entry: AuditRow) => number): number => own.reduce((a, entry) => a + pick(entry), 0)
    return {
      tool: row.provider, toolName: row.providerDisplayName, name: row.modelDisplayName, calls: row.calls,
      input: row.inputTokens, output: row.outputTokens, cacheWrite: row.cacheWriteTokens, cacheRead: row.cacheReadTokens,
      cost: round(row.costUSD), estimated: round(row.estimatedCostUSD), saved: round(row.savingsUSD),
      ...(findUnpricedModels(row.rawModels.map(model => ({ model, calls: row.calls, cost: row.costUSD, tokens: row.totalTokens }))).length ? { unpriced: true } : {}),
      ...(own.length ? { thinking: sum(entry => entry.raw.reasoningTokens) } : {}),
      ...(row.costUSD > 0 && own.length && own.every(entry => entry.rates) ? { parts: [sum(e => e.cost.input), sum(e => e.cost.cacheWrite), sum(e => e.cost.cacheRead), sum(e => e.cost.output), sum(e => e.cost.webSearch)].map(round) as BreakdownModel['parts'] } : {}),
    }
  })
}
