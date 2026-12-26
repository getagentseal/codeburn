import { expect, it } from 'vitest'
import { fillPage } from '../fill.mjs'
import { PEOPLE } from '../fixtures/people.js'
import { prepare } from '../src/film/prepare.js'
import { startOf, timetable } from '../src/film/timetable.js'
import { sound } from '../src/sound/sound.js'
import { TUNES } from '../src/sound/tunes.js'
import type { TuneName } from '../src/types.js'

const people = Object.keys(PEOPLE)

it('leaves out every scene whose fact is missing', () => {
  const partsOf = (person: string) => timetable(prepare(PEOPLE[person]), 120).parts
  expect(partsOf('year')).toEqual(['intro', 'days', 'tools', 'helpers', 'word', 'merged', 'round', 'model', 'end'])
  expect(partsOf('beginner')).toEqual(['intro', 'days', 'tools', 'model', 'end'])
  expect(partsOf('oneDay')).toEqual(['intro', 'days', 'end'])
})

it.each(people)('starts every scene of %s on a bar', person => {
  for (const { bpm } of Object.values(TUNES)) {
    const times = timetable(prepare(PEOPLE[person]), bpm)
    for (const part of times.parts) {
      const bars = (startOf(times, part) * bpm) / 240
      expect(bars).toBeCloseTo(Math.round(bars), 6)
    }
  }
})

it.each(people)('makes clean music for %s', person => {
  const facts = prepare(PEOPLE[person])
  for (const tune of ['deep', 'arcade'] satisfies TuneName[]) {
    const channels = sound(facts, timetable(facts, TUNES[tune].bpm), tune)
    for (const channel of channels) {
      let peak = 0
      for (const sample of channel) peak = Math.max(peak, Number.isFinite(sample) ? Math.abs(sample) : Infinity)
      expect(peak).toBeGreaterThan(0.1)
      expect(peak).toBeLessThan(1)
    }
  }
})

it('calls a recap by its year only after more than 30 days', () => {
  expect(prepare(PEOPLE.beginner).title).toBe('My 30 days')
  expect(prepare(PEOPLE.year).title).toBe('My 2026')
})

it('keeps a name in the data from ending the script of the page', () => {
  const page = fillPage('<script type="application/json">__DATA__</script>', PEOPLE.extreme)
  const data = page.slice('<script type="application/json">'.length, -'</script>'.length)
  expect(data).not.toContain('<')
  expect(JSON.parse(data)).toEqual(PEOPLE.extreme)
})
