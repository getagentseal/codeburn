/// What the popover says about provider limits: which are nearly used up, when they reset and
/// where they are heading.

import { clockLabel, readingTime } from './dates'
import { t } from './i18n'
import type { LastCycle } from './plan'
import { STALE_MS, displayLabel, type QuotaSummary, type QuotaWindow } from './quota'

const HOUR_SECONDS = 3600
const DAY_SECONDS = 24 * HOUR_SECONDS

type Level = 'calm' | 'tight' | 'full'

/// The color follows the percent that is shown, so 95% is never two colors.
export function levelOf(percent: number): Level {
  const shown = Math.round(percent)
  return shown >= 95 ? 'full' : shown >= 70 ? 'tight' : 'calm'
}

/// How long a window runs. The CLI reports a label and a reset time but not a length. Anything
/// unrecognised gets no pace rather than a made-up one.
function windowSeconds({ label }: QuotaWindow): number | null {
  const text = label.toLowerCase()
  if (text.includes('month')) return 30 * DAY_SECONDS
  if (text.includes('week')) return 7 * DAY_SECONDS
  if (text.includes('day') || text.includes('daily')) return DAY_SECONDS
  const hours = text.includes('five-hour') ? 5 : Number(text.match(/(\d+)\s*-?\s*hour/)?.[1])
  return hours > 0 ? hours * HOUR_SECONDS : null
}

const resetOf = (window: QuotaWindow): number => Date.parse(window.resetsAt ?? '')

/// Whether a window was reset after it was read. How full it is now is not known then.
export function hasReset(window: QuotaWindow, readAt: number | null, now = Date.now()): boolean {
  const reset = resetOf(window)
  return reset <= now && (readAt ?? 0) < reset
}

const isFresh = (readAt: number | null, now: number): boolean => readAt !== null && now - readAt <= STALE_MS

/// Where an even pace would be by now, 0 to 1. Null when the length of the window is not known
/// or the reading is too old to compare with it.
export function evenPace(window: QuotaWindow, readAt: number | null, now = Date.now()): number | null {
  const seconds = windowSeconds(window)
  const remaining = (resetOf(window) - now) / 1000
  if (seconds === null || !isFresh(readAt, now) || !(remaining > 0 && remaining <= seconds)) return null
  return 1 - remaining / seconds
}

const PERIODS = ['5-hour', 'Weekly', 'Monthly', 'Daily']

/// The CLI's own names stay as they are; only the periods in them are translated.
export function periodName(window: QuotaWindow): string {
  return displayLabel(window.label).split(' · ').map(part => (PERIODS.includes(part) ? t(part) : part)).join(' · ')
}

/// Whether there is a reading to show, even an older one.
export function showsWindows({ connection, windows }: QuotaSummary): boolean {
  return connection !== 'disconnected' && connection !== 'terminalFailure' && windows.length > 0
}

/// What to know about a reading before trusting it. Empty when it is fresh.
export function limitsNote(quota: QuotaSummary, readAt: number | null, now = Date.now()): string {
  if (!showsWindows(quota)) return ''
  return [
    quota.connection === 'transientFailure' && t('retrying'),
    readAt !== null && !isFresh(readAt, now) && t('as of %@', readingTime(new Date(readAt))),
  ].filter(Boolean).join(' · ')
}

/// The window nearest its limit. One that was reset since it was read does not count.
export function worstWindow(quota: QuotaSummary, readAt: number | null): QuotaWindow | null {
  if (!showsWindows(quota)) return null
  return quota.windows
    .filter(window => !hasReset(window, readAt))
    .reduce<QuotaWindow | null>((worst, window) => (worst && worst.usedPct >= window.usedPct ? worst : window), null)
}

export function isTight(quota: QuotaSummary, readAt: number | null): boolean {
  const worst = worstWindow(quota, readAt)
  return worst !== null && levelOf(worst.usedPct) !== 'calm'
}

/// "3d 14h", "2h 11m", "48m".
export function countdown(until: number, soon: string, now = Date.now()): string {
  const minutes = Math.floor((until - now) / 60_000)
  if (minutes < 1) return soon
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return t('%1$lldd %2$lldh', days, hours % 24)
  if (hours > 0) return t('%1$lldh %2$lldm', hours, minutes % 60)
  return t('%lldm', minutes)
}

/// The time until a window resets, or the time of day when it does.
export function resetText(window: QuotaWindow, asClock: boolean, now = Date.now()): string {
  const reset = resetOf(window)
  if (Number.isNaN(reset)) return ''
  return asClock && reset > now ? clockLabel(new Date(reset), new Date(now)) : countdown(reset, t('now'), now)
}

/// One line for each tool that is close to a limit, the fullest first:
/// "Claude · 5-hour 91% · resets in 3h 12m".
export function tightLines(quotas: QuotaSummary[], readAt: number | null, now = Date.now()): string[] {
  return quotas
    .filter(quota => isTight(quota, readAt))
    .map(quota => ({ name: quota.name, window: worstWindow(quota, readAt)! }))
    .sort((a, b) => b.window.usedPct - a.window.usedPct)
    .map(({ name, window }) => {
      const subject = `${name} · ${periodName(window)}`
      const percent = Math.round(window.usedPct)
      const text = window.usedPct >= 100 ? t('%1$@ over limit (%2$lld%%)', subject, percent) : `${subject} ${percent}%`
      const reset = resetOf(window)
      // Kept together, so a line that is too long breaks before it.
      return reset > now ? `${text} · ${t('resets in %@', countdown(reset, t('<1m'), now)).replaceAll(' ', '\u00a0')}` : text
    })
}

