import { PROVIDER_NAMES } from '../../lib/providers'
import type { LimitCourse, QuotaProvider, QuotaWindow } from '../../lib/types'

/** 0 is used up, 1 runs out before it starts again, 2 lasts, 3 can't be told. */
export type Rank = 0 | 1 | 2 | 3
export type Look = {
  name: string
  used: number
  /** Where it stands when it starts again, at this pace. */
  end: number
  rank: Rank
  /** When it runs out, for rank 1. Else when it starts again, if that is known. */
  at: number | null
  /** It started again after it was read, so what is used now is unknown. */
  passed?: true
  /** It will start again, but its pace is not known yet. */
  early?: true
  /** When it starts again, and how long it counts, in milliseconds. */
  resets?: number
  length?: number
}
export type PlanLook = { row: QuotaProvider; id: QuotaProvider['provider']; name: string; looks: Look[]; waiting?: true; /** The last reading failed or was long ago, these are the numbers of `readAt`. */ old?: true; readAt?: number; reason?: 'unchecked' | 'denied' | 'failed' }

// The rules of computePace in src/quota.ts, which the app can't import.
const TOO_EARLY = 0.03
const SHORT_WINDOW_MS = 6 * 3_600_000
const NEARLY = 0.9
/** A pace needs readings this far apart, or a twentieth of a shorter limit. */
const SPAN_MS = 3_600_000
/** The app reads by itself every 30 minutes, so after this a reading was missed. */
const OLD_MS = 45 * 60_000
const SAME_RESET_MS = 3 * 60_000

/** `span` is the time from the first reading since the limit started to the last one, where readings are kept. */
export function lookAt(window: QuotaWindow, now: number, span = Infinity): Look {
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN
  return { ...paceOf(window, now, span), ...(Number.isNaN(resets) ? {} : { resets }), ...(window.windowSeconds ? { length: window.windowSeconds * 1000 } : {}) }
}

function paceOf(window: QuotaWindow, now: number, span: number): Look {
  const name = window.name ?? window.label
  const used = Math.min(1, Math.max(0, window.percent))
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN
  if (resets <= now) return { name, used: 0, end: 0, rank: 3, at: null, passed: true }
  const at = resets > now ? resets : null
  if (used >= 1) return { name, used, end: 1, rank: 0, at }
  const length = (window.windowSeconds ?? 0) * 1000
  const left = resets - now
  const passed = length - left
  if (at === null || !length) return { name, used, end: used, rank: 3, at }
  if (passed / length < TOO_EARLY || span < Math.min(SPAN_MS, length / 20)) return { name, used, end: used, rank: 3, at, early: true }
  const end = used / (passed / length)
  if (end <= 1) return { name, used, end, rank: 2, at }
  // One busy hour says nothing about a window this short, unless little is left.
  if (length <= SHORT_WINDOW_MS && used < NEARLY) return { name, used, end: used, rank: 3, at, early: true }
  return { name, used, end, rank: 1, at: now + (1 - used) / (used / passed) }
}

const REASONS: Partial<Record<QuotaProvider['connection'], PlanLook['reason']>> = { keychainUnchecked: 'unchecked', accessDenied: 'denied', stale: 'failed', transientFailure: 'failed', terminalFailure: 'failed' }

const worse = (a: Look, b: Look) => a.rank - b.rank || (a.rank < 2 ? (a.at ?? Infinity) - (b.at ?? Infinity) : b.end - a.end)

export const sameReset = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= SAME_RESET_MS

