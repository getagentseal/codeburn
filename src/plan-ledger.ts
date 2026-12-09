import { identityId, type IdentityLog } from './claude-identity.js'
import type { AccountPrice, PlanMap } from './config.js'
import { planDisplayName } from './plans.js'
import { accountLabel } from './quota/accounts.js'
import { CLAUDE_ACCOUNT_KEY, type LastReadings } from './quota/last-reading.js'

export type ListPrice = { tier: string; monthly: number; currency: string; checked: string }
export type PlanSource = 'sign-in log' | 'limit reading' | 'plan setting'
export type LinePrice =
  | { monthly: number; currency: string; source: 'list price'; checked: string }
  | { monthly: number; currency: string; source: 'typed by you'; typedAt: string; from: string }
  | { monthly: number; currency: string; source: 'typed without an account'; typedAt?: string }
export type LedgerLine = {
  provider: string
  /** The account label and marker; null for a provider the tool keeps one reading for, and for the account-less setting. */
  account: { marker: string; label: string } | null
  /** Exactly as recorded; null when no plan was ever recorded for the account. */
  plan: string | null
  planFrom: PlanSource[]
  firstSeen?: string
  lastSeen?: string
  price: LinePrice | null
  state: 'current' | 'ended'
  withoutAccount?: true
}
export type Ledger = { lines: LedgerLine[]; total: Record<string, number>; unpriced: number }

export type LedgerInput = {
  log: IdentityLog
  readings: LastReadings
  labels?: Record<string, string>
  typed: AccountPrice[]
  legacy: PlanMap
  list: ListPrice[]
  now: Date
}

type Observation = { provider: string; marker?: string; plan?: string; at: string; source: PlanSource }

/** Local calendar day, YYYY-MM-DD. */
export function day(at: string | Date): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function observations(log: IdentityLog, readings: LastReadings): Observation[] {
  const out: Observation[] = log.entries.map(e => ({ provider: 'claude', marker: identityId(e), plan: e.plan, at: e.observedAt, source: 'sign-in log' }))
  for (const [key, reading] of Object.entries(readings)) {
    // A `claude-config:` reading names a folder, not an account; an `outcome` entry is a CLI attempt, not a reading.
    if (key.startsWith('claude-config:') || reading.outcome) continue
    out.push(key.startsWith(CLAUDE_ACCOUNT_KEY)
      ? { provider: 'claude', marker: key.slice(CLAUDE_ACCOUNT_KEY.length), plan: reading.plan, at: reading.at, source: 'limit reading' }
      : { provider: key, plan: reading.plan, at: reading.at, source: 'limit reading' })
  }
  return out
}

function priceFor(input: LedgerInput, provider: string, marker: string | undefined, plan: string | null, end: string): LinePrice | null {
  const typed = input.typed
    .filter(t => t.provider === provider && t.account === marker && t.from <= end)
    .sort((a, b) => a.from.localeCompare(b.from) || a.typedAt.localeCompare(b.typedAt))
    .at(-1)
  if (typed) return { monthly: typed.monthly, currency: typed.currency, source: 'typed by you', typedAt: typed.typedAt, from: typed.from }
  const listed = provider === 'claude' && plan !== null ? input.list.find(entry => entry.tier === plan) : undefined
  return listed ? { monthly: listed.monthly, currency: listed.currency, source: 'list price', checked: listed.checked } : null
}

export function buildLedger(input: LedgerInput): Ledger {
  const groups = new Map<string, Observation[]>()
  for (const o of observations(input.log, input.readings)) {
    const key = `${o.provider}\0${o.marker ?? ''}`
    groups.set(key, [...groups.get(key) ?? [], o])
  }
  const markers = [...groups.values()].map(g => g[0]!.marker).filter((m): m is string => !!m)
  const today = day(input.now)
  const lines: LedgerLine[] = []
  for (const group of groups.values()) {
    const { provider, marker } = group[0]!
    const account = marker ? { marker, label: accountLabel(input.labels, input.log, marker, markers) } : null
    const sorted = [...group].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.source.localeCompare(b.source) || (a.plan ?? '').localeCompare(b.plan ?? ''))
    const planned = sorted.filter(o => o.plan)
    const runs: Observation[][] = []
    for (const o of planned) {
      const run = runs.at(-1)
      if (run && run[0]!.plan === o.plan) run.push(o)
      else runs.push([o])
    }
    if (runs.length === 0) runs.push(sorted)
    runs.forEach((run, index) => {
      const plan = run[0]!.plan ?? null
      const state = index === runs.length - 1 ? 'current' : 'ended'
      const lastSeen = run.at(-1)!.at
      lines.push({
        provider, account, plan,
        planFrom: [...new Set(run.map(o => o.source))].sort(),
        firstSeen: run[0]!.at, lastSeen,
        price: priceFor(input, provider, marker, plan, state === 'current' ? today : day(lastSeen)),
        state,
      })
    })
  }
  lines.sort((a, b) => a.provider.localeCompare(b.provider) || (a.account?.label ?? '').localeCompare(b.account?.label ?? '') || (a.firstSeen ?? '').localeCompare(b.firstSeen ?? ''))

  for (const plan of Object.values(input.legacy)) {
    if (!plan || plan.id === 'none') continue
    lines.push({
      provider: plan.provider, account: null, plan: planDisplayName(plan.id), planFrom: ['plan setting'],
      // A Copilot budget in AI credits is not a price.
      price: plan.monthlyCredits != null ? null : { monthly: plan.monthlyUsd, currency: 'USD', source: 'typed without an account', ...(plan.setAt ? { typedAt: plan.setAt } : {}) },
      state: 'current', withoutAccount: true,
    })
  }

  const total: Record<string, number> = {}
  let unpriced = 0
  for (const line of lines) {
    if (line.withoutAccount || line.state !== 'current') continue
    if (!line.price) unpriced++
    else total[line.price.currency] = Math.round(((total[line.price.currency] ?? 0) + line.price.monthly) * 100) / 100
  }
  return { lines, total, unpriced }
}
