/// Two models side by side: what their work cost, how often it was right, and how they work.

import type { CompareJsonReport, ComparisonRow, ModelStats } from '../../compare-stats.js'
import { getShortModelName } from '../../models.js'
import { CATEGORY_LABELS, type TaskCategory } from '../../types.js'
import { comparedModels, MODELS_KEY, pairKey } from '../data/data.js'
import { compact, count, countOrCompact } from '../draw/numbers.js'
import { bar, panel, scrollbar } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { Tone } from '../draw/theme.js'
import { type Context, waiting, WIDTH } from '../panels/context.js'

/// `better` is null for habits, which are only different. `most` is what fills a bar, when not the larger of the two.
type Row = { name: string; left: number | null; right: number | null; format: (value: number) => string; better: 'a' | 'b' | null; most?: number; edits?: { a: number; b: number } }
/// A text alone is a heading.
type Line = Row | string

const LINES_LIST = 'compared-lines'
const WIDEST = 120, LABEL = 22
/// A rate of fewer edits than this is chance.
const FEW_EDITS = 20
const LEFT: Tone = 'orange', RIGHT: Tone = 'purple'

/// The names `compare` prints are for people who know them. These say what is measured.
const METRIC_NAMES: Record<string, string> = {
  'Cost / edit': 'Cost of an edit', 'Cost / call': 'Cost of a call', 'One-shot rate': 'Right first time', 'Retry rate': 'Tries again', 'Self-correction': 'Corrects itself',
  'Output tok / call': 'Tokens out per call', 'Cache hit rate': 'From cache',
  'Delegation rate': 'Uses helpers', 'Planning rate': 'Plans first', 'Avg tools / turn': 'Tools per prompt', 'Fast mode usage': 'Fast mode',
}

export function comparePage(ctx: Context, area: Area): void {
  const { screen, state, data } = ctx, width = Math.min(area.w, WIDEST), box = { ...area, x: area.x + Math.floor((area.w - width) / 2), w: width }
  const pair = comparedModels(state, data)
  if (!pair) {
    const room = panel(screen, { ...box, h: Math.min(4, box.h) }, 'purple', { title: 'Compare' })
    if (data.models) screen.put(room.x, room.y, screen.cut('Needs work done with two models in the last 6 months.', room.w), 'sub')
    else waiting(ctx, room, MODELS_KEY)
    return
  }
  const [left, right] = pair, key = pairKey(left.model, right.model), report = data.comparisons[key], results = state.compareTab === 'results'
  const lines = report ? results ? resultLines(ctx, report, Math.min(left.editTurns, right.editTurns) < FEW_EDITS) : habitLines(ctx, left, right, report) : []
  const airy = lines.length * 2 + 7 <= box.h, step = airy ? 2 : 1, above = airy ? 4 : 2
  const room = panel(screen, { ...box, h: Math.min(box.h, Math.max(8, above + lines.length * step + 3)) }, 'purple', {
    note: box.w >= WIDTH.paired ? 'click a name to change it' : '',
    tabs: [{ label: 'Results', active: results, action: { do: 'compareTab', tab: 'results' } }, { label: 'Habits', active: !results, action: { do: 'compareTab', tab: 'habits' } }],
  })
  const middle = room.x + Math.floor(room.w / 2), y = room.y + (airy ? 1 : 0)
  name(ctx, middle - LABEL / 2, y, getShortModelName(left.model), 'left', middle - LABEL / 2 - room.x)
  name(ctx, middle + LABEL / 2, y, getShortModelName(right.model), 'right', room.x + room.w - middle - LABEL / 2)
  const below = { ...room, y: room.y + above, h: room.h - above - 1 }
  if (!report) { waiting(ctx, below, key); return }
  const shown = Math.ceil(below.h / step), last = Math.max(0, lines.length - shown), top = Math.min(state.scroll[LINES_LIST] ?? 0, last)
  const figures = Math.max(...lines.flatMap(line => typeof line === 'string' ? [] : [textWidth(figureOf(line, 'a')), textWidth(figureOf(line, 'b'))])) + 1
  lines.slice(top, top + shown).forEach((line, i) => {
    if (typeof line === 'string') screen.put(middle - Math.floor(textWidth(line) / 2), below.y + i * step, line, 'purple', { bold: true })
    else compared(ctx, below, below.y + i * step, line, figures)
  })
  scrollbar(screen, { x: room.x + room.w + 1, y: below.y, w: 1, h: below.h }, LINES_LIST, top, lines.length)
  screen.wheels.push({ ...below, list: LINES_LIST, top, last, page: shown, ids: [] })
  const edits = `${count(left.editTurns)} and ${count(right.editTurns)} edits`, few = `Lines with fewer than ${FEW_EDITS} name no winner.`
  const cautions = results ? [`${edits}, maybe not equally hard. ${few}`, `${edits}. ${few}`, `Fewer than ${FEW_EDITS} edits name no winner.`] : ['Habits are not better or worse, only different.']
  screen.put(room.x, room.y + room.h - 1, screen.cut(cautions.find(text => textWidth(text) <= room.w) ?? cautions.at(-1)!, room.w), 'mute')
}

