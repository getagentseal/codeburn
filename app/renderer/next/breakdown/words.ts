import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import { providerLabel, toolOf } from '../../lib/providers'
import type { MenubarPayload } from '../../lib/types'
import { kindOfWork } from '../names'
import { costText, percentText } from '../text'
import { changeOf, isUse, type By, type Item, type Unit, type Use } from './rows'

export const wholeText = (n: number) => n.toLocaleString(localeTag())

/** A folder with its home as "~". */
const folderText = (path: string) => path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/, '~')

/** What a folder itself is called. All temporary folders are one and have no such name. */
export const endOf = (path: string) => path.startsWith('@') ? undefined : path.split(/[\\/]/).pop() || undefined

export function nameText(by: By, name: string | null, project?: string): string {
  if (name === null) return t('next.over.unknown')
  // Commands keep the id their tool had when they were recorded.
  if (by === 'command') { const [id, rest] = name.split(':', 2); return rest && toolOf(id!) !== id ? `${rest} (${providerLabel(toolOf(id!))})` : name }
  if (by === 'work') return kindOfWork(name)
  // All temporary folders are one, under the name of their project.
  return by !== 'folder' ? name : name.startsWith('@') ? project ?? name : folderText(name)
}

export const unitText = (unit: Unit, value: number, guess = false) => unit === 'cost' ? costText(value, guess) : unit === 'tokens' ? formatCompact(value) : wholeText(value)

const NOUNS: Record<Use, string> = { command: 'call', skill: 'time', server: 'call', helper: 'run' }
/** "12 calls". */
export const usesText = (by: Use, count: number) => formatCount(count, NOUNS[by])

/** What amounts are headed with. */
export const unitName = (by: By, unit: Unit) => isUse(by) ? t(`next.breakdown.uses.${by}`) : t(unit === 'cost' ? 'next.over.cost' : 'next.over.tokens')

export type Amount = { text: string; /** Why there are words in place of an amount. */ why?: string }

/** "$12.00", or why there is no amount: nobody knows the price, or it cost nothing. */
export function amountOf(by: By, unit: Unit, item: Item, { current, overview }: MenubarPayload): Amount {
  if (unit !== 'cost' || item.value > 0) return { text: unitText(unit, item.value, isEstimatedCost(item.value, item.estimated)) }
  const models = by === 'model' ? [item.name] : (item.detail?.in.model?.top ?? []).map(([index]) => overview?.breakdown?.names[index])
  if (current.unpricedModels?.some(({ model }) => models.includes(model))) return { text: t('next.sess.unpriced'), why: t('next.sess.unpriced.hint') }
  if (current.localModelSavings?.byModel.some(({ name }) => models.includes(name))) return { text: t('next.sess.free'), why: t('next.sess.free.hint') }
  return { text: formatMoney(0) }
}

/** "+66%", "14×", "New", or nothing. */
export function shiftText(item: Item): string {
  const change = changeOf(item)
  if (!change) return ''
  if (change.kind !== 'by') return t(`next.breakdown.change.${change.kind}`)
  if (change.by >= 9) return t('next.breakdown.change.times', { by: wholeText(Math.round(change.by + 1)) })
  return Math.abs(change.by) < 0.01 ? percentText(Math.abs(change.by)) : `${change.by < 0 ? '−' : '+'}${percentText(Math.abs(change.by))}`
}
