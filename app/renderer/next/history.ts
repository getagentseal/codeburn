import { createContext, useContext, useEffect, useState } from 'react'

import { localeTag } from '../i18n'
import { codeburn } from '../lib/ipc'
import { periodWindowStart } from '../lib/period'
import type { DateRange, HistoryState, Period } from '../lib/types'

/** Every news draws the page again, so once there is something to look at it comes less often. */
const LOOK_MS = 500, LATER_LOOK_MS = 2000, LONGEST_LOOK_MS = 5000

/** The first day of "All", as in src/cli-date.ts. */
const BEGINNING = new Date(1970, 0, 1).getTime()

const isDone = (history: HistoryState | null) => history !== null && history.from !== null && history.from <= BEGINNING && !history.isFirstTime
const isSame = (a: HistoryState | null, b: HistoryState | null) => JSON.stringify(a) === JSON.stringify(b)

/** For everything on a page that depends on how far back the tool has read. */
export const ReadContext = createContext<HistoryState | null>(null)
export const useRead = (): HistoryState | null => useContext(ReadContext)

async function readHistory(): Promise<HistoryState | null> {
  try { return await codeburn.getHistory!() ?? null } catch { return null }
}

/** How far back the tool has read, followed until it has everything. Null where it does not say. */
export function useReading(): HistoryState | null {
  const [history, setHistory] = useState<HistoryState | null>(null)
  useEffect(() => {
    if (typeof codeburn?.getHistory !== 'function') return
    let timer: ReturnType<typeof setTimeout>, over = false, wait = LOOK_MS
    const look = async () => {
      const now = await readHistory()
      if (over) return
      setHistory(before => isSame(before, now) ? before : now)
      // A tool that is too old to say anything is asked less and less.
      wait = now ? now.from === null ? LOOK_MS : LATER_LOOK_MS : Math.min(wait * 2, LONGEST_LOOK_MS)
      if (!isDone(now)) timer = setTimeout(look, wait)
    }
    void look()
    return () => { over = true; clearTimeout(timer) }
  }, [])
  return history
}

/** Whether the days since then can be shown. Only the first reading takes long enough to keep a time closed. */
export function isDayOpen(history: HistoryState | null, day: string): boolean {
  if (!history?.isFirstTime || history.hasFailed) return true
  // The newest part is the last 30 days and the whole of this month.
  const first = periodWindowStart('30days') < periodWindowStart('month') ? periodWindowStart('30days') : periodWindowStart('month')
  return history.from === null ? day >= first : new Date(`${day}T00:00:00`).getTime() >= history.from
}

export const isPeriodOpen = (history: HistoryState | null, period: Period, range: DateRange | null): boolean => isDayOpen(history, range?.from ?? periodWindowStart(period))

/** How much of what is being read now is done. Null while nothing is, or nobody knows how much there is. */
export function readingOf(history: HistoryState | null): { share: number; done: string; total: string } | null {
  const { done, total } = history?.reading ?? { done: 0, total: 0 }
  if (total === 0) return null
  const [unit, size] = total >= 1e9 ? ['gigabyte', 1e9] as const : ['megabyte', 1e6] as const
  const text = (bytes: number) => (bytes / size).toLocaleString(localeTag(), { style: 'unit', unit, maximumFractionDigits: size === 1e9 ? 1 : 0 })
  // Never full before the numbers are there: adding them up comes after the last file.
  return { share: Math.min(done / total, .99), done: text(done), total: text(total) }
}
