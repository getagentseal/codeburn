import { describe, expect, it } from 'vitest'
import { PEOPLE } from '../fixtures/people.js'
import { prepare } from '../src/film/prepare.js'
import { en } from '../src/languages/en.js'
import { LANGUAGES, type LanguageName } from '../src/languages/index.js'
import { howMade, lengthOnX, texts, type NetworkName } from '../src/page/texts.js'

const NETWORKS: NetworkName[] = ['x', 'instagram', 'linkedin', 'reddit']
const everyone = Object.keys(LANGUAGES).flatMap(name => Object.keys(PEOPLE).map((person): [LanguageName, string] => [name as LanguageName, person]))

describe.each(everyone)('posts in %s of %s', (name, person) => {
  const facts = prepare(PEOPLE[person], LANGUAGES[name])
  const all = [...facts.titles, null].flatMap(who => {
    const offers = texts({ ...facts, who })
    return NETWORKS.flatMap(network => offers[network].map(offer => ({ network, ...offer })))
  })

  it('offers at least two for each network', () => {
    for (const network of NETWORKS) expect(all.filter(offer => offer.network === network).length).toBeGreaterThanOrEqual(2)
  })
  it('never shows a missing fact', () => {
    for (const { title = '', text } of all) expect(title + '\n' + text).not.toMatch(/undefined|NaN|null|false|\[object|\b1 (days|Tage|días|jours|дней)/)
  })
  it('fits into a post on X, with the line about how it was made', () => {
    for (const { network, text } of all) if (network === 'x') expect(lengthOnX(`${text}\n\n${howMade(facts, 'x')}`)).toBeLessThanOrEqual(280)
  })
  it('has a title on Reddit only', () => {
    for (const { network, title } of all) {
      if (network === 'reddit') expect(title!.length).toBeLessThanOrEqual(300)
      else expect(title).toBeUndefined()
    }
  })
})

it('speaks of 30 days, not of a year, when that is all there is', () => {
  const offers = texts(prepare(PEOPLE.beginner, en))
  expect(offers.x[0].text).toContain('My last 30 days with AI')
  for (const { title = '', text } of Object.values(offers).flat()) expect(title + text).not.toMatch(/year|2026/)
})

it('counts letters as X does', () => {
  expect(lengthOnX('Zoë’s 7 – да')).toBe(12)
  expect(lengthOnX('私の7日。')).toBe(9)
})
