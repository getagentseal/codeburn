// Renderer-only daily budget setting (localStorage `codeburn.dailyBudget`).
// A 'usd' cap is raw-USD (compared against history.daily cost, then displayed
// via the currency-aware formatUsd); a 'tokens' cap counts input+output tokens.

import { localDateKey } from './period'
import type { MenubarPayload } from './types'

export type DailyBudget = { kind: 'usd' | 'tokens'; value: number }

/** Parse the persisted budget, returning null when absent or malformed. */
export function readDailyBudget(): DailyBudget | null {
  let raw: string | null = null
  try { raw = globalThis.localStorage?.getItem('codeburn.dailyBudget') ?? null } catch { return null }
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<DailyBudget>
    if ((parsed.kind === 'usd' || parsed.kind === 'tokens') && typeof parsed.value === 'number' && Number.isFinite(parsed.value) && parsed.value > 0) {
      return { kind: parsed.kind, value: parsed.value }
    }
  } catch { /* malformed JSON */ }
  return null
}

const CLOSED_KEY = 'codeburn.dailyBudget.dismissed'

/** How far today is into the budget. Null below 80%, without a budget, or once
 *  it was closed for today. */
export function dailyBudgetUse(payload: MenubarPayload | null, provider: string): { budget: DailyBudget; used: number; percent: number } | null {
  const budget = readDailyBudget()
  if (!budget || !payload) return null

  // Token totals in history.daily are zeroed under a specific-provider filter
  // (only cost is per-provider), so a token cap can only be evaluated honestly on
  // the all-providers view; otherwise we'd compare usage against a false zero.
  if (budget.kind === 'tokens' && provider !== 'all') return null

  const todayKey = localDateKey(new Date())
  let closed: string | null = null
  try { closed = globalThis.localStorage?.getItem(CLOSED_KEY) ?? null } catch { /* storage can be unavailable */ }
  if (closed === todayKey) return null

  // Today's entry may be absent when there has been no activity yet: that's 0 used.
  const entry = (payload.combined?.daily ?? payload.history.daily).find(day => day.date === todayKey)
  const used = budget.kind === 'usd'
    ? entry?.cost ?? 0
    : entry ? entry.inputTokens + entry.outputTokens : 0
  const percent = (used / budget.value) * 100
  return percent < 80 || (percent < 100 && closed === `${todayKey} near`) ? null : { budget, used, percent }
}

/** For the rest of the day, or with `near` until the budget is used up. */
export function closeDailyBudget(near = false): void {
  try { globalThis.localStorage?.setItem(CLOSED_KEY, `${localDateKey(new Date())}${near ? ' near' : ''}`) } catch { /* storage can be unavailable */ }
}
