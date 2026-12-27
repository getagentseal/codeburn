import type { Language, TitleName } from '../languages/language.js'
import type { RecapFacts, Title } from '../types.js'
import { MONTH, clamp } from './math.js'

const NIGHT = [22, 23, 0, 1, 2, 3, 4]
const MORNING = [5, 6, 7, 8]
type Rule = [key: TitleName, value: number, from: number, great: number]
const strength = ([, value, from, great]: Rule) => Math.log(value / from) / Math.log(great / from)

/**
 * The titles a person has earned, the one that stands out most first. There is always at least one.
 * `from` is where a title begins, `great` is a lot. Both are our own guess, nobody is compared with other people.
 */
export function titles(f: RecapFacts, hours: number[], language: Language): Title[] {
  const steps = hours.reduce((sum, n) => sum + n, 0)
  const share = (list: number[]) => (steps ? list.reduce((sum, hour) => sum + hours[hour], 0) / steps : 0)
  const title = (key: TitleName, value: number): Title => {
    const { name, the, why } = language.titles[key]
    return { key, name, the, why: why(value, f) }
  }
  const habit = f.days >= 5 && f.span >= 14 // two busy nights are not a habit
  const [night, morning, weekend] = habit ? [share(NIGHT), share(MORNING), f.weekend].map(part => Math.round(100 * part)) : [0, 0, 0]
  const [, , toolDays = 0] = f.tools.top[0] ?? []
  const loyal = habit && f.tools.n <= 3 && toolDays >= 0.9 * f.days

  const rules: Rule[] = [
    ['conductor', f.helpers, 5, 12],
    ['closer', f.merged, 15, 100],
    ['marathoner', f.streak, 10, clamp(f.span, 21, 3 * MONTH)],
    ['collector', f.tools.n, 5, 15],
    ['delegator', f.oneWord, 200, 2000],
    ['nightOwl', night, 40, 60],
    ['earlyBird', morning, 30, 50],
    ['weekender', weekend, 40, 60],
  ]
  const earned = rules
    .filter(([, value, from]) => value >= from)
    .sort((a, b) => strength(b) - strength(a))
    .map(([key, value]) => title(key, value))

  // these say little about the person, so they only lead when nothing else does
  if (loyal) earned.push(title('loyalist', toolDays))
  if (f.days < 10) earned.push(title('freshStart', f.days))
  if (!earned.length) earned.push(title('builder', f.days))
  return earned
}
