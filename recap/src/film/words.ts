import type { FactName, Recap } from '../types.js'
import { number, plural } from './math.js'

const LINES: Record<FactName | 'intro', (f: Recap) => string[]> = {
  intro: f => [f.title, 'with AI.'],
  days: f => ['I built on', `${f.days} ${plural(f.days, 'day')}.`, ...(f.streak >= 5 ? [`${f.streak} in a row.`] : [])],
  tools: f => [`${f.tools.n} AI tools.`, 'One of me.'],
  helpers: f => ['I ran', `${f.helpers} helpers`, 'at once.'],
  word: f => ['One word', 'from me.', `${number(f.oneWord)} steps`, 'from my AI.'],
  merged: f => [`${number(f.merged)} pull`, 'requests', 'merged.'],
  round: f => [`${f.round} days,`, 'all 24 hours.'],
  model: f => ['Mostly with', f.model.endsWith('…') ? f.model : `${f.model}.`],
}
const BRIEF: Record<FactName, (f: Recap) => [value: string, label: string]> = {
  days: f => (f.streak >= 5 ? [String(f.streak), 'days in a row'] : [String(f.days), plural(f.days, 'day')]),
  tools: f => [String(f.tools.n), 'AI tools'],
  helpers: f => [String(f.helpers), 'helpers at once'],
  word: f => [number(f.oneWord), 'steps from 1 word'],
  merged: f => [number(f.merged), 'PRs merged'],
  round: f => [String(f.round), 'days, 24 hours'],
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
