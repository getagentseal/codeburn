import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { LOCALES, setCurrentLocale, t, translate, type Locale } from '../i18n'
import { en } from '../i18n/catalog'
import { sourceLabel, sourceReason } from './sourceLabel'

const asOf = new Date(2020, 0, 2, 14, 3).toISOString()
const words = Object.keys(en).filter(key => key.startsWith('shell.source.'))
const reasons = words.filter(key => key.startsWith('shell.source.reason.')).map(key => key.slice('shell.source.reason.'.length))

afterEach(() => setCurrentLocale('en'))

describe('the source line', () => {
  it('names the source and the time of the data', () => {
    expect(sourceLabel({ source: 'database', asOf })).toMatch(/^Database · as of Jan 2.*2:03 PM$/)
    expect(sourceLabel({ source: 'logs', asOf })).toMatch(/^Logs · as of Jan 2.*2:03 PM$/)
  })

  it('gives a reason only when there is one, as a sentence', () => {
    expect(sourceReason({ source: 'database', asOf })).toBeUndefined()
    expect(sourceReason({ source: 'logs', asOf })).toBeUndefined()
    expect(sourceReason({ source: 'logs', reason: 'filling', asOf })).toBe(en['shell.source.reason.filling'])
    expect(sourceReason({ source: 'logs', reason: 'a-word-of-a-newer-server', asOf })).toBe(en['shell.source.reason.other'])
  })

  it('says that macOS waits for the user, whoever answered', () => {
    expect(sourceLabel({ source: 'database', asOf, held: true })).toMatch(/^Database · as of Jan 2.*2:03 PM · macOS is waiting for your answer$/)
    expect(sourceReason({ source: 'logs', reason: 'filling', asOf, held: true })).toBe(en['shell.source.heldWhy'])
  })

  it.each(LOCALES.filter(locale => locale !== 'en'))('has its own words in %s', locale => {
    setCurrentLocale(locale)
    for (const key of words) {
      expect(t(key), key).not.toBe(en[key])
      expect(t(key), key).not.toBe(key)
    }
    expect(new Set(words.map(key => t(key))).size).toBe(words.length)
  })

  it('shows the reader no technical word', () => {
    for (const locale of LOCALES) for (const reason of reasons) {
      expect(translate(locale as Locale, `shell.source.reason.${reason}`)).not.toMatch(/sqlite|SQL|fingerprint|schema|serve|env|\{|_/i)
    }
  })

  // The list belongs to the server. A word added there needs a sentence here.
  const list = join(__dirname, '../../../src/db/route-reasons.ts')
  it('has a sentence for every reason of the server', async () => {
    const exported = Object.values(await import(/* @vite-ignore */ list) as Record<string, unknown>)
    const served = exported.flatMap(value => Array.isArray(value) ? value : value && typeof value === 'object' ? Object.keys(value) : [])
      .filter(value => typeof value === 'string')
    expect(served.length, readFileSync(list, 'utf8')).toBeGreaterThan(0)
    expect(served.filter(word => !reasons.includes(word))).toEqual([])
  })
})
