import { createHash, randomBytes } from 'node:crypto'

import { identityId, identityLogPath, readIdentityLog, type IdentityLog } from './claude-identity.js'
import { getConfigFilePath, readConfig, readPlans, updateConfig, type AccountLink, type AccountPrice, type CodeburnConfig, type LineKey, type PlanEnd, type PlanMap, type TypedListPrice, type TypedPlan, type UsageBudget } from './config.js'
import { CLAUDE_LIST_PRICES, planDisplayName } from './plans.js'
import { accountLabel } from './quota/accounts.js'
import { CLAUDE_ACCOUNT_KEY, loadLastReadings, type LastReadings } from './quota/last-reading.js'
import { cleanLabel, cleanText } from './quota/security.js'
import { renderTable } from './text-table.js'

export type ListPrice = { tier: string; monthly: number; currency: string; since: string }
export type PlanSource = 'sign-in log' | 'limit reading' | 'plan setting' | 'typed by you'
export type LinePrice =
  | { monthly: number; currency: string; source: 'list price'; since: string }
  /** No currency: a free plan adds nothing to any total. */
  | { monthly: 0; source: 'free plan' }
  | { monthly: number; currency: string; source: 'typed by you'; typedAt: string; from: string }
  | { monthly: number; currency: string; source: 'typed without an account'; typedAt?: string }
  | { monthly: number; currency: string; source: 'list price typed by you'; typedAt: string }
type ListedPrice =
  | { monthly: number; currency: string; source: 'list price'; since: string }
  | { monthly: number; currency: string; source: 'list price typed by you'; typedAt: string }
type AccountRef = { marker: string; label: string }
type LineRef = { id: string; provider: string; account: AccountRef | null }
export type LedgerLine = {
  /** Short and the same from run to run; every typing action takes it. */
  id: string
  provider: string
  /** The account label and marker; null when the kept reading names no account ("account unknown"), for a typed plan line and for the account-less setting. */
  account: AccountRef | null
  /** As recorded, cleaned; null when no plan was ever reported for the account. */
  plan: string | null
  planFrom: PlanSource[]
  /** Local calendar days; the exact instants are under `firstSeenAt` and `lastSeenAt`. */
  firstSeen?: string
  lastSeen?: string
  firstSeenAt?: string
  lastSeenAt?: string
  price: LinePrice | null
  /** A list price beside what is paid; never counted. */
  listPrice?: ListedPrice
  /** Paid for by the purchase of another line; adds nothing to the total. */
  includedIn?: LineRef
  /** The line it was included in has ended, so this line shows its own price again. */
  inclusionEnded?: LineRef & { on: string }
  state: 'current' | 'ended' | 'upcoming'
  /** A typed end: the line ends on this day and is ended from the day after. */
  endsOn?: string
  withoutAccount?: true
  /** A typed plan line for seats the tool has never seen. */
  typed?: { label: string; count: number; from: string }
  /** A typed plan line that stands in for a provider the tool sees limit readings for but no plan. */
  limitReadingsSeen?: true
}
export type BudgetLine = {
  id: string; provider: string; owner: string; amount: number; unit: string; worth?: { amount: number; currency: string }
  renews: 'monthly' | 'once'; from: string; end?: string; state: 'current' | 'ended' | 'upcoming'
}
export type BudgetTotal = { provider: string; unit: string; worth?: { amount: number; currency: string }; renews: 'monthly' | 'once'; amount: number }
export type Ledger = { lines: LedgerLine[]; total: Record<string, number>; unpriced: number; budgets: BudgetLine[]; budgetTotals: BudgetTotal[] }

export type LedgerInput = {
  log: IdentityLog
  readings: LastReadings
  labels?: Record<string, string>
  typed: AccountPrice[]
  listPrices?: TypedListPrice[]
  links?: AccountLink[]
  ends?: PlanEnd[]
  budgets?: UsageBudget[]
  typedPlans?: TypedPlan[]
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

function planKey(provider: string, plan: string | null | undefined): string {
  const name = cleanText(plan ?? '').toLowerCase()
  return provider === 'claude' && name === 'ultra' ? 'max 20x' : name
}

/** Two spellings of one plan compare equal: case and spacing are ignored, and Claude's "Ultra" is "Max 20x". */
export function samePlan(provider: string, a: string | null | undefined, b: string | null | undefined): boolean {
  return planKey(provider, a) === planKey(provider, b)
}

function sameKey(a: LineKey, b: LineKey): boolean {
  if (a.typedPlan || b.typedPlan) return a.typedPlan === b.typedPlan
  return a.provider === b.provider && a.account === b.account && samePlan(a.provider, a.plan, b.plan)
}

function keyOf(line: LedgerLine): LineKey {
  return line.typed
    ? { provider: line.provider, typedPlan: line.id }
    : { provider: line.provider, ...(line.account ? { account: line.account.marker } : {}), ...(line.plan !== null ? { plan: line.plan } : {}) }
}

const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 6)
const cents = (monthly: number) => Math.round(monthly * 100)

function observations(log: IdentityLog, readings: LastReadings): Observation[] {
  const out: Observation[] = log.entries.map(e => ({ provider: 'claude', marker: identityId(e), plan: e.plan, at: e.observedAt, source: 'sign-in log' }))
  const logged = new Set(out.filter(o => cleanText(o.plan ?? '')).map(o => o.marker))
  for (const [key, reading] of Object.entries(readings)) {
    // An `outcome` entry is a CLI attempt, not a reading.
    if (reading.outcome) continue
    const base = { plan: reading.plan, at: reading.at, source: 'limit reading' as const }
    if (key.startsWith(CLAUDE_ACCOUNT_KEY)) {
      const marker = key.slice(CLAUDE_ACCOUNT_KEY.length)
      // The sign-in log wins: a kept reading's plan is used only for an account the log has no plan for.
      out.push({ provider: 'claude', marker, ...base, ...(logged.has(marker) ? { plan: undefined } : {}) })
    } else {
      out.push({ provider: key.startsWith('claude-config:') ? 'claude' : cleanText(key), ...base })
    }
  }
  return out
}

