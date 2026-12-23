import { localeTag, t } from '../../i18n'
import { localDateKey, PERIOD_LABELS, periodWindowStart } from '../../lib/period'
import type { DateRange, Period } from '../../lib/types'

export function dayOf(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day)
}

export function shiftDays(key: string, days: number): string {
  const date = dayOf(key)
  return localDateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days))
}

export function shiftMonths(month: string, months: number): string {
  return localDateKey(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + months, 1)).slice(0, 7)
}

export function lastDayOf(month: string): string {
  return localDateKey(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0))
}

/** "9 to 17 Dec" in the words of the language, with the year where it is not this one. */
export function rangeText({ from, to }: DateRange, now = new Date()): string {
  const year = String(now.getFullYear())
  const plain = from.startsWith(year) && to.startsWith(year)
  const day = (key: string) => dayOf(key).toLocaleDateString(localeTag(), { day: 'numeric', month: 'short', ...(plain ? {} : { year: 'numeric' }) })
  if (from === to) return dayOf(from).toLocaleDateString(localeTag(), { weekday: 'long', day: 'numeric', month: 'long', ...(plain ? {} : { year: 'numeric' }) })
  return t('next.dates.range', { from: day(from), to: day(to) })
}

/** The exact days the numbers on a page cover. */
export function viewText(period: Period, range: DateRange | null, now = new Date()): string {
  if (range) return rangeText(range, now)
  if (period === 'lifetime') return PERIOD_LABELS.lifetime
  return rangeText({ from: periodWindowStart(period, now), to: localDateKey(now) }, now)
}
