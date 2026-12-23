/// What each hour, day or week cost, as bars or as a running total against the time before.

import { type Data, dayBefore, shownPeriodId } from '../data/data.js'
import type { Bucket, PeriodView } from '../data/period.js'
import { dateOf, dayKey, dayMonth, hourLabel, weekday } from '../draw/numbers.js'
import { DotCanvas } from '../draw/dots.js'
import { panel, type PanelOptions } from '../draw/parts.js'
import { type Area, contains } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { BucketId } from '../state.js'
import { bucketName, type Context, nameOfPeriod, roundAmount, shownPeriod, waiting } from './context.js'

const UNIT_TITLES: Record<PeriodView['unit'], string> = { hour: 'By hour', day: 'By day', week: 'By week' }
/// An empty night is left out, a normal working day always stands.
const DAY_STARTS = 8, DAY_ENDS = 18
const WIDEST_BAR = 6, LABELS_EACH = 7, FEW_LABELS = 12

/// One bar: an hour, day or week, or several in a row where a window has no room for each.
type Bar = { first: BucketId; last: BucketId; cost: number }

function visibleBuckets({ unit, buckets }: PeriodView): Bucket[] {
  if (unit !== 'hour') return buckets
  const used = buckets.flatMap((bucket, hour) => bucket.cost > 0 ? [hour] : [])
  return buckets.slice(Math.min(DAY_STARTS, ...used), Math.max(DAY_ENDS, ...used) + 1)
}

function barsOf(buckets: Bucket[], each: number): Bar[] {
  const bars: Bar[] = []
  for (let end = buckets.length; end > 0; end -= each) {
    const part = buckets.slice(Math.max(0, end - each), end)
    bars.unshift({ first: part[0]!.id, last: part.at(-1)!.id, cost: part.reduce((sum, bucket) => sum + bucket.cost, 0) })
  }
  return bars
}

function barName(period: PeriodView, { first, last }: Bar): string {
  if (first === last) return bucketName(period, first)
  if (typeof first === 'number' || typeof last === 'number') return `${hourLabel(Number(first))} to ${hourLabel(Number(last) + 1)}`
  const end = dateOf(last), until = dateOf(period.to)
  if (period.unit === 'week') end.setDate(end.getDate() + 6)
  return `${dayMonth(dateOf(first))} to ${dayMonth(end < until ? end : until)}`
}

export function chartPanel(ctx: Context, area: Area): void {
  const { screen, state } = ctx, period = shownPeriod(ctx)
  if (!period) { waiting(ctx, panel(screen, area, 'blue', { title: 'Cost over time' }), `period:${state.period}`); return }
  const tabs = canTotal(ctx.data, period) ? [
    { label: UNIT_TITLES[period.unit], active: state.chart === 'bars', action: { do: 'chart', chart: 'bars' } as const },
    { label: 'Total', active: state.chart === 'total', action: { do: 'chart', chart: 'total' } as const },
  ] : undefined
  if (tabs && state.chart === 'total') totalChart(ctx, area, period, tabs)
  else barChart(ctx, area, period, tabs)
}