/** Time order; at one instant the first recorded stands; a single different reading between two of the same plan is ignored. */
function planSequence(provider: string, group: Observation[]): Observation[] {
  const seq = group.filter(o => cleanText(o.plan ?? '')).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .filter((o, i, all) => i === 0 || Date.parse(all[i - 1]!.at) !== Date.parse(o.at))
  const kept: Observation[] = []
  seq.forEach((o, i) => {
    const last = kept.at(-1)
    if (!last || samePlan(provider, last.plan, o.plan) || i === seq.length - 1 || samePlan(provider, seq[i + 1]!.plan, o.plan)) kept.push(o)
  })
  return kept
}

function priceFor(input: LedgerInput, key: LineKey, plan: string | null, end: string, base?: AccountPrice): Pick<LedgerLine, 'price' | 'listPrice'> {
  const typed = [...(base ? [base] : []), ...input.typed.filter(t => sameKey(t, key))]
    .filter(t => t.from <= end)
    .sort((a, b) => a.from.localeCompare(b.from) || a.typedAt.localeCompare(b.typedAt))
    .at(-1)
  const found = key.provider === 'claude' && plan !== null ? input.list.find(entry => samePlan('claude', entry.tier, plan)) : undefined
  const typedList = (input.listPrices ?? []).filter(l => sameKey(l, key)).sort((a, b) => a.typedAt.localeCompare(b.typedAt)).at(-1)
  const listed: ListedPrice | undefined = typedList
    ? { monthly: typedList.cents / 100, currency: typedList.currency, source: 'list price typed by you', typedAt: typedList.typedAt }
    : found ? { monthly: cents(found.monthly) / 100, currency: found.currency, source: 'list price', since: found.since } : undefined
  const price: LinePrice | null = typed ? { monthly: typed.cents / 100, currency: typed.currency, source: 'typed by you', typedAt: typed.typedAt, from: typed.from }
    // With nothing typed as paid, a list price the person typed is the counted price.
    : listed?.source === 'list price typed by you' ? listed
    : plan !== null && samePlan(key.provider, plan, 'free') ? { monthly: 0, source: 'free plan' }
    : found ? { monthly: cents(found.monthly) / 100, currency: found.currency, source: 'list price', since: found.since }
    : null
  // A list price sits beside a typed price only.
  const beside = typed ? listed : undefined
  return { price, ...(beside ? { listPrice: beside } : {}) }
}

const lineEnd = (line: LedgerLine) => line.endsOn ?? line.lastSeen!
const ref = (line: LedgerLine): LineRef => ({ id: line.id, provider: line.provider, account: line.account })

