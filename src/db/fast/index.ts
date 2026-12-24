// The door to the readers of the stored sums, for one usage snapshot. A reader that cannot answer exactly gives
// undefined, and so does one that throws: the caller then goes on with the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import type { AuditRow } from '../../audit-report.js'
import type { BranchSpendReport } from '../../branch-spend.js'
import type { CohortComparisonReport, CohortFacets } from '../../compare-cohorts.js'
import { findModelStat, type CompareJsonReport, type ModelStats } from '../../compare-stats.js'
import { readPlans } from '../../config.js'
import type { MenubarPayload } from '../../menubar-json.js'
import type { AggregateOptions, ModelReportRow } from '../../models-report.js'
import type { PeriodDiffReport, SessionDiffRow } from '../../period-diff.js'
import { activePlansFromMap } from '../../plan-usage.js'
import { getVercelGatewayApiKey } from '../../providers/vercel-gateway.js'
import type { SpendFlow } from '../../spend-flow.js'
import { readersOf } from '../../tools.js'
import { snapshot } from '../snapshot.js'
import type { SessionDrillRow } from '../../session-contributions.js'
import type { SessionRow } from '../../sessions-report.js'
import { storeReady } from '../store.js'
import { fastAudit } from './audit.js'
import { fastBranchSpend } from './branches.js'
import { fastCohort, type CohortQuestion } from './cohort.js'
import { fastCompare } from './compare.js'
import { fastHeadline, type FastHeadline } from './headline.js'
import type { StatusRequest } from './headline-days.js'
import { close, fastModels, type FastRequest } from './models.js'
import { fastPeriods, fastPeriodSessions, type PeriodsRequest } from './periods.js'
import { fastOverview, type OverviewRequest } from './overview.js'
import { fastPlans, type FastPlans } from './plans.js'
import { fastSpendFlow } from './spend.js'
import { fastContributions, fastSessions } from './sessions.js'

export type FastReaders = {
  /** The rows of aggregateModels. `floor` is the cost the command drops rows under afterwards. */
  models(request: FastRequest & AggregateOptions, floor?: number): Promise<ModelReportRow[] | undefined>
  audit(request: FastRequest): Promise<AuditRow[] | undefined>
  /** The model list, or with both models named their report. */
  compare(request: FastRequest, label: string, modelA?: string, modelB?: string): { models: ModelStats[] } | { report: CompareJsonReport } | undefined
  /** What can be picked, or with both models named their edits. */
  cohort(request: FastRequest, asked: CohortQuestion): CohortFacets | CohortComparisonReport | undefined
  plans(request: Omit<StatusRequest, 'range' | 'days'>): Promise<FastPlans | undefined>
  spendFlow(request: FastRequest): SpendFlow | undefined
  branchSpend(request: FastRequest): BranchSpendReport | undefined
  periods(request: PeriodsRequest, withHistory: boolean): PeriodDiffReport | undefined
  /** The sessions behind one line of the report of periods. */
  periodSessions(request: PeriodsRequest, dimension: 'project' | 'model', key: string): SessionDiffRow[] | undefined
  overview(request: OverviewRequest): Promise<MenubarPayload | undefined>
  /** The rows of the sessions list, subagents under their parent. */
  sessions(request: FastRequest): SessionRow[] | undefined
  /** The same rows with their contributions. With a part named, only its rows have them. */
  contributions(request: FastRequest, part?: { index: number; count: number }): SessionDrillRow[] | undefined
  /** The top half of the Overview payload, which the reader of the whole payload takes in. No command asks for it alone. */
  headline(request: StatusRequest & { label: string }): FastHeadline | undefined
  /** The snapshot says so when the existing reader loads sessions. */
  sessionsLoaded(): void
  /** Why the last question got no answer here: a session left out of the database, a failure, or nothing the stored sums can tell for certain. */
  why(): 'session' | 'fault' | 'question'
  /** 'fast' when the stored sums answered and no session was loaded, else 'full', with the reason when a fast reader failed. */
  outcome(): string
}

