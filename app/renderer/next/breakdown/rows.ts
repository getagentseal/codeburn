import { formatCompact, formatMoney } from '../../lib/format'
import type { BreakdownDetail, BreakdownModel, BreakdownWork, MenubarPayload, OverviewBlock, OverviewRow } from '../../lib/types'
import { KINDS, type Kind } from '../kinds'
import { columnsOf, mostlyKnown, rowId, type Column, type Compared, type SplitBy } from '../overview/story'
import { ahead } from '../text'

export const USES = ['command', 'skill', 'server', 'helper'] as const
export const BYS = ['project', 'folder', 'branch', 'model', 'work', 'account', 'tool', ...USES] as const
export type By = typeof BYS[number]
export type Use = typeof USES[number]
export type Unit = 'cost' | 'tokens' | 'uses'

export const isUse = (by: By): by is Use => (USES as readonly By[]).includes(by)
/** So many names the table shows at first. */
export const ROWS = 12

export const inOverview = (by: By): by is SplitBy => by === 'project' || by === 'branch' || by === 'model' || by === 'work' || by === 'tool'

/** One name of a split. */
export type Item = {
  id: string
  /** Null for what nobody recorded. */
  name: string | null
  /** The project a branch or folder is in. */
  project?: string
  value: number
  /** Null where there is nothing to hold it against. */
  change: { now: number; before: number } | null
  isNew?: true
  cost?: number
  estimated?: number
  tokens?: number
  /** What its sessions say. Missing until they are read, and from an older command line tool. */
  detail?: BreakdownDetail
  row?: OverviewRow
}
export type Listing = {
  by: By
  unit: Unit
  /** The largest first, what nobody recorded last. */
  items: Item[]
  /** Names that were not sent, summed. */
  others: { count: number; value: number } | null
  /** Only the first names were sent, and nobody knows how many there are. */
  cut: boolean
  total: number
}

const CUT = 10

/** The names of a split. Null when nothing is known about it. */
export function listOf(by: By, data: MenubarPayload, compared: Compared | null): Listing | null {
  const block = data.overview, down = block?.breakdown
  if (isUse(by)) {
    const { current } = data
    const short = { command: current.tools, skill: current.skills?.map(skill => ({ name: skill.name, calls: skill.turns })), server: current.mcpServers, helper: current.subagents }[by]
    const rows = down ? down.uses[by].rows : short?.map(({ name, calls }) => ({ name, uses: calls, cost: undefined }))
    if (!rows) return null
    const others = down?.uses[by].others
    const items = rows.map((row): Item => ({ id: row.name, name: row.name, value: row.uses, change: null, ...(row.cost === undefined ? {} : { cost: row.cost }), ...('known' in row ? { detail: row } : {}) }))
    return { by, unit: 'uses', items, others: others ? { count: others.count, value: others.uses } : null, cut: !down && rows.length === CUT, total: sum(items, item => item.value) + (others?.uses ?? 0) }
  }
  const split = down?.splits[by] ?? (block && inOverview(by) ? block.splits[by] : undefined)
  if (!split) return null
  const unit: Unit = split.rows.some(row => row.cost > 0) ? 'cost' : 'tokens'
  const valueOf = (row: { cost: number; tokens?: number }) => unit === 'cost' ? row.cost : row.tokens ?? 0
  const rows: Array<OverviewRow & Partial<BreakdownDetail>> = split.rows
  const items = rows.filter(row => row.cost > 0 || row.tokens || row.known !== undefined).map((row): Item => ({
    id: idOf(by, row), name: row.name, value: valueOf(row), row, cost: row.cost,
    change: compared && unit === 'cost' ? { now: compared.than.kind === 'halves' ? row.recent?.cost ?? 0 : row.cost, before: row.before?.cost ?? 0 } : null,
    ...(row.project && row.project !== row.name ? { project: row.project } : {}), ...(row.isNew ? { isNew: true } : {}), ...(row.estimated ? { estimated: row.estimated } : {}), ...(row.tokens === undefined ? {} : { tokens: row.tokens }),
    ...(row.known === undefined ? {} : { detail: row as BreakdownDetail }),
  })).sort((a, b) => Number(a.name === null) - Number(b.name === null) || b.value - a.value || (b.tokens ?? 0) - (a.tokens ?? 0))
  const others = split.others ? { count: split.others.count, value: valueOf(split.others) } : null
  return { by, unit, items, others, cut: false, total: sum(items, item => item.value) + (others?.value ?? 0) }
}

