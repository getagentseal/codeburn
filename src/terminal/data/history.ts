/// Which times can be shown yet, and how far the reading of the others is.

import { getDateRange, type Period } from '../../cli-date.js'
import { dateOf, percent } from '../draw/numbers.js'
import { dayOf, type PageId, type PeriodId, type State } from '../state.js'
import { type Data, FINDINGS_KEY, MODELS_KEY, readPeriods, shownPeriodId } from './data.js'

export type Loading = { title: string; share: number | null; details: string[] }

const MB = 1024 ** 2, GB = 1024 ** 3
/// Never full before the figures are there: adding them up comes after the last file.
const MOST = 0.99

/// When a time begins, in milliseconds.
function beginOf(id: PeriodId, { scope }: Data): number {
  const day = dayOf(id) ?? (id === 'custom' ? scope.custom!.from : null)
  return (day === null ? getDateRange(id as Period).range.start : dateOf(day)).getTime()
}

export const isRead = (id: PeriodId, data: Data): boolean => data.periods[id] !== undefined || data.history?.hasFailed === true || beginOf(id, data) >= (data.history?.from ?? Infinity)

/// How much of the part that is being read now is done. Null while nothing is, or nobody knows how much there is:
/// after a start that was closed halfway most of it is saved already.
export function shareRead({ history }: Data): number | null {
  const { done, total } = history?.reading ?? { done: 0, total: 0 }
  return total ? Math.min(MOST, done / total) : null
}

/// How much of a time is read. Null while something newer comes first.
const shareOf = (id: PeriodId, data: Data): number | null => (data.history?.reading?.from ?? Infinity) <= beginOf(id, data) ? shareRead(data) : null

/// Why a time does not open yet.
export function notRead(name: string, id: PeriodId, data: Data): string {
  const share = shareOf(id, data)
  return `${name} opens as soon as it is read${share === null ? '' : `: ${percent(share)} so far`}.`
}

function amount({ history }: Data): string {
  const { done, total } = history!.reading!
  return total >= GB ? `${(done / GB).toFixed(1)} of ${(total / GB).toFixed(1)} GB` : `${Math.round(done / MB)} of ${Math.round(total / MB)} MB`
}

/// What the page on screen is about, and whether that is there. The plans need no session at all.
function wantedBy(state: State, data: Data): { key: string; period: PeriodId; isThere: boolean } | null {
  const own: Partial<Record<PageId, { key: string; period: PeriodId; isThere: boolean } | null>> = {
    plans: null,
    optimize: { key: FINDINGS_KEY, period: '30days', isThere: data.findings !== null },
    compare: { key: MODELS_KEY, period: 'all', isThere: data.models !== null },
  }
  const page = own[state.page]
  if (page !== undefined) return page
  const period = shownPeriodId({ state, data })
  return { key: `period:${period}`, period, isThere: data.periods[period] !== undefined }
}

/// Null once the page has something to show.
export function loadingOf(state: State, data: Data): Loading | null {
  const wanted = wantedBy(state, data), { history } = data
  if (!wanted || wanted.isThere || data.empty || data.failures[wanted.key] !== undefined) return null
  const isFirst = readPeriods(data).length === 0
  if (isRead(wanted.period, data)) return { title: state.page === 'optimize' ? 'Looking for ways to save...' : 'Adding it up...', share: isFirst && history?.isFirstTime ? 1 : null, details: [] }
  if (history?.from != null) {
    const share = shareOf(wanted.period, data)
    return { title: 'Reading older days...', share, details: [...(share === null ? [] : [amount(data)]), 'Everything up to 30 days works meanwhile.'] }
  }
  if (!history?.isFirstTime) return { title: 'Opening your sessions...', share: shareRead(data), details: shareRead(data) === null ? [] : [amount(data)] }
  const [title, why] = history.reading?.isElsewhere
    ? ['Another CodeBurn app is reading', 'This one opens as soon as it is done.']
    : history.isAfterUpdate
    ? ['Reading your sessions once more', 'CodeBurn was updated. Next time it opens in seconds.']
    : ['Reading your sessions for the first time', 'This happens only once. Next time CodeBurn opens in seconds.']
  return { title, share: shareRead(data) ?? 0, details: [history.reading?.total ? amount(data) : '', why] }
}
