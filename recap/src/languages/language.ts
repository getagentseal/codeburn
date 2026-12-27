import type { FactName, Month, Recap, RecapFacts } from '../types.js'
import type { page } from './en.js'
import type { Formats } from './formats.js'

export type TitleName = 'conductor' | 'closer' | 'marathoner' | 'collector' | 'delegator' | 'nightOwl' | 'earlyBird' | 'weekender' | 'loyalist' | 'freshStart' | 'builder'

/** One fact in every form that the films need. */
export interface FactWords {
  /** As the person would say it, line by line. */
  lines: string[]
  /** The same in two short lines. Without them the label with its value. */
  pair?: [first: string, second: string]
  /** A number or a name, and its label. */
  brief: [value: string, label: string]
  /** Two small lines that stand under the large value. */
  under: [first: string, second: string]
  /** One line; the middle stands out. */
  row: [before: string, strong: string, after: string]
}

/** The paragraphs of a post. `list` is a ready list of facts, one in each line. */
type Say = (f: Recap, list: string) => string[]
/** The same with the title in front. */
type SayWithTitle = (f: Recap, list: string) => [title: string, ...paragraphs: string[]]
type Item = (f: Recap) => string

export interface PostWords {
  /** What the texts are called on the page. */
  names: Record<OfferName, string>
  /** The line about how it was made. */
  how: Record<'short' | 'linkedin' | 'reddit', string>
  /** Facts for a list. The page only asks for the ones that are known. */
  items: Record<'days' | 'withAI' | 'inARow' | 'growth' | 'tools' | 'helpers' | 'merged' | 'best' | 'commands' | 'firstTime' | 'hour' | 'mostly', Item> & {
    /** How many days a tool was used. */
    tool: (name: string, days: number) => string
    /** From this month on another tool was the main one. */
    since: (month: Month) => string
  }
  x: Record<'numbers' | 'title' | 'tools' | 'changed' | 'boss' | 'commands' | 'oneWord' | 'night' | 'weekend' | 'bigDay' | 'lastOff' | 'hour', Say>
  linkedin: Record<'numbers' | 'tools' | 'onePerson' | 'oneWord' | 'night' | 'question', Say>
  reddit: Record<'title' | 'tools' | 'commands' | 'oneWord' | 'night' | 'question', SayWithTitle> & {
    /** `short` has the strongest facts in one line, for the title. */
    numbers: (f: Recap, list: string, short: string) => ReturnType<SayWithTitle>
  }
}
export type OfferName = keyof PostWords['x'] | keyof PostWords['linkedin'] | keyof PostWords['reddit']

export interface Language extends Formats {
  /** What its speakers call it. */
  name: string
  /** Fonts for the letters that our own one does not have, as in CSS. */
  fonts?: string
  /** What stands between two words. Empty in Japanese and Chinese. */
  gap: '' | ' '
  /** Ends a sentence. */
  stop: string
  comma: string
  page: typeof page
  titles: Record<TitleName, { name: string; the: string; why: (value: number, f: RecapFacts) => string }>
  film: {
    /** "My 2026", or for the last 30 days when there is no year. */
    title: (year: number | null) => string
    withAI: string
    /** Both in one line. */
    titleWithAI: (title: string) => string
    facts: Record<FactName, (f: Recap) => FactWords>
    mainModel: string
    onDays: (days: number) => string
    oneWord: string
    stepsFollowed: (steps: number) => string
    inOneDay: (n: number) => string
    daysWithEach: string
    commands: (n: number) => string
    /** The models that are too small to be named. */
    others: string
  }
  posts: PostWords
}
