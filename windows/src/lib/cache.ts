/// Per-selection payload cache. Entries are served instantly on tab switches and refreshed
/// in the background (stale-while-revalidate); `age` lets the caller decide whether a
/// background refresh is due. The key is the whole selection, as PayloadCacheKey is on the
/// mac: two selections that would send different arguments to the CLI are different entries.

import { todayKey } from './dates'
import type { Period, Scope } from './period'

export type Selection = {
  period: Period
  provider: string
  /// Picked days, sorted. Non-empty means the day picker governs and the period is ignored.
  days: string[]
  scope: Scope
  claudeConfigSourceId: string | null
}

export function selectionKey(s: Selection): string {
  return [s.scope, s.period, s.provider, s.days.join(','), s.claudeConfigSourceId ?? ''].join('|')
}

export function sameSelection(a: Selection, b: Selection): boolean {
  return selectionKey(a) === selectionKey(b)
}

interface CacheEntry<T> {
  data: T
  ts: number
  day: string
}

/// One read of a selection.
export type Flight = { readonly started: number; readonly day: string }

export class PayloadCache<T> {
  private store = new Map<string, CacheEntry<T>>()
  private flights = new Map<string, Flight>()

  /// Every period ends with today, so at midnight all entries are over.
  private entry(selection: Selection): CacheEntry<T> | undefined {
    const entry = this.store.get(selectionKey(selection))
    return entry?.day === todayKey() ? entry : undefined
  }

  get(selection: Selection): T | null {
    return this.entry(selection)?.data ?? null
  }

  /// Milliseconds since the entry was stored, or Infinity when absent.
  age(selection: Selection): number {
    const entry = this.entry(selection)
    return entry ? Date.now() - entry.ts : Number.POSITIVE_INFINITY
  }

  set(selection: Selection, data: T): void {
    this.store.set(selectionKey(selection), { data, ts: Date.now(), day: todayKey() })
  }

  isInFlight(selection: Selection): boolean {
    return this.flights.has(selectionKey(selection))
  }

  /// Milliseconds since the in-flight fetch started, or 0 when there is none. Stuck-load
  /// recovery uses this to tell an orphaned entry from a fetch that is simply slow.
  flightAge(selection: Selection): number {
    const flight = this.flights.get(selectionKey(selection))
    return flight ? Date.now() - flight.started : 0
  }

  begin(selection: Selection): Flight {
    const flight = { started: Date.now(), day: todayKey() }
    this.flights.set(selectionKey(selection), flight)
    return flight
  }

  /// False when a newer read took the place of this one.
  isLatest(selection: Selection, flight: Flight): boolean {
    return this.flights.get(selectionKey(selection)) === flight
  }

  clearInFlight(selection: Selection): void {
    this.flights.delete(selectionKey(selection))
  }
}
