import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { setCurrentLocale } from '../i18n'
import { kindOfWork, limitName } from './names'

afterEach(() => setCurrentLocale('en'))

describe('names that come with the answers', () => {
  it('has every kind of work the command line tool knows, by its name and by its id', () => {
    const [, list] = /CATEGORY_LABELS[^{]*\{([^}]*)\}/.exec(readFileSync(join(__dirname, '../../../src/types.ts'), 'utf8'))!
    const known = [...list!.matchAll(/'?([\w/]+)'?: '([^']+)'/g)]
    expect(known.length).toBeGreaterThan(10)
    for (const [, id, name] of known) expect([kindOfWork(id!), kindOfWork(name!)]).toEqual([name, name])
    setCurrentLocale('fr')
    expect(['Coding', 'coding', 'Feature Dev', 'build/deploy'].map(kindOfWork)).toEqual(['Code', 'Code', 'Nouvelles fonctions', 'Build et déploiement'])
    expect(['Juggling', 'juggling'].map(kindOfWork)).toEqual(['Juggling', 'Juggling'])
  })

  it('has the names of limits, and leaves models and what it does not know', () => {
    const names = ['Weekly · Opus', '5-hour', 'GPT-5.5 · 3-day', 'Chat', 'Gemini 3.1 Pro', 'constructor']
    expect(names.map(limitName)).toEqual(names)
    setCurrentLocale('fr')
    expect(names.map(limitName)).toEqual(['Hebdomadaire · Opus', '5 heures', 'GPT-5.5 · 3 jours', 'Chat', 'Gemini 3.1 Pro', 'constructor'])
  })
})