/** The kept readings of a limit, of the account that was signed in when `plan` was read. */
export function courseOf(history: LimitCourse[], plan: Pick<QuotaProvider, 'provider' | 'readAt' | 'partial'>, window: string): LimitCourse | undefined {
  const own = history.filter(course => course.provider === plan.provider)
  let account = own[0]?.account
  if (own.some(course => course.account !== account)) {
    if (plan.partial) return undefined
    const readings = own.flatMap(course => course.readings.map(({ at, until }) => ({ at, until, account: course.account })))
    const at = plan.readAt ?? Infinity
    account = (readings.find(reading => reading.at === at || reading.until === at) ?? readings.find(reading => reading.at <= at && at <= reading.until) ?? readings.reduce((a, b) => b.until > a.until ? b : a)).account
  }
  // Names are kept without control characters, and short.
  const name = window.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 80)
  return own.find(course => course.account === account && course.window === name)
}

/** The window as it was read last, by a page or by the app itself, and how far apart its readings are. */
function newest(window: QuotaWindow, plan: QuotaProvider, history: LimitCourse[], now: number): { window: QuotaWindow; at: number; span: number } {
  const readings = courseOf(history, plan, window.name ?? window.label)?.readings.filter(reading => reading.at <= now) ?? []
  const last = readings.at(-1), rowAt = plan.readAt ?? now
  const newer = last !== undefined && last.until > rowAt
  const latest = newer ? { ...window, percent: last.usedFraction, resetsAt: last.resetsAt === null ? null : new Date(last.resetsAt).toISOString() } : window
  const at = newer ? last.until : rowAt
  const resets = latest.resetsAt ? Date.parse(latest.resetsAt) : null
  return { window: latest, at, span: at - (readings.find(reading => sameReset(reading.resetsAt, resets))?.at ?? at) }
}

/** Every plan there is, the one in the worst shape first. `usedTools` tells whether an unchecked login can
 *  matter at all. `history` is null where no readings are kept. */
export function planLooks(quota: QuotaProvider[], usedTools: ReadonlySet<string>, now: number, history: LimitCourse[] | null = null): PlanLook[] {
  const plans: PlanLook[] = []
  for (const plan of quota) {
    if (plan.connection === 'disconnected' || (plan.connection === 'keychainUnchecked' && !usedTools.has(plan.provider))) continue
    const short = PROVIDER_NAMES[plan.provider]
    const label = plan.planLabel?.trim()
    const windows = (plan.details.length ? plan.details : plan.primary ? [plan.primary] : []).filter(window => Number.isFinite(window.percent)).map(window => history ? newest(window, plan, history, now) : { window, at: plan.readAt, span: undefined })
    const looks = windows.map(({ window, span }) => lookAt(window, now, span))
    const readAt = plan.readAt === undefined || !looks.length ? undefined : Math.max(...windows.map(({ at }) => at ?? 0))
    const old = looks.length > 0 && ((plan.connection !== 'connected' && readAt === plan.readAt) || (readAt !== undefined && now - readAt > OLD_MS))
    // More can have been used since. What is used up stays so until it starts again.
    if (old) for (const look of looks) if (look.rank) Object.assign(look, { rank: 3, end: look.used, early: undefined })
    looks.sort(worse)
    const reason = looks.length ? undefined : REASONS[plan.connection]
    plans.push({
      row: plan, id: plan.provider, looks, ...(plan.connection === 'loading' && !looks.length ? { waiting: true as const } : {}), ...(old ? { old } : {}), ...(readAt === undefined ? {} : { readAt }), ...(reason ? { reason } : {}),
      name: !label ? short : label.toLowerCase().includes(short.toLowerCase()) ? label : `${short} ${label}`,
    })
  }
  return plans.sort((a, b) => Number(!a.looks.length) - Number(!b.looks.length) || (a.looks.length ? worse(a.looks[0], b.looks[0]) : 0))
}

export function planCounts(plans: PlanLook[]): { all: number; gone: number; early: number; unknown: number; lasting: number } {
  const of = (rank: Rank) => plans.filter(plan => plan.looks[0]?.rank === rank).length
  return { all: plans.length, gone: of(0), early: of(1), lasting: of(2), unknown: of(3) + plans.filter(plan => !plan.looks.length).length }
}
