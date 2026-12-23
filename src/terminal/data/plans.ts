/// How much of each plan is used, and whether it lasts. Reads only the figures kept from the last reading; asking
/// the tools again happens in `codeburn quota`, when somebody presses the key for it.

import { readPlans, type Plan } from '../../config.js'
import { activePlansFromMap, isCopilotCreditsPlan } from '../../plan-usage.js'
import { planDisplayName } from '../../plans.js'
import { computePace } from '../../quota.js'
import { rememberedClaudeAccounts } from '../../quota/accounts.js'
import { availableReaders, type QuotaCommandProvider, type QuotaReport } from '../../quota/index.js'
import { CLAUDE_ACCOUNT_KEY, loadLastReadings, type LastReading, type StoredWindow } from '../../quota/last-reading.js'
import { toolOf } from '../../tools.js'
import { type PeriodView, type SplitRow, sumOf } from './period.js'

/// What a plan's limits looked like when they were read.
export type PlanReading = {
  id: string
  name: string
  /// The tool whose sessions count towards the plan.
  tool: string | null
  readAt: Date | null
  windows: StoredWindow[]
  /// Why there is no reading, or none from now.
  problem: string | null
  /// The tool was asked and could not answer: it has no login on this computer, or its app is not open.
  away?: 'signedOut' | 'notRunning'
  /// Somebody entered a price for it, but uses its tool with another plan or not at all.
  isIdle?: true
  /// What the person said they pay in a month, in US dollars.
  price: number | null
}

export type LimitView = {
  label: string
  /// Null once the limit has reset since the reading.
  used: number | null
  resetsAt: Date | null
  /// Use at the reset if it goes on like this. Null when nobody can say.
  projected: number | null
  outAt: Date | null
  /// `nearly` is almost used up, and nobody can say whether the rest lasts.
  outlook: 'usedUp' | 'runsOut' | 'nearly' | 'fast' | 'lasts' | 'unknown' | 'reset'
  /// A limit of one model, or a pool inside the plan. The plan goes on working when it is empty.
  part?: 'model' | 'pool'
}
export type PlanView = Omit<PlanReading, 'windows'> & { limits: LimitView[] }

const HOUR = 3600, DAY = 24 * HOUR
/// A forecast from an older reading would be a guess about a different day.
const FORECAST_FROM_READING_MS = DAY * 1000
/// From here on a limit without a forecast needs a word of warning.
const NEARLY_USED = 0.8
/// The names of Copilot's limits do not say that they are for a month.
const MONTHLY = /month|^premium requests$|^chat$/

/// Months are not equally long: this one began on the same day of the month before, or on its last one.
function monthBefore(end: Date): number {
  const start = new Date(end)
  start.setUTCDate(0)
  start.setUTCDate(Math.min(end.getUTCDate(), start.getUTCDate()))
  return (end.getTime() - start.getTime()) / 1000
}

/// How long a limit runs, from the name its tool gives it. Null when the name does not say.
export function windowSeconds(label: string, resetsAt: Date | null = null): number | null {
  const text = label.toLowerCase(), counted = text.match(/(\d+)[\s-]*(hour|day)/)
  if (counted) return Number(counted[1]) * (counted[2] === 'day' ? DAY : HOUR)
  if (text.includes('week')) return 7 * DAY
  if (MONTHLY.test(text)) return resetsAt ? monthBefore(resetsAt) : 30 * DAY
  if (text.includes('daily')) return DAY
  return text.includes('hour') ? HOUR : null
}

/// "Weekly" is about the whole plan, "Weekly · Opus" and "Spark · 5-hour" about one model, "API" about a pool.
function partOf(label: string): LimitView['part'] {
  const [first, second] = label.split(' · ')
  if (second === undefined) return windowSeconds(label) === null ? 'pool' : undefined
  return windowSeconds(first!) !== null && /^(\d|limit)/.test(second) ? undefined : 'model'
}

/// The model in the name of its limit: "Opus" in "Weekly · Opus".
export function modelOf(label: string): string {
  const [first, second] = label.split(' · ')
  return second !== undefined && windowSeconds(first!) !== null ? second : first!
}

