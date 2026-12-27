import type { RecapData, RecapFacts, RecapReading, RecapState } from '../../src/recap-types.js'
import type { Language, TitleName } from './languages/language.js'

export type { RecapData, RecapFacts, RecapReading, RecapState }

export type StyleName = 'posters' | 'blocks' | 'sparks' | 'line' | 'city' | 'arcade' | 'sentences'
export type TuneName = 'funky-house' | 'hella-bumps' | 'party-sector' | 'midnight-cruiser' | 'funked-up' | 'wednesday-night'
export type FormatName = 'wide' | 'post' | 'story'
export type FactName = 'days' | 'growth' | 'tools' | 'main' | 'helpers' | 'word' | 'merged' | 'first' | 'round' | 'boss' | 'model'
export type PartName = 'intro' | FactName | 'end'

export interface Title {
  key: TitleName
  name: string
  /** The name with its article, if the language has one. */
  the: string
  /** The reason, as a sentence for a post. */
  why: string
}

export interface Logo {
  light: HTMLImageElement
  dark: HTMLImageElement
}

export interface Month {
  /** Counts on over the years, so two months can be compared. */
  at: number
  /** 1 to 12. */
  month: number
  /** The tool that was used most on most of its days. */
  tool: string
  toolName: string
  /** Days with work, and the steps on a usual one. */
  days: number
  steps: number
}

/** The facts after `prepare()`: safe to draw for anybody. A missing fact is 0, '' or an empty list. */
export interface Recap extends Omit<RecapFacts, 'boss'> {
  language: Language
  /** "My 2026" or "My 30 days" */
  title: string
  /** The year, if the recap is about more than its last 30 days. */
  whole: number | null
  /** Days in a row up to the last day, if they are enough to tell. */
  streak: number
  boss?: { talk: string; work: string[] }
  titles: Title[]
  /** The title on the card. Nobody has to have one. */
  who: Title | null
  modelLogo?: string
  modelId: string
  all: RecapData['days']
  /** How busy each day was compared with the others: 0 without work, 1 for the busiest. */
  rank: number[]
  /** The tool used on most days, when it was also the most used one on most days. As far back as nothing is missing. */
  main: { id: string; name: string } | null
  /** The months with work, as far back as nothing is missing. */
  months: Month[]
  /** The months in which another tool became the most used one, starting with the first. */
  switches: Month[]
  /** The first month with another tool than the main one. */
  other?: Month
  /** How many times the steps of an early month the latest one has, as a whole number. */
  growth: { from: Month; times: number; months: Month[] } | null
  /** Of 100 edits, how many needed no repair. 0 when that is unknown or nothing to tell. */
  right: number
  weeks: RecapData['weeks']
  hours: number[]
  mergeDays: number[]
  best: number
  logos: Record<string, Logo>
  /** Keeps a result that does not change during the film. */
  once<T>(key: string, make: () => T): T
}

export type Span = [start: number, length: number]
/** Start and length of each part in seconds. A part without its fact is missing. */
export interface Timetable extends Partial<Record<FactName, Span>> {
  intro: Span
  days: Span
  end: Span
  parts: PartName[]
  total: number
  sixteenth: number
  /** How soon the next half hour of "One word" follows. */
  halfHour: number
}

export interface Format {
  key: FormatName
  ratio: string
  /** Size in units. The styles paint in units, never in pixels. */
  W: number
  H: number
  /** Where the field for words starts. A story hides its edges behind the account name and the reply line. */
  top: number
  tall: boolean
  videoWidth: number
  pictureWidth: number
}

/** Everything a picture depends on, apart from the second. */
export interface Film {
  style: StyleName
  facts: Recap
  times: Timetable
  format: Format
}

export type Canvas2D = CanvasRenderingContext2D
export type Painter = (c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format, width: number) => void
