import { PROVIDER_NAMES } from '../../lib/providers'
import type { QuotaProvider, QuotaWindow } from '../../lib/types'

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
}
export type PlanLook = { id: QuotaProvider['provider']; name: string; looks: Look[]; waiting?: true; /** The last reading failed, these are the numbers before it. */ old?: true; reason?: 'unchecked' | 'denied' | 'failed' }

// The rules of computePace in src/quota.ts, which the app can't import.
const TOO_EARLY = 0.03
const SHORT_WINDOW_MS = 6 * 3_600_000
const NEARLY = 0.9

export function lookAt(window: QuotaWindow, now: number): Look {
  const name = window.name ?? window.label
  const used = Math.min(1, Math.max(0, window.percent))
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN
  if (resets <= now) return { name, used: 0, end: 0, rank: 3, at: null, passed: true }
  const at = resets > now ? resets : null
  if (used >= 1) return { name, used, end: 1, rank: 0, at }
  const length = (window.windowSeconds ?? 0) * 1000
  const left = resets - now
  const passed = length - left
  if (at === null || !length || passed / length < TOO_EARLY) return { name, used, end: used, rank: 3, at }
  const end = used / (passed / length)
  if (end <= 1) return { name, used, end, rank: 2, at }
  // One busy hour says nothing about a window this short, unless little is left.
  if (length <= SHORT_WINDOW_MS && used < NEARLY) return { name, used, end: used, rank: 3, at }
  return { name, used, end, rank: 1, at: now + (1 - used) / (used / passed) }
}

const REASONS: Partial<Record<QuotaProvider['connection'], PlanLook['reason']>> = { keychainUnchecked: 'unchecked', accessDenied: 'denied', stale: 'failed', transientFailure: 'failed', terminalFailure: 'failed' }

const worse = (a: Look, b: Look) => a.rank - b.rank || (a.rank < 2 ? (a.at ?? Infinity) - (b.at ?? Infinity) : b.end - a.end)

/** Every plan there is, the one in the worst shape first. `usedTools` tells whether an
 *  unchecked login can matter at all. */
export function planLooks(quota: QuotaProvider[], usedTools: ReadonlySet<string>, now: number): PlanLook[] {
  const plans: PlanLook[] = []
  for (const plan of quota) {
    if (plan.connection === 'disconnected' || (plan.connection === 'keychainUnchecked' && !usedTools.has(plan.provider))) continue
    const short = PROVIDER_NAMES[plan.provider]
    const label = plan.planLabel?.trim()
    const looks = (plan.details.length ? plan.details : plan.primary ? [plan.primary] : []).filter(window => Number.isFinite(window.percent)).map(window => lookAt(window, now))
    const old = looks.length > 0 && plan.connection !== 'connected'
    // More can have been used since. What is used up stays so until it starts again.
    if (old) for (const look of looks) if (look.rank) Object.assign(look, { rank: 3, end: look.used })
    looks.sort(worse)
    const reason = looks.length ? undefined : REASONS[plan.connection]
    plans.push({
      id: plan.provider, looks, ...(plan.connection === 'loading' && !looks.length ? { waiting: true as const } : {}), ...(old ? { old } : {}), ...(reason ? { reason } : {}),
      name: !label ? short : label.toLowerCase().includes(short.toLowerCase()) ? label : `${short} ${label}`,
    })
  }
  return plans.sort((a, b) => Number(!a.looks.length) - Number(!b.looks.length) || (a.looks.length ? worse(a.looks[0], b.looks[0]) : 0))
}

export function planCounts(plans: PlanLook[]): { all: number; gone: number; early: number; unknown: number; lasting: number } {
  const of = (rank: Rank) => plans.filter(plan => plan.looks[0]?.rank === rank).length
  return { all: plans.length, gone: of(0), early: of(1), lasting: of(2), unknown: of(3) + plans.filter(plan => !plan.looks.length).length }
}
