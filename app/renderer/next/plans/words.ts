import { localeTag, t } from '../../i18n'
import { formatMoney, toUsd } from '../../lib/format'
import type { Price } from './prices'
import { timesOf, type Work } from './rules'

/** Whole sentences one after the other, and names in a row, with the marks of the language. */
export const sentences = (parts: Array<string | false | undefined>) => parts.filter(Boolean).join(t('next.plans.stop'))
export const inRow = (names: string[]) => names.join(t('next.plans.comma'))

/** Room for a mark of an axis, in pixels. Chinese, Japanese and Korean letters are twice as wide. */
export const roomOf = (text: string) => [...text].reduce((sum, letter) => sum + (letter > '\u2e80' ? 13 : 7), 12)

/** Amounts of this page come in the shown currency. */
export const shownText = (amount: number, rounded = false) => formatMoney(toUsd(amount), rounded)
export const workText = (work: Work) => `${work.estimated ? '~' : ''}${shownText(work.cost)}`

const monthText = (month: string) => new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1).toLocaleDateString(localeTag(), { month: 'short', year: 'numeric' })

export function priceText(price: Price | null, short = false): string {
  if (!price) return t('next.plans.price.none')
  if (price.free) return t('next.plans.price.free')
  const amount = shownText(price.amount, true)
  if (!price.from) return t('next.plans.price.month', { price: amount })
  return short ? t('next.plans.price.short', { price: amount }) : t('next.plans.price.list', { price: amount, month: monthText(price.from) })
}

export const timesText = (work: number, price: number) => timesOf(work, price).toLocaleString(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
