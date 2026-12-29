import { afterEach, describe, expect, it, vi } from 'vitest'

import { beginOf, isRead, markStuck, type HistoryState } from './history'

const NOW = new Date(2026, 11, 22, 18), day = (year: number, month: number, date: number) => new Date(year, month - 1, date).getTime()

describe('from when on a question needs the sessions', () => {
  it('asks for older days only where it names them', () => {
    for (const period of ['today', 'week', '30days', 'month']) expect(beginOf(['status', '--period', period], NOW)).toBeNull()
    expect(beginOf(['models'], NOW)).toBeNull()
    expect(beginOf(['status', '--period', 'all'], NOW)).toBe(day(2026, 6, 1))
    expect(beginOf(['report', '--period', 'lifetime'], NOW)).toBe(day(1970, 1, 1))
    expect(beginOf(['spend', '--from', '2026-03-04', '--to', '2026-03-05'], NOW)).toBe(day(2026, 3, 4))
  })

  it('goes by the earlier one of two periods', () => {
    expect(beginOf(['compare', '--from-a', '2026-11-01', '--to-a', '2026-11-30', '--from-b', '2026-10-01', '--to-b', '2026-10-31'], NOW)).toBe(day(2026, 10, 1))
  })

  it('knows whether those days are read', () => {
    const history = { from: day(2026, 11, 22), version: 1, reading: null, isFirstTime: true }
    expect(isRead(['status', '--period', 'month'], { ...history, from: null })).toBe(true)
    expect(isRead(['spend', '--from', '2026-11-22', '--to', '2026-11-22'], history)).toBe(true)
    expect(isRead(['spend', '--from', '2026-11-21', '--to', '2026-11-22'], history)).toBe(false)
    expect(isRead(['status', '--period', 'lifetime'], { ...history, from: day(1970, 1, 1) })).toBe(true)
    // Nobody waits for a reading that failed.
    expect(isRead(['status', '--period', 'lifetime'], { ...history, hasFailed: true })).toBe(true)
  })
})

describe('a first reading that says nothing new', () => {
  afterEach(() => { vi.useRealTimers() })

  const reading = { from: 0, done: 5, total: 9, tool: 'cursor' }
  const first: HistoryState = { from: null, version: 0, reading, isFirstTime: true }
  /** Looks every half a second, like the window. */
  function looks() {
    vi.useFakeTimers()
    const onStuck = vi.fn(), marked = markStuck(onStuck)
    const look = (history: HistoryState | null, seconds: number) => {
      let last = marked(history)
      for (let i = 0; i < seconds * 2; i++) { vi.advanceTimersByTime(500); last = marked(history) }
      return last
    }
    return { onStuck, marked, look }
  }

  it('is marked after two minutes, until it moves on', () => {
    const { onStuck, look } = looks()
    expect(look(first, 119)).toEqual(first)
    expect(onStuck).not.toHaveBeenCalled()
    expect(look(first, 2)).toEqual({ ...first, isStuck: true })
    expect(onStuck).toHaveBeenLastCalledWith('cursor', 'parse')
    expect(look({ ...first, reading: { ...reading, done: 6 } }, 60)).not.toHaveProperty('isStuck')
  })

  it('tells how far it is when it is on no tool', () => {
    const { onStuck, look } = looks()
    look({ ...first, reading: { from: 0, done: 0, total: 0 } }, 121)
    expect(onStuck).toHaveBeenLastCalledWith('all', 'locate')
    look({ ...first, reading: { from: 0, done: 9, total: 9 } }, 121)
    expect(onStuck).toHaveBeenLastCalledWith('all', 'add')
  })

  it('does not count while the computer sleeps, nor once everything was read before', () => {
    const { onStuck, marked, look } = looks()
    look(first, 60)
    vi.advanceTimersByTime(8 * 3_600_000)
    expect(marked(first)).toEqual(first)
    look({ ...first, isFirstTime: false }, 300)
    look(null, 300)
    expect(onStuck).not.toHaveBeenCalled()
  })
})
