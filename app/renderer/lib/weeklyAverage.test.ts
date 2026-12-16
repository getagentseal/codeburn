import { expect, it } from 'vitest'
import { aboveWeeklyAverage } from './weeklyAverage'

const now = new Date(2026, 2, 10, 12)
const day = (date: string, inputTokens: number, outputTokens = 0) => ({ date, inputTokens, outputTokens })
it('uses seven prior local dates across DST and counts inactive days as zero', () => {
  const prior = [day('2026-03-02', 800), day('2026-03-03', 60), day('2026-03-09', 0, 10)]
  expect(aboveWeeklyAverage([...prior, day('2026-03-10', 10)], now)).toBeNull()
  expect(aboveWeeklyAverage([...prior, day('2026-03-10', 10, 1)], now)).toEqual({ used: 11, average: 10 })
  expect(aboveWeeklyAverage(prior, now)).toBeNull()
  expect(aboveWeeklyAverage([day('2026-03-10', 100)], now)).toBeNull()
})
