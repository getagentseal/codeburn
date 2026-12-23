import { useEffect, useState } from 'react'

import { onPolledMemoClear } from '../hooks/usePolled'
import { useYieldOnRequest, type YieldOnRequest } from '../hooks/useYieldOnRequest'
import { codeburn } from '../lib/ipc'
import { localDateKey } from '../lib/period'
import { reportMemoKey } from '../lib/reportMemoKey'
import type { DateRange, Period, SavedYield } from '../lib/types'

/** What the git check says about these days. `old`: from an earlier run or an earlier day, so it is not the answer of now. */
export type Check = YieldOnRequest & { old: boolean }

let kept = new Map<string, SavedYield | null>()
// They belong to the settings and the project of before. One still on its way ends up in the map nobody reads any more.
onPolledMemoClear(() => { kept = new Map() })

/** The answer of this run of the app, or what an earlier one kept of the same view. Asks git nothing by itself. */
export function useCheck(period: Period, provider: string, range: DateRange | null = null): Check {
  const check = useYieldOnRequest(period, provider, range)
  const [, arrived] = useState(0)
  const keyAt = (day: Date) => reportMemoKey('yield', period, provider, range, '', day)
  const view = keyAt(new Date())
  useEffect(() => {
    if (check.report || kept.has(view)) return
    let gone = false
    const own = kept
    void Promise.resolve(codeburn.getSavedYield?.(period, provider, range ?? undefined)).catch(() => null).then(saved => {
      own.set(view, saved ?? null)
      if (!gone) arrived(count => count + 1)
    })
    return () => { gone = true }
  }, [!check.report, view, kept])

  if (check.report) {
    // A check that ran over midnight is about the days up to the one before.
    const day = localDateKey(new Date(check.at!)), ended = localDateKey(new Date(check.report.period.end))
    return { ...check, old: day !== localDateKey(new Date()) || (ended < day && ended !== range?.to) }
  }
  const saved = kept.get(view)
  return saved && keyAt(new Date(saved.at)) === view ? { ...check, report: saved.report, at: Date.parse(saved.at), old: true } : { ...check, old: false }
}
