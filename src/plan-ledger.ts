import { identityId, type IdentityLog } from './claude-identity.js'
import type { AccountLink, AccountPrice, PlanEnd, PlanMap, UsageBudget } from './config.js'
import { planDisplayName } from './plans.js'
import { accountLabel } from './quota/accounts.js'
import { CLAUDE_ACCOUNT_KEY, type LastReadings } from './quota/last-reading.js'
import { cleanLabel } from './quota/security.js'

export type ListPrice = { tier: string; monthly: number; currency: string; checked: string }
export type PlanSource = 'sign-in log' | 'limit reading' | 'plan setting'
export type LinePrice =
  | { monthly: number; currency: string; source: 'list price'; checked: string }
  | { monthly: number; currency: string; source: 'typed by you'; typedAt: string; from: string }
  | { monthly: number; currency: string; source: 'typed without an account'; typedAt?: string }
type ListedPrice = { monthly: number; currency: string; checked: string }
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
  /** The list price beside a typed one; only the typed one counts. */
  listPrice?: ListedPrice
  /** Paid for by the purchase of another line; adds nothing to the total. */
  includedIn?: { provider: string; account: { marker: string; label: string } | null }
  state: 'current' | 'ended'
  /** A typed end: the line ends on this day and is ended from the day after. */
  endsOn?: string
  withoutAccount?: true
}
export type BudgetLine = UsageBudget & { owner: string; state: 'current' | 'ended' | 'upcoming' }
export type BudgetTotal = Pick<UsageBudget, 'provider' | 'unit' | 'worth' | 'renews' | 'amount'>
export type Ledger = { lines: LedgerLine[]; total: Record<string, number>; unpriced: number; budgets: BudgetLine[]; budgetTotals: BudgetTotal[] }

export type LedgerInput = {
  log: IdentityLog
  readings: LastReadings
  labels?: Record<string, string>
  typed: AccountPrice[]
  links?: AccountLink[]
  ends?: PlanEnd[]
  budgets?: UsageBudget[]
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

function priceFor(input: LedgerInput, provider: string, marker: string | undefined, plan: string | null, end: string): Pick<LedgerLine, 'price' | 'listPrice'> {
  const typed = input.typed
    .filter(t => t.provider === provider && t.account === marker && t.from <= end)
    .sort((a, b) => a.from.localeCompare(b.from) || a.typedAt.localeCompare(b.typedAt))
    .at(-1)
  const found = provider === 'claude' && plan !== null ? input.list.find(entry => entry.tier === plan) : undefined
  const listed = found ? { monthly: found.monthly, currency: found.currency, checked: found.checked } : undefined
  if (typed) return { price: { monthly: typed.monthly, currency: typed.currency, source: 'typed by you', typedAt: typed.typedAt, from: typed.from }, ...(listed ? { listPrice: listed } : {}) }
  return { price: listed ? { ...listed, source: 'list price' } : null }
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
    const ends = (input.ends ?? []).filter(e => e.provider === provider && e.account === marker)
    const runs: Observation[][] = []
    for (const o of sorted.filter(o => o.plan)) {
      const run = runs.at(-1)
      // The same plan seen after its typed end starts a new line.
      const cut = run && ends.some(e => e.plan === o.plan && day(run.at(-1)!.at) <= e.end && e.end < day(o.at))
      if (run && run[0]!.plan === o.plan && !cut) run.push(o)
      else runs.push([o])
    }
    if (runs.length === 0) runs.push(sorted)
    runs.forEach((run, index) => {
      const plan = run[0]!.plan ?? null
      const next = runs[index + 1]
      const endsOn = ends.filter(e => e.plan === plan && e.end >= day(run[0]!.at) && (!next || e.end < day(next[0]!.at))).map(e => e.end).sort().at(-1)
      const state = next || (endsOn && endsOn < today) ? 'ended' : 'current'
      const lastSeen = run.at(-1)!.at
      lines.push({
        provider, account, plan,
        planFrom: [...new Set(run.map(o => o.source))].sort(),
        firstSeen: run[0]!.at, lastSeen,
        ...priceFor(input, provider, marker, plan, state === 'current' ? today : endsOn ?? day(lastSeen)),
        state,
        ...(endsOn ? { endsOn } : {}),
      })
    })
  }
  lines.sort((a, b) => a.provider.localeCompare(b.provider) || (a.account?.label ?? '').localeCompare(b.account?.label ?? '') || (a.firstSeen ?? '').localeCompare(b.firstSeen ?? ''))

  const current = (provider: string, account?: string) => lines.find(l => l.state === 'current' && l.provider === provider && l.account?.marker === account)
  const links = (input.links ?? []).filter(link => current(link.inProvider, link.inAccount))
  for (const link of links) {
    const line = current(link.provider, link.account)
    const host = current(link.inProvider, link.inAccount)!
    // No self-links and no chains: a host that is itself included is ignored.
    if (!line || line === host || links.some(l => l.provider === link.inProvider && l.account === link.inAccount)) continue
    line.includedIn = { provider: host.provider, account: host.account }
  }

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
    if (line.withoutAccount || line.includedIn || line.state !== 'current') continue
    if (!line.price) unpriced++
    else total[line.price.currency] = Math.round(((total[line.price.currency] ?? 0) + line.price.monthly) * 100) / 100
  }
  const budgets = (input.budgets ?? []).map((budget): BudgetLine => ({
    ...budget,
    owner: budget.account ? accountLabel(input.labels, input.log, budget.account, markers)
      : budget.org ? cleanLabel(input.log.labels[budget.org] ?? '') || `organisation ${budget.org.slice(0, 4)}`
      : 'you',
    state: budget.from > today ? 'upcoming' : budget.end && budget.end < today ? 'ended' : 'current',
  })).sort((a, b) => a.provider.localeCompare(b.provider) || a.from.localeCompare(b.from))
  const budgetTotals: BudgetTotal[] = []
  for (const budget of budgets.filter(b => b.state === 'current')) {
    const sum = budgetTotals.find(t => t.provider === budget.provider && t.unit === budget.unit && t.renews === budget.renews
      && t.worth?.amount === budget.worth?.amount && t.worth?.currency === budget.worth?.currency)
    if (sum) sum.amount = Math.round((sum.amount + budget.amount) * 100) / 100
    else budgetTotals.push({ provider: budget.provider, unit: budget.unit, ...(budget.worth ? { worth: budget.worth } : {}), renews: budget.renews, amount: budget.amount })
  }
  return { lines, total, unpriced, budgets, budgetTotals }
}

