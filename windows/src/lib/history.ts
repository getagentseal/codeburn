/// Figures over `history.daily` for the trend, the forecast, the calendar and the statistics.

import type { DailyEntry, MenubarPayload } from './payload'
import type { Period } from './period'
import { MS_PER_DAY, addDays, daysInMonth, firstOfMonth, formatDateKey, parseDateKey, previousMonthRange, startOfDay } from './dates'

const byDate = (days: DailyEntry[]) => new Map(days.map(day => [day.date, day]))
const costOf = (days: DailyEntry[]) => days.reduce((sum, day) => sum + day.cost, 0)
const between = (days: DailyEntry[], from: string, to: string) => days.filter(day => day.date >= from && day.date <= to)
const tokensOf = (day: DailyEntry) => (day.inputTokens ?? 0) + (day.outputTokens ?? 0)

type TrendModel = { name: string; cost: number; tokens: number }
export type TrendBar = {
  /// The day, or the first day of a week.
  date: string
  cost: number
  tokens: number
  /// Part of the period or the days that are chosen.
  isChosen: boolean
  models: TrendModel[]
}

export type TrendWindow = {
  bars: TrendBar[]
  unit: 'day' | 'week'
  /// Null when the bars do not end today.
  countToToday: number | null
  /// The same stretch of time before the bars. Null for weeks, and when the recorded days do
  /// not reach back that far.
  before: { cost: number; tokens: number } | null
  lastDay: string
  /// The bars since the first recorded day, which an average is over.
  recordedCount: number
}

const SHORTEST = 19
const LONGEST_IN_DAYS = 45

/// Ages counting down to `last`, so that bars run from old to new.
const ages = (count: number, last = 0) => Array.from({ length: count }, (_, index) => last + count - 1 - index)

/// The days the trend chart draws: at least 19 of them, so one day is never alone, and weeks
/// once days would be too thin to point at.
export function trendWindow(days: DailyEntry[], period: Period, chosenDays: string[], now = new Date()): TrendWindow {
  const today = startOfDay(now)
  const known = byDate(days)
  const chosen = new Set(chosenDays)
  const key = (age: number) => formatDateKey(addDays(today, -age))
  // Rounded, because a day of the clock change is an hour longer or shorter.
  const ageOf = (date: string) => Math.round((today.getTime() - parseDateKey(date).getTime()) / MS_PER_DAY)

  const bar = (keys: string[], isChosen: boolean): TrendBar => {
    const entries = keys.flatMap(date => known.get(date) ?? [])
    const models = new Map<string, TrendModel>()
    for (const model of entries.flatMap(entry => entry.topModels ?? [])) {
      const sum = models.get(model.name) ?? { name: model.name, cost: 0, tokens: 0 }
      sum.cost += model.cost
      sum.tokens += model.inputTokens + model.outputTokens
      models.set(model.name, sum)
    }
    return {
      date: keys[0],
      cost: costOf(entries),
      tokens: entries.reduce((sum, entry) => sum + tokensOf(entry), 0),
      isChosen,
      models: [...models.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.name.localeCompare(b.name)),
    }
  }
  const dayBar = (age: number, isChosen = chosen.has(key(age))) => bar([key(age)], isChosen)
  const weekBar = (week: number, last = 0) => {
    const keys = ages(7, last + week * 7).map(key)
    return bar(keys, chosen.size === 0 || keys.some(date => chosen.has(date)))
  }

  const firstRecorded = days.length > 0 ? ageOf(days.reduce((min, day) => (day.date < min ? day.date : min), days[0].date)) : null
  const recorded = (count: number, daysEach: number, newest = 0) =>
    Math.min(count, Math.max(1, Math.floor(((firstRecorded ?? newest) - newest) / daysEach) + 1))

  if (chosen.size === 0 && (period === 'all' || period === 'lifetime')) {
    const reach = period === 'all' ? 26 * 7 : (firstRecorded ?? 0) + 1
    const weeks = Math.min(Math.max(Math.ceil(reach / 7), 2), 52)
    return {
      bars: ages(weeks).map(week => weekBar(week)), unit: 'week', countToToday: weeks,
      before: null, lastDay: key(0), recordedCount: recorded(weeks, 7),
    }
  }

  const chosenAges = chosenDays.map(ageOf)
  const oldest = Math.max(0, ...chosenAges)
  if (oldest >= LONGEST_IN_DAYS) {
    // Days from long ago: the stretch around them, not everything since.
    const first = oldest + 9
    const last = Math.max(0, Math.min(Math.min(...chosenAges) - 3, first - SHORTEST + 1))
    const count = first - last + 1
    const isWeeks = count > 2 * LONGEST_IN_DAYS
    const bars = isWeeks ? ages(Math.ceil(count / 7)).map(week => weekBar(week, last)) : ages(count, last).map(age => dayBar(age))
    return {
      bars, unit: isWeeks ? 'week' : 'day', countToToday: null, before: null, lastDay: key(last),
      recordedCount: recorded(bars.length, isWeeks ? 7 : 1, last),
    }
  }

  // The CLI counts a period as today and the days before it.
  const periodDays = { today: 1, week: 8, '30days': 31, month: today.getDate(), all: LONGEST_IN_DAYS, lifetime: LONGEST_IN_DAYS }
  const chosenCount = chosen.size > 0 ? 0 : periodDays[period]
  const count = Math.max(SHORTEST, chosenCount, oldest + 1)
  const earlier = firstRecorded !== null && firstRecorded >= 2 * count - 1
    ? ages(count, count).flatMap(age => known.get(key(age)) ?? [])
    : null
  return {
    bars: ages(count).map(age => dayBar(age, chosen.size > 0 ? undefined : age < chosenCount)),
    unit: 'day',
    countToToday: chosen.size === 0 && period === '30days' ? 30 : count,
    before: earlier && { cost: costOf(earlier), tokens: earlier.reduce((sum, day) => sum + tokensOf(day), 0) },
    lastDay: key(0),
    recordedCount: recorded(count, 1),
  }
}

