export const RECAP_PERIODS = ['year', '30days'] as const
export type RecapPeriod = typeof RECAP_PERIODS[number]

/** What the page asks for until it has the recap. `null`: no work with AI in that time. */
/** `away` names the paired computers whose days are missing because they did not send them. */
export type RecapState = { recap: RecapData | null; away?: string[] } | { reading: RecapReading }

/** How far the history is read, in bytes. `total` is 0 while nobody knows, and when everything was read before. */
export interface RecapReading {
  done: number
  total: number
  tools: { id: string; name: string; isRead: boolean }[]
}

/** What the page is filled with. Totals only: no project names, session titles or prompts. Dates are YYYY-MM-DD. */
export interface RecapData {
  /** One entry per calendar day, also for days without work. */
  days: [date: string, steps: number, mainModel: string][]
  /** Steps per model for each week, or for several weeks together, oldest first. Small models can be put together as `Others`. */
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
  /** Tools by days used: provider id, name, days. `main` is the most used tool of each day, but only from the day on
   * from which no tool has deleted its logs. */
  tools: { n: number; top: [id: string, name: string, days: number][]; main: Record<string, string> }
  /** Busiest hour, 0 to 23. -1 when no session is left to count. */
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
