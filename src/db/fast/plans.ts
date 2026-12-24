// The payload of status --format json read from the stored sums: today, this month and the plans.
// Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { getDateRange } from '../../cli-date.js'
import type { Plan, PlanId, PlanProvider } from '../../config.js'
import { convertCost, getCurrency } from '../../currency.js'
import { computePeriodFromResetDay, getPlanUsageFromProjects, isCopilotCreditsPlan, type PlanStatus } from '../../plan-usage.js'
import { readersOf } from '../../tools.js'
import type { ProjectSummary } from '../../types.js'
import { dayKey } from '../reader/range.js'
import { close, onTheEdge } from './models.js'
import { addSums, inScope, noSums, oneDay, readDays, requests, resolveScope, runner, savingCalls, scopeArgs, type Run, type Scope, type StatusRequest } from './headline-days.js'

type Totals = { cost: number; savings: number; calls: number }
type PlanSummary = {
  id: PlanId
  provider: PlanProvider
  budget: number
  spent: number
  percentUsed: number
  status: PlanStatus
  projectedMonthEnd: number
  daysUntilReset: number
  periodStart: string
  periodEnd: string
}
export type FastPlans = {
  currency: string
  today: Totals
  month: Totals
  localModelSavings?: { today: number; month: number; callsToday: number; callsMonth: number }
  plan?: PlanSummary
  plans?: Partial<Record<PlanProvider, PlanSummary>>
}

/** A summed row can hold calls with and without a saving, so these are counted from the calls. */
const savedRequests = (run: Run, scope: Scope) => run<{ n: number }>(`SELECT ${requests} AS n FROM ${savingCalls(scope)}`, scopeArgs(scope))[0]!.n

/** A plan counts what the logs hold, up to this moment. It never reads saved days. */
function planSummary(run: Run, plan: Plan, now: Date): PlanSummary | undefined {
  const from = dayKey(computePeriodFromResetDay(plan.resetDay, now).periodStart)
  const days = run<{ day: number; cost: number; last: number }>(`SELECT d.day, sum(d.cost_usd) AS cost, max(d.last_ts) AS last
    FROM day_totals d JOIN providers p ON p.id = d.provider_id
    WHERE d.day BETWEEN :from AND :to AND (:provider = 'all' OR p.name = :provider) GROUP BY 1`, { from, to: dayKey(now), provider: plan.provider })
  if (days.some(day => day.last > now.getTime())) return undefined
  // One project with one call per day gives the plan math its daily sums.
  const projects = days.map(({ day, cost }) => {
    const noon = new Date(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100, 12)
    const timestamp = (noon < now ? noon : now).toISOString()
    return { totalCostUSD: cost, sessions: [{ turns: [{ timestamp, assistantCalls: [{ timestamp, costUSD: cost }] }] }] }
  }) as unknown as ProjectSummary[]
  const usage = getPlanUsageFromProjects(plan, projects, now)
  if ([80, 100].some(limit => close(usage.percentUsed, limit)) || onTheEdge(usage.percentUsed, 1)) return undefined
  return {
    id: plan.id,
    provider: plan.provider,
    budget: convertCost(usage.budgetUsd),
    spent: convertCost(usage.spentApiEquivalentUsd),
    percentUsed: Math.round(usage.percentUsed * 10) / 10,
    status: usage.status,
    projectedMonthEnd: convertCost(usage.projectedMonthUsd),
    daysUntilReset: usage.daysUntilReset,
    periodStart: usage.periodStart.toISOString(),
    periodEnd: usage.periodEnd.toISOString(),
  }
}

/** Runs inside the caller's read transaction. `plans` are the active ones in display order: activePlansFromMap(await readPlans()). */
export function fastPlans(db: DatabaseSync, request: Omit<StatusRequest, 'range' | 'days'>, plans: Plan[]): FastPlans | undefined {
  if (plans.some(isCopilotCreditsPlan)) return undefined
  const now = new Date()
  const run = runner(db)
  const today = noSums()
  const month = noSums()
  // Of a tool with several readers each reader has its own saved days, and the rule for a closed day holds for each.
  const scopes: Scope[] = []
  for (const reader of readersOf(request.provider ?? 'all')) {
    const scope = resolveScope(run, { ...request, range: getDateRange('month').range }, now, reader)
    if (!scope) return undefined
    // A tool can write a time that is still to come. The old way leaves such a call out until then.
    const day = oneDay(scope, scope.today)
    const [{ last }] = run<{ last: number | null }>(`SELECT max(d.last_ts) AS last FROM day_totals d WHERE ${inScope(day, 'd')}`, scopeArgs(day)) as [{ last: number | null }]
    if (last !== null && last > now.getTime()) return undefined
    scopes.push(scope)
    const { days, lacking } = readDays(run, scope, scope.from, false)
    if (lacking) return undefined
    for (const day of days) {
      if (day.day === scope.today) addSums(today, day)
      addSums(month, day)
    }
  }
  const saved = (days: (scope: Scope) => Scope) => scopes.reduce((n, scope) => n + savedRequests(run, days(scope)), 0)
  const { code, rate } = getCurrency()
  const cents = (usd: number) => Math.round(usd * rate * 100) / 100
  if ([today.cost, today.savings, month.cost, month.savings].some(usd => onTheEdge(usd * rate, 2))) return undefined
  const payload: FastPlans = {
    currency: code,
    today: { cost: cents(today.cost), savings: cents(today.savings), calls: today.calls },
    month: { cost: cents(month.cost), savings: cents(month.savings), calls: month.calls },
  }
  if (today.savings > 0 || month.savings > 0) {
    payload.localModelSavings = {
      today: payload.today.savings,
      month: payload.month.savings,
      callsToday: saved(scope => oneDay(scope, scope.today)),
      callsMonth: saved(scope => scope),
    }
  }
  const summaries = plans.map(plan => planSummary(run, plan, now))
  if (!summaries.every(summary => summary !== undefined)) return undefined
  if (summaries.length) {
    payload.plan = summaries[0]
    payload.plans = Object.fromEntries(summaries.map(summary => [summary.provider, summary]))
  }
  return payload
}
