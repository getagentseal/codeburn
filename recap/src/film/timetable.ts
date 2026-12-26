import type { FactName, PartName, Recap, Timetable } from '../types.js'

const PARTS: [name: PartName, bars: number, known: (f: Recap) => unknown][] = [
  ['intro', 1, () => true],
  ['days', 2, () => true],
  ['growth', 2, f => f.growth],
  ['tools', 2, f => f.tools.n >= 2 && f.tools.top.length],
  ['main', 2, f => f.main],
  ['helpers', 1, f => f.helpers >= 3],
  ['word', 1, f => f.oneWord >= 50 && f.word?.half.length],
  ['merged', 2, f => f.merged >= 5 && f.mergeDays.length],
  ['first', 1, f => f.right],
  ['round', 1, f => f.round >= 2],
  ['boss', 2, f => f.boss],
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

export const factsOf = (T: Timetable) => T.parts.filter((name): name is FactName => name !== 'intro' && name !== 'end')

const BEST: FactName[] = ['merged', 'helpers', 'days', 'main', 'tools', 'growth', 'word', 'first', 'round', 'boss', 'model']
/** The facts on the card, at most `most`, in the order of the film. The last one of the film always stays, because it turns into the card. */
export function onCard(T: Timetable, most = 8) {
  const facts = factsOf(T)
  const last = facts[facts.length - 1]
  const kept = [last, ...BEST.filter(name => name !== last && facts.includes(name))].slice(0, most)
  return facts.filter(name => kept.includes(name))
}
