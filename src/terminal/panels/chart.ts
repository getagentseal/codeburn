/// What each hour, day or week cost, or its tokens, as bars or as a running total against the time before.

import { type Data, dayBefore, dayBeside, shownPeriodId } from '../data/data.js'
import { type Bucket, inBucket, type PeriodView, unpricedSessions } from '../data/period.js'
import { compact, dateOf, dayKey, dayMonth, hourLabel, weekday } from '../draw/numbers.js'
import { DotCanvas } from '../draw/dots.js'
import { panel, type PanelOptions } from '../draw/parts.js'
import { type Area, contains } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { BucketId } from '../state.js'
import { atLeast, bucketName, byTokens, type Context, inCost, nameOfPeriod, roundAmount, shownPeriod, waiting } from './context.js'

const UNIT_TITLES: Record<PeriodView['unit'], string> = { hour: 'By hour', day: 'By day', week: 'By week' }
/// An empty night is left out, a normal working day always stands.
const DAY_STARTS = 8, DAY_ENDS = 18
/// A strip: when it was busy is worth a glance, not half the window.
export const CHART_HEIGHT = 6
const WIDEST_BAR = 9
/// So few days have room for the exact amount under each.
const FEW_DAYS = 9
/// Names under every so many bars, so that they stand evenly. Under single days a week apart, when not under each.
const LABEL_STEPS = { day: [1, 2, 7, 14, 28], other: [1, 2, 3, 4, 6, 8, 12, 16, 24] }

/// One bar: an hour, day or week, or several in a row where a window has no room for each.
type Bar = { first: BucketId; last: BucketId; size: number }

function visibleBuckets({ unit, buckets }: PeriodView, sizeOf: (bucket: Bucket) => number): Bucket[] {
  if (unit !== 'hour') return buckets
  const used = buckets.flatMap((bucket, hour) => sizeOf(bucket) > 0 ? [hour] : [])
  return buckets.slice(Math.min(DAY_STARTS, ...used), Math.max(DAY_ENDS, ...used) + 1)
}

function barsOf(buckets: Bucket[], each: number, sizeOf: (bucket: Bucket) => number): Bar[] {
  const bars: Bar[] = []
  for (let end = buckets.length; end > 0; end -= each) {
    const part = buckets.slice(Math.max(0, end - each), end)
    bars.unshift({ first: part[0]!.id, last: part.at(-1)!.id, size: part.reduce((sum, bucket) => sum + sizeOf(bucket), 0) })
  }
  return bars
}

function barName(period: PeriodView, { first, last }: Bar): string {
  if (first === last) return bucketName(period, first)
  if (typeof first === 'number' || typeof last === 'number') return `${hourLabel(Number(first))} to ${hourLabel(Number(last) + 1)}`
  return `${dayMonth(dateOf(first))} to ${dayMonth(lastDay(period, last))}`
}

function lastDay(period: PeriodView, last: string): Date {
  const end = dateOf(last), until = dateOf(period.to)
  if (period.unit === 'week') end.setDate(end.getDate() + 6)
  return end < until ? end : until
}

function hasUnpriced(period: PeriodView, { first, last }: Bar): boolean {
  if (typeof first === 'number') return unpricedSessions(period).some(session => Array.from({ length: Number(last) - first + 1 }, (_, i) => first + i).some(hour => inBucket(session, hour, period.to)))
  const until = dayKey(lastDay(period, String(last)))
  return unpricedSessions(period).some(({ start, end }) => dayKey(start) <= until && dayKey(end ?? start) >= first)
}

export function chartPanel(given: Context, area: Area): void {
  const { screen, state } = given, period = shownPeriod(given)
  if (!period) { waiting(given, panel(screen, area, 'blue', { title: 'Cost over time' }), `period:${state.period}`); return }
  const ctx = byTokens(given) && period.cost > 0 && !period.unplacedTokens && !period.buckets.some(bucket => bucket.tokens > 0) ? inCost(given) : given
  // No day before today keeps its tokens by hour here, so only costs have a running total.
  const tabs = !byTokens(given) && canTotal(ctx.data, period) ? [
    { label: UNIT_TITLES[period.unit], active: state.chart === 'bars', action: { do: 'chart', chart: 'bars' } as const },
    { label: 'Total', active: state.chart === 'total', action: { do: 'chart', chart: 'total' } as const },
  ] : undefined
  if (tabs && state.chart === 'total') totalChart(ctx, area, period, tabs)
  else barChart(ctx, area, period, tabs)
}

