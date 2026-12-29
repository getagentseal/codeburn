/// Currency formatting that mirrors the macOS app's Double.asCurrency / asCompactCurrency.
/// The Rust backend hands us { code, symbol, rate } so the frontend stays dumb about FX --
/// it just multiplies and renders.

export type CurrencyState = {
  code: string
  symbol: string
  rate: number
}

export const USD: CurrencyState = { code: 'USD', symbol: '$', rate: 1 }

/// SupportedCurrency in mac/.../AppStore.swift, in its order.
export const CURRENCY_CODES = [
  'USD', 'GBP', 'EUR', 'AUD', 'CAD', 'NZD', 'JPY', 'CNY', 'CHF', 'INR',
  'BRL', 'SEK', 'SGD', 'HKD', 'KRW', 'MXN', 'ZAR', 'DKK', 'RON', 'RUB',
] as const

/// Only the settings window spells the currency out; the footer picker stays on the code.
export const CURRENCY_NAMES: Record<string, string> = {
  USD: 'US Dollar',
  GBP: 'British Pound',
  EUR: 'Euro',
  AUD: 'Australian Dollar',
  CAD: 'Canadian Dollar',
  NZD: 'New Zealand Dollar',
  JPY: 'Japanese Yen',
  CNY: 'Chinese Yuan',
  CHF: 'Swiss Franc',
  INR: 'Indian Rupee',
  BRL: 'Brazilian Real',
  SEK: 'Swedish Krona',
  SGD: 'Singapore Dollar',
  HKD: 'Hong Kong Dollar',
  KRW: 'South Korean Won',
  MXN: 'Mexican Peso',
  ZAR: 'South African Rand',
  DKK: 'Danish Krone',
  RON: 'Romanian Leu',
  RUB: 'Russian Ruble',
}

/// With thousands separators.
export function formatCurrency(usdAmount: number, currency: CurrencyState): string {
  const converted = usdAmount * currency.rate
  const parts = converted.toFixed(2).split('.')
  const whole = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${currency.symbol}${whole}.${parts[1]}`
}

/// Same rule as the CLI (src/format.ts isEstimatedCost): `~` once the estimated
/// portion is at least 1% of the figure, unless `shown` reads as zero.
export function isEstimatedCost(cost: number, estimatedCostUSD: number | undefined, shown: string): boolean {
  const estimated = estimatedCostUSD ?? 0
  return estimated > 0 && estimated >= cost * 0.01 && /[1-9]/.test(shown)
}

/// Without grouping.
export function formatCompactCurrency(usdAmount: number, currency: CurrencyState): string {
  return `${currency.symbol}${(usdAmount * currency.rate).toFixed(2)}`
}

/// For rows and tabs: no cents from 1,000 on, millions from a million on.
export function formatShortCurrency(usdAmount: number, currency: CurrencyState): string {
  const converted = usdAmount * currency.rate
  const size = Math.abs(converted)
  if (size >= 999_999_995) return `${currency.symbol}${(converted / 1_000_000_000).toFixed(2)}B`
  if (size >= 999_999.5) return `${currency.symbol}${(converted / 1_000_000).toFixed(2)}M`
  if (size >= 999.995) return `${currency.symbol}${formatCount(Math.round(converted))}`
  return `${currency.symbol}${converted.toFixed(2)}`
}

/// "15.5M", "980K", "742".
export function formatTokens(n: number, thousandsDigits = 0): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(thousandsDigits)}K`
  return `${Math.round(n)}`
}

/// "1,204".
export const formatCount = (n: number): string => n.toLocaleString('en-US')

/// Every digit below a million, "15.5M" from there on.
export const formatShortCount = (n: number): string => (n < 1_000_000 ? formatCount(n) : formatTokens(n))

const BADGE_THOUSAND = 1_000
const BADGE_MILLION = 1_000_000

/// The spend string drawn into the tray icon. Budget is a 16px-wide pixel grid, so at most
/// four glyph slots: "$9.5", "$87", "142", "1.2K", "12K", "0.1M". The `$` only fits when
/// there are two digits or fewer, and only USD has a glyph in the icon font.
export function trayBadgeText(usdAmount: number, currency: CurrencyState): string {
  const v = Math.max(0, usdAmount * currency.rate)
  const symbol = currency.code === 'USD' ? '$' : ''
  // Thresholds sit at the rounding boundary of the format above them, so "9.96" becomes
  // "$10" rather than "$10.0" and "999.7" becomes "1.0K" rather than "1000".
  if (v < 9.95) return `${symbol}${v.toFixed(1)}`
  if (v < 99.5) return `${symbol}${Math.round(v)}`
  if (v < 999.5) return `${Math.round(v)}`
  if (v < 9_950) return `${(v / BADGE_THOUSAND).toFixed(1)}K`
  if (v < 999_500) return `${Math.round(v / BADGE_THOUSAND)}K`
  return `${(v / BADGE_MILLION).toFixed(1)}M`
}
