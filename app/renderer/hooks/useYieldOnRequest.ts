import { useSyncExternalStore } from 'react'

import { codeburn, normalizeCliError } from '../lib/ipc'
import { onPolledMemoClear } from './usePolled'
import { reportMemoKey } from '../lib/reportMemoKey'
import type { CliError, DateRange, Period, YieldJsonReport } from '../lib/types'

// Yield asks git about every session and can take minutes, so it runs only when
// the user asks for it, one scope after the other: the command line tool would
// drop the first for the second. Answers are held for this run of the app only:
// never refreshed, prefetched or restored from disk.
const answers = new Map<string, { report: YieldJsonReport; at: number }>()
const failures = new Map<string, CliError>()
type Run = { key: string; ask: () => Promise<YieldJsonReport> }
/** The first one runs, the others wait for it. */
let runs: Run[] = []
let version = 0
const listeners = new Set<() => void>()

function changed(): void {
  version++
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Ends the check of one scope, or all of them. */
export function stopYield(key?: string): void {
  const running = runs[0], left = key === undefined ? [] : runs.filter(run => run.key !== key)
  if (left.length === runs.length) return
  runs = left
  changed()
  if (runs[0] === running) return
  void codeburn.stopYield?.().catch(() => {})
  start()
}

// A config change makes held answers wrong.
onPolledMemoClear(() => {
  answers.clear()
  failures.clear()
  stopYield()
})

function start(): void {
  const run = runs[0]
  if (!run) return
  void run.ask()
    .then(
      report => { if (runs[0] === run) answers.set(run.key, { report, at: Date.now() }) },
      error => { if (runs[0] === run) failures.set(run.key, normalizeCliError(error)) },
    )
    .finally(() => {
      if (runs[0] !== run) return
      runs = runs.slice(1)
      changed()
      start()
    })
}

function requestYield(key: string, period: Period, provider: string, range: DateRange | null): void {
  if (runs.some(run => run.key === key)) return
  runs = [...runs, { key, ask: () => range ? codeburn.getYield(period, provider, range) : codeburn.getYield(period, provider) }]
  failures.delete(key)
  changed()
  if (runs.length === 1) start()
}

export type YieldOnRequest = {
  report: YieldJsonReport | null
  at: number | null
  running: boolean
  error: CliError | null
  request: () => void
  stop: () => void
}

export function useYieldOnRequest(period: Period, provider: string, range: DateRange | null = null): YieldOnRequest {
  useSyncExternalStore(subscribe, () => version)
  const key = reportMemoKey('yield', period, provider, range)
  const answer = answers.get(key)
  return {
    report: answer?.report ?? null,
    at: answer?.at ?? null,
    running: runs.some(run => run.key === key),
    error: failures.get(key) ?? null,
    request: () => requestYield(key, period, provider, range),
    stop: () => stopYield(key),
  }
}