function barChart(ctx: Context, area: Area, period: PeriodView, tabs: PanelOptions['tabs']): void {
  const { screen, state, data } = ctx, { money } = data, room = { x: area.x + 2, y: area.y + 1, w: area.w - 4, h: area.h - 2 }
  const buckets = visibleBuckets(period), mostOf = (bars: Bar[]): number => Math.max(...bars.map(bar => bar.cost)), axisFor = (bars: Bar[]): number => textWidth(money.short(mostOf(bars))) + 1
  let each = 1, bars = barsOf(buckets, each)
  // Fewer bars cost more each, and a longer amount on the axis leaves less room for them, so only trying tells.
  while (bars.length > 1 && bars.length > room.w - axisFor(bars)) bars = barsOf(buckets, ++each)
  const most = mostOf(bars), axis = axisFor(bars), start = room.x + axis, height = Math.max(1, room.h - 1)
  const share = (room.w - axis) / bars.length, gap = share >= 2 ? 1 : 0, width = Math.max(1, Math.min(WIDEST_BAR, Math.floor(share) - gap)), step = width + gap
  const pointed = state.mouse && !state.overlay && contains({ x: start, y: room.y, w: step * bars.length, h: height + 1 }, state.mouse.x, state.mouse.y) ? bars[Math.floor((state.mouse.x - start) / step)] : undefined
  const best = bars.reduce((a, b) => b.cost > a.cost ? b : a), named = pointed ?? best
  const title = each > 1 ? `Every ${each} ${period.unit}s` : UNIT_TITLES[period.unit], says = named.cost > 0 ? (area.w < 48 ? money.short : money.full)(named.cost) : 'nothing'
  panel(screen, area, 'blue', {
    ...(tabs ? { tabs: [{ ...tabs[0]!, label: title }, ...tabs.slice(1)] } : { title }),
    note: pointed || best.cost > 0 ? `${pointed ? '' : 'most '}${barName(period, named)} ${says}` : '', noteTone: pointed ? 'ink' : 'sub',
    foot: period.unplaced >= 0.005 ? `${money.short(period.unplaced)} at an unknown hour` : '',
  })
  screen.putRight(start - 1, room.y, money.short(most), 'mute')
  if (height > 1) screen.putRight(start - 1, room.y + height - 1, roundAmount(ctx, 0), 'mute')

  bars.forEach((bar, i) => {
    const x = start + i * step, filled = bar.cost > 0 ? Math.max(1, Math.round(bar.cost / most * height * 8)) : 0
    for (let row = 0; row < height; row++) {
      const part = Math.min(8, filled - row * 8), y = room.y + height - 1 - row
      if (part > 0) screen.put(x, y, screen.chars.eighths[part]!.repeat(width), 'ink', { color: bar === pointed ? undefined : screen.theme.heat((row + 0.5) / height) })
      else if (row === 0) screen.put(x, y, screen.chars.floor.repeat(width), 'track')
    }
    // The sessions page can show one hour or one day, so nothing longer is a link.
    if (bar.cost > 0 && period.unit !== 'week' && each === 1) screen.click({ x, y: room.y, w: width, h: height + 1 }, { do: 'go', page: 'sessions', period: period.id, bucket: bar.first }, `Sessions, ${barName(period, bar)}`, { glow: 'none' })
  })
  if (room.h > 1) barLabels(ctx, period, bars, { x: start, y: room.y + height, w: room.x + room.w - start, h: 1 }, step, width)
}

function barLabels(ctx: Context, period: PeriodView, bars: Bar[], area: Area, step: number, width: number): void {
  let free = area.x
  bars.forEach(({ first }, i) => {
    const text = typeof first === 'number' ? String(first).padStart(2, '0') : period.buckets.length <= 9 && period.unit === 'day' ? weekday(dateOf(first)) : dayMonth(dateOf(first))
    const x = area.x + i * step + (typeof first === 'number' ? Math.max(0, Math.floor((width - 2) / 2)) : 0)
    if (x < free || x + textWidth(text) > area.x + area.w || (bars.length > FEW_LABELS && i % LABELS_EACH)) return
    free = ctx.screen.put(x, area.y, text, 'mute') + 2
  })
}

/// Running totals need a time before of the same shape, yesterday's hours or stored days, and every hour of the cost.
export function canTotal(data: Data, period: PeriodView): boolean {
  if (!period.change || period.change.since || period.unplaced >= 0.005) return false
  return period.id === 'today' || (period.unit === 'day' && period.buckets.length > 1 && data.daily.size > 0)
}

type Running = { now: number[]; before: number[]; steps: number; first: number; from: string }

const summed = (costs: number[]): number[] => { let sum = 0; return costs.map(cost => sum += cost) }

