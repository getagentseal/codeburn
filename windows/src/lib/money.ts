import { createContext, useContext } from 'react'

import { USD, formatCompactCurrency, formatCurrency, formatShortCurrency } from './currency'

/// The currency every amount of the popover is written in.
export const Currency = createContext(USD)

export function useMoney() {
  const currency = useContext(Currency)
  return {
    currency,
    /// "$12,345.67"
    full: (usd: number) => formatCurrency(usd, currency),
    /// "$12,346", "$1.23M"
    short: (usd: number) => formatShortCurrency(usd, currency),
    /// "$12345.67"
    plain: (usd: number) => formatCompactCurrency(usd, currency),
  }
}
