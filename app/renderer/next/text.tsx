import { createContext, useContext } from 'react'

import { localeTag, t } from '../i18n'
import { formatMoney } from '../lib/format'
import { localDateKey } from '../lib/period'
import type { DateRange, MenubarPayload, Period } from '../lib/types'
import { dayOf, rangeText, shiftDays } from './frame/dates'

/** Whole percent. A part of something is never rounded to nothing or to all of it. */
export function percentText(share: number): string {
  if (share > 1e-9 && share < 0.01) return t('next.over.underOne')
  const whole = Math.round(share * 100)
  const shown = share < 1 ? Math.min(99, whole) : whole
  return (shown / 100).toLocaleString(localeTag(), { style: 'percent' })
}

/** The first of a list in order, unless the second one reads the same: there is no winner among equals. */
export const ahead = <T,>(list: readonly T[], shown: (one: T) => string): T | undefined => list.length > 1 && shown(list[0]!) === shown(list[1]!) ? undefined : list[0]

/** With "~" where it holds estimates. */
export const costText = (amount: number, guess: boolean, rounded = false) => {
  const text = formatMoney(amount, rounded)
  return guess && /[1-9]/.test(text) ? `~${text}` : text
}

/** Whether the cost a page is about holds estimates. */
export const Guess = createContext(false)

/** Where nobody knows how much of a part is estimated, it is marked as the whole is. */
export function useCostText() {
  const whole = useContext(Guess)
  return (amount: number, guess = whole, rounded = false) => costText(amount, guess, rounded)
}

/** A session without a title. A helper stands alone only where the session that started it is not there. */
export const unnamedText = (id: string, tool: string, project?: string | null) => !project ? tool : id.startsWith('agent-') ? t('next.sess.unnamed.helper', { project }) : t('next.sess.unnamed', { tool, project })

/** "40 helpers". */
export const helpersText = (count: number) => t(`next.sess.helpers.${count === 1 ? 'one' : 'other'}`, { count: count.toLocaleString(localeTag()) })

/** "+$12.00" or "−$12.00". */
export function changeText(amount: number, guess = false): string {
  return `${amount < 0 ? '−' : '+'}${costText(amount, guess)}`
}

const inWords = (key: string, options: Intl.DateTimeFormatOptions) => dayOf(key).toLocaleDateString(localeTag(), options)
const yearOf = (key: string): Intl.DateTimeFormatOptions => key.startsWith(String(new Date().getFullYear())) ? {} : { year: 'numeric' }

export const longDay = (key: string) => inWords(key, { weekday: 'long', day: 'numeric', month: 'long', ...yearOf(key) })
export const plainDay = (key: string) => inWords(key, { day: 'numeric', month: 'long', ...yearOf(key) })
export const shortDay = (key: string) => inWords(key, { day: 'numeric', month: 'short', ...yearOf(key) })
export const weekdayName = (key: string, weekday: 'long' | 'short' = 'long') => inWords(key, { weekday })
export const monthName = (key: string, month: 'long' | 'short' = 'long') => inWords(`${key.slice(0, 7)}-01`, { month })

/** "in the last 7 days", to end a sentence with. */
export function whenText(period: Period, range: DateRange | null, firstDay: string | null): string {
  if (range) return range.from === range.to ? t('next.over.when.day', { day: longDay(range.from) }) : t('next.over.when.range', { days: rangeText(range) })
  if (period === 'month') return t('next.over.when.month', { month: monthName(localDateKey(new Date())) })
  if (period === 'lifetime' && firstDay) return t('next.over.when.since', { day: plainDay(firstDay) })
  return t(`next.over.when.${period}`)
}

/** Why a page has nothing to show. The days are only the reason where no filter is on. */
export function nothingText(data: MenubarPayload | null, range: DateRange | null, filtered: boolean): string {
  const known = data?.overview?.firstDay
  if (data?.hydration?.complete === false) return t('next.over.loading')
  if (known === null) return t('next.over.nothing.ever')
  if (known && range && range.to < known) return t('next.over.nothing.before', { day: plainDay(known) })
  return t(filtered ? 'next.over.nothing.filtered' : 'next.over.nothing.period')
}

/** Where months begin over a stretch of days, at most `most` of them. Past a year, January is named by its year. */
export function monthMarks(from: string, days: number, most: number): Array<{ at: number; text: string }> {
  const every = [1, 2, 3, 6, 12, 24, 60].find(months => days / 30.4 / months <= most) ?? 120
  const marks: Array<{ at: number; text: string }> = []
  for (let i = 0; i < days; i++) {
    const day = shiftDays(from, i)
    if (!day.endsWith('-01') || (Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1) % every) continue
    marks.push({ at: i / days, text: days > 370 && day.slice(5, 7) === '01' ? day.slice(0, 4) : monthName(day, 'short') })
  }
  return marks
}

/** "Wed 16". English would put the number first. */
export function dayTick(key: string): string {
  return localeTag() === 'en-US' ? `${weekdayName(key, 'short')} ${dayOf(key).getDate()}` : inWords(key, { weekday: 'short', day: 'numeric' })
}

/** What a day is called under a chart. A few of them have room for the weekday. */
export const dayName = (key: string, few = false) => key === localDateKey(new Date()) ? t('next.period.today') : few ? dayTick(key) : shortDay(key)

/** "as of 15:00", with the day when it is not today. */
export function asOfText(at: number | string | null | undefined): string {
  const when = new Date(at ?? NaN)
  if (Number.isNaN(when.getTime())) return ''
  const time = clockText(when)
  return when.toDateString() === new Date().toDateString() ? t('common.asOf', { time }) : t('common.asOfDate', { date: when.toLocaleDateString(localeTag(), { day: 'numeric', month: 'short' }), time })
}

export const clockText = (when: Date) => when.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
export const hourText = (hour: number) => clockText(new Date(2000, 0, 1, hour))

/** What a column of a chart over time stands for: an hour, a day or a week. */
export const columnName = (at: string | number, bucket: string) => typeof at === 'number' ? t('next.over.chart.hours', { from: hourText(at), to: hourText(at + 1) }) : bucket === 'week' ? t('next.over.chart.weekOf', { day: plainDay(at) }) : longDay(at)
export const columnTick = (at: string | number, few: boolean) => typeof at === 'number' ? hourText(at) : dayName(at, few)

/** "15:00", or with the day when it was not today: "19 Dec, 15:00". */
export function pastText(at: number, now: number): string {
  const when = new Date(at)
  return when.toDateString() === new Date(now).toDateString() ? clockText(when) : when.toLocaleString(localeTag(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

/** "15:00", or with a day when it is not today: "Thu 15:00", "19 Dec". */
export function momentText(at: number, now: number): string {
  const when = new Date(at)
  const time = clockText(when)
  if (when.toDateString() === new Date(now).toDateString()) return time
  if (at - now > 6 * 86_400_000) return when.toLocaleDateString(localeTag(), { day: 'numeric', month: 'short' })
  return `${when.toLocaleDateString(localeTag(), { weekday: 'short' })} ${time}`
}
