import type { TuneName } from '../types.js'

/** Samples a second. */
export const RATE = 48_000

/** Every track is a file in `music/`: 12 bars that can go round, then the last hit, which rings out for 2 bars. */
export const TUNES: Record<TuneName, { bpm: number }> = {
  house: { bpm: 120 },
  deep: { bpm: 110 },
  strings: { bpm: 116 },
  snaps: { bpm: 104 },
}