export function limitView(window: StoredWindow, readAt: Date, now: Date): LimitView {
  const resetsAt = window.resetsAt ? new Date(window.resetsAt) : null, used = window.usedPct / 100
  const base = { label: window.label, used, resetsAt, projected: null, outAt: null }
  if (resetsAt && resetsAt <= now) return { ...base, used: null, outlook: 'reset' }
  if (used >= 1) return { ...base, projected: 1, outlook: 'usedUp' }
  const seconds = windowSeconds(window.label, resetsAt)
  const pace = seconds !== null && resetsAt && now.getTime() - readAt.getTime() <= FORECAST_FROM_READING_MS
    ? computePace({ kind: { custom: window.label }, label: window.label, usedFraction: used, resetsAt, windowSeconds: seconds, source: 'live' }, readAt) : undefined
  if (!pace) return { ...base, outlook: used >= NEARLY_USED ? 'nearly' : 'unknown' }
  const forecast = { ...base, projected: pace.projectedAtReset, outAt: pace.exhaustsAt ?? null }
  return { ...forecast, outlook: pace.exhaustsAt ? 'runsOut' : pace.projectedAtReset <= 1 ? 'lasts' : used >= NEARLY_USED ? 'nearly' : 'fast' }
}

const URGENCY: Record<LimitView['outlook'], number> = { usedUp: 0, runsOut: 1, nearly: 2, fast: 3, lasts: 4, unknown: 4, reset: 5 }

function byUrgency(a: LimitView, b: LimitView): number {
  if (URGENCY[a.outlook] !== URGENCY[b.outlook]) return URGENCY[a.outlook] - URGENCY[b.outlook]
  if (a.outlook === 'usedUp') return (a.resetsAt?.getTime() ?? 0) - (b.resetsAt?.getTime() ?? 0)
  if (a.outlook === 'runsOut') return a.outAt!.getTime() - b.outAt!.getTime()
  return (b.projected ?? b.used ?? 0) - (a.projected ?? a.used ?? 0)
}

/// The limits of the whole plan come first, the tightest one at the top: what is said about a plan is said about that.
function planLimits(windows: StoredWindow[], readAt: Date, now: Date): LimitView[] {
  const limits = windows.map(window => limitView(window, readAt, now)).sort(byUrgency)
  // Some tools only have limits for each model or kind of request.
  if (limits.every(limit => partOf(limit.label))) return limits
  const marked = limits.map((limit): LimitView => {
    const part = partOf(limit.label)
    return part === 'pool' && limit.used !== null ? { ...limit, part, projected: null, outAt: null, outlook: 'unknown' } : { ...limit, part }
  })
  return [...marked.filter(limit => !limit.part), ...marked.filter(limit => limit.part)]
}

export const isShort = (limit: LimitView | undefined): boolean => limit?.outlook === 'usedUp' || limit?.outlook === 'runsOut'

/// The model that needs a word of warning in a plan that is better off without it.
export const scarceModel = ({ limits }: Pick<PlanView, 'limits'>): LimitView | undefined =>
  isShort(limits[0]) ? undefined : limits.find(({ part, outlook }) => part === 'model' && URGENCY[outlook] <= URGENCY.nearly && URGENCY[outlook] < URGENCY[limits[0]!.outlook])

/// One limit nobody can say anything about is enough to not know it of the plan.
export const willLast = ({ limits }: Pick<PlanView, 'limits'>): boolean => limits.every(({ part, outlook, used }) => part === 'pool' || outlook === 'lasts' || !used)

/// The plan that needs a look first stands first.
export function planViews(readings: PlanReading[], now: Date): PlanView[] {
  return readings
    .map(({ windows, ...plan }): PlanView => ({ ...plan, limits: planLimits(windows, plan.readAt ?? now, now) }))
    .sort((a, b) => Number(!a.limits.length) - Number(!b.limits.length) || (a.limits.length ? byUrgency(scarceModel(a) ?? a.limits[0]!, scarceModel(b) ?? b.limits[0]!) : 0))
}

