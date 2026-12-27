import { describe, expect, it } from 'vitest'
import { PEOPLE } from '../fixtures/people.js'
import { prepare } from '../src/film/prepare.js'
import { onCard, timetable } from '../src/film/timetable.js'
import { brief, pair, row, sentence, under } from '../src/film/words.js'
import { LANGUAGES, languageOf } from '../src/languages/index.js'
import type { FactName } from '../src/types.js'

describe.each(Object.entries(LANGUAGES))('%s', (_, language) => {
  it.each(Object.keys(PEOPLE))('has words for every scene of %s', person => {
    const facts = prepare(PEOPLE[person], language)
    const times = timetable(facts, 120)
    for (const name of new Set([...times.parts, ...onCard(times)])) {
      if (name === 'intro' || name === 'end') continue
      const words = [sentence(facts, name), brief(facts, name), pair(facts, name), under(facts, name), row(facts, name)]
      expect(words.flat().join('|')).not.toMatch(/undefined|NaN|null|false|\[object/)
      for (const [first] of [sentence(facts, name), brief(facts, name), pair(facts, name), under(facts, name)]) expect(first).toBeTruthy()
      expect(row(facts, name)[1]).toBeTruthy()
    }
  })
  // Sparks shows the first line with one picture and the last one with the next.
  it.each<[FactName, number]>([['main', 4], ['word', 4], ['boss', 4]])('tells %s in %i lines', (name, lines) => {
    expect(sentence(prepare(PEOPLE.year, language), name)).toHaveLength(lines)
  })
})

it('knows which number needs which word', () => {
  const { ru, de, en } = LANGUAGES
  const days = (n: number) => pair({ ...prepare(PEOPLE.year, ru), days: n }, 'days')[0]
  expect([1, 2, 5, 11, 21, 104].map(days)).toEqual(['1 день.', '2 дня.', '5 дней.', '11 дней.', '21 день.', '104 дня.'])
  expect([de.film.onDays(1), de.film.onDays(2)]).toEqual(['an 1 Tag', 'an 2 Tagen'])
  expect([en.film.onDays(1), en.film.onDays(2)]).toEqual(['on 1 day', 'on 2 days'])
})

it('knows the last day of February in a leap year', () => {
  expect(LANGUAGES.en.date('2028-02-29')).toBe('February 29')
})

it.each<[string[], string]>([
  [['de-AT', 'en'], 'de'],
  [['pt-BR', 'fr-CA'], 'fr'],
  [['zh-CN'], 'zh'],
  [['zh-Hans-SG'], 'zh'],
  [['zh-HK'], 'zhTW'],
  [['zh-Hant'], 'zhTW'],
  [['nl', 'sv'], 'en'],
  [[], 'en'],
])('chooses for %o', (wishes, expected) => expect(languageOf(wishes)).toBe(expected))