const idOf = (by: By, row: OverviewRow) => inOverview(by) ? rowId(by, row) : row.key ?? row.name ?? ''
const sum = <T>(list: readonly T[], pick: (one: T) => number) => list.reduce((a, one) => a + pick(one), 0)

/** Only splits there is something to say about, in their order. `coming` is true while the full answer is on its way. */
export function offered(data: MenubarPayload, view: { project: boolean; tool: boolean; account: boolean; coming: boolean }): By[] {
  const down = data.overview?.breakdown
  return BYS.filter(by => {
    if ((by === 'project' && view.project) || (by === 'tool' && view.tool) || (by === 'account' && view.account)) return false
    if (!down && by === 'folder') return view.coming
    if (!down && by === 'account') return view.coming && (data.claudeConfigs?.options.length ?? 0) > 1
    return listOf(by, data, null)?.items.some(item => item.name !== null) ?? false
  })
}

/** The name with the most of a split, when it can be named: more than one was used, and what nobody recorded is not
 *  larger. */
export function topOf(block: OverviewBlock, by: SplitBy): { name: string; share: number; /** Another project has the same name in it. */ project?: string } | null {
  const { rows, others } = block.splits[by], named = rows.filter(row => row.name !== null && row.cost > 0).sort((a, b) => b.cost - a.cost)
  const top = ahead(named, row => formatMoney(row.cost))
  if (!top || named.length + (others?.count ?? 0) < 2 || (rows.find(row => row.name === null)?.cost ?? 0) >= top.cost) return null
  return { name: top.name!, share: top.cost / block.total.cost, ...(top.project && rows.some(row => row !== top && row.name === top.name) ? { project: top.project } : {}) }
}

// --- how a name changed ---

/** Up to this change in percent, as it is shown, a name is called about the same. */
const NEAR = 10

export type Change = { kind: 'new' | 'none' } | { kind: 'by'; by: number }

export function changeOf({ change, isNew }: Item): Change | null {
  if (!change || (change.now < 0.005 && change.before < 0.005)) return null
  if (change.before < 0.005) return { kind: isNew ? 'new' : 'none' }
  return { kind: 'by', by: change.now / change.before - 1 }
}

export type Tone = 'more' | 'same' | 'less'
export function toneOf(item: Item): Tone {
  const change = changeOf(item)
  if (!change) return 'same'
  const percent = change.kind === 'by' ? Math.round(change.by * 100) : Infinity
  return percent > NEAR ? 'more' : percent < -NEAR ? 'less' : 'same'
}

// --- what the title says ---

export type Lead =
  | { kind: 'only' | 'half'; name: string; project?: string }
  | { kind: 'few'; count: number; all: number; share: number }
  /** `share` is a whole percent none is above. */
  | { kind: 'spread'; all: number; share: number }
  | { kind: 'most'; name: string; value: number }
  | { kind: 'plain' }

/** Nothing is said about the whole while more than a tenth of it has no name. */
export function leadOf({ items, others, total, unit }: Listing): Lead {
  const named = items.filter(item => item.name !== null && item.value > 0), top = named[0]
  if (!top || !mostlyKnown(total - (others?.value ?? 0) - sum(named, item => item.value), total)) return { kind: 'plain' }
  const about = { name: top.name!, ...(top.project ? { project: top.project } : {}) }
  const all = items.filter(item => item.name !== null).length + (others?.count ?? 0)
  if (all === 1 && top.value === total) return { kind: 'only', ...about }
  // A command has no cost, and the ten most used are not all of them.
  if (unit === 'uses') return named[1]?.value === top.value ? { kind: 'plain' } : { kind: 'most', name: top.name!, value: top.value }
  if (top.value > total / 2) return { kind: 'half', ...about }
  let part = 0
  const count = named.findIndex(item => (part += item.value) >= total / 2) + 1
  if (count > Math.max(MOST, all / 4)) return { kind: 'spread', all, share: Math.ceil(top.value / total * 100 - 1e-9) / 100 }
  return count > 1 && count < all ? { kind: 'few', count, all, share: part / total } : { kind: 'plain' }
}

