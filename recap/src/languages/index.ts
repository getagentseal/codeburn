import { de } from './de.js'
import { en } from './en.js'
import { es } from './es.js'
import { fr } from './fr.js'
import { ja } from './ja.js'
import { ko } from './ko.js'
import type { Language } from './language.js'
import { ru } from './ru.js'
import { zh } from './zh.js'
import { zhTW } from './zhTW.js'

/** In the order of the list on the page. */
export const LANGUAGES = { en, de, es, fr, ru, ja, ko, zh, zhTW } satisfies Record<string, Language>
export type LanguageName = keyof typeof LANGUAGES

/** The first language of this person that the page speaks. "de-AT" is German. */
export function languageOf(wishes: readonly string[]): LanguageName {
  const names = Object.keys(LANGUAGES) as LanguageName[]
  for (const wish of wishes) {
    const found = /^zh.*(TW|HK|MO|Hant)/i.test(wish) ? 'zhTW' : names.find(name => name === wish.toLowerCase().split('-')[0])
    if (found) return found
  }
  return 'en'
}