export function buildLedger(input: LedgerInput): Ledger {
  const groups = new Map<string, Observation[]>()
  for (const o of observations(input.log, input.readings)) {
    const key = `${o.provider}\0${o.marker ?? ''}`
    groups.set(key, [...groups.get(key) ?? [], o])
  }
  const markers = [...groups.values()].map(g => g[0]!.marker).filter((m): m is string => !!m)
  // A kept reading with no account is shown only for a provider with no observed account line, so it is never counted twice.
  for (const [key, group] of groups) {
    if (!group[0]!.marker && [...groups.values()].some(g => g[0]!.marker && g[0]!.provider === group[0]!.provider)) groups.delete(key)
  }
  // ponytail: a removed account keeps its current line; nothing records a removal yet. End the line once removals are recorded.
  const today = day(input.now)
  const lines: LedgerLine[] = []
  for (const group of groups.values()) {
    const { provider, marker } = group[0]!
    const account = marker ? { marker, label: accountLabel(input.labels, input.log, marker, markers) } : null
    const ends = (input.ends ?? []).filter(e => e.provider === provider && e.account === marker && !e.typedPlan)
    const runs: Observation[][] = []
    for (const o of planSequence(provider, group)) {
      const run = runs.at(-1)
      // The same plan seen after its typed end starts a new line.
      const cut = run && ends.some(e => samePlan(provider, e.plan, o.plan) && day(run.at(-1)!.at) <= e.end && e.end < day(o.at))
      if (run && samePlan(provider, run[0]!.plan, o.plan) && !cut) run.push(o)
      else runs.push([o])
    }
    if (runs.length === 0) runs.push([...group].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)))
    runs.forEach((run, index) => {
      // A line merged from several spellings of one plan shows the latest.
      const raw = run.at(-1)!.plan
      const plan = cleanText(raw ?? '') ? cleanText(raw!) : null
      const next = runs[index + 1]
      const endsOn = ends.filter(e => samePlan(provider, e.plan, plan) && e.end >= day(run[0]!.at) && (!next || e.end < day(next[0]!.at))).map(e => e.end).sort().at(-1)
      const state = next || (endsOn && endsOn < today) ? 'ended' : 'current'
      const occurrence = runs.slice(0, index).filter(r => samePlan(provider, r[0]!.plan, plan)).length
      const key = { provider, ...(marker ? { account: marker } : {}), ...(plan !== null ? { plan } : {}) }
      lines.push({
        id: `p${shortHash(`${provider}\0${marker ?? ''}\0${planKey(provider, plan)}\0${occurrence}`)}`,
        provider, account, plan,
        planFrom: [...new Set(run.map(o => o.source))].sort(),
        firstSeen: day(run[0]!.at), lastSeen: day(run.at(-1)!.at), firstSeenAt: run[0]!.at, lastSeenAt: run.at(-1)!.at,
        ...priceFor(input, key, plan, state === 'current' ? today : endsOn ?? day(run.at(-1)!.at)),
        state,
        ...(endsOn ? { endsOn } : {}),
      })
    })
  }
  lines.sort((a, b) => a.provider.localeCompare(b.provider) || (a.account?.label ?? '').localeCompare(b.account?.label ?? '') || (a.firstSeenAt ?? '').localeCompare(b.firstSeenAt ?? ''))

  // A provider seen only with no plan is replaced by the plan lines the person typed for it.
  const standIns = new Set((input.typedPlans ?? []).map(p => p.provider).filter(provider => {
    const seen = lines.filter(l => l.provider === provider)
    return seen.length === 1 && seen[0]!.plan === null
  }))
  for (let i = lines.length - 1; i >= 0; i--) if (standIns.has(lines[i]!.provider)) lines.splice(i, 1)
  for (const plan of input.typedPlans ?? []) {
    const ends = (input.ends ?? []).filter(e => e.typedPlan === plan.id).map(e => e.end).sort()
    const end = ends.at(-1) ?? plan.end
    const state = plan.from > today ? 'upcoming' : end && end < today ? 'ended' : 'current'
    const stands = standIns.has(plan.provider)
    const key = { provider: plan.provider, typedPlan: plan.id }
    const base = { ...key, cents: plan.cents, currency: plan.currency, from: plan.from, typedAt: plan.typedAt }
    lines.push({
      id: plan.id, provider: plan.provider, account: null, plan: cleanText(plan.plan), planFrom: ['typed by you'],
      ...priceFor(input, key, cleanText(plan.plan), state === 'ended' ? end! : today < plan.from ? plan.from : today, base),
      state,
      ...(end ? { endsOn: end } : {}),
      typed: { label: plan.label, count: plan.count, from: plan.from },
      ...(stands ? { limitReadingsSeen: true as const } : {}),
    })
  }

  const links = input.links ?? []
  for (const link of links) {
    const line = lines.find(l => l.state === 'current' && sameKey(link.line, keyOf(l)))
    if (!line) continue
    const hostLines = lines.filter(l => sameKey(link.in, keyOf(l)))
    const host = hostLines.find(l => l.state === 'current')
    // No self-links and no chains: a host that is itself included is ignored.
    if (host && host !== line && !links.some(other => sameKey(other.line, keyOf(host)))) {
      line.includedIn = ref(host)
    } else if (!host && hostLines.length > 0) {
      const ended = hostLines.at(-1)!
      line.inclusionEnded = { ...ref(ended), on: lineEnd(ended) }
    }
  }

  for (const plan of Object.values(input.legacy)) {
    if (!plan || plan.id === 'none') continue
    lines.push({
      id: `s${shortHash(`setting\0${plan.provider}`)}`,
      provider: plan.provider, account: null, plan: planDisplayName(plan.id), planFrom: ['plan setting'],
      // A Copilot budget in AI credits is not a price.
      price: plan.monthlyCredits != null ? null : { monthly: cents(plan.monthlyUsd) / 100, currency: 'USD', source: 'typed without an account', ...(plan.setAt ? { typedAt: plan.setAt } : {}) },
      state: 'current', withoutAccount: true,
    })
  }

  const totalCents: Record<string, number> = {}
  let unpriced = 0
  for (const line of lines) {
    // A line whose plan was never reported is neither priced nor unpriced until a price is typed for it.
    if (line.withoutAccount || line.includedIn || line.state !== 'current' || (line.plan === null && !line.price)) continue
    if (!line.price) unpriced++
    else if (line.price.source !== 'free plan') totalCents[line.price.currency] = (totalCents[line.price.currency] ?? 0) + cents(line.price.monthly) * (line.typed?.count ?? 1)
  }
  const total = Object.fromEntries(Object.entries(totalCents).map(([currency, sum]) => [currency, sum / 100]))

  const budgets = (input.budgets ?? []).map((budget): BudgetLine => ({
    id: budget.id, provider: cleanText(budget.provider),
    owner: budget.account ? accountLabel(input.labels, input.log, budget.account, markers)
      : budget.org ? cleanLabel(input.log.labels[budget.org] ?? '') || `organisation ${budget.org.slice(0, 4)}`
      : budget.ownerLabel ? `${cleanLabel(budget.ownerLabel)} (${budget.ownerKind ?? 'account'} never seen)`
      : 'you',
    amount: budget.amountCents / 100, unit: cleanText(budget.unit),
    ...(budget.worth ? { worth: { amount: budget.worth.micros / 1_000_000, currency: budget.worth.currency } } : {}),
    renews: budget.renews, from: budget.from, ...(budget.end ? { end: budget.end } : {}),
    state: budget.from > today ? 'upcoming' : budget.end && budget.end < today ? 'ended' : 'current',
  })).sort((a, b) => a.provider.localeCompare(b.provider) || a.from.localeCompare(b.from))
  const sums = new Map<string, BudgetTotal & { cents: number }>()
  for (const budget of input.budgets ?? []) {
    const line = budgets.find(b => b.id === budget.id)!
    if (line.state !== 'current') continue
    const key = [line.provider, line.unit, line.renews, budget.worth?.micros ?? '', budget.worth?.currency ?? ''].join('\0')
    const sum = sums.get(key) ?? { provider: line.provider, unit: line.unit, ...(line.worth ? { worth: line.worth } : {}), renews: line.renews, amount: 0, cents: 0 }
    sum.cents += budget.amountCents
    sums.set(key, sum)
  }
  const budgetTotals = [...sums.values()].map(({ cents: sum, ...rest }) => ({ ...rest, amount: sum / 100 }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.renews.localeCompare(b.renews))
  return { lines, total, unpriced, budgets, budgetTotals }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const isDate = (value: unknown): value is string => typeof value === 'string' && DATE.test(value) && day(`${value}T12:00:00`) === value

const isText = (v: unknown): v is string => typeof v === 'string'
const isOptText = (v: unknown) => v === undefined || typeof v === 'string'
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isMinor = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 100_000_000_000
const isCurrency = (v: unknown) => isText(v) && /^[A-Z]{3}$/.test(v)
const isKey = (e: unknown): e is LineKey & Record<string, unknown> => isObject(e) && isText(e.provider) && isOptText(e.account) && isOptText(e.plan) && isOptText(e.typedPlan)

/** The plan settings in config.json and what each entry must look like; anything else is ignored, never deleted. */
const SHAPES = {
  accountPrices: (e: unknown) => isKey(e) && isMinor(e.cents) && isCurrency(e.currency) && isDate(e.from) && isText(e.typedAt),
  listPrices: (e: unknown) => isKey(e) && isMinor(e.cents) && isCurrency(e.currency) && isText(e.typedAt),
  includedIn: (e: unknown) => isObject(e) && isKey(e.line) && isKey(e.in),
  planEnds: (e: unknown) => isKey(e) && isText(e.plan) && isDate(e.end),
  usageBudgets: (e: unknown) => isObject(e) && isText(e.id) && isText(e.provider) && isOptText(e.account) && isOptText(e.org) && isOptText(e.ownerLabel)
    && [undefined, 'account', 'organisation'].includes(e.ownerKind as string) && isMinor(e.amountCents) && isText(e.unit)
    && (e.worth === undefined || (isObject(e.worth) && isMinor(e.worth.micros) && (e.worth.micros as number) > 0 && isCurrency(e.worth.currency)))
    && (e.renews === 'monthly' || e.renews === 'once') && isDate(e.from) && (e.end === undefined || isDate(e.end)) && isText(e.typedAt),
  typedPlans: (e: unknown) => isObject(e) && isText(e.id) && isText(e.provider) && isText(e.label) && isText(e.plan) && isMinor(e.cents) && isCurrency(e.currency)
    && Number.isInteger(e.count) && (e.count as number) >= 1 && (e.count as number) <= 100_000 && isDate(e.from) && (e.end === undefined || isDate(e.end)) && isText(e.typedAt),
}
type ShapeKey = keyof typeof SHAPES

function entries<K extends ShapeKey>(config: CodeburnConfig, key: K, bad: string[]): NonNullable<CodeburnConfig[K]> {
  const value = config[key] as unknown
  if (value === undefined) return [] as unknown as NonNullable<CodeburnConfig[K]>
  const list = Array.isArray(value) ? value : []
  const ok = list.filter(SHAPES[key])
  if (!Array.isArray(value) || ok.length < list.length) bad.push(key)
  return ok as NonNullable<CodeburnConfig[K]>
}

let warned = false

/** Reads only CodeBurn's own config, identity log and kept readings. */
export async function readLedger(now = new Date()): Promise<Ledger> {
  const [config, legacy, log, store] = await Promise.all([readConfig(), readPlans(), readIdentityLog(), loadLastReadings()])
  if (!log) throw new Error(`Cannot read ${identityLogPath()}.`)
  if (!store.writable) throw new Error('The kept readings were written by a newer CodeBurn. Update CodeBurn to list plans.')
  const bad: string[] = []
  const input = {
    typed: entries(config, 'accountPrices', bad), listPrices: entries(config, 'listPrices', bad), links: entries(config, 'includedIn', bad),
    ends: entries(config, 'planEnds', bad), budgets: entries(config, 'usageBudgets', bad), typedPlans: entries(config, 'typedPlans', bad),
  }
  if (bad.length && !warned) {
    warned = true
    process.stderr.write(`codeburn: ignoring entries of ${bad.join(', ')} in ${getConfigFilePath()} that are not in the expected shape; they are left as they are.\n`)
  }
  return buildLedger({ log, readings: store.readings, labels: config.claudeConfigLabels, ...input, legacy, list: CLAUDE_LIST_PRICES, now })
}

/** Changes one plan setting list under the config lock; an entry that is not in the expected shape is kept as it is. */
async function changeList<K extends ShapeKey>(key: K, change: (valid: unknown[], keep: unknown[]) => unknown[]): Promise<void> {
  await updateConfig(config => {
    const value = config[key] as unknown
    if (value !== undefined && !Array.isArray(value)) throw new Error(`${key} in ${getConfigFilePath()} is not a list. Fix it by hand; nothing was saved.`)
    const list = (value ?? []) as unknown[]
    const next = [...list.filter(e => !SHAPES[key](e)), ...change(list.filter(SHAPES[key]), list)]
    ;(config as Record<string, unknown>)[key] = next.length ? next : undefined
  })
}

/** A plain decimal amount in whole minor units: digits and one optional dot, at most `decimals` places, at most 1,000,000,000. */
export function parseAmount(text: string | undefined, what: string, decimals = 2): number {
  const value = text ?? ''
  const match = new RegExp(`^(\\d+)(?:\\.(\\d{1,${decimals}}))?$`).exec(value)
  const whole = match ? Number(match[1]) : NaN
  if (!match || whole > 1_000_000_000 || (whole === 1_000_000_000 && /[1-9]/.test(match[2] ?? ''))) {
    throw new Error(`${what} must be a plain number such as 19.99, with at most ${decimals} decimals and no more than 1000000000; got "${cleanText(value)}". Nothing was saved.`)
  }
  return whole * 10 ** decimals + Number((match[2] ?? '').padEnd(decimals, '0'))
}

function parseCount(text: string | undefined): number {
  const value = text ?? '1'
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100_000) throw new Error(`--count must be a whole number from 1 to 100000; got "${cleanText(value)}". Nothing was saved.`)
  return Number(value)
}