/** Undefined when the stored sums must not be used: switched off, or not filled under the current prices and settings.
 * `moved`: a folder or its repository is another one than the database knows. */
export function openFast(db: DatabaseSync, moved = false): FastReaders | undefined {
  // With a gateway key every report also reads the sessions the gateway cost is left out of.
  if (process.env.CODEBURN_DB_FAST === '0' || getVercelGatewayApiKey() || !storeReady(db)) return undefined
  let answered = false
  let loaded = false
  let fault: string | undefined
  let why: ReturnType<FastReaders['why']> = 'question'
  const kept = <T>(answer: T | undefined) => {
    if (answer !== undefined) answered = true
    return answer
  }
  const failed = (error: unknown) => {
    fault ??= error instanceof Error ? error.message : String(error)
    why = 'fault'
    return undefined
  }
  /** A session the database refused is in the logs, and nothing in the stored sums says that it is missing. */
  const lacks = (tools?: readonly string[]) => {
    why = 'question'
    const [left] = db.prepare("SELECT key FROM state WHERE key >= 'setaside:' AND key < 'setaside;'").all()
      .filter(({ key }) => !tools || tools.includes(String(key).slice('setaside:'.length).split('\0')[0]!))
    if (left) why = 'session'
    return left !== undefined
  }
  const toolsOf = (provider = 'all') => provider === 'all' ? undefined : readersOf(provider)
  const guard = <T>(provider: string | undefined, read: () => T | undefined) => {
    try { return lacks(toolsOf(provider)) ? undefined : kept(read()) } catch (error) { return failed(error) }
  }
  const guardAsync = async <T>(provider: string | undefined, read: () => Promise<T | undefined>) => {
    try { return lacks(toolsOf(provider)) ? undefined : kept(await read()) } catch (error) { return failed(error) }
  }
  return {
    models: (request, floor) => guardAsync(request.provider, async () => {
      const rows = await fastModels(db, { ...request, moved })
      // A cost this close to the floor can fall on either side of it.
      if (floor !== undefined && rows?.some(row => close(row.costUSD, floor) || close(row.savingsUSD, floor))) return undefined
      return rows
    }),
    audit: request => guardAsync(request.provider, () => fastAudit(db, { ...request, moved })),
    compare: (request, label, modelA, modelB) => guard(request.provider, () => {
      // One model alone, or a model that is not there, is an error the command words itself.
      if (!modelA !== !modelB) return undefined
      const fast = fastCompare(db, { ...request, moved })
      if (!fast) return undefined
      if (!modelA || !modelB) return { models: fast.models }
      const a = findModelStat(fast.models, modelA)
      const b = findModelStat(fast.models, modelB)
      const report = a && b && fast.report(a, b, label, request.provider ?? 'all')
      return report ? { report } : undefined
    }),
    cohort: (request, asked) => guard(request.provider, () => fastCohort(db, { ...request, moved }, asked)),
    // A plan can be for another tool than the one asked for.
    plans: request => guardAsync('all', async () => fastPlans(db, request, activePlansFromMap(await readPlans()))),
    spendFlow: request => guard(request.provider, () => fastSpendFlow(db, { ...request, moved })),
    branchSpend: request => guard(request.provider, () => fastBranchSpend(db, { ...request, moved })),
    periods: (request, withHistory) => guard(request.provider, () => fastPeriods(db, { ...request, moved }, withHistory)),
    periodSessions: (request, dimension, key) => guard(request.provider, () => fastPeriodSessions(db, { ...request, moved }, dimension, key)),
    overview: request => guardAsync(request.provider, () => fastOverview(db, { ...request, moved }, snapshot(db))),
    sessions: request => guard(request.provider, () => fastSessions(db, { ...request, moved })),
    contributions: (request, part) => guard(request.provider, () => fastContributions(db, { ...request, moved }, part)),
    headline: request => guard(request.provider, () => fastHeadline(db, request)),
    sessionsLoaded: () => { loaded = true },
    why: () => why,
    outcome: () => answered && !loaded ? 'fast' : fault === undefined ? 'full' : `full, fast reader failed: ${fault}`,
  }
}
