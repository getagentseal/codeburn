import type { FactName, Recap } from '../types.js'

/** A shortened name already ends with dots. */
const tidy = (text: string) => text.replace(/…[.。]/g, '…')

export const joined = ({ language }: Recap, parts: string[]) => parts.filter(Boolean).join(language.gap)
const wordsOf = (f: Recap, name: FactName) => f.language.film.facts[name](f)

/** A fact as the person would say it, line by line. */
export const sentence = (f: Recap, name: FactName | 'intro') =>
  name === 'intro' ? [f.title, f.language.film.withAI + f.language.stop] : wordsOf(f, name).lines.map(tidy)
/** The same as a number and its label. */
export const brief = (f: Recap, name: FactName) => wordsOf(f, name).brief
/** The same in two short lines. The second one can be empty. */
export function pair(f: Recap, name: FactName | 'intro'): [first: string, second: string] {
  if (name === 'intro') return [f.title, f.language.film.withAI + f.language.stop]
  const { pair, brief: [value, label] } = wordsOf(f, name)
  const [first, second] = pair ?? [value, label + f.language.stop]
  return [tidy(first), tidy(second)]
}
/** The two small lines under a large value. */
export const under = (f: Recap, name: FactName) => wordsOf(f, name).under
export const row = (f: Recap, name: FactName) => wordsOf(f, name).row

/** The words at the top of the card: the title of the person, or only what the film is about. `head` can stand in one line or in several. */
export function heading(f: Recap): { over: string; head: string[]; why: string } {
  const { withAI, titleWithAI } = f.language.film
  if (!f.who) return { over: '', head: [f.title, withAI], why: joined(f, sentence(f, 'days').slice(0, 2)) }
  return { over: titleWithAI(f.title), head: f.who.the.split(/ (.*)/).filter(Boolean), why: f.who.why }
}