function parseCurrency(text: string | undefined): string {
  const currency = (text ?? 'USD').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`The currency must be a three-letter code such as USD or EUR; got "${cleanText(text ?? '')}". Nothing was saved.`)
  return currency
}

function lineName(line: LineRef & { typed?: { label: string } }): string {
  if (line.account) return `${line.provider} ${cleanLabel(line.account.label)} (${line.id})`
  return line.typed ? `${line.provider} ${cleanLabel(line.typed.label)} (${line.id})` : `${line.provider} (${line.id})`
}

/** A line by its id; an account by its marker (or a start of four or more characters that fits one) or label, meaning its
 *  current line; a provider with one line and no account by its name. A line that has ended is refused unless `ended` is set. */
function findLine(ledger: Ledger, value: string, ended = false): LedgerLine {
  const wanted = value.trim().toLowerCase()
  const lines = ledger.lines.filter(line => !line.withoutAccount)
  let hits = lines.filter(line => line.id === wanted)
  if (hits.length === 0) {
    const accounts = lines.filter(line => line.account && ((wanted.length >= 4 && /^[0-9a-f]+$/.test(wanted) && line.account.marker.startsWith(wanted))
      || cleanLabel(line.account.label).toLowerCase() === wanted))
    const typed = lines.filter(line => line.typed && cleanLabel(line.typed.label).toLowerCase() === wanted)
    const plain = lines.filter(line => !line.account && !line.typed && line.provider === wanted)
    const group = [...accounts, ...typed, ...plain]
    const owners = new Map(group.map(line => [`${line.provider}\0${line.account?.marker ?? line.id}`, line]))
    if (owners.size > 1) {
      throw new Error(`"${cleanText(value)}" matches more than one account or line:\n${[...owners.values()].map(line => `    ${lineName(line)}`).join('\n')}\nType more of the marker, or use a line id.`)
    }
    // An account means its latest line; that is its current line unless it has ended.
    hits = group.length ? [group.at(-1)!] : []
  }
  if (hits.length === 0) {
    if (/^[0-9a-f]{4,}$/.test(wanted)) {
      throw new Error(`This tool has never seen an account or line ${wanted}; for seats it has never seen, type a whole plan line with \`codeburn plans add <provider> <label> --plan <name> --price <amount>\`.`)
    }
    throw new Error(`No line matches "${cleanText(value)}". The line ids are in the first column of \`codeburn plans\`.`)
  }
  const line = hits[0]!
  if (!ended && line.state === 'ended') throw new Error(`${lineName(line)} ended on ${lineEnd(line)}. Only something typed earlier can be removed from an ended line.`)
  return line
}

