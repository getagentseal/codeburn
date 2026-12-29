/// The history a resident process keeps in memory, so that a question is answered from what was read before and never
/// opens a session itself. `HistoryReader` fills it; nothing is held in any other process.

import type { DailyCache } from './daily-cache.js'
import type { DateRange, ProjectSummary } from './types.js'

export type HeldHistory = {
  /// Null for the reader's own reading, which has to go to the files.
  sessions(range: DateRange | undefined, provider: string | undefined): Promise<ProjectSummary[]> | null
  dailyCache(): Promise<DailyCache>
  /// Whether everything since then is read. Without a time: everything there is.
  covers(since?: Date): boolean
  /// What there is to say about an answer on the time since then: `complete` when nothing can change it any more, and
  /// if not, whether that is only for older days that are still being read.
  hydration(since: Date): { complete: boolean; deferredForFirstPaint: boolean }
  /// Whether it is the reader that asks, and questions can already be answered without it.
  standsBack(): boolean
}

/// What a resident process tells whoever started it.
export type HistoryState = {
  /// Everything since then is read, in milliseconds. Null until the newest part is.
  from: number | null
  /// Another number whenever what is held has changed.
  version: number
  /// What is being read from the session files right now: from when on, and how many bytes of it are done.
  /// Null while it only looks for what is new. `tool` is the one it is on, and with `isElsewhere` another CodeBurn reads
  /// while this one waits.
  reading: { from: number; done: number; total: number; tool?: string; isElsewhere?: true } | null
  /// Nothing was saved from an earlier time, so this is the long first reading.
  isFirstTime: boolean
  /// Another version has read the sessions before, so only this version does it for the first time.
  isAfterUpdate?: true
  /// The last reading failed. A question about days that are missing gets the reason, it does not wait for them.
  hasFailed?: true
}

let held: HeldHistory | null = null

export const heldHistory = (): HeldHistory | null => held

export function holdHistory(history: HeldHistory | null): void { held = history }

const LONGEST_STRETCH_MS = 40
/// Not for ever, in case an answer needs something the reader holds on to.
const LONGEST_STANDING_BACK_MS = 5_000
let stretchBegan = 0
let answering: Promise<unknown> | null = null
let isReaderNeeded = false
let stopStandingBack = (): void => {}

/// The reader waits while `work` answers a question.
export async function answerFirst<T>(work: () => Promise<T>): Promise<T> {
  const answer = work()
  answering = answer.catch(() => {})
  try { return await answer } finally { answering = null }
}

/// For an answer that cannot go on without the reader, which must not wait for that answer meanwhile.
export async function waitForReader(news: Promise<unknown>): Promise<void> {
  isReaderNeeded = true
  stopStandingBack()
  try { await news } finally { isReaderNeeded = false }
}

/// For the reader's long loops: lets a question in that came meanwhile, and its answer out.
export async function letQuestionsIn(): Promise<void> {
  if (performance.now() - stretchBegan < LONGEST_STRETCH_MS) return
  await new Promise(resolve => setImmediate(resolve))
  if (answering && !isReaderNeeded && held?.standsBack()) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([answering, new Promise<void>(resolve => { stopStandingBack = resolve; timer = setTimeout(resolve, LONGEST_STANDING_BACK_MS) })])
    clearTimeout(timer)
  }
  stretchBegan = performance.now()
}
