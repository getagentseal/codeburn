export type StyleName = 'blocks' | 'city' | 'ring' | 'lines'
export type TuneName = 'deep' | 'snaps' | 'house' | 'strings' | 'arcade'
export type FormatName = 'wide' | 'post' | 'story'
export type FactName = 'days' | 'tools' | 'helpers' | 'word' | 'merged' | 'round' | 'model'
export type PartName = 'intro' | FactName | 'end'

/** What the page is filled with. Totals only: no project names, session titles or prompts. Dates are YYYY-MM-DD. */
export interface RecapData {
  /** One entry per calendar day, also for days without work. */
  days: [date: string, steps: number, mainModel: string][]
  /** Steps per model for each week, oldest first. Small models can be put together as `Others`. */
  weeks: [start: string, steps: Record<string, number>][]
  /** Merged pull requests per day. */
  merges: [date: string, count: number][]
  /** Steps for each hour of the day, in the time zone of the computer. */
  hours: number[]
  /** Days with work in all 24 hours. */
  roundDays: string[]
  /** The day with the most helpers at the same time. */
  helperDay: string | null
  facts: RecapFacts
}

export interface RecapFacts {
  year: number
  /** Calendar days from the first to the last day. */
  span: number
  /** Days with work. */
  days: number
  /** Days in a row, up to the last day. */
  streak: number
  /** Most AI helpers running at the same time. */
  helpers: number
  merged: number
  bestMerge: { n: number; date: string } | null
  commands: number
  /** Days with work in all 24 hours. */
  round: number
  /** Share of the steps that fell on a weekend, 0 to 1. */
  weekend: number
  /** Most steps that followed a prompt of one word. */
  oneWord: number
  /** That prompt: its day and the steps in each half hour after it. */
  word?: { date: string; steps: number; half: number[] }
  /** Tools by days used: provider id, name, days. `main` is the most used tool of each day. */
  tools: { n: number; top: [id: string, name: string, days: number][]; main: Record<string, string> }
  /** Busiest hour, 0 to 23. */
  peak: number
  edits: number
  /** Edits that needed no repair. */
  firstTime: number
  model: string
  modelDays?: number
  /** The model that answers the person and the models that do most of the steps. */
  boss?: { talk: string; work: string }
  /** Last day without work. */
  lastOff?: string
}

export interface Title {
  name: string
  /** The reason, as a sentence for a post. */
  why: string
  /** The reason as a line on the card, if its list does not show the fact already. */
  row?: [value: string, label: string]
  strength?: number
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
  logos: Record<string, HTMLImageElement>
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