/// One day of the history, empty when nothing was recorded on it.
export function dayBefore(days: DailyEntry[], now = new Date()): { date: string; cost: number; tokens: number } {
  const date = formatDateKey(addDays(startOfDay(now), -1))
  const entry = byDate(days).get(date)
  return { date, cost: entry?.cost ?? 0, tokens: entry ? tokensOf(entry) : 0 }
}

export type Forecast = {
  monthToDate: number
  dailyAverage: number
  projection: number
  weekTotal: number
  previousMonthTotal: number | null
  /// False when the first recorded day is later than that month's first.
  isPreviousMonthWhole: boolean
  /// Running total after each day of the month so far.
  running: number[]
  daysInMonth: number
  lastDay: string
}

export function forecast(days: DailyEntry[], now = new Date()): Forecast {
  const first = firstOfMonth(now)
  const length = daysInMonth(now)
  const known = byDate(days)
  let sum = 0
  const running = Array.from({ length: now.getDate() }, (_, offset) => {
    sum += known.get(formatDateKey(addDays(first, offset)))?.cost ?? 0
    return sum
  })
  const dailyAverage = sum / now.getDate()
  const previous = previousMonthRange(now)
  const previousDays = between(days, previous.first, previous.last)
  return {
    monthToDate: sum,
    dailyAverage,
    projection: dailyAverage * length,
    weekTotal: costOf(between(days, formatDateKey(addDays(startOfDay(now), -7)), formatDateKey(now))),
    previousMonthTotal: previousDays.length > 0 ? costOf(previousDays) : null,
    isPreviousMonthWhole: days.some(day => day.date <= previous.first),
    running,
    daysInMonth: length,
    lastDay: formatDateKey(addDays(first, length - 1)),
  }
}

/// The last seven days against the seven before, in percent. Null without a whole week to
/// compare with.
export function weekChange(days: DailyEntry[], now = new Date()): number | null {
  const age = (count: number) => formatDateKey(addDays(startOfDay(now), -count))
  const prior = costOf(between(days, age(13), age(7)))
  if (prior <= 0 || !days.some(day => day.date <= age(13))) return null
  return (costOf(between(days, age(6), age(0))) / prior - 1) * 100
}

export type MapDay = {
  date: string
  cost: number
  calls: number
  tokens: number
  /// 0 for no cost, 1 to 4 by the share of the dearest day.
  level: number
  isFuture: boolean
}

/// Whole weeks from Monday on, the last one with today in it.
export function calendarWeeks(days: DailyEntry[], weekCount: number, now = new Date()): MapDay[][] {
  const today = startOfDay(now)
  const known = byDate(days)
  const start = addDays(today, -((today.getDay() + 6) % 7) - 7 * (weekCount - 1))
  const highest = Math.max(0, ...between(days, formatDateKey(start), formatDateKey(today)).map(day => day.cost))
  return Array.from({ length: weekCount }, (_, week) => Array.from({ length: 7 }, (_, weekday) => {
    const date = addDays(start, week * 7 + weekday)
    const isFuture = date > today
    const entry = isFuture ? undefined : known.get(formatDateKey(date))
    const cost = entry?.cost ?? 0
    return {
      date: formatDateKey(date),
      cost,
      calls: entry?.calls ?? 0,
      tokens: entry ? tokensOf(entry) : 0,
      level: cost > 0 ? Math.min(4, Math.floor(cost / highest * 4) + 1) : 0,
      isFuture,
    }
  }))
}

const dearest = <Day extends { cost: number }>(days: Day[]): Day | null =>
  days.reduce<Day | null>((best, day) => (day.cost > (best?.cost ?? 0) ? day : best), null)

export function calendarStats(weeks: MapDay[][]) {
  const days = weeks.flat().filter(day => !day.isFuture)
  const active = days.filter(day => day.cost > 0)
  return {
    dayCount: days.length,
    activeDays: active.length,
    average: active.length > 0 ? active.reduce((sum, day) => sum + day.cost, 0) / active.length : 0,
    peak: dearest(active),
  }
}

export function allStats({ current, history }: MenubarPayload, now = new Date()) {
  const month = formatDateKey(firstOfMonth(now))
  return {
    favoriteModel: current.topModels[0]?.name ?? null,
    activeDaysThisMonth: history.daily.filter(day => day.date >= month && day.cost > 0).length,
    daysSoFarThisMonth: now.getDate(),
    peakDay: dearest(history.daily),
    trackedSpend: history.daily.length > 0 ? costOf(history.daily) : null,
  }
}
