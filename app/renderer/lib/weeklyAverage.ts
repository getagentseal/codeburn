import { localDateKey, periodWindowStart } from './period'
import type { DailyHistoryEntry } from './types'

type Day = Pick<DailyHistoryEntry, 'date' | 'inputTokens' | 'outputTokens'>

export function aboveWeeklyAverage(days: Day[], now: Date) {
  const today = localDateKey(now)
  const start = periodWindowStart('week', now)
  let used = 0
  let total = 0
  let hasHistory = false
  for (const day of days) {
    const tokens = day.inputTokens + day.outputTokens
    if (day.date === today) used += tokens
    if (day.date < today) {
      hasHistory = true
      if (day.date >= start) total += tokens
    }
  }
  // Sparse history omits inactive days. Avoid a spurious first-run warning.
  const average = total / 7
  return hasHistory && used > average ? { used, average } : null
}
