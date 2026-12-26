import { describe, expect, it } from 'vitest'
import { PEOPLE } from '../fixtures/people.js'
import { titles } from '../src/film/titles.js'
import { HOW, texts, type NetworkName } from '../src/page/texts.js'

const NETWORKS = Object.keys(HOW) as NetworkName[]

describe.each(Object.keys(PEOPLE))('posts of %s', person => {
  const { facts, hours } = PEOPLE[person]
  const all = [...titles(facts, hours), null].flatMap(who => {
    const offers = texts({ ...facts, who })
    return NETWORKS.flatMap(network => offers[network].map(offer => ({ network, ...offer })))
  })

  it('offers at least two for each network', () => {
    for (const network of NETWORKS) expect(all.filter(offer => offer.network === network).length).toBeGreaterThanOrEqual(2)
  })
  it('never shows a missing fact', () => {
    for (const { title = '', text } of all) expect(title + '\n' + text).not.toMatch(/undefined|NaN|null|false|\b1 days/)
  })
  it.skipIf(person === 'extreme')('fits into a post on X, with the line about how it was made', () => {
    for (const { network, text } of all) if (network === 'x') expect([...`${text}\n\n${HOW.x}`].length).toBeLessThanOrEqual(280)
  })
  it('has a title on Reddit only', () => {
    for (const { network, title } of all) {
      if (network === 'reddit') expect(title!.length).toBeLessThanOrEqual(300)
      else expect(title).toBeUndefined()
    }
  })
})

it('speaks of 30 days, not of a year, when that is all there is', () => {
  const { facts, hours } = PEOPLE.beginner
  const offers = texts({ ...facts, who: titles(facts, hours)[0] })
  expect(offers.x[0].text).toContain('My last 30 days with AI')
  for (const { title = '', text } of Object.values(offers).flat()) expect(title + text).not.toMatch(/year|2026/)
})
