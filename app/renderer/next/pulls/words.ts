import { localeTag, t } from '../../i18n'
import { localDateKey } from '../../lib/period'
import { single } from '../sessions/why'
import { clockText, shortDay } from '../text'
import { endOf, roundsOf, stateOf, timeText, tookOf, type Pull } from './rules'

/** The text for one or for several. */
export const counted = (key: string, count: number, rest: Record<string, string> = {}) => t(`next.pulls.${key}.${single(count) ? 'one' : 'other'}`, { count: count.toLocaleString(localeTag()), ...rest })

export const dayKeyOf = (iso: string | null | undefined): string | null => {
  const when = new Date(iso ?? NaN)
  return Number.isNaN(when.getTime()) ? null : localDateKey(when)
}
const dayText = (iso: string | null | undefined) => { const key = dayKeyOf(iso); return key && shortDay(key) }
const momentOf = (iso: string) => t('next.sess.at', { day: dayText(iso)!, time: clockText(new Date(iso)) })

export function roundsText(pull: Pull): string {
  const rounds = roundsOf(pull)
  return rounds === null ? '' : rounds === 0 ? t('next.pulls.rounds.none') : counted('rounds', rounds)
}

/** Its state in a few words, for a list. */
export function stateText(pull: Pull): string {
  const state = stateOf(pull), day = dayText(endOf(pull))
  if (state === 'open') return t(pull.state === 'draft' ? 'next.pulls.state.draft' : 'next.pulls.state.open')
  return day ? t(`next.pulls.state.${state}.day`, { day }) : t(`next.pulls.state.${state}`)
}

/** The same in one sentence, with what isn't known. */
export function stateSentence(pull: Pull): string {
  const state = stateOf(pull), end = endOf(pull), took = tookOf(pull)
  const opened = dayKeyOf(pull.openedAt) ? momentOf(pull.openedAt!) : null
  if (state === 'unknown') return t('next.pulls.one.unknown')
  if (state === 'open') {
    if (!opened) return `${stateText(pull)}.`
    // A state of its own means that something did happen since: it was closed and opened again, or made ready.
    return pull.state || pull.mergedAt ? t('next.pulls.one.opened', { opened, state: stateText(pull) }) : t('next.pulls.one.open', { opened })
  }
  if (!dayKeyOf(end)) return t(`next.pulls.one.${state}.plain`)
  if (state === 'closed') return t('next.pulls.one.closed', { end: momentOf(end!) })
  return opened ? t('next.pulls.one.merged.after', { end: momentOf(end!), took: timeText(took ?? 0) }) : t('next.pulls.one.merged', { end: momentOf(end!) })
}