function barChart(ctx: Context, area: Area, period: PeriodView, tabs: PanelOptions['tabs']): void {
  const { screen, state, data } = ctx, inTokens = byTokens(ctx), short = inTokens ? compact : data.money.short, axisText = inTokens ? compact : (value: number): string => value * data.money.rate >= 100 ? data.money.short(Math.round(value * data.money.rate) / data.money.rate).replace(/\.0+$/, '') : data.money.short(value), full = inTokens ? (value: number): string => `${compact(value)} tokens` : data.money.full, sizeOf = (bucket: Bucket): number => bucket[state.unit]
  const room = { x: area.x + 2, y: area.y + 1, w: area.w - 4, h: area.h - 2 }
  const lacksPrice = (bar: Bar): boolean => !inTokens && hasUnpriced(period, bar)
  const buckets = visibleBuckets(period, sizeOf), mostOf = (bars: Bar[]): number => Math.max(...bars.map(bar => bar.size)), axisFor = (bars: Bar[]): number => textWidth(axisText(mostOf(bars))) + 1
  let each = 1, bars = barsOf(buckets, each, sizeOf)
  // Fewer bars cost more each, and a longer amount on the axis leaves less room for them, so only trying tells.
  while (bars.length > 1 && bars.length * 2 - 1 > room.w - axisFor(bars)) bars = barsOf(buckets, ++each, sizeOf)
  const amounts = period.unit === 'day' && bars.length > 1 && bars.length <= FEW_DAYS && room.h >= 4 ? bars.map(bar => bar.size > 0 ? atLeast(ctx, lacksPrice(bar)) + short(bar.size) : inTokens ? '0' : lacksPrice(bar) ? '?' : roundAmount(ctx, 0)) : [], isExact = amounts.length > 0 && Math.max(...amounts.map(textWidth)) < Math.floor((room.w + 1) / bars.length)
  const most = mostOf(bars), axis = isExact ? 0 : axisFor(bars), start = room.x + axis, feet = isExact ? 2 : 1, height = Math.max(1, room.h - feet)
  const step = Math.max(2, Math.min(WIDEST_BAR + 1, Math.floor((room.w - axis + 1) / bars.length))), width = step - 1
  const pointed = state.mouse && !state.overlay && contains({ x: start, y: room.y, w: step * bars.length, h: height + feet }, state.mouse.x, state.mouse.y) ? bars[Math.floor((state.mouse.x - start) / step)] : undefined
  const title = each > 1 ? `Every ${each} ${period.unit}s` : UNIT_TITLES[period.unit]
  panel(screen, area, 'blue', {
    ...(tabs ? { tabs: [{ ...tabs[0]!, label: title }, ...tabs.slice(1)] } : { title }),
    note: pointed ? `${barName(period, pointed)} ${pointed.size > 0 ? atLeast(ctx, lacksPrice(pointed)) + (area.w < 48 ? short : full)(pointed.size) : lacksPrice(pointed) ? 'no price' : 'nothing'}` : '', noteTone: 'ink',
    foot: (inTokens ? period.unplacedTokens >= 1 : period.unplaced >= 0.005) ? `${short(inTokens ? period.unplacedTokens : period.unplaced)} at an unknown hour` : '',
  })
  if (!isExact) {
    screen.putRight(start - 1, room.y, axisText(most), 'mute')
    if (height > 1) screen.putRight(start - 1, room.y + height - 1, inTokens ? '0' : roundAmount(ctx, 0), 'mute')
  }

  bars.forEach((bar, i) => {
    const x = start + i * step, filled = bar.size > 0 ? Math.max(1, Math.round(bar.size / most * height * 8)) : 0
    for (let row = 0; row < height; row++) {
      const part = Math.min(8, filled - row * 8), y = room.y + height - 1 - row
      if (part > 0) screen.put(x, y, screen.chars.eighths[part]!.repeat(width), bar === pointed ? 'ink' : 'orange')
      else if (row === 0) screen.put(x, y, screen.chars.floor.repeat(width), 'track')
    }
    if (isExact) screen.put(x, room.y + height, amounts[i]!, bar.size > 0 ? inTokens ? 'ink' : 'gold' : 'mute')
    // A day opens as a time of its own, an hour as a list of its sessions. Nothing longer is a link.
    const day = typeof bar.first === 'string' && period.unit === 'day' ? dayBeside(data, bar.first, 0) : null
    if (bar.size > 0 && each === 1 && (day || period.unit === 'hour')) screen.click({ x, y: room.y, w: width, h: height + feet }, day ? { do: 'go', page: 'overview', period: day } : { do: 'go', page: 'sessions', period: period.id, bucket: bar.first }, `${day ? 'Open' : 'Sessions,'} ${barName(period, bar)}`, { glow: 'none' })
  })
  if (room.h > 1) barLabels(ctx, period, bars, { x: start, y: room.y + height + feet - 1, w: room.x + room.w - start, h: 1 }, step, width)
}

function barLabels(ctx: Context, period: PeriodView, bars: Bar[], area: Area, step: number, width: number): void {
  const days = period.buckets.length <= FEW_DAYS && period.unit === 'day' ? bars.map(({ first }) => `${weekday(dateOf(String(first)))} ${dateOf(String(first)).getDate()}`) : null
  const labels = days && Math.max(...days.map(textWidth)) < step ? days : bars.map(({ first }) => typeof first === 'number' ? String(first).padStart(2, '0') : days ? weekday(dateOf(first)) : dayMonth(dateOf(first)))
  const room = Math.max(...labels.map(textWidth)) + 1, steps = period.unit === 'day' && bars.length === period.buckets.length ? LABEL_STEPS.day : LABEL_STEPS.other, each = steps.find(count => count * step >= room) ?? bars.length
  labels.forEach((text, i) => {
    const x = area.x + i * step + (period.unit === 'hour' ? Math.max(0, Math.floor((width - 2) / 2)) : 0)
    if (i % each === 0 && x + textWidth(text) <= area.x + area.w) ctx.screen.put(x, area.y, text, 'mute')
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
  const before = Array.from({ length: Math.min(steps, daysBefore) }, (_, i) => ctx.data.daily.get(dayKey(new Date(from.getFullYear(), from.getMonth(), from.getDate() + i)))?.cost ?? 0)
  return { now: summed(period.buckets.map(bucket => bucket.cost)), before: summed(before), steps, first: 0, from: dayMonth(start) }
}

const BEFORE = 1, NOW = 2

function totalChart(ctx: Context, area: Area, period: PeriodView, tabs: PanelOptions['tabs']): void {
  const { screen, data } = ctx, { money } = data, change = period.change!, more = change.to - change.from
  const room = panel(screen, area, 'blue', { tabs, note: `${more >= 0 ? '+' : '-'}${(area.w < 48 ? money.short : money.full)(Math.abs(more))} vs ${change.than}` })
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