export async function typePrice(value: string, amount: string | undefined, opts: { currency?: string; from?: string }, now = new Date()): Promise<string> {
  const minor = parseAmount(amount, 'The price')
  const currency = parseCurrency(opts.currency)
  const from = opts.from ?? day(now)
  if (!isDate(from)) throw new Error(`--from must be a date written YYYY-MM-DD; got "${cleanText(from)}". Nothing was saved.`)
  const line = findLine(await readLedger(now), value)
  const key = keyOf(line)
  await changeList('accountPrices', valid => [
    ...valid.filter(p => !(sameKey(p as AccountPrice, key) && (p as AccountPrice).from === from)),
    { ...key, cents: minor, currency, from, typedAt: now.toISOString() },
  ])
  return `${lineName(line)}: ${money(minor / 100, currency)} a month from ${from}, typed by you.`
}

export async function removePrices(value: string): Promise<string> {
  const line = findLine(await readLedger(), value, true)
  const key = keyOf(line)
  await changeList('accountPrices', valid => {
    const rest = valid.filter(p => !sameKey(p as AccountPrice, key))
    if (rest.length === valid.length) throw new Error(`${lineName(line)} has no typed price to remove.`)
    return rest
  })
  return `${lineName(line)}: typed prices removed.`
}

export async function typeListPrice(value: string, amount: string | undefined, opts: { currency?: string }, now = new Date()): Promise<string> {
  const minor = parseAmount(amount, 'The list price')
  const currency = parseCurrency(opts.currency)
  const line = findLine(await readLedger(now), value)
  const key = keyOf(line)
  await changeList('listPrices', valid => [...valid.filter(p => !sameKey(p as TypedListPrice, key)), { ...key, cents: minor, currency, typedAt: now.toISOString() }])
  return `${lineName(line)}: list price ${money(minor / 100, currency)} a month, typed by you. It is shown beside what you pay and never counted.`
}

export async function removeListPrice(value: string): Promise<string> {
  const line = findLine(await readLedger(), value, true)
  const key = keyOf(line)
  await changeList('listPrices', valid => {
    const rest = valid.filter(p => !sameKey(p as TypedListPrice, key))
    if (rest.length === valid.length) throw new Error(`${lineName(line)} has no typed list price to remove.`)
    return rest
  })
  return `${lineName(line)}: typed list price removed.`
}

export async function includeLine(value: string, inValue: string): Promise<string> {
  const ledger = await readLedger()
  const line = findLine(ledger, value)
  const host = findLine(ledger, inValue)
  const lineKey = keyOf(line)
  const hostKey = keyOf(host)
  await changeList('includedIn', valid => {
    const links = (valid as AccountLink[]).filter(l => !sameKey(l.line, lineKey))
    if (line === host) throw new Error('A line cannot be included in itself.')
    if (links.some(l => sameKey(l.line, hostKey))) throw new Error(`${lineName(host)} is itself included in another line, so nothing can be included in it.`)
    if (links.some(l => sameKey(l.in, lineKey))) throw new Error(`Other lines are included in ${lineName(line)}, so it cannot be included in another line.`)
    return [...links, { line: lineKey, in: hostKey }]
  })
  return `${lineName(line)} is now included in ${lineName(host)}.`
}

