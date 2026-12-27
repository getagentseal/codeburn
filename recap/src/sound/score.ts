import type { Timetable } from '../types.js'

/** A piece of a track, in bars: it begins at `from` in the file and at `at` in the film. */
export interface Cut {
  at: number
  from: number
  length: number
  /** Sounds as if it came from the next room. */
  muffled?: boolean
}
const ROUND = 12
const RING = 2
const BEAT = 1 / 4

/**
 * Cuts a track to a film: muffled under the title, a short silence, the groove from the first fact on,
 * a beat of silence at "One word", and the last hit when the card comes.
 */
export function score(T: Timetable, bpm: number): Cut[] {
  const barOf = (second: number) => Math.round((second * bpm) / 240)
  const end = barOf(T.end[0])
  const drop = barOf(T.days[0])
  const word = T.word && barOf(T.word[0])
  const spans = [
    { at: 0, to: drop - BEAT / 2, muffled: true },
    { at: drop, to: word ?? end },
    ...(word === undefined ? [] : [{ at: word + BEAT, to: end }]),
  ]
  const cuts: Cut[] = []
  for (const { at, to, muffled } of spans) {
    for (let bar = at; bar < to; ) {
      const from = (((bar - end) % ROUND) + ROUND) % ROUND // counted from the end, so the groove always runs into the last hit
      const length = Math.min(to - bar, ROUND - from)
      cuts.push({ at: bar, from, length, muffled })
      bar += length
    }
  }
  cuts.push({ at: end, from: ROUND, length: RING })
  return cuts
}
