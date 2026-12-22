import { useSyncExternalStore } from 'react'

import { codeburn, normalizeCliError } from '../lib/ipc'
import { onPolledMemoClear } from './usePolled'
import { reportMemoKey } from '../lib/reportMemoKey'
import type { CliError, DateRange, Period, YieldJsonReport } from '../lib/types'

// Yield asks git about every session and can take minutes, so it runs only when
// the user asks for it, one scope at a time. Answers are held for this run of
// the app only: never refreshed, prefetched or restored from disk.
const answers = new Map<string, { report: YieldJsonReport; at: number }>()
const failures = new Map<string, CliError>()
let current: { key: string } | null = null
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

export function stopYield(): void {
  if (current === null) return
  current = null
  changed()
  void codeburn.stopYield?.().catch(() => {})
}

// A config change makes held answers wrong.
onPolledMemoClear(() => {
  answers.clear()
  failures.clear()
  stopYield()
})

function requestYield(key: string, period: Period, provider: string, range: DateRange | null): void {
  if (current?.key === key) return
  const run = { key }
  current = run
  failures.delete(key)
  changed()
  void (range ? codeburn.getYield(period, provider, range) : codeburn.getYield(period, provider))
    .then(
      report => { if (current === run) answers.set(key, { report, at: Date.now() }) },
      error => { if (current === run) failures.set(key, normalizeCliError(error)) },
    )
    .finally(() => {
      if (current !== run) return
      current = null
      changed()
    })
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
    running: current?.key === key,
    error: failures.get(key) ?? null,
    request: () => requestYield(key, period, provider, range),
    stop: stopYield,
  }
}