export async function removeInclude(value: string): Promise<string> {
  const line = findLine(await readLedger(), value, true)
  const key = keyOf(line)
  await changeList('includedIn', valid => {
    const rest = (valid as AccountLink[]).filter(l => !sameKey(l.line, key))
    if (rest.length === valid.length) throw new Error(`${lineName(line)} is not included in another line.`)
    return rest
  })
  return `${lineName(line)} is no longer included in another line.`
}

export async function typeEnd(value: string, end: string): Promise<string> {
  if (!isDate(end)) throw new Error(`The end must be a date written YYYY-MM-DD; got "${cleanText(end)}". Nothing was saved.`)
  const line = findLine(await readLedger(), value)
  if (line.plan === null) throw new Error(`No plan is reported for ${lineName(line)}, so there is no plan to end.`)
  const first = line.typed?.from ?? line.firstSeen!
  if (end < first) throw new Error(`${end} is before ${first}, the first day of the ${line.plan} line ${lineName(line)}. Type a later day.`)
  const key = keyOf(line)
  await changeList('planEnds', valid => [
    ...valid.filter(e => !(sameKey(e as PlanEnd, key) && (e as PlanEnd).end === line.endsOn)),
    { ...key, plan: line.plan!, end },
  ])
  return `${lineName(line)}: ${line.plan} ends on ${end}.`
}

export async function removeEnd(value: string): Promise<string> {
  const line = findLine(await readLedger(), value, true)
  const key = keyOf(line)
  await changeList('planEnds', valid => {
    const rest = valid.filter(e => !(sameKey(e as PlanEnd, key) && (e as PlanEnd).end === line.endsOn))
    if (!line.endsOn || rest.length === valid.length) throw new Error(`${lineName(line)} has no typed end to remove.`)
    return rest
  })
  return `${lineName(line)}: the typed end of ${line.endsOn} is removed.`
}

export async function addBudget(providerName: string, amount: string | undefined, opts: { unit?: string; worth?: string; currency?: string; account?: string; org?: string; once?: boolean; from?: string; end?: string }, now = new Date()): Promise<string> {
  const provider = cleanText(providerName).toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(provider)) throw new Error(`The provider must be one word such as claude or openai; got "${cleanText(providerName)}".`)
  const amountCents = parseAmount(amount, 'The amount')
  let unit = cleanLabel(opts.unit ?? 'USD')
  let worth: UsageBudget['worth']
  if (opts.worth !== undefined) {
    const micros = parseAmount(opts.worth, '--worth', 6)
    if (!unit || micros === 0) throw new Error('A named credit needs --unit <name> and --worth <value of one credit> above 0.')
    worth = { micros, currency: parseCurrency(opts.currency) }
  } else if (/^[A-Za-z]{3}$/.test(unit)) {
    unit = unit.toUpperCase()
  } else {
    throw new Error(`--unit must be a three-letter currency code, or a credit name with --worth; got "${unit}".`)
  }
  if (opts.account && opts.org) throw new Error('A budget belongs to one account or one organisation, not both.')
  const from = opts.from ?? day(now)
  if (!isDate(from)) throw new Error(`--from must be a date written YYYY-MM-DD; got "${cleanText(from)}".`)
  if (opts.end !== undefined && (!isDate(opts.end) || opts.end < from)) throw new Error(`--end must be a date written YYYY-MM-DD, on or after ${from}; got "${cleanText(opts.end)}".`)
  // An account or organisation the tool has never seen is kept under the typed label.
  let owner: Pick<UsageBudget, 'account' | 'org' | 'ownerLabel' | 'ownerKind'> = {}
  if (opts.account) {
    const ledger = await readLedger(now)
    const wanted = opts.account.trim().toLowerCase()
    const hits = [...new Set(ledger.lines.filter(l => l.account && (l.id === wanted || (wanted.length >= 4 && l.account.marker.startsWith(wanted)) || cleanLabel(l.account.label).toLowerCase() === wanted)).map(l => l.account!.marker))]
    if (hits.length > 1) throw new Error(`More than one account matches "${cleanText(opts.account)}". Type more of its marker.`)
    owner = hits.length ? { account: hits[0]! } : { ownerLabel: cleanLabel(opts.account), ownerKind: 'account' }
  } else if (opts.org) {
    const log = await readIdentityLog()
    const wanted = opts.org.trim().toLowerCase()
    const orgs = [...new Set((log?.entries ?? []).map(e => e.orgHash).filter((o): o is string => !!o))]
    const hits = orgs.filter(o => (wanted.length >= 4 && o.startsWith(wanted)) || cleanLabel(log?.labels[o] ?? '').toLowerCase() === wanted)
    if (hits.length > 1) throw new Error(`More than one organisation matches "${cleanText(opts.org)}". Type more of its marker.`)
    owner = hits.length ? { org: hits[0]! } : { ownerLabel: cleanLabel(opts.org), ownerKind: 'organisation' }
  }
  if (owner.ownerLabel === '') throw new Error('The account or organisation needs a name.')
  const budget: UsageBudget = { id: `b${randomBytes(3).toString('hex')}`, provider, ...owner, amountCents, unit, ...(worth ? { worth } : {}), renews: opts.once ? 'once' : 'monthly', from, ...(opts.end ? { end: opts.end } : {}), typedAt: now.toISOString() }
  await changeList('usageBudgets', valid => [...valid, budget])
  return `Budget ${budget.id} added: ${provider}, ${budgetAmount({ amount: amountCents / 100, unit, ...(worth ? { worth: { amount: worth.micros / 1_000_000, currency: worth.currency } } : {}) })} ${budget.renews === 'once' ? 'bought once' : 'a month'} from ${from}.`
}