/// Marks a plan whose price somebody entered, but whose limits were never read.
const CLAUDE_FOLDER_KEY = 'claude-config:', PRICE_ONLY = 'plan:', NOT_ASKED = 'not-asked:', NOT_READ = 'limits not read yet'
const isPriceOnly = ({ id }: { id: string }): boolean => id.startsWith(PRICE_ONLY)
export const wasAsked = (plan: { id: string }): boolean => !isPriceOnly(plan) && !plan.id.startsWith(NOT_ASKED)
const PROVIDER_OF_READER: Record<string, string> = { kimi: 'kimicode' }
/// Its sessions can count as another provider's: two apps with one name are one tool.
const toolOfReader = (id: string): string => toolOf(PROVIDER_OF_READER[id] ?? id)

/// What a price entered in CodeBurn's settings names.
function providerOf({ id }: PlanReading): string {
  if (id.startsWith(PRICE_ONLY)) return id.slice(PRICE_ONLY.length)
  return id.startsWith(CLAUDE_ACCOUNT_KEY) || id.startsWith(CLAUDE_FOLDER_KEY) ? 'claude' : PROVIDER_OF_READER[id] ?? id
}

/// "Max" becomes "Claude Max"; a plan that names its tool already stays as it is.
function planName(tool: string, plan: string | undefined, account?: string): string {
  const name = !plan ? tool : plan.toLowerCase().includes(tool.toLowerCase()) ? plan : `${tool} ${plan}`
  return account ? `${name}, ${account}` : name
}

function withPrices(readings: PlanReading[], plans: Plan[]): PlanReading[] {
  const pays = (plan: Plan): number | null => isCopilotCreditsPlan(plan) ? null : plan.monthlyUsd
  const left = new Set(plans.filter(plan => plan.provider !== 'all'))
  const priced = readings.map(reading => {
    // One amount for two accounts of a tool would be claimed twice.
    const plan = readings.filter(other => providerOf(other) === providerOf(reading)).length === 1 ? plans.find(own => own.provider === providerOf(reading)) : undefined
    if (!plan) return reading
    left.delete(plan)
    return { ...reading, price: pays(plan), ...(reading.away ? { name: planDisplayName(plan.id) } : {}) }
  })
  const unread = [...left].filter(plan => !readings.some(reading => providerOf(reading) === plan.provider))
  return [...priced, ...unread.map((plan): PlanReading => ({ id: PRICE_ONLY + plan.provider, name: planDisplayName(plan.id), tool: toolOf(plan.provider), readAt: null, windows: [], problem: NOT_READ, price: pays(plan) }))]
}

const readerNames = (): Map<string, string> => new Map(availableReaders(() => true).map(reader => [reader.id, reader.name]))

/// A tool with this much of the month's cost belongs among the plans, even while nobody has read its limits.
const OF_NOTE = 0.05

/// Adds the tools somebody works with whose limits were never read, so that none is missing without a word. A plan
/// without a reading, or of a tool that could not answer, only counts where its tool is used and has no other plan.
export function withToolsInUse(plans: PlanReading[], month: PeriodView | undefined): PlanReading[] {
  // Without a price its tokens have to tell.
  const ofNote = (row: SplitRow): boolean => row.cost === null ? (row.tokens?.sum ?? 0) >= Math.max(1, sumOf(month!.tokens) * OF_NOTE) : row.cost >= Math.max(0.01, month!.cost * OF_NOTE)
  const inUse = (month?.rows.tool ?? []).filter(ofNote), readable = new Set([...readerNames().keys()].map(toolOfReader))
  const isUsed = (plan: PlanReading): boolean => inUse.some(row => row.key === plan.tool), isRead = (tool: string | null): boolean => plans.some(plan => plan.tool === tool && plan.windows.length > 0)
  const isNeeded = (plan: PlanReading): boolean => (!plan.away && !isPriceOnly(plan)) || (isUsed(plan) && !isRead(plan.tool))
  const missing = inUse.filter(row => row.name !== null && row.key !== null && readable.has(row.key) && !plans.some(plan => plan.tool === row.key))
  return [
    ...plans.filter(plan => isNeeded(plan) || isPriceOnly(plan) || plan.price !== null).map(plan => isNeeded(plan) ? plan : { ...plan, isIdle: true as const }),
    ...missing.map((row): PlanReading => ({ id: NOT_ASKED + row.key!, name: row.name!, tool: row.key, readAt: null, windows: [], problem: NOT_READ, price: null })),
  ]
}

