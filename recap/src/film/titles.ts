import type { RecapFacts, Title } from '../types.js'
import { MONTH, clamp, number, plural } from './math.js'

const NIGHT = [22, 23, 0, 1, 2, 3, 4]
const MORNING = [5, 6, 7, 8]
const strength = (value: number, from: number, great: number) => Math.log(value / from) / Math.log(great / from)

type Rule = [name: string, value: number, from: number, great: number, why: string, row?: Title['row']]

/**
 * The titles a person has earned, the one that stands out most first. There is always at least one.
 * `from` is where a title begins, `great` is a lot. Both are our own guess, nobody is compared with other people.
 */
export function titles(f: RecapFacts, hours: number[]): Title[] {
  const steps = hours.reduce((sum, n) => sum + n, 0)
  const share = (list: number[]) => (steps ? list.reduce((sum, hour) => sum + hours[hour], 0) / steps : 0)
  const percent = (part: number) => Math.round(100 * part) + '%'
  const habit = f.days >= 5 && f.span >= 14 // two busy nights are not a habit
  const [night, morning, weekend] = habit ? [share(NIGHT), share(MORNING), f.weekend] : [0, 0, 0]
  const [, tool = '', toolDays = 0] = f.tools.top[0] ?? []
  const loyal = habit && f.tools.n <= 3 && toolDays >= 0.9 * f.days

  const rules: Rule[] = [
    ['Conductor', f.helpers, 5, 12, `${f.helpers} AI helpers working at the same time.`],
    ['Closer', f.merged, 15, 100, `${number(f.merged)} pull requests merged.`],
    ['Marathoner', f.streak, 10, clamp(f.span, 21, 3 * MONTH), `${f.streak} days in a row.`],
    ['Collector', f.tools.n, 5, 15, `${f.tools.n} different AI tools.`],
    ['Delegator', f.oneWord, 200, 2000, `One word from me, ${number(f.oneWord)} steps from my AI.`],
    ['Night Owl', night, 0.4, 0.6, `${percent(night)} of the work happened between 10 PM and 5 AM.`, [percent(night), 'of the work at night']],
    ['Early Bird', morning, 0.3, 0.5, `${percent(morning)} of the work happened between 5 and 9 AM.`, [percent(morning), 'of the work before 9 AM']],
    ['Weekender', weekend, 0.4, 0.6, `${percent(weekend)} of the work happened on weekends.`, [percent(weekend), 'of the work on weekends']],
  ]
  const earned: Title[] = rules
    .filter(([, value, from]) => value >= from)
    .map(([name, value, from, great, why, row]) => ({ name, why, row, strength: strength(value, from, great) }))
    .sort((a, b) => b.strength - a.strength)

  // these say little about the person, so they only lead when nothing else does
  const ofDays = `${toolDays} of ${f.days}`
  if (loyal) earned.push({ name: 'Loyalist', why: `${tool} on ${ofDays} days.`, row: [ofDays, `days with ${tool}`] })
  if (f.days < 10) earned.push({ name: 'Fresh Start', why: `${f.days} ${plural(f.days, 'day')} in, and just getting started.` })
  if (!earned.length) earned.push({ name: 'Builder', why: `${f.days} days of building with AI.` })
  return earned
}
