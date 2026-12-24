import { expect, it } from 'vitest'
import { fullPassPause, linePacing } from '../src/db/refresh-pacing.js'

const MINUTE = 60_000

it('reads the first lines after a quiet minute at once and then collects those of ten seconds', () => {
  const pace = linePacing(MINUTE)
  expect([0, 5, 10, 20, 30].map(s => pace(200, true, s * 1000))).toEqual([1_800, 1_800, 9_800, 9_800, 9_800])
  // Nothing was there to take in, and that is no quiet minute.
  expect(pace(100, false, 40_000)).toBe(900)
  expect(pace(200, true, 80_000)).toBe(9_800)
  expect(pace(200, true, 141_000)).toBe(1_800)
  // A test that looks for changes more often does not wait longer than that.
  expect(linePacing(500)(200, true)).toBe(500)
})

it('keeps the worker busy a tenth of the time at most, also when single logs are read between two full passes', () => {
  const share = (elapsed: number, pause: number) => elapsed / (elapsed + pause)
  const pace = linePacing(MINUTE)
  for (const elapsed of [50, 999, 1_200, 5_000]) for (const changed of [true, false]) expect(share(elapsed, pace(elapsed, changed))).toBeLessThanOrEqual(0.1)
  for (const elapsed of [500, 5_000, 20_000, 45_000]) expect(share(elapsed, fullPassPause(elapsed, MINUTE)) + share(200, pace(200, true))).toBeLessThanOrEqual(0.1)
  // On a machine that is very slow a number is still not older than about ten minutes.
  expect(fullPassPause(300_000, MINUTE)).toBe(10 * MINUTE)
})
