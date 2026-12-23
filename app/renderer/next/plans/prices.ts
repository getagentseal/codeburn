import { toShown } from '../../lib/format'
import type { JsonPlanSummary, PlanId } from '../../lib/types'

/** US list prices in dollars a month, and the month they were looked up in. The amounts are those of src/plans.ts,
 *  which the app can't import: a test holds the two together. */
export const LIST_PRICES: Partial<Record<PlanId, { usd: number; from: string }>> = {
  'claude-pro': { usd: 20, from: '2026-04' },
  'claude-max-5x': { usd: 100, from: '2026-04' },
  'claude-max': { usd: 200, from: '2026-04' },
  'cursor-pro': { usd: 20, from: '2026-04' },
  supergrok: { usd: 30, from: '2026-06' },
  'supergrok-heavy': { usd: 300, from: '2026-06' },
  'google-ai-pro': { usd: 19.99, from: '2026-10' },
  'google-ai-ultra-5x': { usd: 99.99, from: '2026-10' },
  'google-ai-ultra-20x': { usd: 199.99, from: '2026-10' },
}

/** The names that say which plan it is. "Max" or "Google AI Ultra" alone could be either of two. */
const NAMED: Record<string, PlanId> = {
  'claude|pro': 'claude-pro', 'claude|max 5x': 'claude-max-5x', 'claude|ultra': 'claude-max',
  'gemini|google ai pro': 'google-ai-pro', 'antigravity|google ai pro': 'google-ai-pro',
  'grokbot|supergrok': 'supergrok', 'grokbot|supergrok heavy': 'supergrok-heavy',
}

/** In the shown currency. `from` is the month of a list price and `plan` the one it is for, both absent for a price that was typed in. */
export type Price = { amount: number; from?: string; plan?: PlanId; free?: true }

/** What was typed in, by the tool and the name of its plan: another plan has another price. */
export type Typed = Record<string, { amount: number; currency: string }>

const KEY = 'codeburn.planPrices'
export const priceKey = (tool: string, label: string | null) => `${tool}|${label?.trim().toLowerCase() ?? ''}`

export function readPrices(): Typed {
  try {
    const kept: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '{}')
    if (!kept || typeof kept !== 'object') return {}
    return Object.fromEntries(Object.entries(kept as Typed).filter(([, price]) => Number.isFinite(price?.amount) && price.amount >= 0 && typeof price.currency === 'string'))
  } catch {
    return {}
  }
}

export function writePrices(prices: Typed): void {
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(prices)) } catch { /* It holds until the app is closed. */ }
}

/** "20", "19.99" or "19,99", in a currency nobody pays a million of. Null for anything else. */
export function amountOf(text: string): number | null {
  const plain = text.trim().replace(/^[^\d.,-]+|[^\d.,]+$/g, '')
  const value = /^\d{1,9}([.,]\d{1,2})?$/.test(plain) ? Number(plain.replace(',', '.')) : /^\d{1,3}([.,]\d{3})+$/.test(plain) ? Number(plain.replace(/[.,]/g, '')) : NaN
  return Number.isNaN(value) ? null : value
}

/** What a plan costs in a month: what the person typed, or what the app knows from its name or its choice in Settings. */
export function priceOf(tool: string, label: string | null, preset: JsonPlanSummary | undefined, typed: Typed, currency: string | undefined): Price | null {
  const own = typed[priceKey(tool, label)]
  if (own && own.currency === currency) return { amount: own.amount, ...(own.amount === 0 ? { free: true as const } : {}) }
  if (/^free\b/i.test(label?.trim() ?? '')) return { amount: 0, free: true }
  const named = NAMED[priceKey(tool, label)], known = LIST_PRICES[named]
  if (known) return { amount: toShown(known.usd), from: known.from, plan: named }
  return preset ? { amount: preset.budget, from: LIST_PRICES[preset.id]?.from, plan: preset.id } : null
}
