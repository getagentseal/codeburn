import { expect, it } from 'vitest'

import { fileSize, localMinute } from '../src/format.js'

it('writes a moment in the time of the reader, and nothing for none', () => {
  expect(localMinute(new Date(2026, 0, 5, 0, 7).toISOString())).toBe('2026-01-05 00:07')
  expect(localMinute('')).toBe('')
})

it('never calls a small file empty', () => {
  expect([0, 7300, 1_363_149, 2_147_483_648].map(fileSize)).toEqual(['1 KB', '7 KB', '1.3 MB', '2.0 GB'])
})
