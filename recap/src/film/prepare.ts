import type { Recap, RecapData } from '../types.js'
import { MONTH, short } from './math.js'
import { titles } from './titles.js'

const MAKERS: [model: RegExp, tool: string][] = [
  [/opus|sonnet|haiku|fable|claude/i, 'claude'],
  [/gpt|codex/i, 'codex'],
  [/gemini/i, 'gemini'],
  [/kimi/i, 'kimicode'],
  [/grok/i, 'grokbot'],
  [/qwen/i, 'qwen'],
]
/** Whose logo stands beside a model, as a provider id. */
export const makerOf = (model: string) => MAKERS.find(([pattern]) => pattern.test(model))?.[1]

/** Makes the data of one person safe to draw: what they do not have is 0, '' or an empty list. */
export function prepare(data: RecapData, logos: Recap['logos'] = {}): Recap {
  const { days, facts } = data
  // without a prototype, because a model may be called "constructor"
  const weeks = data.weeks.map(([week, models]): Recap['weeks'][number] => [week, Object.assign(Object.create(null), models)])
  const steps = days
    .map(([, n]) => n)
    .filter(Boolean)
    .sort((a, b) => a - b)
  const merges = new Map(data.merges.filter(([, n]) => n > 0))
  const firstMerge = days.findIndex(([day]) => merges.has(day))
  const earned = titles(facts, data.hours)
  const kept = new Map<string, unknown>()
  return {
    ...facts,
    title: facts.span > MONTH ? `My ${facts.year}` : 'My 30 days',
    titles: earned,
    who: earned[0],
    model: weeks.length ? short(facts.model, 22) : '',
    modelId: facts.model,
    modelLogo: makerOf(facts.model),
    tools: { ...facts.tools, top: facts.tools.top.slice(0, 9).map(([id, name, n]) => [id, short(name, 18), n]) },
    all: days,
    logos,
    rank: days.map(([, n]) => (n ? steps.indexOf(n) / Math.max(1, steps.length - 1) : 0)),
    weeks: weeks.length === 1 ? [weeks[0], weeks[0]] : weeks, // a band needs two points
    hours: data.hours,
    mergeDays: firstMerge < 0 ? [] : days.slice(firstMerge).map(([day]) => merges.get(day) ?? 0),
    mergeSet: new Set(merges.keys()),
    roundSet: new Set(data.roundDays),
    helperDay: data.helperDay,
    best: facts.bestMerge?.n ?? 0,
    once<T>(key: string, make: () => T) {
      if (!kept.has(key)) kept.set(key, make())
      return kept.get(key) as T
    },
  }
}
