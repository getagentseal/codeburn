import type { Language } from '../languages/language.js'
import type { Month, Recap, RecapData, RecapFacts } from '../types.js'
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

const NAME = 18

/** The one that is in the list most often. */
function mostOf(tools: string[]) {
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool, (counts.get(tool) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

/** The months with work, as far back as nothing is missing. */
function monthsOf(days: RecapData['days'], main: Record<string, string>, nameOf: (tool: string) => string): Month[] {
  const known = days.filter(([day]) => main[day])
  return [...new Set(known.map(([day]) => day.slice(0, 7)))].map(month => {
    const active = known.filter(([day]) => day.startsWith(month))
    const tool = mostOf(active.map(([day]) => main[day]))
    const steps = active.reduce((sum, [, n]) => sum + n, 0) / active.length
    const [year, number] = month.split('-').map(Number)
    return { at: 12 * year + number, month: number, tool, toolName: nameOf(tool), days: active.length, steps }
  })
}

/** Compares the first month with enough days with the last month or the one before. Less than double is no story. */
function growthOf(all: Month[]): Recap['growth'] {
  const months = all.filter(({ days }) => days >= 10)
  const latest = months[months.length - 1]
  if (months.length < 2 || all[all.length - 1].at - latest.at > 1) return null
  const times = Math.floor(latest.steps / months[0].steps)
  return times >= 2 ? { from: months[0], times, months } : null
}

/** Makes the data of one person safe to draw: what they do not have is 0, '' or an empty list. */
export function prepare(data: RecapData, language: Language, logos: Recap['logos'] = {}): Recap {
  const { days, facts } = data
  // without a prototype, because a model may be called "constructor"
  const weeks = data.weeks.map(([week, models]): Recap['weeks'][number] => [week, Object.assign(Object.create(null), models)])
  const steps = days
    .map(([, n]) => n)
    .filter(Boolean)
    .sort((a, b) => a - b)
  const merges = new Map(data.merges.filter(([, n]) => n > 0))
  const firstMerge = days.findIndex(([day]) => merges.has(day))
  const names = new Map(facts.tools.top.map(([id, name]) => [id, short(name, NAME)]))
  const nameOf = (tool: string) => names.get(tool) ?? tool
  const tools: RecapFacts['tools'] = { ...facts.tools, top: facts.tools.top.slice(0, 9).map(([id, , n]) => [id, nameOf(id), n]) }
  const earned = titles({ ...facts, tools }, data.hours, language)
  const whole = facts.span > MONTH ? facts.year : null
  const main = mostOf(Object.values(facts.tools.main))
  const months = monthsOf(days, facts.tools.main, nameOf)
  const switches = months.filter(({ tool }, i) => tool !== months[i - 1]?.tool)
  const share = facts.edits >= 40 ? Math.round((100 * facts.firstTime) / facts.edits) : 0
  // some tools never tell about repairs, so 100 of 100 would only mean that nobody counted
  const right = share >= 60 && share < 100 ? share : 0
  const kept = new Map<string, unknown>()
  return {
    ...facts,
    language,
    title: language.film.title(whole),
    whole,
    streak: facts.streak >= 5 ? facts.streak : 0,
    boss: facts.boss && { talk: facts.boss.talk, work: facts.boss.work.split(' and ') },
    titles: earned,
    who: earned[0],
    model: weeks.length ? short(facts.model, 22) : '',
    modelId: facts.model,
    modelLogo: makerOf(facts.model),
    tools,
    all: days,
    main: main && main === tools.top[0]?.[0] ? { id: main, name: nameOf(main) } : null,
    months,
    switches,
    other: switches.find(({ tool }) => tool !== main),
    growth: growthOf(months),
    right,
    logos,
    rank: days.map(([, n]) => (n ? (steps.lastIndexOf(n) + 1) / steps.length : 0)),
    weeks: weeks.length === 1 ? [weeks[0], weeks[0]] : weeks, // a band needs two points
    hours: data.hours,
    mergeDays: firstMerge < 0 ? [] : days.slice(firstMerge).map(([day]) => merges.get(day) ?? 0),
    best: facts.bestMerge?.n ?? 0,
    once<T>(key: string, make: () => T) {
      if (!kept.has(key)) kept.set(key, make())
      return kept.get(key) as T
    },
  }
}
