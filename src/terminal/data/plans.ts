/// How much of each plan is used, and whether it lasts. Reads only the figures kept from the last reading; asking
/// the tools again happens in `codeburn quota`, when somebody presses the key for it.

import { readPlans, type Plan } from '../../config.js'
import { activePlansFromMap, isCopilotCreditsPlan } from '../../plan-usage.js'
import { planDisplayName } from '../../plans.js'
import { computePace } from '../../quota.js'
import { rememberedClaudeAccounts } from '../../quota/accounts.js'
import { availableReaders, type QuotaCommandProvider, type QuotaReport } from '../../quota/index.js'
import { CLAUDE_ACCOUNT_KEY, loadLastReadings, type LastReading, type StoredWindow } from '../../quota/last-reading.js'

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
  outlook: 'usedUp' | 'runsOut' | 'fast' | 'lasts' | 'unknown' | 'reset'
}
export type PlanView = Omit<PlanReading, 'windows'> & { limits: LimitView[] }

const HOUR = 3600, DAY = 24 * HOUR
/// A forecast from an older reading would be a guess about a different day.
const FORECAST_FROM_READING_MS = DAY * 1000

/// How long a limit runs, from the name its tool gives it. Null when the name does not say.
export function windowSeconds(label: string): number | null {
  const text = label.toLowerCase(), counted = text.match(/(\d+)[\s-]*(hour|day)/)
  if (counted) return Number(counted[1]) * (counted[2] === 'day' ? DAY : HOUR)
  if (text.includes('week')) return 7 * DAY
  if (text.includes('month')) return 30 * DAY
  if (text.includes('daily')) return DAY
  return text.includes('hour') ? HOUR : null
}

export function limitView(window: StoredWindow, readAt: Date, now: Date): LimitView {
  const resetsAt = window.resetsAt ? new Date(window.resetsAt) : null, used = window.usedPct / 100
  const base = { label: window.label, used, resetsAt, projected: null, outAt: null }
  if (resetsAt && resetsAt <= now) return { ...base, used: null, outlook: 'reset' }
  if (used >= 1) return { ...base, projected: 1, outlook: 'usedUp' }
  const seconds = windowSeconds(window.label)
  const pace = seconds !== null && resetsAt && now.getTime() - readAt.getTime() <= FORECAST_FROM_READING_MS
    ? computePace({ kind: { custom: window.label }, label: window.label, usedFraction: used, resetsAt, windowSeconds: seconds, source: 'live' }, readAt) : undefined
  if (!pace) return { ...base, outlook: 'unknown' }
  const forecast = { ...base, projected: pace.projectedAtReset, outAt: pace.exhaustsAt ?? null }
  return { ...forecast, outlook: pace.exhaustsAt ? 'runsOut' : pace.projectedAtReset > 1 ? 'fast' : 'lasts' }
}

const URGENCY: Record<LimitView['outlook'], number> = { usedUp: 0, runsOut: 1, fast: 2, lasts: 3, unknown: 4, reset: 5 }

function byUrgency(a: LimitView, b: LimitView): number {
  if (a.outlook !== b.outlook) return URGENCY[a.outlook] - URGENCY[b.outlook]
  if (a.outlook === 'usedUp') return (a.resetsAt?.getTime() ?? 0) - (b.resetsAt?.getTime() ?? 0)
  if (a.outlook === 'runsOut') return a.outAt!.getTime() - b.outAt!.getTime()
  return (b.projected ?? b.used ?? 0) - (a.projected ?? a.used ?? 0)
}

/// The plan that needs a look first stands first, and so does its tightest limit.
export function planViews(readings: PlanReading[], now: Date): PlanView[] {
  return readings
    .map(({ windows, ...plan }): PlanView => ({ ...plan, limits: windows.map(window => limitView(window, plan.readAt ?? now, now)).sort(byUrgency) }))
    .sort((a, b) => Number(!a.limits.length) - Number(!b.limits.length) || (a.limits.length ? byUrgency(a.limits[0]!, b.limits[0]!) : 0))
}

export const isShort = (limit: LimitView | undefined): boolean => limit?.outlook === 'usedUp' || limit?.outlook === 'runsOut'

/// Marks a plan whose price somebody entered, but whose limits were never read.
const PRICE_ONLY = 'plan:'
const TOOL_OF_READER: Record<string, string> = { kimi: 'kimicode' }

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
    const plan = readings.filter(other => other.tool === reading.tool).length === 1 ? plans.find(own => own.provider === reading.tool) : undefined
    if (!plan) return reading
    left.delete(plan)
    return { ...reading, price: pays(plan) }
  })
  const unread = [...left].filter(plan => !readings.some(reading => reading.tool === plan.provider))
  return [...priced, ...unread.map((plan): PlanReading => ({ id: PRICE_ONLY + plan.provider, name: planDisplayName(plan.id), tool: plan.provider, readAt: null, windows: [], problem: 'limits not read yet', price: pays(plan) }))]
}

const readerNames = (): Map<string, string> => new Map(availableReaders(() => true).map(reader => [reader.id, reader.name]))

/// Plans from the readings kept on this computer. Asks no tool and reads no login.
export async function storedPlans(): Promise<PlanReading[]> {
  const [{ readings }, accounts, plans] = await Promise.all([loadLastReadings(), rememberedClaudeAccounts(), readPlans()])
  const names = readerNames()
  const plan = (id: string, tool: string, name: string, reading: LastReading): PlanReading => ({ id, name, tool, readAt: new Date(reading.at), windows: reading.windows, problem: null, price: null })
  const claude = accounts.filter(account => account.lastReading.windows.length)
    .map(account => plan(CLAUDE_ACCOUNT_KEY + account.id, 'claude', planName('Claude', account.lastReading.plan, accounts.length > 1 ? account.label : undefined), account.lastReading))
  const others = Object.entries(readings).filter(([id, reading]) => names.has(id) && reading.windows.length)
    .map(([id, reading]) => plan(id, TOOL_OF_READER[id] ?? id, planName(names.get(id)!, reading.plan), reading))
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
      tool: TOOL_OF_READER[row.id] ?? row.id,
      readAt: row.available ? now : last ? new Date(last.at) : null,
      windows: (row.available ? row.windows : last?.windows ?? []).map(({ label, usedPct, resetsAt }) => ({ label, usedPct, resetsAt })),
      problem: row.available ? null : row.message ?? row.error ?? 'could not be read',
      price: null,
    }
  }
  // A tool nobody is signed in to is not a plan.
  const rows = report.providers.filter(row => row.available || row.lastReading || (row.state && row.state !== 'noLogin' && row.state !== 'appNotRunning'))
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
  const at = (plan: PlanReading): number => plan.readAt?.getTime() ?? 0, isPriceOnly = ({ id }: PlanReading): boolean => id.startsWith(PRICE_ONLY)
  const known = new Map(shown.filter(plan => !isPriceOnly(plan) || stored.some(other => other.id === plan.id)).map(plan => [plan.id, plan]))
  for (const plan of stored) {
    const other = known.get(plan.id)
    if (other) known.set(plan.id, at(plan) > at(other) ? plan : { ...other, price: plan.price })
    else if (isPriceOnly(plan) ? !shown.some(row => !isPriceOnly(row) && row.tool === plan.tool) : at(plan) > (askedAt?.getTime() ?? 0)) known.set(plan.id, plan)
  }
  return [...known.values()]
}