export async function removeBudget(id: string): Promise<string> {
  await changeList('usageBudgets', valid => {
    const rest = valid.filter(b => (b as UsageBudget).id !== id.trim().toLowerCase())
    if (rest.length === valid.length) throw new Error(`No budget has the id "${cleanText(id)}". The ids are in the budget section of \`codeburn plans\`.`)
    return rest
  })
  return `Budget ${cleanText(id)} removed.`
}

export async function addPlan(providerName: string, label: string, opts: { plan?: string; price?: string; currency?: string; count?: string; from?: string; end?: string }, now = new Date()): Promise<string> {
  const provider = cleanText(providerName).toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(provider)) throw new Error(`The provider must be one word such as claude or cursor; got "${cleanText(providerName)}".`)
  const name = cleanLabel(label)
  const plan = cleanLabel(opts.plan ?? '')
  if (!name || !plan) throw new Error('A typed plan line needs a label and --plan <name>.')
  const minor = parseAmount(opts.price, '--price')
  const currency = parseCurrency(opts.currency)
  const count = parseCount(opts.count)
  const from = opts.from ?? day(now)
  if (!isDate(from)) throw new Error(`--from must be a date written YYYY-MM-DD; got "${cleanText(from)}".`)
  if (opts.end !== undefined && (!isDate(opts.end) || opts.end < from)) throw new Error(`--end must be a date written YYYY-MM-DD, on or after ${from}; got "${cleanText(opts.end)}".`)
  const typed: TypedPlan = { id: `t${randomBytes(3).toString('hex')}`, provider, label: name, plan, cents: minor, currency, count, from, ...(opts.end ? { end: opts.end } : {}), typedAt: now.toISOString() }
  await changeList('typedPlans', valid => [...valid, typed])
  return `Plan line ${typed.id} added: ${provider} ${name}, ${count} × ${plan} at ${money(minor / 100, currency)} a month from ${from}.`
}

export async function removePlan(id: string): Promise<string> {
  await changeList('typedPlans', valid => {
    const rest = valid.filter(p => (p as TypedPlan).id !== id.trim().toLowerCase())
    if (rest.length === valid.length) throw new Error(`No typed plan line has the id "${cleanText(id)}". The ids are in the first column of \`codeburn plans\`.`)
    return rest
  })
  return `Plan line ${cleanText(id)} removed.`
}

function decimal(minor: number, places: number): string {
  const text = String(minor).padStart(places + 1, '0')
  return `${text.slice(0, -places)}.${text.slice(-places)}`
}

function money(monthly: number, currency: string): string {
  return `${decimal(cents(monthly), 2)} ${currency}`
}

function listText(listed: ListedPrice): string {
  return listed.source === 'list price'
    ? `list price ${money(listed.monthly, listed.currency)}, in CodeBurn's list since ${listed.since}`
    : `list price typed by you ${money(listed.monthly, listed.currency)}`
}

function priceSource(line: LedgerLine): string {
  const price = line.price
  const own = !price ? ''
    : price.source === 'list price' ? `list price, in CodeBurn's list since ${price.since}`
    : price.source === 'free plan' ? ''
    : price.source === 'typed by you' ? `typed by you ${day(price.typedAt)}, from ${price.from}`
    : price.source === 'list price typed by you' ? `list price typed by you ${day(price.typedAt)}`
    : price.typedAt ? `typed without an account ${day(price.typedAt)}` : 'typed without an account'
  return [own, line.listPrice ? listText(line.listPrice) : ''].filter(Boolean).join('; ')
}

function priceText(line: LedgerLine): string {
  if (line.includedIn) return `included in ${lineName(line.includedIn)}`
  if (!line.price) return line.plan === null ? '' : 'unknown'
  if (line.price.source === 'free plan') return '0 (free plan)'
  const one = money(line.price.monthly, line.price.currency)
  return line.typed && line.typed.count > 1 ? `${line.typed.count} × ${one}` : one
}

function stateText(line: LedgerLine): string {
  if (line.state === 'upcoming') return `starts on ${line.typed?.from}`
  if (line.state === 'ended') return `ended ${lineEnd(line)}`
  return line.endsOn ? `ends on ${line.endsOn}` : 'current'
}

function accountText(line: LedgerLine): string {
  return line.account ? cleanLabel(line.account.label) : line.typed ? cleanLabel(line.typed.label) : line.withoutAccount ? 'none (whole tool)' : 'account unknown'
}

function planFromText(line: LedgerLine): string {
  if (line.limitReadingsSeen) return `typed by you; CodeBurn sees limit readings for ${line.provider} but no plan`
  return line.typed ? 'typed by you, never seen by this tool' : line.planFrom.join(', ')
}

export function ledgerNotes(ledger: Ledger): string[] {
  return [
    ...ledger.lines.filter(line => line.inclusionEnded).map(line =>
      `${lineName(line)} was included in ${lineName(line.inclusionEnded!)}, which ended on ${line.inclusionEnded!.on}, so it shows its own price again.`),
    ...ledger.lines.filter(line => line.withoutAccount).map(line =>
      `The ${line.provider} line typed without an account comes from \`codeburn plan\` and is not in the total: remove it with \`codeburn plan reset --provider ${line.provider}\`, or give its price to one account with \`codeburn plans price <line id> <amount>\`.`),
  ]
}

/** The JSON form: every text field cleaned the same way as in the table. */
export function ledgerJson(ledger: Ledger): string {
  return JSON.stringify({ ...ledger, notes: ledgerNotes(ledger) }, (_key, value: unknown) => typeof value === 'string' ? cleanText(value) : value, 2)
}

