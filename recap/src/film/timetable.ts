import type { PartName, Recap, Timetable } from '../types.js'

const PARTS: [name: PartName, bars: number, known: (f: Recap) => unknown][] = [
  ['intro', 1, () => true],
  ['days', 2, () => true],
  ['tools', 2, f => f.tools.n >= 2 && f.tools.top.length],
  ['helpers', 1, f => f.helpers >= 3],
  ['word', 1, f => f.oneWord >= 50 && f.word?.half.length],
  ['merged', 2, f => f.merged >= 5 && f.mergeDays.length],
  ['round', 1, f => f.round >= 2],
  ['model', 1, f => f.model],
  ['end', 2, () => true],
]

/** Every part is a whole number of bars, so every change lands on the music at any tempo. A fact stays for at least `least` of them. */
export function timetable(facts: Recap, bpm: number, least = 1): Timetable {
  const bar = 240 / bpm
  const sixteenth = bar / 16
  const halfHours = facts.word?.half.length || 1
  const T: Timetable = {
    intro: [0, 0],
    days: [0, 0],
    end: [0, 0],
    parts: [],
    total: 0,
    sixteenth,
    halfHour: Math.min(sixteenth / 2, (9 * sixteenth) / halfHours),
  }
  for (const [name, most, known] of PARTS) {
    if (!known(facts)) continue
    const bars = name === 'intro' ? most : Math.max(most, least)
    T.parts.push(name)
    T[name] = [T.total, bars * bar]
    T.total += bars * bar
  }
  return T
}

export const startOf = (T: Timetable, name: PartName) => (T[name] ?? T.end)[0]
