import { expect, it } from 'vitest'
import { fillPage } from '../fill.mjs'
import { PEOPLE } from '../fixtures/people.js'
import { prepare } from '../src/film/prepare.js'
import { onCard, startOf, timetable } from '../src/film/timetable.js'
import { en } from '../src/languages/en.js'
import { score } from '../src/sound/score.js'
import { TUNES } from '../src/sound/tunes.js'

const people = Object.keys(PEOPLE)
const meet = (person: string) => prepare(PEOPLE[person], en)

it('leaves out every scene whose fact is missing', () => {
  const partsOf = (person: string) => timetable(meet(person), 120).parts
  expect(partsOf('year')).toEqual(['intro', 'days', 'growth', 'tools', 'main', 'helpers', 'word', 'merged', 'first', 'round', 'boss', 'model', 'end'])
  expect(partsOf('beginner')).toEqual(['intro', 'days', 'tools', 'main', 'first', 'model', 'end'])
  expect(partsOf('oneDay')).toEqual(['intro', 'days', 'end'])
})

it.each(people)('starts every scene of %s on a bar', person => {
  for (const { bpm } of Object.values(TUNES)) {
    const times = timetable(meet(person), bpm)
    for (const part of times.parts) {
      const bars = (startOf(times, part) * bpm) / 240
      expect(bars).toBeCloseTo(Math.round(bars), 6)
    }
  }
})

it.each(people)('fills the film of %s with music up to the last hit', person => {
  const facts = meet(person)
  for (const { bpm } of Object.values(TUNES)) {
    const times = timetable(facts, bpm)
    const bars = (second: number) => (second * bpm) / 240
    const cuts = score(times, bpm)
    const silences = cuts.slice(1).flatMap(({ at }, i) => (at > cuts[i].at + cuts[i].length ? [at] : []))
    // Silent only before the first fact and at "One word".
    expect(silences).toEqual([bars(times.days[0]), ...(times.word ? [bars(times.word[0]) + 0.25] : [])].map(bar => expect.closeTo(bar, 6)))
    expect(cuts.every(({ from, length }) => length > 0 && from >= 0 && from + length <= 14)).toBe(true)
    expect(cuts.at(-1)).toMatchObject({ at: expect.closeTo(bars(times.end[0]), 6), from: 12 })
    expect(bars(times.total)).toBeCloseTo(cuts.at(-1)!.at + 2, 6)
  }
})

it('calls a recap by its year only after more than 30 days', () => {
  expect(meet('beginner').title).toBe('My 30 days')
  expect(meet('year').title).toBe('My 2026')
})

it('puts the strongest facts on the card, and always the last one of the film', () => {
  const cardOf = (person: string) => onCard(timetable(meet(person), 120))
  expect(cardOf('year')).toEqual(['days', 'growth', 'tools', 'main', 'helpers', 'word', 'merged', 'model'])
  expect(cardOf('oneDay')).toEqual(['days'])
})

it('names the months in which the main tool changed', () => {
  const { switches, other, growth } = meet('year')
  expect(switches.map(({ month, toolName }) => [month, toolName])).toEqual([[4, 'Cursor'], [7, 'Claude Code']])
  expect(other?.toolName).toBe('Cursor')
  expect(growth).toMatchObject({ from: { month: 5 }, times: 4 })
})

it('says nothing about edits when nobody counted repairs', () => {
  expect(timetable(meet('crowd'), 120).parts).not.toContain('first')
})

it('compares with a month that is over long ago neither the tools nor the steps', () => {
  const { days, facts, ...rest } = PEOPLE.year
  const peak = days.map(([day, steps, model]): typeof days[number] => [day, day < '2026-09-01' ? steps : 0, model])
  peak[peak.length - 1][1] = 1
  expect(prepare({ ...rest, facts, days: peak }, en).growth).toBeNull()
  const cursor = { ...facts.tools, top: facts.tools.top.filter(([id]) => id !== 'claude') }
  expect(prepare({ ...PEOPLE.year, facts: { ...facts, tools: cursor } }, en).main).toBeNull()
})

it('does not speak of growth in a single month', () => {
  expect(meet('beginner').growth).toBeNull()
})

it('shows an only day as a busy one', () => {
  expect(meet('oneDay').rank).toEqual([1])
})

it('keeps a name in the data from ending the script of the page', () => {
  const page = fillPage('<script type="application/json">__DATA__</script>', PEOPLE.extreme)
  const data = page.slice('<script type="application/json">'.length, -'</script>'.length)
  expect(data).not.toContain('<')
  expect(JSON.parse(data)).toEqual(PEOPLE.extreme)
})
