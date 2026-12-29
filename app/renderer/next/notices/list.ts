import { useEffect, useRef, useState } from 'react'

import { cliErrorDisplay, isColdHydrating } from '../../components/CliErrorPanel'
import { finishStarNudge, REPO_URL, starNudgeDue } from '../../components/StarNudge'
import { COMPANION_DISMISS_KEY, DISMISS_KEY, readDismissed, writeDismissed } from '../../components/UpdateBanner'
import type { Polled } from '../../hooks/usePolled'
import { updateDownloadUrl, useCompanionUpdate, useUpdateStatus } from '../../hooks/useUpdateStatus'
import { localeTag, t } from '../../i18n'
import { closeDailyBudget, dailyBudgetUse } from '../../lib/budget'
import { estimatedPortion, formatCompact, formatMoney, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import type { CliError, CompanionComponent, CompanionStep, CompanionUpdateStatus, HistoryState, MenubarPayload, UpdateStatus } from '../../lib/types'
import type { Section } from '../../pages'
import type { Message } from '../offer/useNews'
import { readingOf, useRead } from '../history'
import { pastText, percentText } from '../text'

export type Act = { label: string; run: () => void; outside?: true }

export type Notice = {
  /** Another id is another thing to say, and is read out once. */
  id: string
  /** Whole sentences. */
  text: string[]
  alert?: boolean
  /** From 0 to 1. */
  meter?: number
  /** For a terminal. */
  command?: string
  acts?: Act[]
  close?: () => void
  /** It is on screen. */
  shown?: () => void
  /** Stands in its place when it ends by itself, so the page doesn't jump back. */
  over?: string
}

export type NoticesProps = {
  overview: Polled<MenubarPayload>
  news: Message | null
  provider: string
  section: Section
  /** When the numbers on the page were read. */
  from: number | null
  /** There is something on the page, or a reason why there isn't. */
  ready: boolean
  onRetry: () => void
  onNavigate: (section: Section) => void
}

/** The notices, the most important first, and whether the numbers on screen are complete and current. */
export function useNotices({ overview, news, provider, section, from, ready, onRetry, onNavigate }: NoticesProps): { list: Notice[]; whole: boolean } {
  const [, closed] = useState(0)
  const history = useRead()
  const close = (keep: () => void) => () => { keep(); closed(count => count + 1) }
  const update = useUpdateStatus()
  const companions = useCompanionUpdate()
  const failed = useFailed(overview)

  // While another period is read there are no numbers, but what is said about the history still holds.
  const seen = useRef<MenubarPayload | null>(null)
  const current = overview.degraded ?? overview.data
  if (current) seen.current = current
  const payload = current ?? (overview.error ? null : seen.current)

  const again: Act = { label: t('next.plans.again'), run: () => { if (!overview.loading) onRetry() } }
  // Every other page has loads of its own, and says itself when one of them failed (Stale).
  const last = (section === 'overview' || section === 'today') && overview.data && failed ? failedNotice(failed, from, again) : null
  const reading = olderNotice(history) ?? (payload && readingNotice(payload, again))
  const budget = budgetNotice(overview.data, provider, close, () => onNavigate('settings'))
  const newer = update?.updateAvailable && update.tag && readDismissed(DISMISS_KEY) !== update.tag ? updateNotice(update) : null
  // One without anything to do ends by itself, and closing it would hide how it ended.
  if (newer?.acts) newer.close = close(() => writeDismissed(DISMISS_KEY, update!.tag!))
  const behind = companionNotice(companions, close)
  // With a picture it is a card of its own (Offer).
  const told = news && !news.image ? newsNotice(news) : null
  const star: Notice | null = ready && starNudgeDue() ? {
    id: 'star',
    text: [t('next.notice.star')],
    acts: [{ label: t('next.notice.star.act'), run: close(() => { void codeburn.openExternal(REPO_URL); finishStarNudge() }), outside: true }],
    close: close(finishStarNudge),
  } : null

  // What the numbers are worth comes first, then what is wrong, then what can wait.
  const rest = [budget, newer, behind].filter(notice => notice !== null)
  const list = [last, reading, ...rest.filter(notice => notice.alert), ...rest.filter(notice => !notice.alert), told, star].filter(notice => notice !== null)
  return { list, whole: !!overview.data && !failed && !reading && payload?.hydration?.complete !== false }
}

/** The next try clears the error while it runs, and nothing is known to be better yet. */
function useFailed({ error, loading, dataKey = null }: Polled<MenubarPayload>): CliError | null {
  const [failed, setFailed] = useState<{ key: string | null; error: CliError } | null>(null)
  useEffect(() => {
    if (error) setFailed({ key: dataKey, error })
    else if (!loading) setFailed(null)
  }, [error, loading, dataKey])
  return error ?? (failed?.key === dataKey ? failed.error : null)
}

function failedNotice(error: CliError, from: number | null, again: Act): Notice {
  const time = from === null ? null : pastText(from, Date.now())
  return {
    id: 'last',
    text: time && isColdHydrating(error) ? [t('next.notice.last.soon', { time })] : [
      time ? t('next.notice.last', { time }) : t('next.notice.last.unknown'),
      t('next.notice.reason', { reason: cliErrorDisplay(error).message }),
    ],
    acts: [again],
    over: t('next.notice.last.over'),
  }
}

/** Older days are read for the first time, while the newest can be used. */
function olderNotice(history: HistoryState | null): Notice | null {
  const reading = history?.isFirstTime && history.from !== null ? readingOf(history) : null
  return reading && { id: 'read', text: [t('next.notice.read.size', { done: reading.done, total: reading.total })], meter: reading.share, over: t('next.notice.read.over') }
}

function readingNotice({ stale, hydration }: MenubarPayload, again: Act): Notice | null {
  if (stale) return { id: 'old', text: [t('next.notice.old')], acts: [again], over: t('next.notice.old.over') }
  if (!hydration || hydration.complete || hydration.indexedFiles >= hydration.totalFiles) return null
  const { indexedFiles: done, totalFiles: total } = hydration
  return {
    id: 'read',
    text: [t('next.notice.read', { done: done.toLocaleString(localeTag()), total: total.toLocaleString(localeTag()) })],
    meter: done / total,
    over: t('next.notice.read.over'),
  }
}

type Close = (keep: () => void) => () => void

function budgetNotice(payload: MenubarPayload | null, provider: string, close: Close, change: () => void): Notice | null {
  const use = dailyBudgetUse(payload, provider)
  if (!use) return null
  const { budget, used, percent } = use
  const over = percent >= 100
  const amount = budget.kind === 'usd' ? formatMoney : formatCompact
  // Only numbers of this one day say how much of it is an estimate.
  const day = localDateKey(new Date()), total = payload?.overview?.total
  const guess = budget.kind === 'usd' && !!payload && total?.from === day && total.to === day && isEstimatedCost(used, estimatedPortion(payload.current))
  return {
    id: over ? 'over' : 'near',
    text: [t(`next.notice.budget.${over ? 'over' : 'near'}${budget.kind === 'usd' ? '' : '.tokens'}`, { spent: `${guess ? '~' : ''}${amount(used)}`, cap: amount(budget.value), share: percentText(percent / 100) })],
    alert: over,
    acts: [{ label: t('next.notice.budget.change'), run: change }],
    close: close(() => closeDailyBudget(!over)),
  }
}

/** What a newer version is at, and the one thing to do about it. */
export function updateNotice(status: UpdateStatus): Notice | null {
  const { install, tag } = status, version = status.latestVersion ?? ''
  if (install === 'downloading') return { id: 'update-loading', text: [t('next.notice.update.loading', { version })] }
  if (install === 'ready' && status.installFailed) {
    return {
      id: 'update-failed',
      text: [t('next.notice.update.failed', { current: status.currentVersion })],
      alert: true,
      acts: [{ label: t('next.plans.again'), run: () => { void codeburn.installUpdate?.() } }],
    }
  }
  if (install === 'ready') return { id: 'update-restarting', text: [t('next.notice.update.restarting')] }
  if (install === 'available' && codeburn.downloadUpdate) {
    return { id: 'update', text: [t('next.notice.update.install', { version })], acts: [{ label: t('shared.update.install'), run: () => { void codeburn.downloadUpdate?.() } }] }
  }
  return tag ? { id: 'update', text: [t('next.notice.update.download', { version })], acts: [{ label: t('shell.action.download'), run: () => { void codeburn.openExternal(updateDownloadUrl(tag)) }, outside: true }] } : null
}

const newsNotice = ({ id, title, text, button, shown, open, close }: Message): Notice =>
  ({ id: `news-${id}`, text: text ? [title, text] : [title], acts: [{ label: button, run: open, outside: true }], shown, close })

const COMPONENTS: CompanionComponent[] = ['cli', 'menubar']

function companionNotice(status: CompanionUpdateStatus | null, close: Close): Notice | null {
  if (!status || status.state === 'idle') return null
  const { state, version, behind, steps } = status
  const key = `${state}:${version}`
  if (readDismissed(COMPANION_DISMISS_KEY) === key) return null
  const run = () => { void codeburn.updateCompanions?.() }
  const id = `companions-${state}`
  const shut = close(() => writeDismissed(COMPANION_DISMISS_KEY, key))
  if (state === 'available') {
    return { id, text: [t(`next.notice.behind.${behind.length > 1 ? 'both' : behind[0] === 'menubar' ? 'menubar' : 'cli'}`, { version })], acts: [{ label: t('shared.update.install'), run }], close: shut }
  }
  const at = COMPONENTS.map(component => [component, steps[component] ?? (state === 'running' && behind.includes(component) ? { state: 'start' as const } : null)] as const)
  const text = at.flatMap(([component, step]) => step ? stepText(component, step, version) : [])
  if (text.length === 0) return null
  if (state === 'running') return { id, text }
  const commands = at.flatMap(([, step]) => step?.state === 'error' && step.command ? [step.command] : [])
  return {
    id,
    text: commands.length > 0 ? [...text, t('next.notice.failed.run')] : text,
    alert: state === 'error',
    command: commands.join('\n') || undefined,
    acts: state === 'error' && codeburn.updateCompanions ? [{ label: t('next.plans.again'), run }] : undefined,
    close: shut,
  }
}

function stepText(component: CompanionComponent, step: CompanionStep, version: string): string[] {
  if (step.state === 'start' || step.state === 'progress') return [t(`next.notice.busy.${component}`)]
  if (step.code === 'up_to_date' || step.code === 'not_installed') return []
  if (step.code === 'not_propagated') return [t('next.notice.late.cli', { version: step.to ?? version })]
  const said = step.message ? [step.message] : []
  if (step.state === 'error') return [t(`next.notice.failed.${component}`), ...said]
  // Skipped as managed: Homebrew or a store has not shipped it yet, which the engine words.
  if (step.state === 'skipped') return said
  return [t(`next.notice.done.${component}`, { version: step.to ?? version })]
}
