import type { RecapData, RecapFacts, RecapReading, RecapState } from '../../src/recap-types.js'

export type { RecapData, RecapFacts, RecapReading, RecapState }

export type StyleName = 'posters' | 'blocks' | 'city' | 'ring' | 'lines'
export type TuneName = 'deep' | 'snaps' | 'house' | 'strings' | 'arcade'
export type FormatName = 'wide' | 'post' | 'story'
export type FactName = 'days' | 'tools' | 'helpers' | 'word' | 'merged' | 'round' | 'model'
export type PartName = 'intro' | FactName | 'end'

export interface Title {
  name: string
  /** The reason, as a sentence for a post. */
  why: string
  /** The reason as a line on the card, if its list does not show the fact already. */
  row?: [value: string, label: string]
  strength?: number
}

export interface Logo {
  light: HTMLImageElement
  dark: HTMLImageElement
}

/** The facts after `prepare()`: safe to draw for anybody. A missing fact is 0, '' or an empty list. */
export interface Recap extends RecapFacts {
  title: string
  titles: Title[]
  who: Title
  modelLogo?: string
  modelId: string
  all: RecapData['days']
  /** How busy each day was compared with the others, 0 to 1. */
  rank: number[]
  weeks: RecapData['weeks']
  hours: number[]
  mergeDays: number[]
  mergeSet: Set<string>
  roundSet: Set<string>
  helperDay: string | null
  best: number
  logos: Record<string, Logo>
  /** Keeps a result that does not change during the film. */
  once<T>(key: string, make: () => T): T
}

/** The part of the facts that the music needs; it is sent to the worker. */
export type SoundFacts = Pick<Recap, 'all' | 'helpers' | 'tools' | 'word' | 'mergeDays'>

export type Span = [start: number, length: number]
/** Start and length of each part in seconds. A part without its fact is missing. */
export interface Timetable extends Partial<Record<FactName, Span>> {
  intro: Span
  days: Span
  end: Span
  parts: PartName[]
  total: number
  sixteenth: number
  halfHour: number
}

export interface Format {
  key: FormatName
  name: string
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
