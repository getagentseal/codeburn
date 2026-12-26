import type { PartName, SoundFacts, Timetable, TuneName } from '../types.js'
import { startOf } from '../film/timetable.js'
import { createSynth, type Synth } from './synth.js'
import { TUNES, type Chord } from './tunes.js'

/** What a band knows about the bar it plays. */
interface Bar {
  t: number
  beat: number
  /** The time of a beat in this bar, 0 to 4. */
  at: (q: number) => number
  root: number
  low: number
  chord: number[]
  /** Everybody plays: all bars but the intro. */
  full: boolean
  /** From the fifth bar on. */
  more: boolean
  /** The last bar before the end. */
  fill: boolean
  /** How far the film is, 0 to 1. */
  share: number
}
type Solo = (t: number, note: number, volume: number, pan: number) => void
interface Play {
  beat: number
  sixteenth: number
  solo: Solo
  chordOf: (part: PartName) => Chord
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
const bassNote = (note: number) => (note < 40 ? note : note - 12)

const BANDS: Record<TuneName, (s: Synth, bar: Bar) => void> = {
  deep(s, { t, at, beat, low, chord, full, more, fill }) {
    s.pad(t, 4 * beat + 0.3, chord, 0.03)
    for (let q = 0; q < 4; q++) {
      if (!full || (fill && q === 3)) continue
      s.kick(at(q), 0.5)
      s.hat(at(q + 0.5), 0.2, 0.03)
      if (more) s.hat(at(q + 0.25), 0.07, 0.012, -0.3)
      if (more) s.hat(at(q + 0.75), 0.1, 0.012, -0.3)
    }
    if (full) {
      for (const [q, length, up] of [[0, 0.6, 0], [0.75, 0.3, 0], [1.5, 0.45, 12], [2, 0.6, 0], [2.75, 0.3, 7], [3.5, 0.4, 0]]) {
        s.bass(at(q), length * beat, low + up, 0.21)
      }
    } else s.bass(t, 3.6 * beat, low, 0.2)
    if (more) s.snap(at(1), 0.2)
    if (more) s.snap(at(3), 0.2)
  },
  snaps(s, { at, beat, root, chord, full, more }) {
    s.snap(at(1), 0.42)
    s.snap(at(3), 0.42)
    if (full) {
      s.kick(at(0), 0.46, 48)
      s.kick(at(2.5), 0.34, 48)
      for (let q = 0; q < 8; q++) s.hat(at(q / 2), q % 2 ? 0.13 : 0.06, 0.022, 0.35)
    }
    const walk = [[0, 0.9, 0], [1.5, 0.4, 0], [2, 0.4, 7], [2.75, 0.3, 10], [3.5, 0.4, 12]]
    const low = root > 42 ? root - 12 : root
    for (const [q, length, up] of full ? walk : walk.slice(0, 1)) s.bass(at(q), length * beat, low + up, 0.25)
    for (const q of more ? [0.5, 1.75, 3.25] : [1.75]) chord.forEach((note, j) => s.keys(at(q), note, 0.042, (j - 1.5) * 0.3, 0.22))
  },
  house(s, { t, at, beat, low, chord, full, more, fill, share }) {
    for (let q = 0; q < 4; q++) {
      if (full && !(fill && q === 3)) s.kick(at(q), 0.54, 47, 0.12)
      if (full) s.hat(at(q + 0.5), 0.24, 0.055, 0.15)
      if (more) s.hat(at(q + 0.25), 0.07, 0.012, -0.3)
      if (more) s.hat(at(q + 0.75), 0.09, 0.012, -0.3)
    }
    if (more) s.clap(at(1), 0.34)
    if (more) s.clap(at(3), 0.34)
    for (const q of [0, 0.75, 1.5, 2.5, 3.25]) s.stab(at(q), chord, 0.042, 700 + 2600 * share)
    if (full) {
      for (const [q, up] of [[0.5, 0], [1.5, 0], [1.75, 12], [2.5, 0], [3.5, 0], [3.75, 7]]) s.growl(at(q), 0.22 * beat, low + up, 0.2, 520)
    }
    s.pad(t, 4 * beat + 0.2, chord, 0.014)
  },
  strings(s, { t, at, beat, root, low, chord, full, more }) {
    const pattern = [0, 2, 1, 2, 3, 2, 1, 2]
    for (let q = 0; q < 16; q++) {
      if (!more && q % 2) continue
      const note = chord[pattern[(more ? q : q / 2) % 8]] + 12
      s.bow(at(q / 4), 0.09, note, (q % 4 ? 0.04 : 0.062) * (full ? 1 : 0.8), pattern[q % 8] * 0.28 - 0.4, 3400)
    }
    s.bow(t, 3.9 * beat, root, 0.085, -0.2, 1100, 0.06)
    s.bow(t, 3.9 * beat, root + 7, 0.035, 0.25, 1300, 0.08)
    s.bass(t, 3.8 * beat, low, 0.13)
    if (full) s.kick(at(0), 0.5, 52, 0.2)
    if (full) s.kick(at(2.5), 0.32, 52, 0.16)
    if (!more) return
    s.snap(at(1), 0.24)
    s.snap(at(3), 0.24)
    s.bow(t, 3.9 * beat, chord[3] + 12, 0.04, 0.1, 3000, 0.18)
  },
  arcade(s, { at, beat, low, chord, full, more }) {
    const pattern = [0, 1, 2, 3, 2, 1]
    for (let q = 0; q < 8; q++) s.triangle(at(q / 2), 0.42 * beat, low + (q % 2 ? 12 : 0), 0.3)
    for (let q = 0; q < 16; q++) s.pulse(at(q / 4), beat * 0.2, chord[pattern[q % 6]] + 12, 0.026, 0.125, q % 2 ? 0.5 : -0.5)
    if (!full) return
    s.kick(at(0), 0.46, 50, 0.1)
    s.kick(at(2), 0.46, 50, 0.1)
    if (more) s.kick(at(2.75), 0.3, 50, 0.1)
    s.noise(at(1), 0.2, 0.34, 5200, 0.05, { send: 0.15 })
    s.noise(at(3), 0.2, 0.34, 5200, 0.05, { send: 0.15 })
    for (let q = 0; q < 8; q++) s.hat(at(q / 2), 0.1, 0.012)
  },
}

const SOLO: Record<TuneName, (s: Synth, beat: number) => Solo> = {
  deep: s => (t, note, volume, pan) => s.pluck(t, note, volume, pan, 0.26),
  snaps: s => (t, note, volume, pan) => s.pluck(t, note + 12, volume * 0.9, pan, 0.2),
  house: s => (t, note, volume, pan) => s.pluck(t, note + 12, volume * 0.85, pan, 0.2),
  strings: s => (t, note, volume, pan) => {
    s.pluck(t, note, volume * 0.55, pan, 0.3)
    s.bow(t, 0.16, note, volume * 0.42, pan, 3800)
  },
  arcade: (s, beat) => (t, note, volume, pan) => s.pulse(t, beat * 0.22, note, volume * 0.62, 0.25, pan),
}

/** Notes that belong to what the picture shows, all in key. */
function pictureNotes(s: Synth, facts: SoundFacts, T: Timetable, key: TuneName, { beat, sixteenth, solo, chordOf }: Play) {
  const { scale } = TUNES[key]
  const sparkle = key === 'arcade' ? 0 : 12

  for (const part of T.parts) {
    const start = startOf(T, part)
    chordOf(part)[1].forEach((note, j) => {
      if (key === 'arcade') s.pluck(start, note + 12, 0.05, (j - 1.5) * 0.3, 0.3)
      else s.pluck(start + j * 0.01, note, 0.085, (j - 1.5) * 0.3, 0.7, 0.5)
    })
  }


  // the person's own days as a melody: the more work, the higher the note
  const steps = facts.all.map(day => day[1])
  const most = Math.max(1, ...steps)
  const count = Math.round((T.days[1] - 2 * beat) / sixteenth)
  let previous = -1
  for (let i = 0; i < count; i++) {
    const a = Math.floor((i / count) * steps.length)
    const b = Math.max(a + 1, Math.floor(((i + 1) / count) * steps.length))
    const share = steps.slice(a, b).reduce((x, y) => x + y, 0) / (b - a) / most
    if (share < 0.004) continue
    const note = clamp(Math.round(Math.pow(share, 0.55) * scale.length * 1.05), 0, scale.length - 1)
    if (note === previous && i % 2) continue
    previous = note
    solo(T.days[0] + i * sixteenth, scale[note], 0.1 + 0.06 * Math.pow(share, 0.5) + (i % 4 ? 0 : 0.02), Math.sin(i * 0.7) * 0.5)
  }

  if (T.helpers) {
    const n = Math.min(40, facts.helpers)
    for (let i = 0; i < n; i++) {
      s.pluck(T.helpers[0] + 0.3 + i * Math.min(0.045, 1.2 / n), scale[Math.floor((i / n) * 8)] + sparkle, 0.05, (i / n) * 1.4 - 0.7, 0.035, 0.3)
    }
  }
  if (T.tools) {
    const start = T.tools[0] + 2 * sixteenth
    facts.tools.top.forEach((_, i) => solo(start + i * sixteenth, scale[Math.max(0, 8 - i)], 0.1, (i / 9) * 1.2 - 0.6))
  }
  if (T.word && facts.word) {
    const { half } = facts.word
    const top = Math.max(1, ...half)
    const start = T.word[0]
    solo(start, scale[9], 0.16, 0)
    half.forEach((v, i) => {
      const time = start + 5 * sixteenth + i * T.halfHour
      s.pluck(time, scale[Math.round((v / top) * 9)] + sparkle, 0.02 + (0.04 * v) / top, (i / half.length) * 1.2 - 0.6, 0.05, 0.3)
    })
  }
  if (T.merged) {
    const days = facts.mergeDays.filter(Boolean).slice(-16)
    const start = T.merged[0] + beat * 0.5
    const top = Math.max(...days)
    days.forEach((v, i) => {
      const note = scale[Math.round(Math.pow(v / top, 0.6) * 9)]
      solo(start + i * sixteenth, note, i === days.indexOf(top) ? 0.17 : 0.085, (i / days.length) * 1.2 - 0.6)
    })
  }
  if (T.round) {
    const start = T.round[0] + Math.round(0.3 / sixteenth) * sixteenth
    for (let i = 0; i < 24; i++) {
      const pan = Math.sin((i / 24) * Math.PI * 2) * 0.8
      s.pluck(start + (i * sixteenth) / 2, scale[i % 6 ? 7 : 9] + sparkle, i % 6 ? 0.026 : 0.05, pan, 0.03, 0.3)
    }
  }
  if (T.model) {
    const start = T.model[0]
    chordOf('model')[1].forEach((note, i) => solo(start + beat * (0.5 + i * 0.5), note + 12 - sparkle, 0.1, (i - 1.5) * 0.4))
  }
}

/** The last chord rings out under the card. */
function ending(s: Synth, T: Timetable, key: TuneName, { beat, sixteenth, solo }: Play) {
  const { scale, last } = TUNES[key]
  const [root, chord] = last
  const [t, length] = T.end
  s.kick(t, 0.5, 45, 0.22)
  s.bass(t, 3.6 * beat, bassNote(root), 0.24)
  s.pad(t, length, chord, key === 'arcade' ? 0.012 : 0.03)
  if (key === 'strings') chord.forEach((note, j) => s.bow(t, 5 * beat, note, 0.045, (j - 1.5) * 0.4, 2600, 0.03))
  if (key === 'house') s.stab(t, chord, 0.06, 3200, 0.3)
  if (key === 'snaps') {
    chord.forEach((note, j) => s.keys(t, note, 0.06, (j - 1.5) * 0.3, 0.9))
    s.snap(t + beat, 0.4)
    s.snap(t + 3 * beat, 0.34)
  }
  const run = [0, 2, 4, 5, 7, 8, 10]
  run.forEach((step, i) => solo(t + beat * 0.5 + i * sixteenth, scale[step], 0.11 - 0.006 * i, (i % 2 ? 1 : -1) * 0.1 * i))
  solo(t + beat * 0.5 + run.length * sixteenth + sixteenth, scale[10], 0.09, 0)
}

/** Left and right channel with 48,000 samples a second. Everything is calculated, there are no recordings. */
export function sound(facts: SoundFacts, T: Timetable, key: TuneName) {
  const { bpm, chords, last } = TUNES[key]
  const beat = 60 / bpm
  const sixteenth = beat / 4
  const s = createSynth(T.total)

  const bars: { part: PartName; t: number }[] = []
  for (const part of T.parts) {
    const [start, length] = T[part] ?? T.end
    const n = Math.round(length / beat / 4)
    for (let i = 0; i < n; i++) bars.push({ part, t: start + i * 4 * beat })
  }
  const endBar = bars.findIndex(bar => bar.part === 'end')
  for (let n = 0; n < endBar; n++) {
    const { part, t } = bars[n]
    const [root, chord] = chords[n % 4]
    const at = (q: number) => t + q * beat
    const place = { full: n > 0, more: n > 3, fill: n === endBar - 1, share: n / Math.max(1, endBar) }
    BANDS[key](s, { t, at, beat, root, low: bassNote(root), chord, ...place })
    if (n > 0 && bars[n + 1].part !== part) for (let q = 0; q < 4; q++) s.hat(at(3 + q / 4), 0.05 + 0.035 * q, 0.02, -0.2 + 0.13 * q)
  }

  const chordOf = (part: PartName) => (part === 'end' ? last : chords[bars.findIndex(bar => bar.part === part) % 4])
  const play: Play = { beat, sixteenth, chordOf, solo: SOLO[key](s, beat) }
  pictureNotes(s, facts, T, key, play)
  ending(s, T, key, play)
  return s.finish()
}