// --- the areas ---

const MOST = 12
/** A name with less of the whole than this has no room for its own area. */
const LEAST = 0.008
/** Without its name it can be this small. */
const BARE = 0.002

/** The names that get an area, and what the others add up to. */
export function areasOf({ items, others, total }: Pick<Listing, 'items' | 'others' | 'total'>): { items: Item[]; rest: { count: number; value: number } | null } {
  const used = items.filter(item => item.value > 0), named = used.filter(item => item.name !== null)
  const far = named.findIndex((item, i) => i >= MOST || item.value < total * LEAST)
  let keep = far < 0 ? named.length : far
  // One box for all the others says nothing where they are nearly everything: how evenly it is spread does.
  if (sum(named.slice(0, keep), item => item.value) < total / 4) keep = named.filter(item => item.value >= total * BARE).length
  // One more name takes no more room than "1 other".
  if (named.length - keep === 1 && !others) keep = named.length
  const left = named.slice(keep), count = left.length + (others?.count ?? 0)
  return { items: [...named.slice(0, keep), ...used.filter(item => item.name === null)], rest: count ? { count, value: sum(left, item => item.value) + (others?.value ?? 0) } : null }
}

export type Square = { x: number; y: number; w: number; h: number }

/** Rectangles as large as their values, kept as square as they can be. The values are above zero. */
export function squaresOf(values: number[], width: number, height: number): Square[] {
  const all = sum(values, value => value), out: Square[] = []
  let x = 0, y = 0, w = width, h = height, rest = values.map(value => value / all * width * height)
  while (rest.length) {
    const side = Math.min(w, h)
    const worst = (row: number[]) => { const depth = sum(row, area => area) / side; return Math.max(...row.map(area => Math.max(depth * depth / area, area / depth / depth))) }
    let count = 1
    while (count < rest.length && worst(rest.slice(0, count + 1)) <= worst(rest.slice(0, count))) count++
    const row = rest.slice(0, count), depth = sum(row, area => area) / side
    let at = 0
    for (const area of row) {
      const length = area / depth
      out.push(w < h ? { x: x + at, y, w: length, h: depth } : { x, y: y + at, w: depth, h: length })
      at += length
    }
    if (w < h) { y += depth; h -= depth } else { x += depth; w -= depth }
    rest = rest.slice(count)
  }
  return out
}

// --- one name over time ---

/** What a name used in every hour, day or week. A name without a cost shows its tokens. */
export function seriesOf(block: OverviewBlock, by: By, item: Item): Column[] {
  const split = inOverview(by) ? block.splits[by] : undefined
  const index = split && item.row ? split.rows.findIndex(row => idOf(by, row) === item.id) : -1
  const cells = index < 0 ? [] : split!.cells.filter(cell => cell[1] === index).map(([bucket, , cost, tokens]): [number, number] => [bucket, item.cost ? cost : tokens])
  const pairs = cells.some(([, value]) => value > 0) ? cells : item.detail?.over ?? []
  const one = { rows: [{ name: 'one', cost: 1 }], cells: pairs.map(([bucket, value]): [number, number, number, number] => [bucket, 0, value, 0]) }
  return columnsOf({ ...block, splits: { ...block.splits, project: one } }, 'project', 'cost', { parts: [{ id: 'one', name: 'one', color: '', row: 0 }], partOf: () => 0 })
}

// --- the order of the table ---

export const COLUMNS = ['name', 'value', 'change', 'cost', 'sessions', 'tokens'] as const
export type SortBy = typeof COLUMNS[number]
export type Sort = { by: SortBy; up: boolean }

/** Rows without the value stand last in both directions. */
export function sorted(items: Item[], { by, up }: Sort): Item[] {
  const valueOf = (item: Item): number | string | null => by === 'name' ? item.name?.toLowerCase() ?? null
    : by === 'value' ? item.value
      : by === 'change' ? item.change && item.change.now - item.change.before
        : by === 'sessions' ? item.detail?.sessions ?? null
          : item[by] ?? null
  return items.map(item => ({ item, value: valueOf(item) })).sort((a, b) => {
    if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null)
    return (typeof a.value === 'string' ? a.value.localeCompare(b.value as string) : a.value - (b.value as number)) * (up ? 1 : -1)
  }).map(({ item }) => item)
}

