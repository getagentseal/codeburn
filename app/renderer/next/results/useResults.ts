import { useEffect, useSyncExternalStore } from 'react'

import { onPolledMemoClear, usePolled } from '../../hooks/usePolled'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import type { CliError, LinesReport, ResultsJson } from '../../lib/types'

const SLOW_MS = 5 * 60_000

export const resultsMemoKey = (now = new Date()) => `results|${localDateKey(now).slice(0, 7)}`

export function useResults(refreshToken: number, ready: boolean) {
  const memoKey = resultsMemoKey()
  return usePolled<ResultsJson>(() => codeburn.getResults(), [refreshToken, memoKey], { enabled: ready, memoKey, cadence: { slowMs: SLOW_MS } })
}

// --- the lines, which git is asked for only on a click ---

export type Checked = { report: LinesReport; at: number }
type State = {
  /** Undefined until the last answer was looked up. */
  checked: Checked | null | undefined
  /** `share` is null while the commits are looked for. */
  running: { share: number | null } | null
  error: CliError | null
}

// Outside of React: a check goes on while another page is open.
let state: State = { checked: undefined, running: null, error: null }
const listeners = new Set<() => void>()
const set = (next: Partial<State>) => {
  state = { ...state, ...next }
  for (const listener of [...listeners]) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function stop(): void {
  if (!state.running) return
  set({ running: null })
  void codeburn.stopLines().catch(() => {})
}

function check(): void {
  let running = { share: null as number | null }
  const mine = () => state.running === running
  set({ running, error: null })
  const quiet = codeburn.onProgress(event => {
    if (!mine() || event.kind !== 'tick' || event.provider !== 'lines' || !event.total) return
    running = { share: event.done / event.total }
    set({ running })
  })
  void codeburn.getLines()
    .then(report => { if (mine()) set({ checked: { report, at: Date.now() } }) }, error => { if (mine()) set({ error: normalizeCliError(error) }) })
    .finally(() => { quiet(); if (mine()) set({ running: null }) })
}

// Another project filter makes the answer one about other projects.
onPolledMemoClear(() => {
  stop()
  set({ checked: undefined, error: null })
})

export type Lines = State & { check: () => void; stop: () => void }

export function useLines(refreshToken: number): Lines {
  const now = useSyncExternalStore(subscribe, () => state)
  const unknown = now.checked === undefined
  useEffect(() => {
    if (!unknown) return
    let gone = false
    void codeburn.getSavedLines().catch(() => null).then(saved => {
      if (!gone && state.checked === undefined) set({ checked: saved && { report: saved.report, at: Date.parse(saved.at) } })
    })
    return () => { gone = true }
  }, [unknown, refreshToken])
  return { ...now, check, stop }
}
