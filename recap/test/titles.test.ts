import { expect, it } from 'vitest'
import { PEOPLE } from '../fixtures/people.js'
import { titles } from '../src/film/titles.js'
import { en } from '../src/languages/en.js'
import type { RecapFacts } from '../src/types.js'

const even = Array<number>(24).fill(10)
const busy = (from: number, to: number) => even.map((n, hour) => (hour >= from && hour < to ? 200 : n))
const claude = (n: number, days: number): RecapFacts['tools'] => ({ n, top: [['claude', 'Claude Code', days]], main: {} })
const plain: RecapFacts = { ...PEOPLE.beginner.facts, span: 30, days: 20, streak: 4, helpers: 2, merged: 3, weekend: 0.28, tools: claude(4, 9) }

it.each<[expected: string, more: Partial<RecapFacts>, hours?: number[]]>([
  ['Builder', {}],
  ['Conductor', { helpers: 9 }],
  ['Closer', { merged: 60 }],
  ['Marathoner', { streak: 20 }],
  ['Collector', { tools: claude(9, 9) }],
  ['Delegator', { oneWord: 900 }],
  ['Night Owl', {}, busy(0, 5)],
  ['Early Bird', {}, busy(5, 9)],
  ['Weekender', { weekend: 0.7 }],
  ['Loyalist', { tools: claude(1, 20) }],
  ['Night Owl, Loyalist', { tools: claude(1, 20) }, busy(0, 5)],
  ['Fresh Start', { span: 3, days: 2, streak: 2, weekend: 1, tools: claude(1, 2) }, busy(0, 5)],
  ['Fresh Start', { span: 1, days: 0, streak: 0, tools: { n: 0, top: [], main: {} } }, Array<number>(24).fill(0)],
])('gives %s for %o', (expected, more, hours = even) => {
  const names = titles({ ...plain, ...more }, hours, en).map(({ name }) => name)
  expect(names.join(', ')).toBe(expected)
})

it('puts the title that stands out most first', () => {
  const names = titles({ ...plain, helpers: 5, merged: 90 }, even, en).map(({ name }) => name)
  expect(names).toEqual(['Closer', 'Conductor'])
})