type Projection = {
  percent: number
  isLastCycle?: boolean
  /// Used percent minus what an even pace would have used.
  delta?: number
  /// Too short to say where it ends up.
  isShort?: boolean
}

function projectionOf(id: string, window: QuotaWindow, elapsed: number | null, lastCycle: LastCycle): Projection | null {
  const used = window.usedPct
  if (id === 'codex') {
    if (elapsed === null || elapsed < 0.03 || used >= 100) return null
    return { percent: used / elapsed, delta: used - elapsed * 100, isShort: windowSeconds(window)! <= 6 * HOUR_SECONDS }
  }
  if (elapsed !== null && elapsed > 0.05 && used > 0) return { percent: used / elapsed }
  // A window that has only just begun says nothing about its end; the cycle before it does.
  const last = lastCycle[window.label]
  return last === undefined ? null : { percent: last, isLastCycle: true }
}

/// "in 42m", "in 5h", "in 3d", rounded up.
function relative(date: number, now: number): string {
  const minutes = Math.ceil((date - now) / 60_000)
  if (minutes <= 0) return t('now')
  if (minutes < 60) return t('in %lldm', minutes)
  const hours = Math.ceil(minutes / 60)
  return hours < 24 ? t('in %lldh', hours) : t('in %lldd', Math.ceil(hours / 24))
}

function caption({ percent, isLastCycle, delta, isShort }: Projection, window: QuotaWindow, now: number): string {
  const projected = `${Math.round(percent)}%`
  if (isLastCycle) return t('Based on last cycle: %@', projected)

  // `percent` averages the whole window and the forecast follows the last few hours. Where one
  // says the limit is reached and the other says it lasts, the caption names both.
  const runsOut = window.runsOutAt !== undefined
  const hasForecast = runsOut || window.lastsUntilReset === true
  const disagree = !isShort && hasForecast && runsOut !== percent > 100
  const atReset = disagree ? t('On average: %@ at reset', projected) : t('On pace: %@ at reset', projected)

  let text = atReset
  if (delta !== undefined && Math.abs(delta) > 2) {
    const stage = delta > 0 ? t('%@%% in deficit', Math.round(delta)) : t('%@%% in reserve', Math.round(-delta))
    text = isShort || runsOut || disagree ? stage : t('%1$@ · %2$@ at reset', stage, projected)
  } else if (isShort) {
    text = t('On pace')
  }
  if (runsOut) {
    const when = relative(Date.parse(window.runsOutAt!), now)
    return disagree ? t('%1$@ · at recent pace, 100%% %2$@', text, when) : t('%1$@ · hits 100%% %2$@', text, when)
  }
  if (!hasForecast) return text
  return disagree ? t('%@ · at recent pace, lasts until reset', text) : t('%@ · lasts until reset', text)
}

/// The line under a window. The chosen tool says where every window ends up; elsewhere only a
/// window that runs out before its reset says so.
export function windowNote(
  id: string, window: QuotaWindow, readAt: number | null, lastCycle: LastCycle | null, now = Date.now(),
): { text: string; isWarning: boolean } | null {
  if (hasReset(window, readAt, now)) return { text: t('Reset since it was last read.'), isWarning: false }
  if (!isFresh(readAt, now)) return null
  const projection = lastCycle && projectionOf(id, window, evenPace(window, readAt, now), lastCycle)
  if (projection) {
    return { text: caption(projection, window, now), isWarning: projection.percent > 100 || window.runsOutAt !== undefined }
  }
  const runsOutAt = Date.parse(window.runsOutAt ?? '')
  return runsOutAt > now ? { text: t('Full in %@ at this pace', countdown(runsOutAt, t('<1m'), now)), isWarning: true } : null
}

export function reconnectAdvice({ id, name }: QuotaSummary): string {
  if (id === 'claude') return t('Open Claude Code in your terminal and type `/login`, then click Reconnect.')
  if (id === 'codex') return t('Run `codex login` in your terminal, then click Reconnect.')
  return t('Sign in to %@ again, then retry.', name)
}

export function signInAdvice({ id }: QuotaSummary): string {
  if (id === 'claude') return t('Sign in to Claude Code to track quota.')
  if (id === 'codex') return t('Sign in with `codex` (ChatGPT mode) to track quota.')
  return t('Sign in to track quota.')
}

/// Said where the windows would be.
export function missingReason(quota: QuotaSummary): string {
  switch (quota.connection) {
    case 'terminalFailure': return [quota.reason, reconnectAdvice(quota)].filter(Boolean).join(' ')
    case 'disconnected': return signInAdvice(quota)
    case 'loading': return t('Loading…')
    case 'transientFailure': return t("Couldn't load plan data")
    default: return t('No limits reported.')
  }
}
