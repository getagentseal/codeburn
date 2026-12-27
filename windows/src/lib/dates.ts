/// All calendar math is in the machine's local time zone. The CLI buckets `history.daily`
/// by local date, so "today" here must be the same local day or the trend chart and the
/// hero disagree around midnight.

import { localeTag } from './i18n'

export const MS_PER_DAY = 86_400_000

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function todayKey(): string {
  return formatDateKey(new Date())
}

export function formatDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function parseDateKey(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(y, m - 1, d)
}

export function addDays(d: Date, n: number): Date {
  const r = new Date(d.getTime())
  r.setDate(r.getDate() + n)
  return r
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

const formats = new Map<string, Intl.DateTimeFormat>()

function formatted(date: Date, options: Intl.DateTimeFormatOptions): string {
  const key = localeTag() + JSON.stringify(options)
  const format = formats.get(key) ?? new Intl.DateTimeFormat(localeTag(), options)
  formats.set(key, format)
  return format.format(date)
}

/// "Thu, Dec 24".
export const prettyDate = (ymd: string): string =>
  formatted(parseDateKey(ymd), { weekday: 'short', month: 'short', day: 'numeric' })
/// "Dec 24".
export const monthDay = (ymd: string): string => formatted(parseDateKey(ymd), { month: 'short', day: 'numeric' })
/// "Dec".
export const monthName = (ymd: string): string => formatted(parseDateKey(ymd), { month: 'short' })
/// "December 2026".
export const monthAndYear = (date: Date): string => formatted(date, { month: 'long', year: 'numeric' })
/// Monday first.
export const weekdayNames = (): string[] =>
  [1, 2, 3, 4, 5, 6, 7].map(day => formatted(new Date(2024, 0, day), { weekday: 'short' }).slice(0, 2))

/// When something was read: the time, with the date unless it was today.
export function readingTime(date: Date): string {
  const isToday = formatDateKey(date) === todayKey()
  return formatted(date, { hour: 'numeric', minute: '2-digit', ...(isToday ? {} : { month: 'short', day: 'numeric' }) })
}

export function firstOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1)
}

export function daysInMonth(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
}

export function previousMonthRange(d: Date): { first: string; last: string } {
  const first = new Date(d.getFullYear(), d.getMonth() - 1, 1)
  const last = new Date(d.getFullYear(), d.getMonth(), 0)
  return { first: formatDateKey(first), last: formatDateKey(last) }
}

/// "15:40" when `target` falls today, "Tue 09:10" otherwise.
export function clockLabel(target: Date, now = new Date()): string {
  const time = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
  return startOfDay(target).getTime() === startOfDay(now).getTime() ? time : `${formatted(target, { weekday: 'short' })} ${time}`
}

/// "just now", "2 min ago", "1 h ago".
export function relativePast(target: Date, now = new Date()): string {
  const secs = Math.max(0, (now.getTime() - target.getTime()) / 1000)
  if (secs < 45) return 'just now'
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`
  if (secs < 86_400) return `${Math.round(secs / 3600)} h ago`
  return `${Math.round(secs / 86_400)} d ago`
}
