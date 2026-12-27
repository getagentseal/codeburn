import type { OfferName } from '../languages/language.js'
import type { Recap } from '../types.js'

export type NetworkName = 'x' | 'instagram' | 'linkedin' | 'reddit'
export interface Offer {
  name: OfferName
  text: string
  /** Only Reddit posts have a title. */
  title?: string
}
type Maybe<T> = T | false | null | undefined | '' | 0

const known = <T>(list: Maybe<T>[]) => list.filter(Boolean) as T[]
const lines = (list: Maybe<string>[], sign = '') => known(list).map(item => sign + item).join('\n')
const post = (name: OfferName, paragraphs: string[]): Offer => ({ name, text: known(paragraphs).join('\n\n') })
const titled = (name: OfferName, [title, ...paragraphs]: string[]): Offer => ({ ...post(name, paragraphs), title })

/** The line about how it was made. */
export const howMade = ({ language: { posts: { how } } }: Recap, network: NetworkName) => (network === 'linkedin' || network === 'reddit' ? how[network] : how.short)

/** Ready-made posts. A text whose fact is missing is not offered. */
export function texts(f: Recap): Record<NetworkName, Offer[]> {
  const { posts: { items, x, linkedin, reddit }, comma } = f.language
  const has = {
    helpers: f.helpers >= 3,
    merged: f.merged >= 5,
    bigDay: f.merged >= 5 && f.best >= 5,
    commands: f.commands >= 1000,
    night: f.round >= 2,
    tools: f.tools.n >= 3 && f.tools.top.length > 0,
    oneWord: f.oneWord >= 50,
    right: f.merged < 5 && f.right > 0,
    changed: f.switches.length > 1,
    hour: f.peak >= 0,
  }
  const together = (...parts: Maybe<string>[]) => known(parts).join(comma)
  const inARow = f.streak && items.inARow(f)
  const daysFact = together(items.withAI(f), inARow)
  const onlyDays = together(items.days(f), inARow)
  const mergedFact = has.merged && together(items.merged(f), has.bigDay && items.best(f))
  const commandsFact = has.commands && items.commands(f)
  const right = has.right && items.firstTime(f)
  const helpers = has.helpers && items.helpers(f)
  const mostly = f.model && items.mostly(f)
  const facts = [daysFact, f.growth && items.growth(f), has.tools && items.tools(f), helpers, mergedFact, commandsFact, right, !commandsFact && has.hour && items.hour(f), mostly]
  const tools = (sign: string, most: number) => lines(f.tools.top.slice(0, most).map(([, name, days]) => items.tool(name, days)), sign)
  const title = f.who && post('title', x.title(f, ''))

  const short: Maybe<Offer>[] = [
    post('numbers', x.numbers(f, lines([items.days(f), inARow, helpers, has.merged && items.merged(f), right, mostly]))),
    title,
    has.tools && post('tools', x.tools(f, tools('', 5))),
    has.changed && post('changed', x.changed(f, lines(f.switches.slice(-4).map(items.since)))),
    f.boss && post('boss', x.boss(f, '')),
    has.commands && post('commands', x.commands(f, '')),
    has.oneWord && post('oneWord', x.oneWord(f, '')),
    has.night && post('night', x.night(f, '')),
    f.whole && f.weekend >= 0.25 && post('weekend', x.weekend(f, '')),
    has.bigDay && post('bigDay', x.bigDay(f, '')),
    f.streak >= 30 && f.lastOff && post('lastOff', x.lastOff(f, '')),
    !has.night && has.hour && post('hour', x.hour(f, '')),
  ]
  const long: Maybe<Offer>[] = [
    post('numbers', linkedin.numbers(f, lines(facts, '• '))),
    title,
    has.tools && post('tools', linkedin.tools(f, tools('• ', 5))),
    f.helpers >= 5 && post('onePerson', linkedin.onePerson(f, lines([daysFact, mergedFact, mostly], '• '))),
    has.oneWord && post('oneWord', linkedin.oneWord(f, '')),
    has.night && post('night', linkedin.night(f, lines([daysFact, mergedFact, commandsFact], '• '))),
    post('question', linkedin.question(f, onlyDays)),
  ]
  const strongest = together(items.days(f), has.merged && items.merged(f), helpers)
  const questions: Maybe<Offer>[] = [
    titled('numbers', reddit.numbers(f, lines(facts, '- '), strongest)),
    f.who && titled('title', reddit.title(f, '')),
    has.tools && titled('tools', reddit.tools(f, tools('- ', 9))),
    has.commands && titled('commands', reddit.commands(f, lines(facts, '- '))),
    has.oneWord && titled('oneWord', reddit.oneWord(f, '')),
    has.night && titled('night', reddit.night(f, '')),
    titled('question', reddit.question(f, onlyDays)),
  ]
  return { x: known(short), instagram: known(short), linkedin: known(long), reddit: known(questions) }
}

/** X counts a Chinese, Japanese or Korean letter twice. */
export const lengthOnX = (text: string) => [...text].reduce((sum, letter) => sum + (/[\0-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/.test(letter) ? 1 : 2), 0)
