import type { TuneName } from '../types.js'

export type Chord = [bass: number, upper: number[]]
export interface Tune {
  name: string
  bpm: number
  scale: number[]
  /** One chord per bar, as MIDI notes. */
  chords: Chord[]
  /** The chord the film ends on. */
  last: Chord
}

const penta = (root: number) => [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24].map(step => step + root)

export const TUNES: Record<TuneName, Tune> = {
  deep: {
    name: 'Deep',
    bpm: 100,
    scale: penta(65),
    chords: [[38, [62, 65, 69, 76]], [34, [62, 65, 69, 74]], [41, [60, 65, 69, 72]], [36, [60, 64, 67, 74]]],
    last: [41, [60, 65, 69, 79]],
  },
  snaps: {
    name: 'Snaps',
    bpm: 96,
    scale: penta(60),
    chords: [[38, [60, 64, 65, 69]], [43, [59, 62, 65, 69]], [36, [59, 62, 64, 67]], [45, [60, 64, 67, 71]]],
    last: [36, [59, 64, 67, 74]],
  },
  house: {
    name: 'House',
    bpm: 114,
    scale: penta(60),
    chords: [[45, [60, 64, 67, 71]], [41, [60, 64, 69, 72]], [36, [60, 64, 67, 74]], [43, [59, 62, 67, 71]]],
    last: [36, [60, 64, 67, 76]],
  },
  strings: {
    name: 'Strings',
    bpm: 104,
    scale: penta(67),
    chords: [[40, [59, 64, 67, 71]], [36, [60, 64, 67, 72]], [43, [59, 62, 67, 71]], [38, [57, 62, 66, 69]]],
    last: [43, [59, 62, 67, 74]],
  },
  arcade: {
    name: 'Arcade',
    bpm: 110,
    scale: penta(72),
    chords: [[36, [60, 64, 67, 72]], [43, [59, 62, 67, 71]], [45, [60, 64, 69, 72]], [41, [60, 65, 69, 72]]],
    last: [36, [60, 64, 67, 72]],
  },
}