function running(ctx: Context, period: PeriodView): Running | null {
  if (period.unit === 'hour') {
    const { yesterday } = ctx.data
    if (yesterday?.day !== dayBefore(ctx.now)) return null
    const first = Math.min(DAY_STARTS, ...[period.buckets.map(bucket => bucket.cost), yesterday.costs].map(costs => costs.findIndex(cost => cost > 0)).filter(hour => hour >= 0))
    return { now: summed(period.buckets.slice(0, ctx.now.getHours() + 1).map(bucket => bucket.cost)), before: summed(yesterday.costs), steps: 24, first, from: String(first).padStart(2, '0') }
  }
  const start = dateOf(period.from), days = period.buckets.length
  const lastMonth = new Date(start.getFullYear(), start.getMonth() - 1, 1)
  const steps = period.id === 'month' ? new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate() : days
  const from = period.id === 'month' ? lastMonth : new Date(start.getFullYear(), start.getMonth(), start.getDate() - days)
  const daysBefore = period.id === 'month' ? new Date(start.getFullYear(), start.getMonth(), 0).getDate() : days
  const before = Array.from({ length: Math.min(steps, daysBefore) }, (_, i) => ctx.data.daily.get(dayKey(new Date(from.getFullYear(), from.getMonth(), from.getDate() + i))) ?? 0)
  return { now: summed(period.buckets.map(bucket => bucket.cost)), before: summed(before), steps, first: 0, from: dayMonth(start) }
}

const BEFORE = 1, NOW = 2

function totalChart(ctx: Context, area: Area, period: PeriodView, tabs: PanelOptions['tabs']): void {
  const { screen, data } = ctx, { money } = data, change = period.change!, more = change.to - change.from
  const room = panel(screen, area, 'blue', { tabs, note: `${more >= 0 ? '+' : '-'}${(area.w < 48 ? money.short : money.full)(Math.abs(more))} on ${change.than}` })
  const lines = running(ctx, period)
  if (!lines) { waiting(ctx, room, Object.keys(data.failures).find(key => key.startsWith('yesterday:')) ?? ''); return }
  const most = Math.max(lines.now.at(-1) ?? 0, lines.before.at(-1) ?? 0, 0.01), axis = textWidth(money.short(most)) + 1, height = Math.max(1, room.h - 1)
  const plot = { x: room.x + axis, y: room.y, w: room.w - axis, h: height }, canvas = new DotCanvas(screen, plot)
  const row = (value: number): number => canvas.rows - 1 - Math.round(value / most * (canvas.rows - 1))
  const at = (column: number): number => lines.first + column / Math.max(1, canvas.columns - 1) * (lines.steps - lines.first)
  /// A running total grows through each hour or day, so between two known sums it is a straight line.
  const value = (sums: number[], when: number): number => { const step = Math.min(sums.length - 1, Math.floor(when)), from = step > 0 ? sums[step - 1]! : 0; return from + (sums[step]! - from) * Math.min(1, when - step) }
  const today = period.unit === 'hour' ? ctx.now.getHours() + ctx.now.getMinutes() / 60 : lines.now.length
  const nowValue = (when: number): number => {
    const last = lines.now.length - 1, base = last > 0 ? lines.now[last - 1]! : 0
    // The running hour has only had `today - last` of its time.
    return when >= last && period.unit === 'hour' ? base + (lines.now[last]! - base) * Math.min(1, (when - last) / Math.max(0.02, today - last)) : value(lines.now, when)
  }
  let previous: number | null = null
  for (let column = 0; column < canvas.columns; column++) {
    const when = at(column)
    if (column % 3 === 0 && when <= lines.before.length) canvas.set(column, row(value(lines.before, when)), BEFORE)
    if (when > today) continue
    const here = row(nowValue(when))
    for (let y = Math.min(here, previous ?? here); y <= Math.max(here, previous ?? here); y++) canvas.set(column, y, NOW)
    previous = here
  }
  screen.putRight(plot.x - 1, room.y, money.short(most), 'mute')
  if (height > 1) screen.putRight(plot.x - 1, room.y + height - 1, roundAmount(ctx, 0), 'mute')
  canvas.draw(layer => screen.theme.tone(layer === NOW ? 'gold' : 'mute'), layer => layer === NOW ? '#' : '.')
  const y = room.y + height, end = room.x + room.w, before = change.than.replace(' by now', ''), now = nameOfPeriod(ctx, shownPeriodId(ctx))
  if (y >= room.y + room.h) return
  screen.put(plot.x, y, lines.from, 'mute')
  if (plot.w <= textWidth(before) + textWidth(lines.from) + 2) return
  screen.putRight(end, y, before, 'sub')
  if (plot.w > textWidth(before) + textWidth(now) + textWidth(lines.from) + 4) screen.putRight(end - textWidth(before) - 2, y, now, 'gold')
}
