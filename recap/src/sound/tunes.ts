import type { TuneName } from '../types.js'

/** Samples a second. */
export const RATE = 48_000

/** Every track is a file in `music/`: 12 bars that can go round, then the last hit, which rings out for 2 bars. A title is the same in every language. */
export const TUNES: Record<TuneName, { title: string; bpm: number }> = {
  'funky-house': { title: 'Funky House', bpm: 128 },
  'hella-bumps': { title: 'Hella Bumps', bpm: 123 },
  'party-sector': { title: 'Party Sector', bpm: 120 },
  'midnight-cruiser': { title: 'Midnight Cruiser', bpm: 101 },
  'funked-up': { title: 'Funked Up', bpm: 87 },
  'wednesday-night': { title: 'Wednesday Night', bpm: 140 },
}