// --- what the tokens of each model cost ---

export type TokenRow = Omit<BreakdownModel, 'tool' | 'toolName' | 'parts'> & { tools: string[]; parts?: number[] }

/** One row for each model, with the tools it was used in. */
export function tokenRows(models: BreakdownModel[]): TokenRow[] {
  const rows = new Map<string, TokenRow>()
  for (const { tool: _, toolName, parts, thinking, unpriced, ...model } of models) {
    const row = rows.get(model.name)
    if (!row) { rows.set(model.name, { ...model, tools: [toolName], ...(parts ? { parts: [...parts] } : {}), ...(thinking ? { thinking } : {}), ...(unpriced ? { unpriced } : {}) }); continue }
    if (!row.tools.includes(toolName)) row.tools.push(toolName)
    for (const key of ['calls', 'input', 'output', 'cacheWrite', 'cacheRead', 'cost', 'estimated', 'saved'] as const) row[key] += model[key]
    if (unpriced) row.unpriced = true
    if (thinking) row.thinking = (row.thinking ?? 0) + thinking
    if (parts) row.parts = parts.map((part, i) => part + (row.parts?.[i] ?? 0))
  }
  return [...rows.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)
}

/** What each kind of token costs in all, and the largest of them. Null while more than a tenth of the cost can't be split. */
export function kindsOf(rows: TokenRow[]): { sums: number[]; total: number; missing: number; top: Kind } | null {
  const sums = KINDS.map((_, i) => sum(rows, row => row.parts?.[i] ?? 0)), total = sum(rows, row => row.cost), split = sum(sums, part => part)
  if (!(split > 0) || !mostlyKnown(Math.abs(total - split), total)) return null
  return { sums, total, missing: sum(rows, row => row.parts ? 0 : row.cost), top: KINDS[sums.indexOf(Math.max(...sums))]! }
}

// --- which model did which work ---

export type Cell = { cost: number; tokens: number; calls: number; estimated: number }
export type Grid = {
  models: Array<string | null>
  /** Null is all others. */
  rows: Array<{ work: string | null; key?: string; cells: Cell[] }>
  unit: 'cost' | 'tokens'
  top: { model: string; work: string; cell: Cell } | null
}

const MODELS = 4
const WORK = 8

export function gridOf(work: BreakdownWork[]): Grid | null {
  const unit = work.some(row => row.cost > 0) ? 'cost' as const : 'tokens' as const
  const names = (pick: (row: BreakdownWork) => string, most: number): Array<string | null> => {
    const sums = new Map<string, number>()
    for (const row of work) if (row[unit] > 0) sums.set(pick(row), (sums.get(pick(row)) ?? 0) + row[unit])
    const all = [...sums].sort((a, b) => b[1] - a[1]).map(([name]) => name)
    return all.length > most ? [...all.slice(0, most - 1), null] : all
  }
  const models = names(row => row.name, MODELS), kinds = names(row => row.work, WORK)
  if (!models.length) return null
  const rows = kinds.map((name): Grid['rows'][number] => ({ work: name, ...(name === null ? {} : { key: work.find(row => row.work === name)!.key }), cells: models.map(() => ({ cost: 0, tokens: 0, calls: 0, estimated: 0 })) }))
  const placeOf = (list: Array<string | null>, name: string) => { const at = list.indexOf(name); return at < 0 ? list.indexOf(null) : at }
  for (const row of work) {
    const cell = rows[placeOf(kinds, row.work)]?.cells[placeOf(models, row.name)]
    if (cell) for (const key of ['cost', 'tokens', 'calls', 'estimated'] as const) cell[key] += row[key]
  }
  const cells = rows.flatMap(row => row.cells.flatMap((cell, i) => row.work !== null && models[i] !== null && cell[unit] > 0 ? [{ model: models[i]!, work: row.work, cell }] : []))
  const top = ahead(cells.sort((a, b) => b.cell[unit] - a.cell[unit]), ({ cell }) => unit === 'cost' ? formatMoney(cell.cost) : formatCompact(cell.tokens))
  return { models, rows, unit, top: top ?? null }
}
