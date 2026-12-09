import { randomBytes } from 'node:crypto'

import { identityId, identityLogPath, readIdentityLog, type IdentityLog } from './claude-identity.js'
import { readConfig, readPlans, saveConfig, type AccountLink, type AccountPrice, type PlanEnd, type PlanMap, type TypedPlan, type UsageBudget } from './config.js'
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
type ListedPrice = { monthly: number; currency: string; since: string }
type AccountRef = { marker: string; label: string }
export type LedgerLine = {
  provider: string
  /** The account label and marker; null when the kept reading names no account ("account unknown"), for a typed plan line and for the account-less setting. */
  account: AccountRef | null
  /** Exactly as recorded; null when no plan was ever recorded for the account. */
  plan: string | null
  planFrom: PlanSource[]
  firstSeen?: string
  lastSeen?: string
  price: LinePrice | null
  /** The list price beside a typed one; only the typed one counts. */
  listPrice?: ListedPrice
  /** Paid for by the purchase of another line; adds nothing to the total. */
  includedIn?: { provider: string; account: AccountRef | null }
  /** The line it was included in has ended, so this line shows its own price again. */
  inclusionEnded?: { provider: string; account: AccountRef | null; on: string }
  state: 'current' | 'ended' | 'upcoming'
  /** A typed end: the line ends on this day and is ended from the day after. */
  endsOn?: string
  withoutAccount?: true
  /** A typed plan line for seats the tool has never seen. */
  typed?: { id: string; label: string; count: number; from: string; end?: string }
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

/** Two spellings of one plan compare equal: case and spacing are ignored, and Claude's "Ultra" is "Max 20x". */
export function samePlan(provider: string, a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (plan: string | null | undefined) => {
    const name = cleanText(plan ?? '').toLowerCase()
    return provider === 'claude' && name === 'ultra' ? 'max 20x' : name
  }
  return norm(a) === norm(b)
}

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
      out.push({ provider: key.startsWith('claude-config:') ? 'claude' : key, ...base })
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

function priceFor(input: LedgerInput, provider: string, marker: string | undefined, plan: string | null, end: string): Pick<LedgerLine, 'price' | 'listPrice'> {
  const typed = input.typed
    .filter(t => t.provider === provider && t.account === marker && samePlan(provider, t.plan, plan) && t.from <= end)
    .sort((a, b) => a.from.localeCompare(b.from) || a.typedAt.localeCompare(b.typedAt))
    .at(-1)
  const found = provider === 'claude' && plan !== null ? input.list.find(entry => samePlan(provider, entry.tier, plan)) : undefined
  const listed = found ? { monthly: found.monthly, currency: found.currency, since: found.since } : undefined
  if (typed) return { price: { monthly: typed.monthly, currency: typed.currency, source: 'typed by you', typedAt: typed.typedAt, from: typed.from }, ...(listed ? { listPrice: listed } : {}) }
  if (plan !== null && samePlan(provider, plan, 'free')) return { price: { monthly: 0, source: 'free plan' } }
  return { price: listed ? { ...listed, source: 'list price' } : null }
}

const lineEnd = (line: LedgerLine) => line.endsOn ?? day(line.lastSeen!)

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
    const ends = (input.ends ?? []).filter(e => e.provider === provider && e.account === marker)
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
      const plan = run.at(-1)!.plan ?? null
      const next = runs[index + 1]
      const endsOn = ends.filter(e => samePlan(provider, e.plan, plan) && e.end >= day(run[0]!.at) && (!next || e.end < day(next[0]!.at))).map(e => e.end).sort().at(-1)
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

  const ofTarget = (provider: string, account?: string) => lines.filter(l => l.provider === provider && l.account?.marker === account)
  const links = input.links ?? []
  for (const link of links) {
    const line = ofTarget(link.provider, link.account).find(l => l.state === 'current')
    if (!line) continue
    const hostLines = ofTarget(link.inProvider, link.inAccount).filter(l => samePlan(l.provider, l.plan, link.inPlan ?? l.plan))
    const host = hostLines.find(l => l.state === 'current')
    // No self-links and no chains: a host that is itself included is ignored.
    if (host && host !== line && !links.some(l => l.provider === link.inProvider && l.account === link.inAccount)) {
      line.includedIn = { provider: host.provider, account: host.account }
    } else if (!host && hostLines.length > 0) {
      const ended = hostLines.at(-1)!
      line.inclusionEnded = { provider: ended.provider, account: ended.account, on: lineEnd(ended) }
    }
  }

  for (const plan of input.typedPlans ?? []) {
    const listed = plan.provider === 'claude' ? input.list.find(entry => samePlan('claude', entry.tier, plan.plan)) : undefined
    lines.push({
      provider: plan.provider, account: null, plan: plan.plan, planFrom: ['typed by you'],
      price: { monthly: plan.monthly, currency: plan.currency, source: 'typed by you', typedAt: plan.typedAt, from: plan.from },
      ...(listed ? { listPrice: { monthly: listed.monthly, currency: listed.currency, since: listed.since } } : {}),
      state: plan.from > today ? 'upcoming' : plan.end && plan.end < today ? 'ended' : 'current',
      typed: { id: plan.id, label: plan.label, count: plan.count, from: plan.from, ...(plan.end ? { end: plan.end } : {}) },
    })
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
    // A line whose plan was never reported (R14) is neither priced nor unpriced.
    if (line.withoutAccount || line.includedIn || line.state !== 'current' || line.plan === null) continue
    if (!line.price) unpriced++
    else if (line.price.source !== 'free plan') total[line.price.currency] = Math.round(((total[line.price.currency] ?? 0) + line.price.monthly * (line.typed?.count ?? 1)) * 100) / 100
  }
  const budgets = (input.budgets ?? []).map((budget): BudgetLine => ({
    ...budget,
    owner: budget.account ? accountLabel(input.labels, input.log, budget.account, markers)
      : budget.org ? cleanLabel(input.log.labels[budget.org] ?? '') || `organisation ${budget.org.slice(0, 4)}`
      : budget.ownerLabel ? `${cleanLabel(budget.ownerLabel)} (${budget.ownerKind ?? 'account'} never seen)`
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

/** Reads only CodeBurn's own config, identity log and kept readings. */
export async function readLedger(now = new Date()): Promise<Ledger> {
  const [config, legacy, log, store] = await Promise.all([readConfig(), readPlans(), readIdentityLog(), loadLastReadings()])
  if (!log) throw new Error(`Cannot read ${identityLogPath()}.`)
  if (!store.writable) throw new Error('The kept readings were written by a newer CodeBurn. Update CodeBurn to list plans.')
  return buildLedger({ log, readings: store.readings, labels: config.claudeConfigLabels, typed: config.accountPrices ?? [], links: config.includedIn ?? [], ends: config.planEnds ?? [], budgets: config.usageBudgets ?? [], typedPlans: config.typedPlans ?? [], legacy, list: CLAUDE_LIST_PRICES, now })
}

type Target = { provider: string; account?: string; name: string }

function lineName(line: Pick<LedgerLine, 'provider' | 'account'>): string {
  return line.account ? `${line.provider} ${cleanLabel(line.account.label)} (${line.account.marker})` : line.provider
}

/** A Claude account by its marker (any start of four or more characters that fits one) or its label; another provider by its name. */
function target(ledger: Ledger, value: string): Target {
  const wanted = value.trim().toLowerCase()
  const hits = new Map<string, Target>()
  for (const line of ledger.lines) {
    if (line.withoutAccount || line.typed) continue
    const fits = line.account
      ? (wanted.length >= 4 && line.account.marker.startsWith(wanted)) || cleanLabel(line.account.label).toLowerCase() === wanted
      : line.provider === wanted
    if (fits) hits.set(`${line.provider}\0${line.account?.marker ?? ''}`, { provider: line.provider, ...(line.account ? { account: line.account.marker } : {}), name: lineName(line) })
  }
  if (hits.size === 1) return [...hits.values()][0]!
  const choices = ledger.lines.filter(line => !line.withoutAccount && !line.typed && line.state === 'current').map(line => `    ${lineName(line)}`).join('\n')
  throw new Error(`${hits.size === 0 ? 'No line matches' : 'More than one line matches'} "${cleanText(value)}". The choices are:\n${choices}`)
}

const same = (a: { provider: string; account?: string }, b: { provider: string; account?: string }) => a.provider === b.provider && a.account === b.account

export async function typePrice(value: string, amount: number, opts: { currency?: string; from?: string }, now = new Date()): Promise<string> {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('The price must be a number of 0 or more.')
  const currency = (opts.currency ?? 'USD').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`The currency must be a three-letter code such as USD or EUR; got "${cleanText(opts.currency ?? '')}".`)
  const from = opts.from ?? day(now)
  if (!isDate(from)) throw new Error(`--from must be a date written YYYY-MM-DD; got "${cleanText(from)}".`)
  const ledger = await readLedger(now)
  const wanted = value.trim().toLowerCase()
  if (/^[0-9a-f]{4,}$/.test(wanted) && !ledger.lines.some(line => line.account?.marker.startsWith(wanted))) {
    throw new Error(`This tool has never seen an account with the marker ${wanted}; for seats it has never seen, type a whole plan line with \`codeburn plans add <provider> <label> --plan <name> --price <amount>\`.`)
  }
  const { name, ...key } = target(ledger, value)
  const plan = lastLine(ledger, key).plan
  const config = await readConfig()
  config.accountPrices = [
    ...(config.accountPrices ?? []).filter(p => !(same(p, key) && samePlan(key.provider, p.plan, plan) && p.from === from)),
    { ...key, ...(plan !== null ? { plan } : {}), monthly: amount, currency, from, typedAt: now.toISOString() },
  ]
  await saveConfig(config)
  return `${name}: ${money(amount, currency)} a month for ${plan === null ? 'its plan' : cleanText(plan)} from ${from}, typed by you.`
}

export async function removePrices(value: string): Promise<string> {
  const { name, ...key } = target(await readLedger(), value)
  const config = await readConfig()
  const rest = (config.accountPrices ?? []).filter(p => !same(p, key))
  if (rest.length === (config.accountPrices ?? []).length) throw new Error(`${name} has no typed price.`)
  config.accountPrices = rest.length ? rest : undefined
  await saveConfig(config)
  return `${name}: typed prices removed.`
}

export async function includeLine(value: string, inValue: string): Promise<string> {
  const ledger = await readLedger()
  const { name, ...line } = target(ledger, value)
  const { name: hostName, ...host } = target(ledger, inValue)
  const config = await readConfig()
  const links = (config.includedIn ?? []).filter(l => !same(l, line))
  if (same(line, host)) throw new Error('A line cannot be included in itself.')
  if (links.some(l => same(l, host))) throw new Error(`${hostName} is itself included in another line, so nothing can be included in it.`)
  if (links.some(l => same({ provider: l.inProvider, account: l.inAccount }, line))) throw new Error(`Other lines are included in ${name}, so it cannot be included in another line.`)
  const hostLine = lastLine(ledger, host)
  if (hostLine.state !== 'current') throw new Error(`${hostName} has ended, so nothing can be included in it.`)
  config.includedIn = [...links, { ...line, inProvider: host.provider, ...(host.account ? { inAccount: host.account } : {}), ...(hostLine.plan !== null ? { inPlan: hostLine.plan } : {}) }]
  await saveConfig(config)
  return `${name} is now included in ${hostName}.`
}

/** An end or a price always goes on the account's last line: a line a plan change has ended cannot take one. */
function lastLine(ledger: Ledger, key: { provider: string; account?: string }): LedgerLine {
  return ledger.lines.filter(line => !line.withoutAccount && !line.typed && same({ provider: line.provider, account: line.account?.marker }, key)).at(-1)!
}

export async function typeEnd(value: string, end: string): Promise<string> {
  if (!isDate(end)) throw new Error(`The end must be a date written YYYY-MM-DD; got "${cleanText(end)}".`)
  const ledger = await readLedger()
  const { name, ...key } = target(ledger, value)
  const line = lastLine(ledger, key)
  if (line.plan === null) throw new Error(`No plan is recorded for ${name}, so there is no plan to end.`)
  if (end < day(line.firstSeen!)) throw new Error(`${end} is before ${day(line.firstSeen!)}, the first day of the ${cleanText(line.plan)} line for ${name}. Type a later day.`)
  const config = await readConfig()
  const rest = (config.planEnds ?? []).filter(e => !(same(e, key) && e.plan === line.plan && e.end === line.endsOn))
  config.planEnds = [...rest, { ...key, plan: line.plan, end }]
  await saveConfig(config)
  return `${name}: ${cleanText(line.plan)} ends on ${end}.`
}

export async function removeEnd(value: string): Promise<string> {
  const ledger = await readLedger()
  const { name, ...key } = target(ledger, value)
  const line = lastLine(ledger, key)
  const config = await readConfig()
  const rest = (config.planEnds ?? []).filter(e => !(same(e, key) && e.plan === line.plan && e.end === line.endsOn))
  if (!line.endsOn || rest.length === (config.planEnds ?? []).length) throw new Error(`${name} has no typed end on its last line.`)
  config.planEnds = rest.length ? rest : undefined
  await saveConfig(config)
  return `${name}: the typed end of ${line.endsOn} is removed.`
}

export async function removeInclude(value: string): Promise<string> {
  const { name, ...line } = target(await readLedger(), value)
  const config = await readConfig()
  const rest = (config.includedIn ?? []).filter(l => !same(l, line))
  if (rest.length === (config.includedIn ?? []).length) throw new Error(`${name} is not included in another line.`)
  config.includedIn = rest.length ? rest : undefined
  await saveConfig(config)
  return `${name} is no longer included in another line.`
}

function money(monthly: number, currency: string): string {
  return `${monthly.toFixed(2)} ${currency}`
}

function priceSource(line: LedgerLine): string {
  const price = line.price!
  if (price.source === 'list price') return `list price, in CodeBurn's list since ${price.since}`
  if (price.source === 'free plan') return ''
  if (price.source === 'typed by you') {
    const list = line.listPrice ? `; list price ${money(line.listPrice.monthly, line.listPrice.currency)}, in CodeBurn's list since ${line.listPrice.since}` : ''
    return `typed by you ${day(price.typedAt)}, from ${price.from}${list}`
  }
  return price.typedAt ? `typed without an account ${day(price.typedAt)}` : 'typed without an account'
}

export function ledgerNotes(ledger: Ledger): string[] {
  return [
    ...ledger.lines.filter(line => line.inclusionEnded).map(line =>
      `${lineName(line)} was included in ${lineName(line.inclusionEnded!)}, which ended on ${line.inclusionEnded!.on}, so it shows its own price again.`),
    ...ledger.lines.filter(line => line.withoutAccount).map(line =>
      `The ${line.provider} line typed without an account comes from \`codeburn plan\` and is not in the total: remove it with \`codeburn plan reset --provider ${line.provider}\`, or give its price to one account with \`codeburn plans price <marker> <amount>\`.`),
  ]
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const isDate = (value: string) => DATE.test(value) && day(`${value}T12:00:00`) === value

export async function addBudget(providerName: string, amount: number, opts: { unit?: string; worth?: string; currency?: string; account?: string; org?: string; once?: boolean; from?: string; end?: string }, now = new Date()): Promise<string> {
  const provider = cleanText(providerName).toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(provider)) throw new Error(`The provider must be one word such as claude or openai; got "${cleanText(providerName)}".`)
  if (!Number.isFinite(amount) || amount < 0) throw new Error('The amount must be a number of 0 or more.')
  let unit = cleanLabel(opts.unit ?? 'USD')
  let worth: UsageBudget['worth']
  if (opts.worth !== undefined) {
    const value = Number(opts.worth)
    const currency = (opts.currency ?? 'USD').trim().toUpperCase()
    if (!unit || !Number.isFinite(value) || value <= 0 || !/^[A-Z]{3}$/.test(currency)) throw new Error('A named credit needs --unit <name> and --worth <value of one credit> above 0, with --currency as a three-letter code.')
    worth = { amount: value, currency }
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
    const hits = [...new Set(ledger.lines.filter(l => l.account && ((wanted.length >= 4 && l.account.marker.startsWith(wanted)) || cleanLabel(l.account.label).toLowerCase() === wanted)).map(l => l.account!.marker))]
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
  const budget: UsageBudget = { id: randomBytes(3).toString('hex'), provider, ...owner, amount, unit, ...(worth ? { worth } : {}), renews: opts.once ? 'once' : 'monthly', from, ...(opts.end ? { end: opts.end } : {}), typedAt: now.toISOString() }
  const config = await readConfig()
  config.usageBudgets = [...(config.usageBudgets ?? []), budget]
  await saveConfig(config)
  return `Budget ${budget.id} added: ${provider}, ${budgetAmount(budget)} ${budget.renews === 'once' ? 'bought once' : 'a month'} from ${from}.`
}

export async function removeBudget(id: string): Promise<string> {
  const config = await readConfig()
  const rest = (config.usageBudgets ?? []).filter(b => b.id !== id.trim().toLowerCase())
  if (rest.length === (config.usageBudgets ?? []).length) throw new Error(`No budget has the id "${cleanText(id)}". The ids are in the budget section of \`codeburn plans\`.`)
  config.usageBudgets = rest.length ? rest : undefined
  await saveConfig(config)
  return `Budget ${cleanText(id)} removed.`
}

export async function addPlan(providerName: string, label: string, opts: { plan?: string; price?: string; currency?: string; count?: string; from?: string; end?: string }, now = new Date()): Promise<string> {
  const provider = cleanText(providerName).toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(provider)) throw new Error(`The provider must be one word such as claude or cursor; got "${cleanText(providerName)}".`)
  const name = cleanLabel(label)
  const plan = cleanLabel(opts.plan ?? '')
  if (!name || !plan) throw new Error('A typed plan line needs a label and --plan <name>.')
  const monthly = Number(opts.price)
  if (opts.price === undefined || !Number.isFinite(monthly) || monthly < 0) throw new Error('A typed plan line needs --price <amount a month for one seat>, 0 or more.')
  const currency = (opts.currency ?? 'USD').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`The currency must be a three-letter code such as USD or EUR; got "${cleanText(opts.currency ?? '')}".`)
  const count = Number(opts.count ?? 1)
  if (!Number.isInteger(count) || count < 1) throw new Error('--count must be a whole number of 1 or more.')
  const from = opts.from ?? day(now)
  if (!isDate(from)) throw new Error(`--from must be a date written YYYY-MM-DD; got "${cleanText(from)}".`)
  if (opts.end !== undefined && (!isDate(opts.end) || opts.end < from)) throw new Error(`--end must be a date written YYYY-MM-DD, on or after ${from}; got "${cleanText(opts.end)}".`)
  const typed: TypedPlan = { id: randomBytes(3).toString('hex'), provider, label: name, plan, monthly, currency, count, from, ...(opts.end ? { end: opts.end } : {}), typedAt: now.toISOString() }
  const config = await readConfig()
  config.typedPlans = [...(config.typedPlans ?? []), typed]
  await saveConfig(config)
  return `Plan line ${typed.id} added: ${provider} ${name}, ${count} × ${plan} at ${money(monthly, currency)} a month from ${from}.`
}

export async function removePlan(id: string): Promise<string> {
  const config = await readConfig()
  const rest = (config.typedPlans ?? []).filter(p => p.id !== id.trim().toLowerCase())
  if (rest.length === (config.typedPlans ?? []).length) throw new Error(`No typed plan line has the id "${cleanText(id)}". The ids are in the Account column of \`codeburn plans\`.`)
  config.typedPlans = rest.length ? rest : undefined
  await saveConfig(config)
  return `Plan line ${cleanText(id)} removed.`
}

function budgetAmount(b: Pick<UsageBudget, 'amount' | 'unit' | 'worth'>): string {
  return b.worth ? `${b.amount} ${cleanText(b.unit)} at ${money(b.worth.amount, b.worth.currency)} each` : money(b.amount, b.unit)
}

function renderBudgets(ledger: Ledger, opts: { color?: boolean }): string[] {
  if (ledger.budgets.length === 0) return []
  const rows = ledger.budgets.map(b => [
    b.id, b.provider, cleanLabel(b.owner), budgetAmount(b), b.renews === 'once' ? 'bought once' : 'every month', b.from, b.end ?? '',
    b.state === 'upcoming' ? `starts ${b.from}` : b.state === 'ended' ? `ended ${b.end}` : 'current',
  ])
  const columns = ['Id', 'Provider', 'For', 'Amount', 'Renews', 'From', 'End', 'State'].map(header => ({ header }))
  const totals = ledger.budgetTotals.map(t => `${t.provider} ${budgetAmount(t)} ${t.renews === 'once' ? 'bought once' : 'a month'}`).join('; ')
  return ['', 'Usage budgets, typed by you. They are not seats and are never added to what you pay.', renderTable(columns, rows, opts), `Budget totals, current: ${totals || 'none'}.`]
}

export function renderLedger(ledger: Ledger, opts: { color?: boolean } = {}): string {
  const rows = ledger.lines.map(line => [
    line.provider,
    line.account ? cleanLabel(line.account.label) : line.typed ? `${cleanLabel(line.typed.label)} (${line.typed.id})` : line.withoutAccount ? 'none (whole tool)' : 'account unknown',
    line.account?.marker ?? '',
    line.plan === null ? 'not reported' : cleanText(line.plan),
    line.typed ? 'typed by you, never seen by this tool' : line.planFrom.join(', '),
    line.firstSeen && line.lastSeen ? `${day(line.firstSeen)} to ${day(line.lastSeen)}` : '',
    line.includedIn ? `included in ${lineName(line.includedIn)}`
      : !line.price ? (line.plan === null ? '' : 'unknown')
      : line.price.source === 'free plan' ? '0 (free plan)'
      : line.typed && line.typed.count > 1 ? `${line.typed.count} × ${money(line.price.monthly, line.price.currency)}`
      : money(line.price.monthly, line.price.currency),
    line.includedIn || !line.price ? '' : priceSource(line),
    line.state === 'upcoming' ? `starts on ${line.typed?.from}`
      : line.state === 'ended' ? `ended ${line.typed?.end ?? lineEnd(line)}`
      : line.endsOn ?? line.typed?.end ? `ends on ${line.endsOn ?? line.typed!.end}` : line.state,
  ])
  const columns = ['Provider', 'Account', 'Marker', 'Plan', 'Plan from', 'Seen', 'Price a month', 'Price from', 'State'].map(header => ({ header, right: header === 'Price a month' }))
  const known = Object.entries(ledger.total).map(([currency, monthly]) => money(monthly, currency)).join(', ')
  const onlyFree = !known && ledger.unpriced === 0 && ledger.lines.some(l => l.state === 'current' && l.price?.source === 'free plan')
  const total = onlyFree ? 'Nothing to pay: only free plans.'
    : `Total a month, current lines with a known price: ${known || 'none'}. ${ledger.unpriced === 1 ? '1 current line has' : `${ledger.unpriced} current lines have`} no price.`
  return [renderTable(columns, rows, opts), total, ...ledgerNotes(ledger), ...renderBudgets(ledger, opts)].join('\n')
}
