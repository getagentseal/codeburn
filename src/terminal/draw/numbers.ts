/// How amounts, shares and times read on the new screens. Costs come in as US dollars.

import { textWidth } from './text.js'

/// Kept, because making one takes far longer than using it, and a long list asks for hundreds in each frame.
const formats = new Map<number, Intl.NumberFormat>()

function grouped(value: number, digits = 0): string {
  let format = formats.get(digits)
  if (!format) formats.set(digits, format = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }))
  return format.format(value)
}

function scaled(value: number, unit: string): string {
  return `${value.toFixed(value >= 99.95 ? 0 : value >= 9.995 ? 1 : 2)}${unit}`
}

export type Money = {
  /// Units of the shown currency in one US dollar.
  rate: number
  /// Every digit: $1,013, $12.40, <$0.01
  full: (usd: number) => string
  /// From 100,000 up a short form: $124K, $1.24M
  short: (usd: number) => string
  /// The full amount when it fits, else the short one.
  fit: (usd: number, room: number, measure?: (text: string) => number) => string
}

export function createMoney({ symbol, rate, digits }: { symbol: string; rate: number; digits: number }): Money {
  const smallest = 10 ** -digits
  const full = (usd: number): string => {
    const value = usd * rate
    if (value > 0 && value < smallest / 2) return `<${symbol}${grouped(smallest, digits)}`
    return symbol + grouped(value, value >= 999.995 ? 0 : digits)
  }
  const short = (usd: number): string => {
    const value = usd * rate
    if (value < 99_999.5) return full(usd)
    return symbol + (value >= 999.5e6 ? scaled(value / 1e9, 'B') : value >= 999_500 ? scaled(value / 1e6, 'M') : scaled(value / 1e3, 'K'))
  }
  const fit = (usd: number, room: number, measure = textWidth): string => measure(full(usd)) <= room ? full(usd) : short(usd)
  return { rate, full, short, fit }
}

export const count = (value: number): string => grouped(value)
export const plural = (value: number, word: string): string => `${count(value)} ${word}${value === 1 ? '' : 's'}`

export function compact(value: number): string {
  if (value >= 999.95e6) return `${(value / 1e9).toFixed(1)}B`
  if (value >= 999_950) return `${(value / 1e6).toFixed(1)}M`
  return value >= 1e3 ? `${(value / 1e3).toFixed(1)}K` : `${Math.round(value)}`
}

/// Calls and the like: every digit up to a million.
export const countOrCompact = (value: number): string => value >= 1e6 ? compact(value) : count(value)

export function percent(share: number): string {
  if (share > 0 && share < 0.01) return '<1%'
  return share < 1 && share > 0.995 ? '>99%' : `${Math.round(share * 100)}%`
}

export function duration(minutes: number): string {
  const whole = Math.round(minutes)
  if (whole < 1) return '<1 min'
  if (whole < 60) return `${whole} min`
  const hours = Math.floor(whole / 60)
  if (hours >= 48) return `${Math.floor(hours / 24)} days`
  return whole % 60 ? `${hours} h ${whole % 60} min` : `${hours} h`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const two = (value: number): string => String(value).padStart(2, '0')

/// A stored day (YYYY-MM-DD) as a local date.
export function dateOf(day: string): Date {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year!, month! - 1, date!)
}

export const dayKey = (date: Date): string => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
export const clock = (date: Date): string => `${two(date.getHours())}:${two(date.getMinutes())}`
export const weekday = (date: Date): string => DAYS[date.getDay()]!
export const dayMonth = (date: Date): string => `${date.getDate()} ${MONTHS[date.getMonth()]}`
export const hourLabel = (hour: number): string => `${two(hour)}:00`

/// "19:52" today, "Thu 19:40" within a week, "31 Dec" beyond.
export function moment(date: Date, now: Date): string {
  if (dayKey(date) === dayKey(now)) return clock(date)
  return Math.abs(date.getTime() - now.getTime()) < 6 * 86_400_000 ? `${weekday(date)} ${clock(date)}` : dayMonth(date)
}

/// The same without the hour, for narrow places.
export function shortMoment(date: Date, now: Date): string {
  const text = moment(date, now)
  return /^\D+ \d\d:\d\d$/.test(text) ? weekday(date) : text
}
