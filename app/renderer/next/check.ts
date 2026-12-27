import { useEffect, useState, useSyncExternalStore } from 'react'

import { onPolledMemoClear } from '../hooks/usePolled'
import { useYieldOnRequest, type YieldOnRequest } from '../hooks/useYieldOnRequest'
import { codeburn, normalizeCliError } from '../lib/ipc'
import { localDateKey } from '../lib/period'
import { reportMemoKey } from '../lib/reportMemoKey'
import type { DateRange, LinesReport, Period, SavedYield } from '../lib/types'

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

// --- the second question to git: which of the lines from the last 12 months main still has ---

type Counted = {
  report: LinesReport | null
  at: number | null
  /** By an earlier run of the app. */
  saved: boolean
  /** Until the last answer was looked up. Another one for each change of the settings. */
  looking: object | null
  /** `share` is null while the commits are looked for. */
  running: { share: number | null } | null
  error: Check['error']
}

const nothing = (): Counted => ({ report: null, at: null, saved: false, looking: {}, running: null, error: null })
let counted = nothing()
const listeners = new Set<() => void>()
const set = (next: Partial<Counted>) => {
  counted = { ...counted, ...next }
  for (const listener of [...listeners]) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function stopLines(): void {
  if (!counted.running) return
  set({ running: null })
  void codeburn.stopLines().catch(() => {})
}

function countLines(): void {
  let running: Counted['running'] = { share: null }
  const mine = () => counted.running === running
  set({ running, error: null })
  const quiet = codeburn.onProgress(event => {
    if (!mine() || event.kind !== 'tick' || event.provider !== 'lines' || !event.total) return
    running = { share: event.done / event.total }
    set({ running })
  })
  void codeburn.getLines()
    .then(report => { if (mine()) set({ report, at: Date.now(), saved: false, looking: null }) }, error => { if (mine()) set({ error: normalizeCliError(error) }) })
    .finally(() => { quiet(); if (mine()) set({ running: null }) })
}

onPolledMemoClear(() => {
  stopLines()
  set(nothing())
})

export type LinesCheck = Omit<Check, 'report' | 'running'> & Pick<Counted, 'report' | 'running'> & { looking: boolean }

/** Kept, dated and stopped like the check above. Its year is the same whatever days are chosen. */
export function useLinesCheck(): LinesCheck {
  const { saved, looking, ...now } = useSyncExternalStore(subscribe, () => counted)
  useEffect(() => {
    if (!looking) return
    void codeburn.getSavedLines().catch(() => null).then(kept => {
      if (counted.looking === looking) set({ looking: null, ...(kept && { report: kept.report, at: Date.parse(kept.at), saved: true }) })
    })
  }, [looking])
  return { ...now, looking: looking !== null, old: now.report !== null && (saved || localDateKey(new Date(now.at!)) !== localDateKey(new Date())), request: countLines, stop: stopLines }
}
