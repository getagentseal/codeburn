/// What could have cost less, and what already goes well.

import type { MenubarPayload } from './payload'
import { type CurrencyState, USD, formatShortCurrency } from './currency'
import { forecast, weekChange } from './history'
import { t } from './i18n'

/// Rough price of a million tokens, weighted towards the mid-size models.
const USD_PER_MILLION_TOKENS = 9

export const tokensWorth = (usd: number): number => (usd / USD_PER_MILLION_TOKENS) * 1_000_000

export function signals({ current, history }: MenubarPayload, currency: CurrencyState): { wins: string[]; risks: string[] } {
  const { cacheHitPercent: cache, oneShotRate } = current
  const wins: string[] = []
  const risks: string[] = []

  if (cache >= 80) wins.push(t('%lld%% of what was sent came from cache', Math.round(cache)))
  else if (cache > 0 && cache < 50) risks.push(t('Only %lld%% of what was sent came from cache', Math.round(cache)))

  if (oneShotRate != null) {
    const percent = Math.round(oneShotRate * 100)
    if (oneShotRate >= 0.75) wins.push(t('%lld%% of edits were right the first time', percent))
    else if (oneShotRate < 0.5) risks.push(t('Only %lld%% of edits were right the first time', percent))
  }

  const change = weekChange(history.daily) ?? 0
  if (change < -10) wins.push(t('Spend down %lld%% vs the 7 days before', Math.round(-change)))
  else if (change > 25) risks.push(t('Spend up %lld%% vs the 7 days before', Math.round(change)))

  // A month that was only partly recorded is nothing to compare with.
  const { projection, previousMonthTotal: previous, isPreviousMonthWhole } = forecast(history.daily)
  if (previous && isPreviousMonthWhole && projection > previous * 1.3) {
    risks.push(t('On pace for %1$@ this month (+%2$lld%% vs last)', formatShortCurrency(projection, currency), Math.round((projection / previous - 1) * 100)))
  }
  return { wins, risks }
}

export function hasSavings(payload: MenubarPayload): boolean {
  const { optimize, current } = payload
  const { wins, risks } = signals(payload, USD)
  return optimize.topFindings.length > 0 || optimize.savingsUSD > 0
    || (current.retryTax?.totalUSD ?? 0) > 0 || (current.routingWaste?.totalSavingsUSD ?? 0) > 0
    || wins.length > 0 || risks.length > 0
}
