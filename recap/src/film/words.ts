import type { FactName, Recap } from '../types.js'
import { number, plural } from './math.js'

/** "Opus and Sonnet do", but "Opus does". */
export const verb = ({ work }: NonNullable<Recap['boss']>) => (work.includes(' and ') ? 'do' : 'does')

/** A shortened name already ends with dots. */
const full = (name: string) => (name.endsWith('…') ? name : name + '.')

const LINES: Record<FactName | 'intro', (f: Recap) => string[]> = {
  intro: f => [f.title, 'with AI.'],
  days: f => ['I built on', `${f.days} ${plural(f.days, 'day')}.`, ...(f.streak >= 5 ? [`${f.streak} in a row.`] : [])],
  growth: f => [`${f.growth!.times} times`, 'as many AI steps', 'a day', `as in ${f.growth!.from}.`],
  tools: f => [`${f.tools.n} AI tools.`, 'One of me.'],
  main: f => ['My main tool:', full(f.main!.name), ...(f.other ? [`In ${f.other.name}:`, full(f.other.toolName)] : [])],
  helpers: f => ['I ran', `${number(f.helpers)} helpers`, 'at once.'],
  word: f => ['One word', 'from me.', `${number(f.oneWord)} steps`, 'from my AI.'],
  merged: f => [`${number(f.merged)} pull`, 'requests', 'merged.'],
  first: f => [`${f.right} of 100`, 'edits right', 'the first time.'],
  round: f => [`${f.round} days,`, 'all 24 hours.'],
  boss: f => ['I talk to', `${f.boss!.talk}.`, f.boss!.work, `${verb(f.boss!)} the work.`],
  model: f => ['Mostly with', full(f.model)],
}
const BRIEF: Record<FactName, (f: Recap) => [value: string, label: string]> = {
  days: f => (f.streak >= 5 ? [String(f.streak), 'days in a row'] : [String(f.days), plural(f.days, 'day')]),
  growth: f => [`${f.growth!.times}x`, `the pace of ${f.growth!.from}`],
  tools: f => [String(f.tools.n), 'AI tools'],
  main: f => [f.main!.name, 'my main tool'],
  helpers: f => [number(f.helpers), 'helpers at once'],
  word: f => [number(f.oneWord), 'steps from 1 word'],
  merged: f => [number(f.merged), 'PRs merged'],
  first: f => [`${f.right}%`, 'right first time'],
  round: f => [String(f.round), 'days, 24 hours'],
  boss: f => [f.boss!.talk, 'is the boss'],
  model: f => [f.model, 'most of the time'],
}

/** The words at the top of the card: the title of the person, or only what the film is about. */
export function heading(f: Recap): { over: string; head: [string, string]; why: string } {
  if (!f.who) return { over: '', head: [f.title, 'with AI'], why: sentence(f, 'days').slice(0, 2).join(' ') }
  return { over: `${f.title} with AI`, head: ['The', f.who.name], why: f.who.why }
}

/** A fact as the person would say it, line by line. */
export const sentence = (f: Recap, name: FactName | 'intro') => LINES[name](f)
/** The same as a number and its label. */
export const brief = (f: Recap, name: FactName) => BRIEF[name](f)