/// Plans from the readings kept on this computer. Asks no tool and reads no login.
export async function storedPlans(): Promise<PlanReading[]> {
  const [{ readings }, accounts, plans] = await Promise.all([loadLastReadings(), rememberedClaudeAccounts(), readPlans()])
  const names = readerNames()
  const plan = (id: string, tool: string, name: string, reading: LastReading): PlanReading => ({ id, name, tool, readAt: new Date(reading.at), windows: reading.windows, problem: null, price: null })
  // Kept by folder where CodeBurn could not tell which account is signed in.
  const claude = [...accounts.map(({ id, label, lastReading }) => ({ id: CLAUDE_ACCOUNT_KEY + id, label, reading: lastReading })), ...Object.entries(readings).filter(([id]) => id.startsWith(CLAUDE_FOLDER_KEY)).map(([id, reading]) => ({ id, label: undefined, reading }))]
    .filter(({ reading }) => reading.windows.length)
    // The only one goes by the name that `codeburn quota` gives it, so that a newer reading takes its place.
    .map(({ id, label, reading }, _, { length }) => plan(length > 1 ? id : 'claude', 'claude', planName('Claude', reading.plan, length > 1 ? label : undefined), reading))
  const others = Object.entries(readings).filter(([id, reading]) => names.has(id) && reading.windows.length)
    .map(([id, reading]) => plan(id, toolOfReader(id), planName(names.get(id)!, reading.plan), reading))
  return withPrices([...claude, ...others], activePlansFromMap(plans))
}

/// Plans from an answer of `codeburn quota --format json`.
export async function readPlansFrom(report: QuotaReport, now: Date): Promise<PlanReading[]> {
  const several = report.providers.filter(row => row.id === 'claude').length + (report.claudeAccounts?.length ?? 0) > 1
  const fromRow = (row: QuotaCommandProvider): PlanReading => {
    const last = row.available ? undefined : row.lastReading
    return {
      id: row.account ? CLAUDE_ACCOUNT_KEY + row.account.id : row.id,
      name: planName(row.name, row.plan ?? last?.plan, several && row.id === 'claude' ? row.account?.label : undefined),
      tool: toolOfReader(row.id),
      readAt: row.available ? now : last ? new Date(last.at) : null,
      windows: (row.available ? row.windows : last?.windows ?? []).map(({ label, usedPct, resetsAt }) => ({ label, usedPct, resetsAt })),
      problem: row.available ? null : row.message ?? row.error ?? 'could not be read',
      ...(!last && (row.state === 'noLogin' || row.state === 'appNotRunning') ? { away: row.state === 'noLogin' ? 'signedOut' as const : 'notRunning' as const } : {}),
      price: null,
    }
  }
  const rows = report.providers.filter(row => row.available || row.lastReading || row.state)
  const remembered = (report.claudeAccounts ?? []).map((account): PlanReading => ({
    id: CLAUDE_ACCOUNT_KEY + account.id, name: planName('Claude', account.lastReading.plan, several ? account.label : undefined), tool: 'claude',
    readAt: new Date(account.lastReading.at), windows: account.lastReading.windows, problem: null, price: null,
  }))
  return withPrices([...rows.map(fromRow), ...remembered], activePlansFromMap(await readPlans()))
}

/// Other CodeBurn windows and apps read the limits too. A newer reading replaces the one on screen, and any reading
/// replaces a plan of that tool known only by its price. What the tools left out when they were last asked here is a
/// plan nobody has any more.
export function newerPlans(shown: PlanReading[], stored: PlanReading[], askedAt: Date | null = null): PlanReading[] {
  const at = (plan: PlanReading): number => (plan.away ? askedAt : plan.readAt)?.getTime() ?? 0
  const known = new Map(shown.filter(plan => !isPriceOnly(plan) || stored.some(other => other.id === plan.id)).map(plan => [plan.id, plan]))
  for (const plan of stored) {
    const other = known.get(plan.id)
    if (other) known.set(plan.id, at(plan) > at(other) ? plan : { ...other, price: plan.price })
    else if (isPriceOnly(plan) ? !shown.some(row => !isPriceOnly(row) && providerOf(row) === providerOf(plan)) : at(plan) > (askedAt?.getTime() ?? 0)) known.set(plan.id, plan)
  }
  return [...known.values()]
}
