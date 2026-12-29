/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HistoryState } from '../lib/types'

const bridge = vi.hoisted(() => ({}) as { getHistory?: () => Promise<HistoryState | null> })
vi.mock('../lib/ipc', () => ({ codeburn: bridge }))

import { isDayOpen, isPeriodOpen, readingOf, useReading } from './history'

const at = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime()
const history = (over: Partial<HistoryState> = {}): HistoryState => ({ from: null, version: 0, reading: null, isFirstTime: true, ...over })

beforeEach(() => { vi.useFakeTimers({ now: new Date(2026, 11, 22, 18) }) })
afterEach(() => { cleanup(); vi.useRealTimers(); delete bridge.getHistory })

describe('the times that can be chosen', () => {
  it('are the last 30 days and this month while the first reading goes on', () => {
    for (const from of [null, at(2026, 11, 22)]) {
      const read = history({ from })
      expect((['today', 'week', '30days', 'month', 'all', 'lifetime'] as const).map(period => isPeriodOpen(read, period, null))).toEqual([true, true, true, true, false, false])
      expect([isDayOpen(read, '2026-11-22'), isDayOpen(read, '2026-11-21')]).toEqual([true, false])
    }
  })

  it('are all of them once those days are read, on a later start, after a failure, and where the tool says nothing', () => {
    expect(isPeriodOpen(history({ hasFailed: true }), 'lifetime', null)).toBe(true)
    expect(isPeriodOpen(history({ from: at(2026, 6, 1) }), 'all', null)).toBe(true)
    expect(isPeriodOpen(history({ from: at(2026, 6, 1) }), 'lifetime', null)).toBe(false)
    expect(isPeriodOpen(history({ isFirstTime: false }), 'lifetime', null)).toBe(true)
    expect(isPeriodOpen(null, 'lifetime', null)).toBe(true)
    expect(isPeriodOpen(history(), 'today', { from: '2026-03-01', to: '2026-03-02' })).toBe(false)
  })
})

describe('how much is read', () => {
  const reading = (done: number, total: number) => readingOf(history({ reading: { from: 0, done, total } }))

  it('is told in the unit that fits, and is never full before the numbers are there', () => {
    expect(reading(1.24e9, 4e9)).toEqual({ share: .31, done: '1.2 GB', total: '4 GB' })
    expect(reading(12e6, 48e6)).toEqual({ share: .25, done: '12 MB', total: '48 MB' })
    expect(reading(4e9, 4e9)?.share).toBe(.99)
  })

  it('is not told while nothing is read', () => {
    expect(reading(0, 0)).toBeNull()
    expect(readingOf(history())).toBeNull()
    expect(readingOf(null)).toBeNull()
  })
})

describe('useReading', () => {
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  let seen: HistoryState | null
  function Probe() { seen = useReading(); return null }

  it('follows the reading until everything is read', async () => {
    const answers = [history(), history({ from: at(2026, 11, 22), version: 1 }), history({ from: at(1970, 1, 1), version: 2, isFirstTime: false })]
    bridge.getHistory = vi.fn(async () => answers.shift() ?? null)
    render(<Probe />)
    await pass(0)
    expect(seen).toMatchObject({ from: null })
    await pass(500)
    expect(seen).toMatchObject({ version: 1 })
    await pass(2_000)
    expect(seen).toMatchObject({ version: 2 })
    await pass(60_000)
    expect(bridge.getHistory).toHaveBeenCalledTimes(3)
  })

  it('asks a tool that says nothing less and less', async () => {
    bridge.getHistory = vi.fn(async () => null)
    render(<Probe />)
    await pass(60_000)
    expect(seen).toBeNull()
    expect(vi.mocked(bridge.getHistory).mock.calls.length).toBeLessThan(20)
  })
})