function name({ screen }: Context, edge: number, y: number, model: string, side: 'left' | 'right', room: number): void {
  const text = ` ${screen.cut(model, room - 4)} ${screen.chars.down} `, x = side === 'left' ? edge - textWidth(text) : edge
  screen.put(x, y, text, side === 'left' ? LEFT : RIGHT, { on: 'accent', bold: true })
  screen.click({ x, y, w: textWidth(text), h: 1 }, { do: 'open', overlay: { kind: 'menu', menu: side } }, `Choose the ${side} model`, { row: { list: 'compared', id: side } })
}

const percents = (value: number): string => `${value < 100 ? Math.min(99, Math.round(value)) : 100}%`
const ALL = 100

function format({ data }: Context, kind: ComparisonRow['formatFn']): Row['format'] {
  return { cost: data.money.short, percent: percents, number: compact, decimal: (value: number) => value.toFixed(2) }[kind]
}

const winner = (side: string): Row['better'] => side === 'a' || side === 'b' ? side : null
/// Two values that read the same have no winner.
const decided = (row: Row): Row => row.left !== null && row.right !== null && row.format(row.left) === row.format(row.right) ? { ...row, better: null } : row
const metricRow = (ctx: Context, metric: ComparisonRow): Row =>
  decided({ name: METRIC_NAMES[metric.label] ?? metric.label, left: metric.valueA, right: metric.valueB, format: format(ctx, metric.formatFn), better: winner(metric.winner), ...(metric.formatFn === 'percent' ? { most: ALL } : {}) })

const FROM_EDITS = ['One-shot rate', 'Retry rate', 'Cost / edit']
const ABOUT_HABITS = ['Self-correction', 'Output tok / call']
const categoryName = (category: string): string => category in CATEGORY_LABELS ? CATEGORY_LABELS[category as TaskCategory] : category

function resultLines(ctx: Context, report: CompareJsonReport, fewEdits: boolean): Line[] {
  const work = report.categories.filter(category => category.editTurnsA && category.editTurnsB)
    .map((category): Row => decided({ name: categoryName(category.category), left: category.oneShotRateA, right: category.oneShotRateB, format: percents, most: ALL,
      better: Math.min(category.editTurnsA, category.editTurnsB) < FEW_EDITS ? null : winner(category.winner), edits: { a: category.editTurnsA, b: category.editTurnsB },
    }))
  return [...report.metrics.filter(metric => !ABOUT_HABITS.includes(metric.label)).map((metric): Row => ({ ...metricRow(ctx, metric), ...(fewEdits && FROM_EDITS.includes(metric.label) ? { better: null } : {}) })), ...(work.length ? ['Right first time, by work', ...work] : [])]
}

const DAY = 86_400_000
function habitLines(ctx: Context, left: ModelStats, right: ModelStats, report: CompareJsonReport): Line[] {
  const days = (model: ModelStats): number | null => model.firstSeen ? Math.round((Date.parse(model.lastSeen) - Date.parse(model.firstSeen)) / DAY) + 1 : null
  const plain = (name: string, value: (model: ModelStats) => number | null, format: Row['format']): Row => ({ name, left: value(left), right: value(right), format, better: null })
  return [
    plain('Cost', model => model.cost, ctx.data.money.short), plain('Calls', model => model.calls, countOrCompact), plain('Edits', model => model.editTurns, countOrCompact), plain('Days, first to last', days, count),
    ...report.metrics.filter(metric => ABOUT_HABITS.includes(metric.label)).map((metric): Row => ({ ...metricRow(ctx, metric), better: null })),
    ...report.workingStyle.map((style): Row => ({ name: METRIC_NAMES[style.label] ?? style.label, left: style.valueA, right: style.valueB, format: format(ctx, style.formatFn), better: null, ...(style.formatFn === 'percent' ? { most: ALL } : {}) })),
  ]
}

/// "57% of 14": how sure a rate is depends on what it was counted from.
function figureOf({ left, right, format, edits }: Row, side: 'a' | 'b'): string {
  const value = side === 'a' ? left : right
  return value === null ? '?' : format(value) + (edits ? ` of ${compact(edits[side])}` : '')
}

function compared({ screen }: Context, area: Area, y: number, row: Row, figures: number): void {
  const middle = area.x + Math.floor(area.w / 2), bars = Math.max(0, Math.floor((area.w - LABEL) / 2) - figures), most = row.most ?? (Math.max(row.left ?? 0, row.right ?? 0) || 1)
  const label = screen.cut(row.name, LABEL - 2)
  screen.put(middle - Math.floor(textWidth(label) / 2), y, label, 'sub')
  for (const side of ['a', 'b'] as const) {
    const value = side === 'a' ? row.left : row.right, text = figureOf(row, side), best = row.better === side
    bar(screen, side === 'a' ? middle - LABEL / 2 - bars : middle + LABEL / 2, y, bars, (value ?? 0) / most, { tone: side === 'a' ? LEFT : RIGHT, toLeft: side === 'a' })
    const style = { bold: best }, tone: Tone = best ? 'ink' : 'sub'
    if (side === 'a') screen.putRight(middle - LABEL / 2 - bars - 1, y, text, tone, style)
    else screen.put(middle + LABEL / 2 + bars + 1, y, text, tone, style)
  }
}
