import { describe, expect, it } from 'vitest'

import { beginOf, isRead } from './history'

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
