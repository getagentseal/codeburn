/// The span the popover shows, and the words for it.

import { monthAndYear, monthDay, prettyDate, todayKey } from './dates'
import { t } from './i18n'

export type Period = 'today' | 'week' | '30days' | 'month' | 'all' | 'lifetime'
export type Scope = 'local' | 'combined'

/// Catalog keys. Short, because six of them and the calendar button share one row.
export const PERIODS: Array<{ id: Period; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'week', label: '7D' },
  { id: '30days', label: '30D' },
  { id: 'month', label: 'Month' },
  { id: 'all', label: '6M' },
  { id: 'lifetime', label: 'Life' },
]

/// The chosen period or days. `days` are picked in the calendar, sorted, and win over the period.
export function selectionName(period: Period, days: string[]): string {
  if (days.length === 0) return t(PERIODS.find(choice => choice.id === period)?.label ?? 'Today')
  const last = days[days.length - 1]
  if (days.length === 1) return monthDay(last)
  return `${t('%lld days', days.length)} · ${t('%1$@ to %2$@', monthDay(days[0]), monthDay(last))}`
}

/// The CLI names the period too, but only in English.
export function selectionCaption(period: Period, days: string[]): string {
  if (days.length > 0) return selectionName(period, days)
  switch (period) {
    case 'today': return `${t('Today')} · ${prettyDate(todayKey())}`
    case 'week': return t('Last %lld days', 7)
    case '30days': return t('Last %lld days', 30)
    case 'month': return monthAndYear(new Date())
    case 'all': return t('6 Months')
    case 'lifetime': return t('Lifetime')
  }
}
