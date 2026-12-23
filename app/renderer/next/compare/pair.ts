import { t } from '../../i18n'
import { formatMoney, isEstimatedCost, leastMoney, shortMoney } from '../../lib/format'
import type { CategoryComparison, ComparePrompts, ModelStats, PromptCosts, PromptSession } from '../../lib/types'
import { kindOfWork } from '../names'
import { fineMoney } from '../sessions/why'
import { percentText, unnamedText } from '../text'

/** Under five sessions a typical cost says nothing, and under twenty edits a share of them doesn't either. */
export const ENOUGH_SESSIONS = 5
const ENOUGH_EDITS = 20
/** Closer than this, neither is better. */
const CLOSE = 0.1
const CLOSE_POINTS = 5

export type Side = 'a' | 'b'
export type Better = Side | 'close'
export type Pair<T> = Record<Side, T>

export const SIDES = ['a', 'b'] as const
export const COLORS: Pair<string> = { a: 'var(--series-1)', b: 'var(--series-2)' }

export const amountText = (cost: number, guess = false) => `${guess && cost > 0 ? '~' : ''}${fineMoney(cost)}`
/** A short name stays on one line of a title. */
export const unbroken = (name: string) => name.length > 20 ? name : name.replaceAll('-', '\u2011').replaceAll(' ', '\u00a0')
export const sum = <T>(list: readonly T[], of: (item: T) => number) => list.reduce((total, item) => total + of(item), 0)

// --- which two ---

const STORAGE_KEY = 'codeburn.compareModels.v1'

export function readPair(): Pair<string> | null {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? 'null') as Partial<Pair<unknown>> | null
    return typeof saved?.a === 'string' && typeof saved.b === 'string' ? { a: saved.a, b: saved.b } : null
  } catch { return null }
}

export function keepPair(pair: Pair<string>): void {
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(pair)) } catch { /* storage can be unavailable */ }
}

/** The chosen two where these days have them, else the ones used for the most edits. Other pages know a model by its name. */
export function pairOf(models: ModelStats[], chosen: Pair<string> | null): Pair<string> | null {
  const find = (chosen: string | undefined) => (models.find(model => model.model === chosen) ?? models.find(model => chosen && model.name === chosen))?.model
  // The list is by cost, where an imported bill can come first. It says nothing about the work, so there is nothing to compare.
  const used = [...models].sort((a, b) => b.editTurns - a.editTurns)
  const next = (not: string | undefined) => used.find(model => model.model !== not)?.model
  const b = find(chosen?.b), first = find(chosen?.a)
  const a = first && first !== b ? first : next(b)
  const other = b ?? next(a)
  return a && other ? { a, b: other } : null
}

/** Names as other pages write them. Two versions can share one, which then goes by its id. */
export function namesOf(models: ModelStats[]): Map<string, string> {
  const used = new Map<string, number>()
  for (const { name } of models) if (name) used.set(name, (used.get(name) ?? 0) + 1)
  return new Map(models.map(({ model, name }) => [model, name && used.get(name) === 1 ? name : model]))
}

// --- the same kind of work ---

/** A kind of work both did enough of. */
export type Shared = { category: string; name: string; value: Pair<number>; count: Pair<number>; better: Better }

export function cheaper(a: number, b: number): Better {
  const low = Math.min(a, b), high = Math.max(a, b)
  if (high <= 0 || high < low * (1 + CLOSE) || fineMoney(a) === fineMoney(b)) return 'close'
  return a < b ? 'a' : 'b'
}

/** How close two costs are of which neither is called cheaper. The kinds of work can be close where the whole isn't. */
export function closeText({ a, b }: Pair<number>): string {
  if (cheaper(a, b) !== 'close') return t('next.compare.cheaper.most')
  return t('next.compare.cheaper.close', { by: Math.max(a, b) < Math.min(a, b) * (1 + CLOSE) ? percentText(CLOSE) : leastMoney() })
}

/** Shares of edits, by the percents that are shown. */
export function steadier(a: number, b: number): Better {
  const by = Math.round(a * 100) - Math.round(b * 100)
  return Math.abs(by) < CLOSE_POINTS ? 'close' : by > 0 ? 'a' : 'b'
}

const enough = (costs: PromptCosts) => costs.sessions >= ENOUGH_SESSIONS && costs.typical !== null

export function sharedPrompts({ kinds }: ComparePrompts): Shared[] {
  return kinds.filter(kind => enough(kind.a) && enough(kind.b)).map(({ category, name, a, b }) => ({
    category, name: kindOfWork(name), value: { a: a.typical!, b: b.typical! }, count: { a: a.prompts, b: b.prompts }, better: cheaper(a.typical!, b.typical!),
  }))
}

export function sharedEdits(categories: CategoryComparison[], nameOf: (category: string) => string): Shared[] {
  return categories.filter(row => row.editTurnsA >= ENOUGH_EDITS && row.editTurnsB >= ENOUGH_EDITS && row.oneShotRateA !== null && row.oneShotRateB !== null).map(row => {
    const value = { a: row.oneShotRateA! / 100, b: row.oneShotRateB! / 100 }
    return { category: row.category, name: nameOf(row.category), value, count: { a: row.editTurnsA, b: row.editTurnsB }, better: steadier(value.a, value.b) }
  })
}

const weight = (row: Shared) => row.count.a + row.count.b