function budgetAmount(b: Pick<BudgetLine, 'amount' | 'unit' | 'worth'>): string {
  if (!b.worth) return money(b.amount, b.unit)
  const worth = decimal(Math.round(b.worth.amount * 1_000_000), 6).replace(/(\.\d\d\d*?)0+$/, '$1')
  return `${b.amount % 1 === 0 ? b.amount : decimal(cents(b.amount), 2)} ${cleanText(b.unit)} at ${worth} ${b.worth.currency} each`
}

function totalLines(ledger: Ledger): string[] {
  const known = Object.entries(ledger.total).map(([currency, monthly]) => money(monthly, currency)).join(', ')
  const onlyFree = !known && ledger.unpriced === 0 && ledger.lines.some(l => l.state === 'current' && l.price?.source === 'free plan')
  return [onlyFree ? 'Nothing to pay: only free plans.'
    : `Total a month, current lines with a known price: ${known || 'none'}. ${ledger.unpriced === 1 ? '1 current line has' : `${ledger.unpriced} current lines have`} no price.`,
  ...ledgerNotes(ledger)]
}

function budgetRows(ledger: Ledger): string[][] {
  return ledger.budgets.map(b => [
    b.id, b.provider, cleanLabel(b.owner), budgetAmount(b), b.renews === 'once' ? 'bought once' : 'every month', b.from, b.end ?? '',
    b.state === 'upcoming' ? `starts on ${b.from}` : b.state === 'ended' ? `ended ${b.end}` : 'current',
  ])
}

function budgetFooter(ledger: Ledger): string {
  const totals = ledger.budgetTotals.map(t => `${t.provider} ${budgetAmount(t)} ${t.renews === 'once' ? 'bought once' : 'a month'}`).join('; ')
  return `Budget totals, current: ${totals || 'none'}.`
}

const BUDGET_HEAD = 'Usage budgets, typed by you. They are not seats and are never added to what you pay.'

const WIDTH = 120

function fit(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, width - 1)}…`
}

function wrapText(text: string, indent = ''): string[] {
  const out: string[] = []
  for (const word of text.split(' ')) {
    const last = out.length - 1
    if (last >= 0 && out[last]!.length + 1 + word.length <= WIDTH) out[last] += ` ${word}`
    else out.push(`${out.length ? indent : ''}${word}`)
  }
  return out
}

/** Plain columns with each row's details on indented lines below it, so the default view fits 120 characters. */
function compact(headers: string[], rows: { cells: string[]; details: string[] }[], right: number): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r.cells[i]!.length)))
  const line = (cells: string[]) => cells.map((c, i) => i === right ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)).join('  ').trimEnd()
  return [line(headers), ...rows.flatMap(r => [line(r.cells), ...r.details.filter(Boolean).flatMap(d => wrapText(`    ${d}`, '      '))])]
}

export function renderLedger(ledger: Ledger, opts: { color?: boolean; wide?: boolean } = {}): string {
  if (opts.wide) return renderWide(ledger, opts)
  const rows = ledger.lines.map(line => {
    const account = accountText(line)
    const plan = line.plan === null ? 'not reported' : cleanText(line.plan)
    const where = [
      line.account ? `marker ${line.account.marker}` : '',
      line.firstSeen && line.lastSeen ? `seen ${line.firstSeen} to ${line.lastSeen}` : '',
      `plan from ${planFromText(line)}`,
      account.length > 24 || plan.length > 20 ? `full name ${account}, ${plan}` : '',
    ].filter(Boolean).join(' · ')
    const price = line.includedIn ? `included in ${lineName(line.includedIn)}` : priceSource(line) ? `price ${priceSource(line)}` : ''
    return { cells: [line.id, line.provider, fit(account, 24), fit(plan, 20), line.includedIn ? 'included' : priceText(line), stateText(line)], details: [where, price] }
  })
  const budgets = ledger.budgets.length === 0 ? [] : ['', ...wrapText(BUDGET_HEAD), ...compact(['Id', 'Provider', 'For', 'Amount', 'State'], ledger.budgets.map((b, i) => {
    const row = budgetRows(ledger)[i]!
    return { cells: [row[0]!, row[1]!, fit(row[2]!, 40), row[3]!, row[7]!], details: [`${row[4]} · from ${b.from}${b.end ? ` · ends ${b.end}` : ''}`] }
  }), -1), ...wrapText(budgetFooter(ledger))]
  return [...compact(['Id', 'Provider', 'Account', 'Plan', 'Price a month', 'State'], rows, 4), '', ...totalLines(ledger).flatMap(t => wrapText(t)), ...budgets].join('\n')
}

function renderWide(ledger: Ledger, opts: { color?: boolean }): string {
  const rows = ledger.lines.map(line => [
    line.id, line.provider, accountText(line), line.account?.marker ?? '', line.plan === null ? 'not reported' : cleanText(line.plan), planFromText(line),
    line.firstSeen && line.lastSeen ? `${line.firstSeen} to ${line.lastSeen}` : '', priceText(line), line.includedIn ? '' : priceSource(line), stateText(line),
  ])
  const columns = ['Id', 'Provider', 'Account', 'Marker', 'Plan', 'Plan from', 'Seen', 'Price a month', 'Price from', 'State'].map(header => ({ header, right: header === 'Price a month' }))
  const budgets = ledger.budgets.length === 0 ? [] : ['', BUDGET_HEAD, renderTable(['Id', 'Provider', 'For', 'Amount', 'Renews', 'From', 'End', 'State'].map(header => ({ header })), budgetRows(ledger), opts), budgetFooter(ledger)]
  return [renderTable(columns, rows, opts), ...totalLines(ledger), ...budgets].join('\n')
}