/** Both over the same mix of work, each kind with the weight it has in what they did together. One of them is only
 *  better when most of that work says so. */
export function answerOf(rows: Shared[], judge: (a: number, b: number) => Better): { value: Pair<number>; better: Better | 'mixed' } | null {
  const all = sum(rows, weight)
  if (!all) return null
  const value = { a: sum(rows, row => weight(row) * row.value.a) / all, b: sum(rows, row => weight(row) * row.value.b) / all }
  const won = (side: Side) => sum(rows.filter(row => row.better === side), weight)
  const lead = judge(value.a, value.b)
  if (lead !== 'close' && won(lead) > all / 2) return { value, better: lead }
  return { value, better: won('a') && won('b') ? 'mixed' : 'close' }
}

/** Who is better in how many of them. */
export function winsOf(rows: Shared[]): { side: Side; wins: number } | null {
  const [a, b] = SIDES.map(side => rows.filter(row => row.better === side).length)
  return a === b ? null : a > b ? { side: 'a', wins: a } : { side: 'b', wins: b }
}

/** The part of all prompts that is in kinds of work both did enough of. */
export function sharedPart({ kinds }: ComparePrompts, rows: Shared[]): number {
  const all = sum(kinds, kind => kind.a.prompts + kind.b.prompts)
  return all ? sum(rows, weight) / all : 0
}

export const priceless = ({ kinds }: ComparePrompts, side: Side) => sum(kinds, kind => kind[side].prompts) === 0 && sum(kinds, kind => kind[side].unpriced) > 0
export const guessed = ({ kinds }: ComparePrompts, side: Side) => isEstimatedCost(sum(kinds, kind => kind[side].cost), sum(kinds, kind => kind[side].estimated))

// --- one session at a time ---

export function middleOf(values: number[]): number | null {
  const sorted = [...values].sort((x, y) => x - y), half = sorted.length >> 1
  if (!sorted.length) return null
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2
}

/** Its title or first prompt, else where it ran. */
export const sessionName = (session: Pick<PromptSession, 'name' | 'sessionId' | 'provider' | 'place'>, toolName: (id: string) => string) => session.name || unnamedText(session.sessionId, toolName(session.provider), session.place)

export const perPrompt = (session: PromptSession) => session.cost / session.prompts

/** What a prompt costs in the middle one of the sessions. */
export function typicalSession(list: PromptSession[]): number | null {
  return list.length < ENOUGH_SESSIONS ? null : middleOf(list.map(perPrompt))
}

// --- what they were used for ---

const KINDS_SHOWN = 5
/** So much of their work has to be alike to call it the same. */
const MUCH = 0.88

export type Mix = { rows: Array<{ category: string | null; name: string | null; share: Pair<number> }>; alike: boolean }

export function mixOf({ kinds }: ComparePrompts): Mix | null {
  const count = (costs: PromptCosts) => costs.prompts + costs.unpriced
  const all = { a: sum(kinds, kind => count(kind.a)), b: sum(kinds, kind => count(kind.b)) }
  if (!all.a || !all.b) return null
  const rows: Mix['rows'] = kinds.map(kind => ({ category: kind.category, name: kind.name, share: { a: count(kind.a) / all.a, b: count(kind.b) / all.b } }))
    .sort((x, y) => y.share.a + y.share.b - x.share.a - x.share.b)
  const alike = sum(rows, row => Math.min(row.share.a, row.share.b)) >= MUCH
  if (rows.length > KINDS_SHOWN + 1) {
    const rest = rows.splice(KINDS_SHOWN)
    rows.push({ category: null, name: null, share: { a: sum(rest, row => row.share.a), b: sum(rest, row => row.share.b) } })
  }
  return { rows, alike }
}

// --- axes ---

const STEPS = [[1, 2, 5], [1, 1.5, 2, 3, 5, 7], [1, 1.2, 1.4, 1.6, 1.8, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9]]

/** Amounts on an axis where every step is the same number of times as much: what costs twice as much is always as
 *  far away. `rate` is the shown currency's, for round names. */
export function timesScale(amounts: number[], rate: number): { at: (amount: number) => number; ticks: Array<{ at: number; text: string }> } | null {
  const paid = amounts.filter(amount => amount > 0)
  if (!paid.length) return null
  const middle = Math.sqrt(Math.min(...paid) * Math.max(...paid)), wide = Math.max(1.6, Math.max(...paid) / Math.min(...paid) * 1.12)
  const low = middle / Math.sqrt(wide), high = middle * Math.sqrt(wide)
  const at = (amount: number) => amount <= low ? 0 : Math.min(1, Math.log(amount / low) / Math.log(high / low))
  let ticks: Array<{ at: number; text: string }> = []
  for (const steps of STEPS) {
    ticks = []
    for (let ten = Math.floor(Math.log10(low * rate)); ten <= Math.ceil(Math.log10(high * rate)); ten++) for (const step of steps) {
      const amount = step * 10 ** ten / rate, text = shortMoney(amount)
      if (amount >= low && amount <= high && text !== formatMoney(0) && text !== ticks.at(-1)?.text) ticks.push({ at: at(amount), text })
    }
    if (ticks.length >= 3) break
  }
  const every = Math.ceil(ticks.length / 5)
  return { at, ticks: ticks.filter((_, i) => i % every === 0) }
}
