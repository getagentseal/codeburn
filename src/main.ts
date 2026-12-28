import { isAbsolute, resolve as resolvePath } from 'path'
import { Command, Option } from 'commander'
import { installMenubarApp, uninstallMenubarApp } from './menubar-installer.js'
import { COMPONENTS, defaultUpdateDeps, runUpdate, type Component } from './update.js'
import { exportCsv, exportJson, type PeriodExport } from './export.js'
import { findUnpricedModels, modelRowKey, loadPricing, ownValue, sanitizeModelForDisplay, isValidDiscountPercent, DISCOUNT_KINDS, getModelCosts, normalizeProxyPath, unpricedModelHint, isBuiltInFlatRateModel, isSameFlatRateModel, getProxyPathsConfigHash, getModelAliasesConfigHash, getPriceOverridesConfigHash, getLocalModelSavingsConfigHash, getFlatRateModelsConfigHash, getPricingGenerationKey } from './models.js'
import { cachedProjectIdentitiesForRange } from './daily-cache.js'
import { reportUnmatchedProjectPatterns } from './project-filter-warnings.js'
import { getVercelGatewayApiKey } from './providers/vercel-gateway.js'
import { BILLING_FILTER_VALUES, ROUTE_FILTER_VALUES, filterProjectsByBillingRoute } from './billing-filter.js'
import { AGGREGATE_ONLY_PROVIDER, aggregateOnlyCostUSD, excludesAggregateOnlyProviders, parseAllSessions, filterProjectsByIdentity, filterProjectsByName, filterProjectsByDateRange, mergeProjectSplits, clearSessionCache, setInteractiveScanUI, computeCorpusFingerprint, isSessionHydrationComplete, startProgressKeepalive, stopProgressKeepalive, withLoadWindow, setExactProjectPaths } from './parser.js'
import { allProviderNames, getAllProviders, safeDiscoverSessions } from './providers/index.js'
import { toolOf } from './tools.js'
import { getProvider } from './providers/index.js'
import { getClaudeConfigDirs, getDesktopSessionsDirs } from './providers/claude.js'
import { convertCost, formatCost } from './currency.js'
import { ESTIMATED_COST_LEGEND, excludedGatewayNote, formatTokens, isEstimatedCost, localMinute, renderStatusBar } from './format.js'
import { toDateString } from './daily-cache.js'
import { statusSnapshotSemanticKey } from './status-snapshot-semantic.js'
import { dateKey } from './day-aggregator.js'
import { foldedSessionRows, rowFinder, sessionCacheHitPercent } from './sessions-report.js'
import { applyClaudeIdentities, identityId, identityLabel, identitySplit, multipleIdentities, readIdentityLog, recordClaudePlan, resolveIdentity, setIdentityLabel, UNATTRIBUTED } from './claude-identity.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { CATEGORY_LABELS, type DateRange, type ProjectSummary, type TaskCategory } from './types.js'
import type { AppliedFix } from './act/types.js'
import { aggregateModelEfficiency } from './model-efficiency.js'
import { aggregateModelTotals, tokensPerSecond } from './model-breakdown.js'
import { estimateContextBudget } from './context-budget.js'
import { coachingNotesOf } from './workflow-insights.js'
import { advancePayloadClock, buildPayloadProjects, buildPeriodData, buildMenubarPayloadForRange, buildDurablePeriod, claudeConfigProjects, costByTool, getDailyCacheConfigHash, projectPlaces, SERVE_HYDRATION_ENV, type DurablePeriod } from './usage-aggregator.js'
import { aggregateProjectsIntoDays, dateKeyInTz } from './day-aggregator.js'
import { buildPeriodDiffReport, defaultSevenDayRanges, DIFF_DIMENSIONS, diffSessions, dayKeyToRange, firstKnownDay, historyBasis, localRangeInfo } from './period-diff.js'
import { loadStatusSnapshot, saveStatusSnapshot } from './session-cache.js'
import { renderDashboard } from './dashboard.js'
import { renderOverview } from './overview.js'
import { runWebDashboard } from './web-dashboard.js'
import { homedir, hostname } from 'os'
import { assertShareHost } from './sharing/share-host.js'
import { runShareServer } from './sharing/share-run.js'
import { addRemote, combinedDaily, linkRemote, pullDevices, renderDevices, summarizeDeviceUsage } from './sharing/host.js'
import { jointChart } from './sharing/joint.js'
import { browse } from './sharing/discovery.js'
import { promptChoice } from './sharing/prompt.js'
import { loadOrCreateIdentity } from './sharing/identity.js'
import { pairingCode } from './sharing/pairing.js'
import { ShareController } from './sharing/share-controller.js'
import { getSharingDir, loadRemotes, saveRemotes } from './sharing/store.js'
import type { UsageQuery } from './sharing/share-server.js'
import { formatDateRangeLabel, parseDateRangeFlags, parseDayFlag, parseDaysFlag, getDateRange, periodInfoFromQuery, toPeriod, type Period } from './cli-date.js'
import { runOptimize } from './optimize.js'
import { registerActCommands } from './act/cli.js'
import { registerGuardCommands } from './guard/cli.js'
import { registerSyncCommands } from './sync/cli.js'
import { registerPluginCommands, registerLoadedPluginCommands } from './plugins/cli.js'
import { isContextProvider, runContextCommand } from './context-tree.js'
import { renderCompare } from './compare.js'
import { computeBudgetStatus, daysInMonth, diffCalendarDays, type BudgetStatus, type BudgetTier } from './budget.js'
import {
  installAntigravityStatusLineHook,
  runAgyStatusLineHook,
  uninstallAntigravityStatusLineHook,
} from './antigravity-statusline.js'
import { getProjectLinksConfigHash, knownOriginKeys, originRepoName, projectLinkFolder } from './git-origin.js'
import { useMostMemory } from './most-memory.js'
import { recapOffer } from './recap.js'
import { RECAP_PERIODS } from './recap-types.js'
import { clearPlan, readConfig, readPlan, readPlans, saveConfig, savePlan, getConfigFilePath, gatewayIncludedInTotals, type CodeburnConfig, type Plan, type PlanId, type PlanProvider } from './config.js'
import { clampResetDay, copilotCreditsNote, getPlanUsageOrNull, getPlanUsages, type PlanUsage } from './plan-usage.js'
import { getPresetPlan, isPlanId, isPlanProvider, PLAN_IDS, PLAN_PROVIDERS, planDisplayName } from './plans.js'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { version } = require('../package.json')
// The snapshot semantic revision + key live in their own module so the CLI's
// snapshot read/write path and its regression tests agree on the same value
// without importing the CLI entry point (which parses argv as a side effect).
const STATUS_SNAPSHOT_SEMANTIC_KEY = statusSnapshotSemanticKey(version)
import { applyConfig } from './apply-config.js'
import { loadCurrency, getCurrency, isValidCurrencyCode } from './currency.js'
import { sessionCountIsExact } from './session-count-label.js'
import { CodexThroughputReader, newestCodexSession, renderCodexThroughput } from './codex-throughput.js'

// A downstream reader that closes the pipe early (`| head`, quitting `less`, or
// a missing command) makes stdout writes fail with EPIPE. Exit cleanly rather
// than crashing with an unhandled error event.
//
// The exit still drains outstanding credential rotations first. `codeburn quota
// | head` is the ordinary way to read that command, and a token grant the
// server has already accepted must reach disk whichever door the process
// leaves through. The drain resolves immediately when nothing is outstanding,
// which is every other command.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  // It saves what it read before it ends, see runStdioServe.
  if (process.argv[2] === 'serve') return
  if (err.code !== 'EPIPE') throw err
  void import('./quota/security.js')
    .then(({ awaitCredentialWrites }) => awaitCredentialWrites())
    .catch(() => undefined)
    .then(() => process.exit(0))
})

function collect(val: string, acc: string[]): string[] {
  acc.push(val)
  return acc
}

function parseNumber(value: string): number {
  return Number(value)
}

function parseInteger(value: string): number {
  return parseInt(value, 10)
}

function parseCodexTpsLimit(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 10000) {
    throw new Error('limit must be an integer from 1 to 10000')
  }
  return parsed
}

function parseCodexTpsWatch(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || (parsed > 0 && parsed < 1) || parsed > 3600) {
    throw new Error('watch must be 0 or at least 1 second (up to 3600 seconds)')
  }
  return parsed
}

type PriceOverrideConfig = NonNullable<CodeburnConfig['priceOverrides']>[string]

type PriceOverrideOptions = {
  input?: number
  output?: number
  cacheRead?: number
  cacheCreation?: number
  remove?: string
  list?: boolean
  format?: string
}

type PriceOverrideRow = {
  model: string
  inputPerM: number
  outputPerM: number
  cacheReadPerM?: number
  cacheCreationPerM?: number
}

function toPriceOverrideRows(overrides: Map<string, PriceOverrideConfig>): PriceOverrideRow[] {
  return [...overrides.entries()]
    .map(([model, rates]) => ({
      model,
      inputPerM: rates.input,
      outputPerM: rates.output,
      ...(typeof rates.cacheRead === 'number' ? { cacheReadPerM: rates.cacheRead } : {}),
      ...(typeof rates.cacheCreation === 'number' ? { cacheCreationPerM: rates.cacheCreation } : {}),
    }))
    .sort((a, b) => a.model < b.model ? -1 : a.model > b.model ? 1 : 0)
}

function invalidUsdPerMillionRate(option: string, value: number | undefined): string | null {
  if (value === undefined) return null
  if (Number.isFinite(value) && value >= 0) return null
  return `Invalid ${option}: expected a finite number >= 0 (USD per 1,000,000 tokens).`
}

function formatPriceOverrideParts(rates: PriceOverrideConfig): string {
  const parts = [`input ${rates.input}`, `output ${rates.output}`]
  if (typeof rates.cacheRead === 'number') parts.push(`cache read ${rates.cacheRead}`)
  if (typeof rates.cacheCreation === 'number') parts.push(`cache creation ${rates.cacheCreation}`)
  return parts.join(', ')
}

type JsonPlanSummary = {
  id: PlanId
  provider: PlanProvider
  budget: number
  spent: number
  percentUsed: number
  status: 'under' | 'near' | 'over'
  projectedMonthEnd: number
  daysUntilReset: number
  periodStart: string
  periodEnd: string
  monthlyCredits?: number
  spentCredits?: number
  budgetCredits?: number
  creditsIncomplete?: boolean
  estimatedCredits?: number
  creditRatedCalls?: number
  creditUnratedCalls?: number
  creditsNote?: string
  monthlyUsd?: number
  spentApiEquivalentUsd?: number
}

function toJsonPlanSummary(planUsage: PlanUsage): JsonPlanSummary {
  const summary: JsonPlanSummary = {
    id: planUsage.plan.id,
    provider: planUsage.plan.provider,
    budget: convertCost(planUsage.budgetUsd),
    spent: convertCost(planUsage.spentApiEquivalentUsd),
    percentUsed: Math.round(planUsage.percentUsed * 10) / 10,
    status: planUsage.status,
    projectedMonthEnd: convertCost(planUsage.projectedMonthUsd),
    daysUntilReset: planUsage.daysUntilReset,
    periodStart: planUsage.periodStart.toISOString(),
    periodEnd: planUsage.periodEnd.toISOString(),
  }
  if (planUsage.plan.provider === 'copilot') {
    summary.monthlyCredits = planUsage.plan.monthlyCredits
    summary.spentCredits = planUsage.spentCredits
    summary.budgetCredits = planUsage.budgetCredits
    summary.creditsIncomplete = planUsage.creditsIncomplete
    summary.estimatedCredits = planUsage.estimatedCredits
    summary.creditRatedCalls = planUsage.creditRatedCalls
    summary.creditUnratedCalls = planUsage.creditUnratedCalls
    summary.creditsNote = copilotCreditsNote(planUsage.creditRatedCalls ?? 0, planUsage.creditUnratedCalls ?? 0)
    summary.monthlyUsd = planUsage.plan.monthlyUsd
    summary.spentApiEquivalentUsd = planUsage.spentApiEquivalentUsd
  }
  return summary
}

type JsonPlanSummaryMap = Partial<Record<PlanProvider, JsonPlanSummary>>

type BudgetCommandOpts = {
  daily?: number
  weekly?: number
  monthly?: number
  list?: boolean
  remove?: string
  check?: boolean
}

type OverviewBudget = {
  tier: BudgetTier
  status: BudgetStatus
  inProgress: boolean
}

type BudgetPeriodInfo = {
  tier: BudgetTier
  range: DateRange
  elapsedDays: number
  totalDays: number
  inProgress: boolean
}

function toJsonPlanSummaryMap(planUsages: PlanUsage[]): JsonPlanSummaryMap {
  const summaries: JsonPlanSummaryMap = {}
  for (const usage of planUsages) {
    summaries[usage.plan.provider] = toJsonPlanSummary(usage)
  }
  return summaries
}

async function attachPlanSummaries<T extends object>(payload: T): Promise<T & { plan?: JsonPlanSummary; plans?: JsonPlanSummaryMap }> {
  const planUsages = await getPlanUsages()
  if (planUsages.length > 0) {
    return {
      ...payload,
      plan: toJsonPlanSummary(planUsages[0]!),
      plans: toJsonPlanSummaryMap(planUsages),
    }
  }
  return payload
}

function planLabel(plan: Plan): string {
  const name = planDisplayName(plan.id)
  return plan.id === 'custom' ? `${name} (${plan.provider})` : name
}

function formatDisplayCurrencyAmount(amount: number): string {
  const { rate } = getCurrency()
  return formatCost(rate > 0 ? amount / rate : amount)
}

function isValidBudgetAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function configuredBudgetEntries(budget: CodeburnConfig['budget']): Array<{ tier: BudgetTier; amount: number }> {
  const entries: Array<{ tier: BudgetTier; amount: number }> = []
  const daily = budget?.daily
  const weekly = budget?.weekly
  const monthly = budget?.monthly
  if (isValidBudgetAmount(daily)) entries.push({ tier: 'daily', amount: daily })
  if (isValidBudgetAmount(weekly)) entries.push({ tier: 'weekly', amount: weekly })
  if (isValidBudgetAmount(monthly)) entries.push({ tier: 'monthly', amount: monthly })
  return entries
}

function budgetTierForOverview(period: Period | undefined, customRange: DateRange | null): BudgetTier | undefined {
  if (customRange) return undefined
  if (period === 'today') return 'daily'
  if (period === 'week') return 'weekly'
  if (period === 'month') return 'monthly'
  return undefined
}

function budgetAmountForTier(budget: CodeburnConfig['budget'], tier: BudgetTier): number | undefined {
  const amount = tier === 'daily'
    ? budget?.daily
    : tier === 'weekly'
      ? budget?.weekly
      : budget?.monthly
  return isValidBudgetAmount(amount) ? amount : undefined
}

function periodForBudgetTier(tier: BudgetTier): Extract<Period, 'today' | 'week' | 'month'> {
  if (tier === 'daily') return 'today'
  if (tier === 'weekly') return 'week'
  return 'month'
}

function getBudgetPeriodInfo(tier: BudgetTier): BudgetPeriodInfo {
  const { range: periodRange } = getDateRange(periodForBudgetTier(tier))
  // The 'week' period starts at today-7 (8 dates); a weekly budget covers 7.
  const range = tier === 'weekly'
    ? { start: new Date(periodRange.start.getFullYear(), periodRange.start.getMonth(), periodRange.start.getDate() + 1), end: periodRange.end }
    : periodRange
  const progress = getOverviewBudgetProgress(tier, range)
  return { tier, range, ...progress }
}

function getOverviewBudgetProgress(tier: BudgetTier, range: DateRange, today = new Date()): Pick<BudgetPeriodInfo, 'elapsedDays' | 'totalDays' | 'inProgress'> {
  if (tier === 'daily') return { elapsedDays: 1, totalDays: 1, inProgress: false }
  if (tier === 'weekly') return { elapsedDays: 7, totalDays: 7, inProgress: false }

  const totalDays = daysInMonth(today)
  const elapsedDays = Math.max(1, Math.min(totalDays, diffCalendarDays(range.start, today) + 1))
  return { elapsedDays, totalDays, inProgress: elapsedDays < totalDays }
}

function totalProjectCostUSD(projects: ProjectSummary[]): number {
  return projects.reduce((sum, project) => sum + project.totalCostUSD, 0)
}

function buildOverviewBudget(projects: ProjectSummary[], budget: CodeburnConfig['budget'], tier: BudgetTier | undefined): OverviewBudget | undefined {
  if (!tier) return undefined
  const amount = budgetAmountForTier(budget, tier)
  if (amount === undefined) return undefined
  const period = getBudgetPeriodInfo(tier)
  return {
    tier,
    status: computeBudgetStatus({
      spent: convertCost(totalProjectCostUSD(tier === 'weekly' ? filterProjectsByDateRange(projects, period.range) : projects)),
      budget: amount,
      elapsedDays: period.elapsedDays,
      totalDays: period.totalDays,
    }),
    inProgress: period.inProgress,
  }
}

function isOverviewBudgetFilterActive(opts: { provider: string; project: string[]; exclude: string[] }): boolean {
  return opts.provider !== 'all' || opts.project.length > 0 || opts.exclude.length > 0
}

function printBudgetList(budget: CodeburnConfig['budget']): void {
  const entries = configuredBudgetEntries(budget)
  if (entries.length === 0) {
    console.log('\n  No budgets configured.')
    console.log(`  Config: ${getConfigFilePath()}`)
    console.log('  Add one with: codeburn budget --monthly <amount>\n')
    return
  }

  console.log('\n  Budgets:')
  for (const entry of entries) {
    console.log(`    ${entry.tier}: ${formatDisplayCurrencyAmount(entry.amount)}`)
  }
  console.log(`  Config: ${getConfigFilePath()}\n`)
}

function validateBudgetSetters(opts: BudgetCommandOpts): boolean {
  const invalid: Array<{ flag: string; value: number | undefined }> = []
  if (opts.daily !== undefined && !isValidBudgetAmount(opts.daily)) invalid.push({ flag: '--daily', value: opts.daily })
  if (opts.weekly !== undefined && !isValidBudgetAmount(opts.weekly)) invalid.push({ flag: '--weekly', value: opts.weekly })
  if (opts.monthly !== undefined && !isValidBudgetAmount(opts.monthly)) invalid.push({ flag: '--monthly', value: opts.monthly })

  if (invalid.length === 0) return true

  for (const item of invalid) {
    console.error(`\n  ${item.flag} must be a finite number greater than 0 (got: ${String(item.value)}).\n`)
  }
  process.exitCode = 1
  return false
}

function assignBudgetSetters(config: CodeburnConfig, opts: BudgetCommandOpts): void {
  const budget = { ...(config.budget ?? {}) }
  if (opts.daily !== undefined) budget.daily = opts.daily
  if (opts.weekly !== undefined) budget.weekly = opts.weekly
  if (opts.monthly !== undefined) budget.monthly = opts.monthly
  config.budget = budget
}

function removeBudget(config: CodeburnConfig, tier: string): boolean {
  if (tier !== 'daily' && tier !== 'weekly' && tier !== 'monthly') {
    console.error(`\n  Unknown budget period: ${tier}. Use daily, weekly, or monthly.\n`)
    process.exitCode = 1
    return false
  }

  const budget = { ...(config.budget ?? {}) }
  if (tier === 'daily') delete budget.daily
  if (tier === 'weekly') delete budget.weekly
  if (tier === 'monthly') delete budget.monthly
  config.budget = configuredBudgetEntries(budget).length > 0 ? budget : undefined
  return true
}

async function runBudgetCheck(budget: CodeburnConfig['budget']): Promise<void> {
  const entries = configuredBudgetEntries(budget)
  if (entries.length === 0) {
    console.log('\n  No budgets configured.')
    console.log('  Add one with: codeburn budget --monthly <amount>\n')
    return
  }

  await loadPricing()

  let over = false
  console.log('')
  for (const entry of entries) {
    const period = getBudgetPeriodInfo(entry.tier)
    const projects = await parseAllSessions(period.range, 'all')
    const status = computeBudgetStatus({
      spent: convertCost(totalProjectCostUSD(projects)),
      budget: entry.amount,
      elapsedDays: period.elapsedDays,
      totalDays: period.totalDays,
    })
    const label = status.state === 'over' ? 'OVER' : status.state === 'warn' ? 'WARN' : 'OK'
    if (status.state === 'over') over = true
    console.log(`  ${entry.tier}: ${formatDisplayCurrencyAmount(status.spent)} of ${formatDisplayCurrencyAmount(status.budget)} (${Math.floor(status.pct)}%) [${label}]`)
    clearSessionCache()
  }
  console.log('')

  if (over) process.exitCode = 1
}

function toPlanDisplay(plan: Plan) {
  return {
    id: plan.id,
    monthlyUsd: plan.monthlyUsd,
    ...(plan.monthlyCredits != null ? { monthlyCredits: plan.monthlyCredits } : {}),
    provider: plan.provider,
    resetDay: clampResetDay(plan.resetDay),
    setAt: plan.setAt || null,
  }
}

function sortedPlans(plans: Partial<Record<PlanProvider, Plan>>): Plan[] {
  return PLAN_PROVIDERS
    .map(provider => plans[provider])
    .filter((plan): plan is Plan => plan !== undefined)
}

function assertFormat(value: string, allowed: readonly string[], command: string): void {
  if (!allowed.includes(value)) {
    process.stderr.write(
      `codeburn ${command}: unknown format "${value}". Valid values: ${allowed.join(', ')}.\n`
    )
    process.exit(1)
  }
}

/** Task-category ids (types.ts CATEGORY_LABELS keys), shared with `--task`. */
function assertCategory(value: string): void {
  if (value in CATEGORY_LABELS) return
  process.stderr.write(
    `codeburn: unknown category "${value}". Valid values: ${Object.keys(CATEGORY_LABELS).join(', ')}.\n`
  )
  process.exit(1)
}

type AliasRow = { from: string; to: string }

function toAliasRows(aliases: Record<string, string>): AliasRow[] {
  return Object.entries(aliases)
    .map(([from, to]) => ({ from, to }))
    .sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : 0)
}

function assertProvider(value: string, command: string): void {
  const names = allProviderNames().filter(name => toolOf(name) === name)
  if (value === 'all' || names.includes(value)) return
  process.stderr.write(
    `codeburn ${command}: unknown provider "${value}". Valid values: all, ${names.join(', ')}.\n`
  )
  process.exit(1)
}

function assertClaudeConfigSource({ claudeConfigSource, provider }: { claudeConfigSource?: string; provider: string }): void {
  if (!claudeConfigSource || provider === 'all' || provider === 'claude') return
  process.stderr.write(`error: --claude-config-source cannot be combined with --provider ${provider} (a Claude config scopes Claude usage only)\n`)
  process.exit(1)
}

/** What a report reads: one tool, or one Claude config where one is chosen. */
async function parseChosen(range: DateRange, { claudeConfigSource, provider }: { claudeConfigSource?: string; provider: string }): Promise<ProjectSummary[]> {
  return (claudeConfigSource && await claudeConfigProjects(range, claudeConfigSource)) || parseAllSessions(range, provider)
}

function assertScope(value: string, allowed: readonly string[], command: string): void {
  if (!allowed.includes(value)) {
    process.stderr.write(
      `codeburn ${command}: unknown scope "${value}". Valid values: ${allowed.join(', ')}.\n`
    )
    process.exit(1)
  }
}

/** `--route`: a registered door plus `direct`, its complement. Undefined/absent is not validated (no filter). */
function assertRoute(value: string | undefined, command: string): void {
  if (value === undefined || (ROUTE_FILTER_VALUES as readonly string[]).includes(value)) return
  process.stderr.write(
    `codeburn ${command}: unknown route "${value}". Valid values: ${ROUTE_FILTER_VALUES.join(', ')}.\n`
  )
  process.exit(1)
}

/** `--billing`: exactly metered|subscription. Undefined/absent is not validated (no filter). */
function assertBilling(value: string | undefined, command: string): void {
  if (value === undefined || (BILLING_FILTER_VALUES as readonly string[]).includes(value)) return
  process.stderr.write(
    `codeburn ${command}: unknown billing mode "${value}". Valid values: ${BILLING_FILTER_VALUES.join(', ')}.\n`
  )
  process.exit(1)
}

/// The terminal screens, for people at a terminal. A screen reader, a terminal that can't be drawn on and `--classic` get the dashboard before them.
async function openNewTerminal(program: Command, opts: { period: Period; provider: string; project: string[]; exclude: string[]; refresh: number; classic?: boolean; range?: DateRange | null }): Promise<boolean> {
  const { INK_SCREEN_READER, TERM } = process.env
  if (opts.classic || INK_SCREEN_READER === 'true' || TERM === 'dumb' || !process.stdin.isTTY || !process.stdout.isTTY) return false
  const { openTerminal } = await import('./terminal/index.js')
  await openTerminal({ ...opts, exactProject: program.opts<{ exactProject?: boolean }>().exactProject === true, refreshSeconds: opts.refresh })
  return true
}

async function resolveIdentityFlag(value: string | undefined, command: string): Promise<string[] | undefined> {
  if (value === undefined) return undefined
  const hashes = await resolveIdentity(value)
  if (hashes) return hashes
  process.stderr.write(`codeburn ${command}: unknown Claude identity "${value}". See \`codeburn identity list\`.\n`)
  process.exit(1)
}

async function runIdentityList(): Promise<void> {
  await loadPricing()
  const projects = await applyClaudeIdentities(await parseAllSessions(getDateRange('lifetime').range, 'claude'), true)
  const log = await readIdentityLog()
  if (!log || log.entries.length === 0) {
    console.log('\n  No Claude account observed yet. codeburn records one each time it reads a signed-in Claude config.\n')
    return
  }
  const { renderTable: renderTextTable } = await import('./text-table.js')
  const observed = renderTextTable(
    [{ header: 'Observed' }, { header: 'Identity' }, { header: 'Account' }, { header: 'Label' }, { header: 'Config dir' }],
    log.entries.map(e => [localMinute(e.observedAt), identityId(e), e.accountHash, identityLabel(log, identityId(e)), e.configDir.replace(homedir(), '~')]),
  )
  const split = identitySplit(projects, 1) ?? []
  const attributed = renderTextTable(
    [{ header: 'Identity' }, { header: 'Label' }, { header: 'Sessions', right: true }, { header: 'Cost', right: true }],
    split.map(row => [row.hash, row.hash === UNATTRIBUTED ? '' : row.label, String(row.sessions), formatCost(row.cost)]),
  )
  console.log(`\n${observed}\n${attributed}\nEach call goes to the identity last observed before it; ${UNATTRIBUTED} ones came before the first observation.\n`)
}

// Wrapped in a factory because commander option state is sticky across
// parses: `codeburn serve` executes many requests in one process and must
// build a FRESH program per request or one request's --period would leak
// into the next one's defaults. The normal CLI path builds it exactly once.
function buildProgram(): Command {

async function runJsonReport(period: Period, provider: string, project: string[], exclude: string[], identity?: string[]): Promise<void> {
  await loadPricing()
  const { range, label } = getDateRange(period)
  const durable = await buildDurablePeriod({ range, label }, { provider, project, exclude, identity })
  await reportUnmatchedProjectPatterns(durable.knownProjects, project, exclude)
  const report: ReturnType<typeof buildJsonReport> & { plan?: JsonPlanSummary; plans?: JsonPlanSummaryMap } = await attachPlanSummaries(await withContextTokens(buildJsonReport(durable.liveProjects, label, period, durable, await multipleIdentities())))
  console.log(JSON.stringify(report, null, 2))
}

// Only for commands that show Cursor dollars; never mcp, doctor or audit,
// which promise to stay offline. The keepalive beats through the download for
// the app watchdogs; it is reference-counted, so the stop never silences a
// beat serve armed around the whole request.
//
// A JSON or menubar answer never waits on cursor.com: `background` leaves the
// download running beside the command, and its import shows from the next run
// on. Dashboards still wait, since they render once and stay open. One sync at
// a time keeps a serve burst to one download.
let cursorSync: Promise<void> | null = null
async function syncCursor(provider: string, background = false): Promise<void> {
  cursorSync ??= (async () => {
    const { maybeSyncCursor } = await import('./cursor-sync.js')
    startProgressKeepalive()
    try {
      await maybeSyncCursor({ provider, deferImport: background })
    } finally {
      stopProgressKeepalive()
      cursorSync = null
    }
  })()
  if (!background) await cursorSync
}

const program = new Command()
  .name('codeburn')
  .description('See where your AI coding tokens go - by task, tool, model, and project')
  .version(version)
  .option('--verbose', 'print warnings to stderr on read failures and skipped files')
  .option('--timezone <zone>', 'IANA timezone for date grouping (e.g. Asia/Tokyo, America/New_York)')
  .option('--exact-project', 'A --project/--exclude path matches that folder only, not every checkout of its repository')

program.hook('preAction', async (thisCommand, actionCommand) => {
  // It reads a year in this very process.
  if (actionCommand.name() === 'recap') useMostMemory()
  const provider = actionCommand.opts<{ provider?: string }>().provider
  // A plan is one subscription and has its own limits, and Cursor's and Grok's are still two.
  if (provider !== undefined && !['plan', 'quota'].includes(actionCommand.name())) actionCommand.setOptionValue('provider', toolOf(provider))
  setExactProjectPaths(thisCommand.opts<{ exactProject?: boolean }>().exactProject === true)
  const tz = thisCommand.opts<{ timezone?: string }>().timezone ?? process.env['CODEBURN_TZ']
  if (tz) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz })
    } catch {
      console.error(`\n  Invalid timezone: "${tz}". Use an IANA timezone like "America/New_York" or "Asia/Tokyo".\n`)
      process.exit(1)
    }
    process.env.TZ = tz
  }
  await applyConfig()
  if (thisCommand.opts<{ verbose?: boolean }>().verbose) {
    process.env['CODEBURN_VERBOSE'] = '1'
  }
  await loadCurrency()
})

/// Every standalone report (`models`, `sessions`, `export`, `compare`,
/// `compare-periods`, `spend`, `yield`, `audit`, `web`, `optimize`) leaves the
/// aggregate-only gateway corpus out of its totals, the same rule the headline
/// uses. Say so once, on stderr — beside the unmatched-`--project` warning that
/// already lives at these call sites — so every stdout body (text, JSON, CSV)
/// stays byte-identical to a run with no gateway credential. Gated on the
/// credential: without one there is no gateway corpus and this costs nothing.
async function reportExcludedGatewayCost(range: DateRange, provider?: string): Promise<void> {
  if (!excludesAggregateOnlyProviders(provider) || !getVercelGatewayApiKey()) return
  // Same memo entry the caller just filled, so this is a sum, not a re-parse.
  const note = excludedGatewayNote(aggregateOnlyCostUSD(await parseAllSessions(range, provider, { includeAggregateOnly: true })))
  if (note) process.stderr.write(`codeburn: ${note}\n`)
}

/// As many as the dashboard has room for. Each one reads a few small files of its folder.
const PROJECTS_WITH_CONTEXT = 8

/// Adds what a session in each of the first projects starts with before its first prompt, in tokens.
async function withContextTokens<Report extends { projects: Array<{ path: string }> }>(report: Report): Promise<Report> {
  const projects = await Promise.all(report.projects.map(async (project, i) => i < PROJECTS_WITH_CONTEXT && isAbsolute(project.path) ? { ...project, contextTokens: (await estimateContextBudget(project.path)).total } : project))
  return { ...report, projects }
}

function buildJsonReport(projects: ProjectSummary[], period: string, periodKey: string, durable: DurablePeriod, withIdentities = false) {
  const sessions = projects.flatMap(p => p.sessions)
  const { code } = getCurrency()

  // Headline totals come from the durable daily cache (carry-forward days whose
  // session files have expired still count), matching the menubar exactly. The
  // proxied/net split is a surviving-session concept (subscription attribution
  // isn't stored per day), so it stays live; net is taken off the durable total.
  const totalCostUSD = durable.data.cost
  const totalSavingsUSD = durable.data.savingsUSD
  const totalEstimatedUSD = durable.data.estimatedCostUSD ?? 0
  // Subscription-covered (proxied) portion of totalCostUSD, and the resulting
  // out-of-pocket figure. `cost` stays the full billable/would-be amount.
  const totalProxiedUSD = projects.reduce((s, p) => s + p.totalProxiedCostUSD, 0)
  const netCostUSD = totalCostUSD - totalProxiedUSD
  const excludedGateway = durable.excludedGateway
  const totalCalls = durable.data.calls
  const totalSessions = durable.data.sessions
  const totalInput = durable.data.inputTokens
  const totalOutput = durable.data.outputTokens
  const totalCacheRead = durable.data.cacheReadTokens
  const totalCacheWrite = durable.data.cacheWriteTokens
  const cacheHitPercent = Math.round((sessionCacheHitPercent(totalInput, totalCacheRead, totalCacheWrite) ?? 0) * 10) / 10

  // Daily rows come from the same durable day set as the headline so they sum
  // to it, carried days included. Both JSON call sites always pass durable
  // (#1067); the live dailyMap fallback was unreachable and is gone.
  const daily = durable.days.map(d => {
        const turns = Object.values(d.categories).reduce((s, c) => s + c.turns, 0)
        return {
          date: d.date,
          cost: convertCost(d.cost),
          savings: convertCost(d.savingsUSD),
          calls: d.calls,
          turns,
          editTurns: d.editTurns,
          oneShotTurns: d.oneShotTurns,
          oneShotRate: d.editTurns > 0
            ? Math.round((d.oneShotTurns / d.editTurns) * 1000) / 10
            : null,
        }
      })

  const sessionCountBasis = durable.data.sessionCountBasis
  const identities = withIdentities ? identitySplit(projects, 0) : undefined
  // Same durable day set as the headline, so a project's row is what selecting
  // it reports (expired transcripts included), one row per repository.
  const projectList = buildPayloadProjects(projects, durable.days, homedir(), durable.sessionCountCacheDays, undefined, rowFinder(foldedSessionRows(mergeProjectSplits(projects)))).map(p => ({
    name: p.name,
    path: p.path ?? p.id ?? p.name,
    cost: convertCost(p.cost),
    savings: convertCost(p.savingsUSD),
    ...(sessionCountIsExact(p.sessionCountBasis) && p.sessions > 0
      ? { avgCostPerSession: convertCost(p.cost / p.sessions) }
      : {}),
    calls: p.calls ?? 0,
    sessions: p.sessions,
    ...(p.listedSessions === undefined ? {} : { listedSessions: p.listedSessions }),
    ...(p.sessionCountBasis ? { sessionCountBasis: p.sessionCountBasis } : {}),
    ...(p.temporary ? { temporary: true } : {}),
    ...(p.checkouts ? { checkouts: p.checkouts.map(c => ({ path: c.id, cost: convertCost(c.cost), ...(c.matchedByFolderName ? { matchedByFolderName: true } : {}) })), checkoutCount: p.checkoutCount } : {}),
  }))

  const modelMap: Record<string, { calls: number; cost: number; savings: number; estimatedCost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; baselineModel: string }> = Object.create(null)
  const modelEfficiency = aggregateModelEfficiency(projects), modelTotals = aggregateModelTotals(projects)
  // Same durable day set as the headline and `daily`, so the rows sum to it:
  // days whose transcripts have expired keep their models, and the pre-v14 ones
  // that never had any show up as "Unknown (carried)". Day and session rows are
  // keyed alike (modelRowKey), so the efficiency join below still lands.
  for (const m of durable.data.models) {
    // Day rows key by the raw provider id on days written before v33; resolve
    // to the display name the same way buildTopModels does, so ids that
    // collapse to one model land in one row.
    const name = modelRowKey(m.name)
    const acc = ownValue(modelMap, name) ?? (modelMap[name] = { calls: 0, cost: 0, savings: 0, estimatedCost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, baselineModel: '' })
    acc.calls += m.calls
    acc.cost += m.cost
    acc.savings += m.savingsUSD ?? 0
    acc.estimatedCost += m.estimatedCostUSD ?? 0
    acc.inputTokens += m.inputTokens ?? 0
    acc.outputTokens += m.outputTokens ?? 0
    acc.cacheReadTokens += m.cacheReadTokens ?? 0
    acc.cacheWriteTokens += m.cacheWriteTokens ?? 0
  }
  // Pull the active baseline model name out of the savings config so the
  // report can show what the local calls were mapped against without
  // forcing the consumer to cross-reference a separate file. Empty when
  // no savings are configured for this period.
  for (const [model, acc] of Object.entries(modelMap)) {
    if (acc.savings <= 0) continue
    for (const sess of sessions) {
      const bucket = sess.modelBreakdown[model]
      if (!bucket || bucket.savingsUSD <= 0) continue
      for (const turn of sess.turns) {
        for (const call of turn.assistantCalls) {
          if (call.model === model && call.savingsBaselineModel) {
            acc.baselineModel = call.savingsBaselineModel
            break
          }
        }
        if (acc.baselineModel) break
      }
      if (acc.baselineModel) break
    }
  }
  const models = Object.entries(modelMap)
    .sort(([, a], [, b]) => (b.cost + b.savings) - (a.cost + a.savings))
    .map(([name, { cost, savings, estimatedCost, baselineModel, ...rest }]) => {
      const efficiency = modelEfficiency.get(name)
      return {
        name,
        ...rest,
        cost: convertCost(cost),
        savings: convertCost(savings),
        estimatedCost: convertCost(estimatedCost),
        savingsBaselineModel: baselineModel,
        editTurns: efficiency?.editTurns ?? 0,
        oneShotTurns: efficiency?.oneShotTurns ?? 0,
        oneShotRate: efficiency?.oneShotRate ?? null,
        retriesPerEdit: efficiency?.retriesPerEdit ?? null,
        costPerEdit: efficiency?.costPerEditUSD !== null && efficiency?.costPerEditUSD !== undefined
          ? convertCost(efficiency.costPerEditUSD)
          : null,
        tokensPerSecond: tokensPerSecond(ownValue(modelTotals, name)),
      }
    })

  const catMap: Record<string, { turns: number; cost: number; savings: number; editTurns: number; oneShotTurns: number }> = {}
  for (const sess of sessions) {
    for (const [cat, d] of Object.entries(sess.categoryBreakdown)) {
      if (!catMap[cat]) { catMap[cat] = { turns: 0, cost: 0, savings: 0, editTurns: 0, oneShotTurns: 0 } }
      catMap[cat].turns += d.turns
      catMap[cat].cost += d.costUSD
      catMap[cat].savings += d.savingsUSD
      catMap[cat].editTurns += d.editTurns
      catMap[cat].oneShotTurns += d.oneShotTurns
    }
  }
  const activities = Object.entries(catMap)
    .sort(([, a], [, b]) => (b.cost + b.savings) - (a.cost + a.savings))
    .map(([cat, d]) => ({
      category: CATEGORY_LABELS[cat as TaskCategory] ?? cat,
      rawCategory: cat,
      cost: convertCost(d.cost),
      savings: convertCost(d.savings),
      turns: d.turns,
      editTurns: d.editTurns,
      oneShotTurns: d.oneShotTurns,
      oneShotRate: d.editTurns > 0 ? Math.round((d.oneShotTurns / d.editTurns) * 1000) / 10 : null,
    }))

  const toolMap: Record<string, number> = Object.create(null)
  const mcpMap: Record<string, number> = Object.create(null)
  const bashMap: Record<string, number> = Object.create(null)
  const skillMap: Record<string, { turns: number; cost: number; savings: number }> = Object.create(null)
  const subagentMap: Record<string, { calls: number; cost: number; savings: number }> = Object.create(null)
  // Claude Code only: real subagent-transcript spend grouped by agentType
  // (workflow-subagent / Explore / general-purpose / …). Distinct from
  // subagentMap, which is Task-tool-input based and never sees workflow agents.
  const agentTypeMap: Record<string, { calls: number; cost: number; savings: number }> = {}
  for (const sess of sessions) {
    for (const [tool, d] of Object.entries(sess.toolBreakdown)) {
      toolMap[tool] = (ownValue(toolMap, tool) ?? 0) + d.calls
    }
    for (const [server, d] of Object.entries(sess.mcpBreakdown)) {
      mcpMap[server] = (ownValue(mcpMap, server) ?? 0) + d.calls
    }
    for (const [cmd, d] of Object.entries(sess.bashBreakdown)) {
      bashMap[cmd] = (ownValue(bashMap, cmd) ?? 0) + d.calls
    }
    for (const [skill, d] of Object.entries(sess.skillBreakdown)) {
      if (!Object.hasOwn(skillMap, skill)) skillMap[skill] = { turns: 0, cost: 0, savings: 0 }
      skillMap[skill].turns += d.turns
      skillMap[skill].cost += d.costUSD
      skillMap[skill].savings += d.savingsUSD
    }
    for (const [sat, d] of Object.entries(sess.subagentBreakdown)) {
      if (!Object.hasOwn(subagentMap, sat)) subagentMap[sat] = { calls: 0, cost: 0, savings: 0 }
      subagentMap[sat].calls += d.calls
      subagentMap[sat].cost += d.costUSD
      subagentMap[sat].savings += d.savingsUSD
    }
    if (sess.agentType) {
      if (!agentTypeMap[sess.agentType]) agentTypeMap[sess.agentType] = { calls: 0, cost: 0, savings: 0 }
      agentTypeMap[sess.agentType].calls += sess.apiCalls
      agentTypeMap[sess.agentType].cost += sess.totalCostUSD
      agentTypeMap[sess.agentType].savings += sess.totalSavingsUSD
    }
  }

  const sortedMap = (m: Record<string, number>) =>
    Object.entries(m).sort(([, a], [, b]) => b - a).map(([name, calls]) => ({ name, calls }))

  const topSessions = foldedSessionRows(mergeProjectSplits(projects))
    .map(row => ({
      project: row.summary.project,
      sessionId: row.sessionId,
      provider: row.provider,
      projectKey: row.project,
      date: row.startedAt ? dateKey(row.startedAt) : null,
      cost: convertCost(row.cost),
      savings: convertCost(row.savingsUSD),
      calls: row.calls,
    }))
    .sort((a, b) => (b.cost + b.savings) - (a.cost + a.savings))
    .slice(0, 5)

  return {
    generated: new Date().toISOString(),
    currency: code,
    period,
    periodKey,
    overview: {
      cost: convertCost(totalCostUSD),
      // Subscription-covered spend (config `proxyPaths`) and net out-of-pocket.
      // `cost` is the full API-rate figure; `proxiedCost` is the part billed to
      // a subscription; `netCost` = cost - proxiedCost. Both 0 with no proxy
      // paths configured, so existing consumers are unaffected.
      proxiedCost: convertCost(totalProxiedUSD),
      netCost: convertCost(netCostUSD),
      // Vercel AI Gateway spend deliberately NOT in `cost`: its rows are daily
      // aggregates the local tools routed through the gateway already report,
      // so adding both double counts. Emitted only when something is actually
      // excluded, so a report with no gateway credential is unchanged.
      ...(excludedGateway.costUSD > 0 ? {
        excludedGatewayCost: convertCost(excludedGateway.costUSD),
        // The same amount as one labelled provider row, so a consumer can show
        // it beside the counted providers without adding it to `cost` or
        // looking for it in `projects[]` / `models[]` (which no longer hold it).
        excludedProviders: [{
          id: AGGREGATE_ONLY_PROVIDER,
          cost: convertCost(excludedGateway.costUSD),
          calls: excludedGateway.calls,
          tokens: excludedGateway.tokens,
          excludedFromTotal: true,
        }],
      } : {}),
      savings: convertCost(totalSavingsUSD),
      // Portion of `cost` priced from estimated tokens (issue #639). Display/
      // metadata only; never subtracted from `cost`. 0 when nothing is estimated.
      estimatedCost: convertCost(totalEstimatedUSD),
      calls: totalCalls,
      sessions: totalSessions,
      ...(sessionCountBasis ? { sessionCountBasis } : {}),
      cacheHitPercent,
      tokens: {
        input: totalInput,
        output: totalOutput,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
      },
    },
    daily,
    projects: projectList,
    ...(identities ? { identities: identities.map(row => ({ ...row, cost: convertCost(row.cost) })) } : {}),
    models,
    // Models with recorded usage that resolve to no pricing data right now
    // (#638). Their calls contribute $0 to every cost figure above, so
    // consumers can tell "cheap" from "uncounted". Empty when all models
    // priced. Fix entries via `codeburn model-alias` or `price-override`.
    unpricedModels: findUnpricedModels(Object.entries(modelMap).map(([model, d]) => ({
      model,
      calls: d.calls,
      cost: d.cost,
      tokens: d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens,
    }))),
    activities,
    tools: sortedMap(toolMap),
    mcpServers: sortedMap(mcpMap),
    shellCommands: sortedMap(bashMap),
    skills: Object.entries(skillMap).sort(([, a], [, b]) => (b.cost + b.savings) - (a.cost + a.savings)).map(([name, d]) => ({ name, turns: d.turns, cost: convertCost(d.cost), savings: convertCost(d.savings) })),
    subagents: Object.entries(subagentMap).sort(([, a], [, b]) => (b.cost + b.savings) - (a.cost + a.savings)).map(([name, d]) => ({ name, calls: d.calls, cost: convertCost(d.cost), savings: convertCost(d.savings) })),
    coachingNotes: coachingNotesOf(projects),
    claudeAgentTypes: Object.entries(agentTypeMap).sort(([, a], [, b]) => (b.cost + b.savings) - (a.cost + a.savings)).map(([name, d]) => ({ name, calls: d.calls, cost: convertCost(d.cost), savings: convertCost(d.savings) })),
    topSessions,
  }
}

program
  .command('report', { isDefault: true })
  .description('Interactive usage dashboard')
  .option('-p, --period <period>', 'Starting period: today, week, 30days, month, all, lifetime (interactive default: today, or week when today is empty)', 'week')
  .option('--day <date>', 'Single day to review (YYYY-MM-DD, today, or yesterday). Overrides --period when set')
  .option('--from <date>', 'Start date (YYYY-MM-DD). Overrides --period when set')
  .option('--to <date>', 'End date (YYYY-MM-DD). Overrides --period when set')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--format <format>', 'Output format: tui, json', 'tui')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--identity <label|hash>', 'JSON only: Claude usage of one identity (see `codeburn identity list`)')
  .option('--refresh <seconds>', 'Auto-refresh interval in seconds (minimum 60; 0 to disable)', parseInteger, 60)
  .option('--classic', 'Open the previous dashboard')
  .action(async (opts, command) => {
    assertFormat(opts.format, ['tui', 'json'], 'report')
    assertProvider(opts.provider, 'report')
    if (opts.identity !== undefined && opts.format !== 'json') {
      process.stderr.write('codeburn report: --identity requires --format json\n')
      process.exit(1)
    }
    const identity = await resolveIdentityFlag(opts.identity, 'report')
    let customRange: DateRange | null = null
    let daySelection: ReturnType<typeof parseDayFlag> = null
    try {
      if (opts.day && (opts.from || opts.to)) {
        throw new Error('--day cannot be combined with --from or --to')
      }
      daySelection = parseDayFlag(opts.day)
      customRange = parseDateRangeFlags(opts.from, opts.to)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`\n  Error: ${message}\n`)
      process.exit(1)
    }

    const period = toPeriod(opts.period)
    await syncCursor(opts.provider, opts.format === 'json')
    if (opts.format === 'json') {
      await loadPricing()
      if (daySelection || customRange) {
        const range = daySelection?.range ?? customRange!
        const label = daySelection?.label ?? formatDateRangeLabel(opts.from, opts.to)
        const periodKey = daySelection ? 'day' : 'custom'
        const durable = await buildDurablePeriod({ range, label }, { provider: opts.provider, project: opts.project, exclude: opts.exclude, identity })
        await reportUnmatchedProjectPatterns(durable.knownProjects, opts.project, opts.exclude)
        console.log(JSON.stringify(await attachPlanSummaries(await withContextTokens(buildJsonReport(durable.liveProjects, label, periodKey, durable, await multipleIdentities()))), null, 2))
      } else {
        await runJsonReport(period, opts.provider, opts.project, opts.exclude, identity)
      }
      return
    }
    const customRangeLabel = customRange ? formatDateRangeLabel(opts.from, opts.to) : undefined
    // #1111: no explicit period of any kind means the interactive dashboard
    // picks its own — Today, or 7 days when today is still empty. Any source
    // other than the option default (a flag, an env value) is the user's
    // choice and is honored as given.
    const autoPeriod = command.getOptionValueSource('period') === 'default' && !daySelection && !customRange
    if (await openNewTerminal(program, { ...opts, period: autoPeriod ? 'today' : period, range: daySelection?.range ?? customRange })) return
    await renderDashboard(period, opts.provider, opts.refresh, opts.project, opts.exclude, customRange, customRangeLabel, daySelection?.day, autoPeriod)
  })

program
  .command('share [action]')
  .description("Securely share this device's usage with your other devices. Actions: status. Supports --format json for status.")
  .option('--port <number>', 'Port to listen on', parseInteger, 7777)
  .option('--host <address>', 'Host to listen on', '0.0.0.0')
  .option('--pair', 'Open a pairing window and print a PIN to add a new device')
  .option('--always', 'Keep sharing until stopped (default stops after 10 min idle)')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (action: string | undefined, opts) => {
    assertFormat(opts.format, ['text', 'json'], 'share')
    try {
      opts.host = assertShareHost(opts.host)
    } catch (e) {
      process.stderr.write(`codeburn share: ${(e as Error).message}\n`)
      process.exit(1)
    }
    if (action === 'status') {
      const share = new ShareController(async () => ({}), opts.port, opts.host)
      const status = await share.status()
      if (opts.format === 'json') {
        console.log(JSON.stringify(status))
        return
      }
      console.log(`\n  Sharing: ${status.sharing ? 'on' : 'off'}\n  Name: ${status.name}\n  Host: ${status.host}\n  Port: ${status.port}\n  Paired peers: ${status.peers}\n`)
      return
    }
    if (action !== undefined) {
      process.stderr.write('codeburn share: unknown action. Valid values: status.\n')
      process.exit(1)
    }
    if (opts.format === 'json') {
      process.stderr.write('codeburn share: --format json is only supported for `share status`.\n')
      process.exit(1)
    }
    await runShareServer({ port: opts.port, host: opts.host, pair: !!opts.pair, always: !!opts.always })
  })

program
  .command('device-sync [action] [id] [categories] [account]')
  .description('Paired usage sync: status, send/receive <fingerprint> <essential|advanced|complete|off|comma-separated categories>, quick [fingerprint] (statistics), pull [fingerprint] (full history), pause/resume <fingerprint>, report, summary [period], analyze [git|archive|all], watch, background, maintain, export [provider] [project] [account], messages <fingerprint> <session key>, clear <fingerprint>')
  .action(async (action = 'status', id = 'all', categories = '', account?:string) => {
    const { syncCommand, readText } = await import('./sharing/sync.js')
    if (action === 'messages') {
      const [key, page] = categories.split(':')
      console.log(JSON.stringify(await readText(getSharingDir(), id, key, page === undefined ? undefined : Number(page))))
      return
    }
    if (action === 'analyze') {
      if(!['all','archive','git'].includes(id))throw Error('Use git, archive or all')
      const {analyze}=await import('./sharing/analysis.js')
      const done=[]
      for(const kind of ['archive','git'] as const)if(id==='all'||id===kind)done.push(await analyze(kind))
      console.log(JSON.stringify(done))
      return
    }
    if(action==='watch'){
      const {watch}=await import('./sharing/background.js')
      await watch()
      return
    }
    if(action==='background'||action==='maintain'){
      const jobs=await import('./sharing/background.js')
      console.log(JSON.stringify(await jobs[action as 'background'|'maintain']()))
      return
    }
    if(action==='summary'){
      const {savedSummary}=await import('./sharing/overview.js')
      const {range}=getDateRange(id==='all'?'lifetime':id)
      console.log(JSON.stringify(await savedSummary({from:toDateString(range.start),to:toDateString(range.end)},categories||'all')??null))
      return
    }
    if (action === 'export') {
      const { exportReports } = await import('./sharing/sync-view.js')
      const reports = await syncCommand('report', 'all', '') as import('./sharing/sync-types.js').Report[]
      console.log(JSON.stringify(exportReports(reports, id, categories==='all'?undefined:categories || undefined,account)))
      return
    }
    const data = await syncCommand(action, id, categories)
    if (action === 'report' && categories === 'stream') {
      const { streamReports } = await import('./sharing/stream.js')
      await streamReports(data as import('./sharing/sync-types.js').Report[], process.stdout)
      return
    }
    const payload = JSON.stringify(data)
    if (action === 'report' && categories === 'packed') {
      const { gzipSync } = await import('node:zlib')
      console.log(JSON.stringify({ gzip: gzipSync(payload, { level: 3 }).toString('base64') }))
    } else console.log(payload)
  })

program
  .command('devices [action] [target]')
  .description('Combined usage across your devices. Actions: scan | add (find nearby & pair) | add <host> --pin <pin> (manual) | rm <name>. Supports --format json for read-only output and scan.')
  .option('--pin <pin>', 'Pairing PIN shown on the device you are adding')
  .option('-p, --period <period>', 'Period: today, week, 30days, month, all, lifetime', 'month')
  .option('--port <number>', 'Default port when adding a device', parseInteger, 7777)
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (action: string | undefined, target: string | undefined, opts) => {
    assertFormat(opts.format, ['text', 'json'], 'devices')
    await loadPricing()
    if (action === 'scan') {
      const dir = getSharingDir()
      const id = await loadOrCreateIdentity(dir)
      const pairedFps = new Set((await loadRemotes(dir)).map((r) => r.fingerprint))
      const found = (await browse(2500))
        .filter((d) => d.fingerprint !== id.fingerprint)
        .map((d) => ({
          name: d.name,
          host: d.host,
          port: d.port,
          fingerprint: d.fingerprint,
          code: pairingCode(id.fingerprint, d.fingerprint),
          paired: pairedFps.has(d.fingerprint),
        }))
      if (opts.format === 'json') {
        console.log(JSON.stringify({ found }))
        return
      }
      if (found.length === 0) {
        console.log('\n  No devices found. On the other Mac run `codeburn share`, and make sure both are on the same Wi-Fi.\n')
        return
      }
      process.stdout.write('\n  Found devices:\n')
      for (const d of found) {
        process.stdout.write(`    ${d.name} (${d.host}:${d.port}) ${d.paired ? '[paired]' : `[code ${d.code}]`}\n`)
      }
      process.stdout.write('\n')
      return
    }
    if (opts.format === 'json' && action !== undefined) {
      process.stderr.write('codeburn devices: --format json is only supported for read-only devices output and scan.\n')
      process.exit(1)
    }
    if (action === 'add') {
      if (target && opts.pin) {
        const device = await addRemote(target, opts.pin, { defaultPort: opts.port })
        console.log(`\n  Paired with "${device.name}" (${device.host}:${device.port}).\n`)
        return
      }
      process.stdout.write('\n  Looking for devices on your network...\n')
      const found = await browse(3000)
      if (found.length === 0) {
        console.error('  No devices found. On the other Mac run `codeburn share`, and make sure both are on the same Wi-Fi.\n')
        process.exit(1)
      }
      let chosen = found[0]!
      if (found.length > 1) {
        found.forEach((d, i) => process.stdout.write(`    ${i + 1}) ${d.name} (${d.host})\n`))
        const n = await promptChoice('  Connect to which? [number]', found.length)
        if (n < 1) {
          console.error('  Cancelled.\n')
          process.exit(1)
        }
        chosen = found[n - 1]!
      }
      const device = await linkRemote(chosen, {
        onCode: (code) =>
          process.stdout.write(`\n  Connecting to "${chosen.name}". Confirm this code on that device:  ${code}\n  Waiting for approval...\n`),
      })
      console.log(`\n  Paired with "${device.name}".\n`)
      return
    }
    if (action === 'rm' || action === 'remove') {
      const remotes = await loadRemotes()
      const next = remotes.filter((r) => r.name !== target && `${r.host}:${r.port}` !== target)
      await saveRemotes(next)
      const { unpairSync } = await import('./sharing/sync.js')
      for (const removed of remotes.filter(r => !next.includes(r))) await unpairSync(getSharingDir(), removed.fingerprint)
      console.log(`\n  Removed ${remotes.length - next.length} device(s).\n`)
      return
    }
    const localGetUsage = async (q: { period?: string; from?: string; to?: string }) => {
      const customRange = parseDateRangeFlags(q.from, q.to)
      const periodInfo = customRange
        ? { range: customRange, label: formatDateRangeLabel(q.from, q.to) }
        : getDateRange(toPeriod(q.period ?? opts.period))
      return buildMenubarPayloadForRange(periodInfo, { provider: 'all', optimize: false })
    }
    const results = await pullDevices(localGetUsage, { period: opts.period }, hostname(), {})
    if (opts.format === 'json') {
      console.log(JSON.stringify(summarizeDeviceUsage(results)))
      return
    }
    process.stdout.write('\n' + renderDevices(results))
  })

program
  .command('identity [action]')
  .description('Show this device identity for sharing; `identity list` shows the Claude accounts codeburn has observed')
  .option('--format <format>', 'Output format: text, json', 'text')
  .addOption(new Option('--config-dir <dir>').hideHelp())
  .addOption(new Option('--plan <label>').hideHelp())
  .action(async (action: string | undefined, opts) => {
    assertFormat(opts.format, ['text', 'json'], 'identity')
    if (action === 'list') {
      await runIdentityList()
      return
    }
    if (action === 'plan') {
      if (!opts.configDir || !opts.plan) {
        process.stderr.write('codeburn identity plan: --config-dir and --plan are required\n')
        process.exit(1)
      }
      await recordClaudePlan(resolvePath(opts.configDir), opts.plan)
      return
    }
    if (action !== undefined) {
      process.stderr.write(`codeburn identity: unknown action "${action}". Use \`codeburn identity list\`.\n`)
      process.exit(1)
    }
    const id = await loadOrCreateIdentity(getSharingDir())
    const publicIdentity = { name: id.name, fingerprint: id.fingerprint }
    if (opts.format === 'json') {
      console.log(JSON.stringify(publicIdentity))
      return
    }
    console.log(`\n  Name: ${publicIdentity.name}\n  Fingerprint: ${publicIdentity.fingerprint}\n`)
  })

program
  .command('identity-label <hash> <name>')
  .description('Name a Claude identity from `codeburn identity list` (stored locally, never synced)')
  .action(async (hash: string, name: string) => {
    try {
      await setIdentityLabel(hash, name)
    } catch (err) {
      process.stderr.write(`codeburn identity-label: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
    console.log(`\n  ${hash} is now labelled "${name.trim()}".\n`)
  })

program
  .command('overview')
  .description('Plain-text usage overview, copy-pasteable (defaults to this month)')
  .option('-p, --period <period>', 'Period: today, week, 30days, month, all, lifetime', 'month')
  .option('--from <date>', 'Start date (YYYY-MM-DD). Overrides --period when set')
  .option('--to <date>', 'End date (YYYY-MM-DD). Overrides --period when set')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, copilot)', 'all')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--no-color', 'Disable ANSI colors')
  .action(async (opts) => {
    assertProvider(opts.provider, 'overview')
    await syncCursor(opts.provider, true)
    await loadPricing()
    let customRange: DateRange | null = null
    try {
      customRange = parseDateRangeFlags(opts.from, opts.to)
    } catch (err) {
      console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
    const period = customRange ? undefined : toPeriod(opts.period)
    const { range, label } = customRange
      ? { range: customRange, label: formatDateRangeLabel(opts.from, opts.to) }
      : getDateRange(period!)
    const durable = await buildDurablePeriod({ range, label }, { provider: opts.provider, project: opts.project, exclude: opts.exclude })
    await reportUnmatchedProjectPatterns(durable.knownProjects, opts.project, opts.exclude)
    const projects = durable.liveProjects
    const config = await readConfig()
    const budget = isOverviewBudgetFilterActive(opts)
      ? undefined
      : buildOverviewBudget(projects, config.budget, budgetTierForOverview(period, customRange))
    process.stdout.write(renderOverview(projects, {
      label,
      color: opts.color,
      budget,
      durable: {
        cost: durable.data.cost,
        savingsUSD: durable.data.savingsUSD,
        calls: durable.data.calls,
        sessions: durable.data.sessions,
        sessionCountBasis: durable.data.sessionCountBasis,
        inputTokens: durable.data.inputTokens,
        outputTokens: durable.data.outputTokens,
        cacheReadTokens: durable.data.cacheReadTokens,
        cacheWriteTokens: durable.data.cacheWriteTokens,
        days: durable.days,
        carriedCostUSD: durable.carriedCostUSD,
        unattributedCostUSD: durable.unattributedCostUSD,
        excludedGateway: durable.excludedGateway,
      },
    }))
  })

program
  .command('budget')
  .description('Set spend budgets and check current spend against them')
  .option('--daily <amt>', 'Set daily spend budget in the active display currency', parseNumber)
  .option('--weekly <amt>', 'Set weekly spend budget in the active display currency', parseNumber)
  .option('--monthly <amt>', 'Set monthly spend budget in the active display currency', parseNumber)
  .option('--list', 'List configured spend budgets')
  .option('--remove <period>', 'Remove one budget: daily, weekly, or monthly')
  .option('--check', 'Check current spend and exit 1 if any configured budget is over')
  .action(async (opts: BudgetCommandOpts) => {
    const config = await readConfig()
    const hasSetter = opts.daily !== undefined || opts.weekly !== undefined || opts.monthly !== undefined

    if (opts.list || (!hasSetter && !opts.remove && !opts.check)) {
      printBudgetList(config.budget)
      return
    }

    if (opts.remove) {
      if (!removeBudget(config, opts.remove)) return
      await saveConfig(config)
      console.log(`\n  Removed ${opts.remove} budget.`)
      console.log(`  Config: ${getConfigFilePath()}\n`)
      return
    }

    if (opts.check) {
      await runBudgetCheck(config.budget)
      return
    }

    if (!validateBudgetSetters(opts)) return
    assignBudgetSetters(config, opts)
    await saveConfig(config)
    console.log('\n  Budget saved.')
    printBudgetList(config.budget)
  })

program
  .command('web')
  .description('Open the local web dashboard in your browser')
  .option('-p, --period <period>', 'Initial period: today, week, 30days, month, all, lifetime', 'today')
  .option('--from <date>', 'Start date (YYYY-MM-DD)')
  .option('--to <date>', 'End date (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, copilot)', 'all')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--port <number>', 'Port to listen on (falls back to a free port if taken)', parseInteger, 4747)
  .option('--no-open', 'Do not open the browser automatically')
  .option('--allowed-host <name>', 'Also accept requests addressed to and coming from this hostname, e.g. the name a reverse proxy serves it under (repeatable)', collect, [])
  .action(async (opts) => {
    assertProvider(opts.provider, 'web')
    if (opts.project.length > 0 || opts.exclude.length > 0) {
      const { range } = periodInfoFromQuery({ period: opts.period, from: opts.from, to: opts.to }, 'today')
      const parsed = await parseAllSessions(range, opts.provider)
      await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
      await reportExcludedGatewayCost(range, opts.provider)
    }
    try {
      await runWebDashboard({
        period: opts.period,
        provider: opts.provider,
        from: opts.from,
        to: opts.to,
        project: opts.project,
        exclude: opts.exclude,
        port: opts.port,
        open: opts.open,
        allowedHosts: opts.allowedHost,
      })
    } catch (err) {
      console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
  })

program
  .command('status')
  .description('Compact status output (today + month)')
  .option('--format <format>', 'Output format: terminal, menubar-json, json', 'terminal')
  .option('--scope <scope>', 'Usage scope for menubar-json: local, combined', 'local')
  .option('--combined-details', 'Include sanitized per-device payloads in combined menubar-json output')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--period <period>', 'Primary period for menubar-json: today, week, 30days, month, all, lifetime', 'today')
  .option('--day <date>', 'Single day for menubar-json (YYYY-MM-DD, today, or yesterday). Overrides --period when set')
  .option('--from <date>', 'Start date (YYYY-MM-DD) for custom range')
  .option('--to <date>', 'End date (YYYY-MM-DD) for custom range')
  .option('--days <dates>', 'Comma-separated dates (YYYY-MM-DD) for multi-day selection')
  .option('--no-optimize', 'Skip optimize findings (menubar-json only, faster)')
  .option('--no-timeline', 'Skip the granular timeline (menubar-json only, faster)')
  .option('--no-pull-requests', 'Skip the pull request list (menubar-json only, faster)')
  .option('--overview', 'Add the splits over time and the comparison with the period before (menubar-json only)')
  .option('--breakdown', 'With --overview: also what is in every project, folder, branch, model, tool and command')
  .addOption(new Option('--claude-config-source <id>').hideHelp())
  .action(async (opts) => {
    assertFormat(opts.format, ['terminal', 'menubar-json', 'json'], 'status')
    assertScope(opts.scope, ['local', 'combined'], 'status')
    assertProvider(opts.provider, 'status')
    if (opts.combinedDetails && (opts.format !== 'menubar-json' || opts.scope !== 'combined')) {
      process.stderr.write('error: --combined-details requires --format menubar-json --scope combined\n')
      process.exit(1)
    }
    if (opts.day && (opts.from || opts.to)) {
      process.stderr.write('error: --day cannot be combined with --from or --to\n')
      process.exit(1)
    }
    if (opts.days && (opts.day || opts.from || opts.to)) {
      process.stderr.write('error: --days cannot be combined with --day, --from, or --to\n')
      process.exit(1)
    }
    if (opts.overview && (opts.format !== 'menubar-json' || opts.days)) {
      process.stderr.write('error: --overview requires --format menubar-json and cannot be combined with --days\n')
      process.exit(1)
    }
    if (opts.breakdown && (!opts.overview || opts.scope === 'combined')) {
      process.stderr.write('error: --breakdown requires --overview and cannot be combined with --scope combined\n')
      process.exit(1)
    }
    if (opts.format === 'menubar-json' && opts.scope === 'combined' && opts.days) {
      process.stderr.write('error: --scope combined cannot be combined with --days\n')
      process.exit(1)
    }
    if (opts.format === 'menubar-json' && opts.scope === 'combined' && opts.claudeConfigSource) {
      process.stderr.write('error: --scope combined cannot be combined with --claude-config-source\n')
      process.exit(1)
    }
    // A Claude config source scopes Claude usage only, so it is contradictory
    // with a non-Claude provider filter. 'all' is fine (it resolves to that
    // config's Claude data).
    assertClaudeConfigSource(opts)
    if (opts.scope === 'combined' && (opts.provider !== 'all' || opts.project.length > 0 || opts.exclude.length > 0)) {
      process.stderr.write('error: --scope combined cannot be combined with --provider, --project, or --exclude (paired devices report unfiltered usage)\n')
      process.exit(1)
    }
    await loadPricing()
    const pf = opts.provider
    const fp = (p: ProjectSummary[]) => filterProjectsByName(p, opts.project, opts.exclude)
    if (opts.format === 'menubar-json') {
      await syncCursor(pf, true)
      const daysSelection = parseDaysFlag(opts.days)
      const customRange = daysSelection ? null : parseDateRangeFlags(opts.from, opts.to)
      const daySelection = parseDayFlag(opts.day)
      const periodInfo = daysSelection
        ? { range: daysSelection.range, label: daysSelection.label }
        : customRange
        ? { range: customRange, label: formatDateRangeLabel(opts.from, opts.to) }
        : daySelection ?? getDateRange(opts.period)
      // Fast path: the menubar app spawns this exact command fresh on every
      // poll tick, so nothing in-process (parser.ts's TTL/burst caches,
      // session-cache.ts's cacheMemo) ever survives between polls. A cheap
      // stat-only pass (no session-cache.json parse, no transcript content
      // read) over the discoverable corpus tells us whether anything changed
      // since the last identical query; when it hasn't, skip the full parse +
      // aggregation pipeline entirely and serve the persisted snapshot instead.
      // Single source of truth for the fields that define the query scope,
      // shared between the cache key below and the payload builder options
      // — a field added to only one of the two would otherwise silently
      // desync the cache from what it's supposed to be keying on.
      const queryScope = {
        provider: pf,
        project: opts.project,
        exclude: opts.exclude,
        optimize: opts.optimize !== false,
        timeline: opts.timeline !== false,
        claudeConfigSourceId: opts.claudeConfigSource ?? null,
        // Only when skipped, so the default query key (and every stored
        // snapshot written under it) stays exactly as before the flag existed.
        ...(opts.pullRequests === false ? { pullRequests: false } : {}),
        ...(opts.overview ? { overview: !daysSelection && !customRange && !daySelection && opts.period === 'month' ? 'month' as const : true } : {}),
        ...(opts.breakdown ? { breakdown: true } : {}),
      }
      // The selector renders source labels/options derived from ordered Claude
      // roots, including idle sources. Config order can change those labels
      // without moving any transcript file, so it belongs to the query key
      // (not the debounced corpus mismatch path).
      const claudeSourceTopology = {
        configDirs: await getClaudeConfigDirs(),
        desktopSessionDirs: getDesktopSessionsDirs(),
      }
      const queryKey = JSON.stringify({
        start: periodInfo.range.start.toISOString(),
        end: periodInfo.range.end.toISOString(),
        label: periodInfo.label,
        ...queryScope,
        days: daysSelection ? [...daysSelection.days].sort() : undefined,
        claudeSourceTopology,
        // Changes what a --project path selects.
        exactProject: program.opts<{ exactProject?: boolean }>().exactProject === true,
        // Mirrors parser.ts's cacheKey: pricing-affecting config must
        // invalidate this snapshot the same way it invalidates the
        // parse-level memo, or an edited alias/override/savings config keeps
        // serving costs priced under the old config until something
        // unrelated moves the corpus fingerprint.
        proxyPathsConfigHash: getProxyPathsConfigHash(),
        projectLinksConfigHash: getProjectLinksConfigHash(),
        modelAliasesConfigHash: getModelAliasesConfigHash(),
        priceOverridesConfigHash: getPriceOverridesConfigHash(),
        localModelSavingsConfigHash: getLocalModelSavingsConfigHash(),
        flatRateModelsConfigHash: getFlatRateModelsConfigHash(),
        // Same reasoning, different config: the rendered payload's costs are
        // in the ACTIVE display currency (see `getCurrency`/`loadCurrency`,
        // refreshed fresh from config.json by the `preAction` hook ahead of
        // this handler), which the corpus fingerprint and the config hashes
        // above never touch. Without this, switching currencies keeps
        // serving the old currency's numbers until a session file happens to
        // change too.
        currency: getCurrency(),
        // Upstream/bundled pricing DATA and CODE version, as opposed to the
        // hashes above (user-editable pricing CONFIG): the live LiteLLM
        // cache's freshness, the bundled snapshot's own content, and the
        // parser/pricing logic's semantic version. None of these move the
        // corpus fingerprint or any config hash, so without this a repricing
        // fetch or a pricing-logic fix can keep serving old rendered costs
        // indefinitely against an unchanged session corpus.
        pricingGenerationKey: getPricingGenerationKey(),
        // Not a pricing input, but it moves the headline: with it off the
        // gateway's daily aggregates are held out of every total. A warm
        // snapshot taken under the other setting would keep serving the wrong
        // headline until something unrelated moved the corpus.
        includeGatewayInTotals: gatewayIncludedInTotals(),
        // The payload's history window, streak and today/past split all turn
        // over at local midnight, and none of them can be rebuilt without the
        // parse. Named periods already move their range here; custom ones don't.
        localDay: toDateString(new Date()),
      })
      // Optimize findings (the default; see --no-optimize) depend on mutable
      // project/config/prompt/hook state: ~/.claude and project-level
      // settings.json, CLAUDE.md, defined skills/agents/commands, MCP config.
      // computeCorpusFingerprint and queryKey never observe those inputs, and
      // they have no single enumerable fingerprint. Persisting THAT class of
      // output would leave an agent edit with no session change serving stale
      // findings indefinitely. Caching only the base payload and re-deriving
      // the findings on each hit (#1135 part 2) was tried on this branch and
      // reverted in post-build review: scanAndDetect needs the parsed corpus,
      // so the re-derivation pays the full parse the snapshot exists to avoid
      // on exactly the cold processes the snapshot is for, and the resident
      // serve child gains nothing either because its in-memory output memo
      // already dedupes a repeated argv. Simplest correct stance: the
      // optimize path never reads or writes the disk snapshot at all, it
      // always recomputes fresh. One-shot and serve-child behavior are
      // identical for both optimize values.
      // Inside the resident `serve` child (SERVE_HYDRATION_ENV is set for the
      // life of that process) the snapshot is pure downside: the process
      // already holds the incremental parse state and an output memo, so the
      // snapshot buys no work back. One-shot invocations (a terminal run, the
      // menubar's spawn fallback) keep the snapshot.
      const useSnapshot = !queryScope.optimize && process.env[SERVE_HYDRATION_ENV] !== '1'
      const corpus = useSnapshot ? await computeCorpusFingerprint(pf) : null
      const snapshot = corpus ? await loadStatusSnapshot(corpus.hash, queryKey, STATUS_SNAPSHOT_SEMANTIC_KEY) : null
      const payload = snapshot
        ? advancePayloadClock(snapshot as Awaited<ReturnType<typeof buildMenubarPayloadForRange>>, daysSelection?.range ?? periodInfo.range)
        : await buildMenubarPayloadForRange(periodInfo, { ...queryScope, daysSelection })
      // A read-only parse that had to serve stale/skip real files
      // (isSessionHydrationComplete() === false) is a knowingly-degraded
      // result. Persisting it under the CURRENT (already-advanced) corpus
      // fingerprint would make that degraded answer look authoritative to
      // every future poll that matches this fingerprint — never checkpoint a
      // partial hydration as if it were a real, complete parse. Gate on the
      // payload's own markers, captured at the one safe read point inside
      // buildMenubarPayloadForRange: the hydration global is reassigned by
      // every later parse (this function's own history re-parse included),
      // so re-reading it here can bless a payload whose stale flag says
      // degraded and pin its under-reported totals until the corpus changes.
      if (useSnapshot && corpus && !snapshot && payload.stale !== true && payload.hydration === undefined && isSessionHydrationComplete()) {
        await saveStatusSnapshot(corpus.hash, corpus.newestMtimeMs, corpus.observedAtMs, queryKey, STATUS_SNAPSHOT_SEMANTIC_KEY, payload)
      }
      if (opts.scope === 'combined') {
        // Combined multi-device usage is best-effort enrichment on the menubar's
        // hot path. Never let pulling peers (or a corrupt remotes store) take
        // down the base local payload: on any failure, emit local data with
        // `combined` omitted so the menubar always gets a valid response.
        try {
          const query: UsageQuery = customRange
            ? { from: opts.from, to: opts.to }
            : daySelection
            ? { from: daySelection.day, to: daySelection.day }
            : { period: opts.period }
          const localGetUsage = async (): Promise<typeof payload> => payload
          const results = await pullDevices(localGetUsage, query, hostname(), {})
          payload.combined = summarizeDeviceUsage(results, {
            start: toDateString(periodInfo.range.start),
            end: toDateString(periodInfo.range.end),
          })
          if(results.length>1){
            const saved=await import('./sharing/overview.js').then(m=>m.savedSummary({from:toDateString(periodInfo.range.start),to:toDateString(periodInfo.range.end)},'all',undefined,results)).catch(()=>undefined)
            if(saved)payload.combined.synced=saved
          }
          if (payload.combined.combined.reachableCount > 1) payload.combined.daily = combinedDaily(results)
          if (payload.overview && results.length > 1) {
            const chart = payload.combined.chart = jointChart(results, payload.overview)
            // The days here reach back a year, but this computer may know more of its own.
            if (payload.hydration?.complete !== false) payload.combined.recap = payload.recap?.year ? payload.recap : recapOffer(chart.daily) ?? payload.recap
          }
          if (opts.combinedDetails) {
            payload.combinedDevices = results.map((device) => {
              // The local result references `payload` itself. Strip the
              // enrichment fields before nesting it, otherwise JSON.stringify
              // would follow combinedDevices back into the root payload.
              const detail = device.payload as unknown as typeof payload | undefined
              const detailPayload = detail === undefined ? undefined : (() => {
                const { combined: _combined, combinedDevices: _combinedDevices, overview: _overview, ...rest } = detail
                return rest as typeof payload
              })()
              return {
                id: device.id,
                name: device.name,
                local: device.local,
                ...(device.error !== undefined ? { error: device.error } : {}),
                ...(detailPayload !== undefined ? { payload: detailPayload } : {}),
              }
            })
          }
        } catch {
          // best-effort only: the local payload is still emitted below
        }
      }
      // Attached last: the snapshot and the per-device payloads above must not
      // carry this machine's sync status.
      const { cursorSyncStatus } = await import('./cursor-sync.js')
      const cursorSync = await cursorSyncStatus().catch(() => null)
      const { providerIssues } = await import('./provider-issues.js')
      const issues = providerIssues()
      console.log(JSON.stringify({
        ...payload,
        ...(cursorSync ? { cursorSync } : {}),
        ...(issues.length > 0 ? { providerIssues: issues } : {}),
      }))
      return
    }

    if (opts.format === 'json') {
      // Durable totals so the compact status matches the menubar / report.
      const [todayDurable, monthDurable] = await withLoadWindow(getDateRange('month').range, async () => [
        await buildDurablePeriod(getDateRange('today'), { provider: pf, project: opts.project, exclude: opts.exclude }),
        await buildDurablePeriod(getDateRange('month'), { provider: pf, project: opts.project, exclude: opts.exclude }),
      ] as const)
      const todayData = todayDurable.data
      const todayProjects = todayDurable.liveProjects
      await reportUnmatchedProjectPatterns([...todayDurable.knownProjects, ...monthDurable.knownProjects], opts.project, opts.exclude)
      const monthData = monthDurable.data
      const monthProjects = monthDurable.liveProjects
      const { code, rate } = getCurrency()
      const shown = (usd: number) => Math.round(usd * rate * 100) / 100
      const tools: Record<string, { cost: number; calls: number; estimated?: number; excludedFromTotal?: true }> = {}
      for (const [name, { cost, calls, estimated, ...apart }] of Object.entries(costByTool(monthDurable, pf))) tools[name] = { cost: shown(cost), calls, ...(estimated ? { estimated: shown(estimated) } : {}), ...apart }
      const payload: {
        currency: string
        today: { cost: number; savings: number; calls: number }
        month: { cost: number; savings: number; calls: number; tools: typeof tools }
        localModelSavings?: { today: number; month: number; callsToday: number; callsMonth: number }
        plan?: JsonPlanSummary
        plans?: JsonPlanSummaryMap
      } = {
        currency: code,
        today: { cost: Math.round(todayData.cost * rate * 100) / 100, savings: Math.round(todayData.savingsUSD * rate * 100) / 100, calls: todayData.calls },
        month: { cost: Math.round(monthData.cost * rate * 100) / 100, savings: Math.round(monthData.savingsUSD * rate * 100) / 100, calls: monthData.calls, tools },
      }
      // Savings DOLLARS keep every call, but these are request COUNTS: a
      // supplementary accounting call (copilot rollup / paired store row) can
      // carry configured model-savings too and must not count as a request.
      const savingsCallsToday = todayProjects.reduce((s, p) => s + p.sessions.reduce((s2, sess) => s2 + sess.turns.reduce((s3, turn) => s3 + turn.assistantCalls.reduce((s4, c) => s4 + (c.savingsUSD && c.savingsUSD > 0 ? behavioralCallWeight(c) : 0), 0), 0), 0), 0)
      const savingsCallsMonth = monthProjects.reduce((s, p) => s + p.sessions.reduce((s2, sess) => s2 + sess.turns.reduce((s3, turn) => s3 + turn.assistantCalls.reduce((s4, c) => s4 + (c.savingsUSD && c.savingsUSD > 0 ? behavioralCallWeight(c) : 0), 0), 0), 0), 0)
      if (todayData.savingsUSD > 0 || monthData.savingsUSD > 0) {
        payload.localModelSavings = {
          today: payload.today.savings,
          month: payload.month.savings,
          callsToday: savingsCallsToday,
          callsMonth: savingsCallsMonth,
        }
      }
      console.log(JSON.stringify(await attachPlanSummaries(payload)))
      return
    }

    const [todayDurable, monthDurable] = await withLoadWindow(getDateRange('month').range, async () => [
      await buildDurablePeriod(getDateRange('today'), { provider: pf, project: opts.project, exclude: opts.exclude }),
      await buildDurablePeriod(getDateRange('month'), { provider: pf, project: opts.project, exclude: opts.exclude }),
    ] as const)
    await reportUnmatchedProjectPatterns([...todayDurable.knownProjects, ...monthDurable.knownProjects], opts.project, opts.exclude)
    console.log(renderStatusBar([], {
      today: { cost: todayDurable.data.cost, calls: todayDurable.data.calls },
      month: { cost: monthDurable.data.cost, calls: monthDurable.data.calls },
    }))
  })

program
  .command('today')
  .description('Today\'s usage dashboard')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--format <format>', 'Output format: tui, json', 'tui')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--refresh <seconds>', 'Auto-refresh interval in seconds (minimum 60; 0 to disable)', parseInteger, 60)
  .option('--classic', 'Open the previous dashboard')
  .action(async (opts) => {
    assertFormat(opts.format, ['tui', 'json'], 'today')
    assertProvider(opts.provider, 'today')
    await syncCursor(opts.provider, opts.format === 'json')
    if (opts.format === 'json') {
      await runJsonReport('today', opts.provider, opts.project, opts.exclude)
      return
    }
    if (await openNewTerminal(program, { ...opts, period: 'today' })) return
    await renderDashboard('today', opts.provider, opts.refresh, opts.project, opts.exclude)
  })

program
  .command('month')
  .description('This month\'s usage dashboard')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--format <format>', 'Output format: tui, json', 'tui')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--refresh <seconds>', 'Auto-refresh interval in seconds (minimum 60; 0 to disable)', parseInteger, 60)
  .option('--classic', 'Open the previous dashboard')
  .action(async (opts) => {
    assertFormat(opts.format, ['tui', 'json'], 'month')
    assertProvider(opts.provider, 'month')
    await syncCursor(opts.provider, opts.format === 'json')
    if (opts.format === 'json') {
      await runJsonReport('month', opts.provider, opts.project, opts.exclude)
      return
    }
    if (await openNewTerminal(program, { ...opts, period: 'month' })) return
    await renderDashboard('month', opts.provider, opts.refresh, opts.project, opts.exclude)
  })

program
  .command('export')
  .description('Export usage data to CSV or JSON')
  .option('-f, --format <format>', 'Export format: csv, json', 'csv')
  .option('-o, --output <path>', 'Output file path')
  .option('--from <date>', 'Start date (YYYY-MM-DD). Exports a single custom period when set')
  .option('--to <date>', 'End date (YYYY-MM-DD). Exports a single custom period when set')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--route <route>', `Filter by billing route (${ROUTE_FILTER_VALUES.join('|')}; direct includes unknown)`)
  .option('--billing <mode>', `Filter by billing mode (${BILLING_FILTER_VALUES.join('|')})`)
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertFormat(opts.format, ['csv', 'json'], 'export')
    assertProvider(opts.provider, 'export')
    assertRoute(opts.route, 'export')
    assertBilling(opts.billing, 'export')
    await loadPricing()
    const pf = opts.provider
    // Both callers below pass a whole-period parse, so the first one is the
    // widest list this command sees. The closure cannot await, so it only
    // records; the report happens once the covered range is known.
    let widestParse: ProjectSummary[] | null = null
    const fp = (p: ProjectSummary[]) => {
      widestParse ??= p
      return filterProjectsByBillingRoute(
        filterProjectsByName(p, opts.project, opts.exclude),
        { route: opts.route, billing: opts.billing },
      )
    }
    let customRange: DateRange | null = null
    try {
      customRange = parseDateRangeFlags(opts.from, opts.to)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`\n  Error: ${message}\n`)
      process.exit(1)
    }

    let periods: PeriodExport[]
    if (customRange) {
      periods = [{ label: formatDateRangeLabel(opts.from, opts.to), projects: fp(await parseAllSessions(customRange, pf)) }]
      await reportUnmatchedProjectPatterns(widestParse ?? [], opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(customRange!))
      await reportExcludedGatewayCost(customRange!, opts.provider)
      clearSessionCache()
    } else {
      const thirtyDayProjects = fp(await parseAllSessions(getDateRange('30days').range, pf))
      await reportUnmatchedProjectPatterns(widestParse ?? [], opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(getDateRange('30days').range))
      await reportExcludedGatewayCost(getDateRange('30days').range, opts.provider)
      clearSessionCache()
      periods = [
        { label: 'Today', projects: filterProjectsByDateRange(thirtyDayProjects, getDateRange('today').range) },
        { label: '7 Days', projects: filterProjectsByDateRange(thirtyDayProjects, getDateRange('week').range) },
        { label: '30 Days', projects: thirtyDayProjects },
      ]
    }

    if (periods.every(p => p.projects.length === 0) && opts.format !== 'json') {
      // Human-readable prose for CSV / interactive use. JSON falls through and
      // writes a valid, schema-matching file with empty arrays so programmatic
      // consumers always get parseable output, never prose.
      console.log('\n  No usage data found.\n')
      return
    }

    const defaultName = `codeburn-${toDateString(new Date())}`
    const outputPath = opts.output ?? `${defaultName}.${opts.format}`

    let savedPath: string
    try {
      if (opts.format === 'json') {
        savedPath = await exportJson(periods, outputPath)
      } else {
        savedPath = await exportCsv(periods, outputPath)
      }
    } catch (err) {
      // Protection guards in export.ts (symlink refusal, non-codeburn folder refusal, etc.)
      // throw with a user-readable message. Print just the message, not the stack, so the CLI
      // doesn't spray its internals at the user.
      const message = err instanceof Error ? err.message : String(err)
      console.error(`\n  Export failed: ${message}\n`)
      process.exit(1)
    }

    const exportedLabel = customRange ? formatDateRangeLabel(opts.from, opts.to) : 'Today + 7 Days + 30 Days'
    console.log(`\n  Exported (${exportedLabel}) to: ${savedPath}\n`)
  })

program
  .command('menubar')
  .description('Install and launch the menubar app on macOS and Windows (one command, no clone)')
  .option('--force', 'Reinstall even if a copy is already installed')
  .option('--staged-msi <path>', 'Windows: install the CodeBurn.Menubar .msi staged inside an installed CodeBurn desktop app, by absolute path')
  .option('--uninstall', 'Windows: remove the installed CodeBurn Menubar (msiexec /x)')
  .action(async (opts: { force?: boolean; stagedMsi?: string; uninstall?: boolean }) => {
    try {
      if (opts.uninstall) {
        await uninstallMenubarApp({ cliVersion: version })
        return
      }
      const result = await installMenubarApp({ force: opts.force, cliVersion: version, stagedMsi: opts.stagedMsi })
      // A cancelled Windows installer leaves nothing to point at.
      if (result.installedPath) console.log(`\n  Ready. ${result.installedPath}\n`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`\n  Menubar ${opts.uninstall ? 'uninstall' : 'install'} failed: ${message}\n`)
      process.exit(1)
    }
  })

program
  .command('update')
  .description('Update the global CLI, the menubar app and the desktop app')
  .option('--check', 'Report what is out of date; change nothing')
  .option('--cli', 'The global codeburn command (npm or Homebrew)')
  .option('--menubar', 'The macOS menubar app, to this CLI\'s version')
  .option('--desktop', 'The desktop app, by handing off to its own updater')
  .option('--all', 'Every component (the default)')
  .option('--local', 'With --check: no network, compare against this CLI\'s version')
  .option('--json', 'One JSON object per line on stdout')
  .action(async (opts: Partial<Record<Component | 'all' | 'check' | 'local' | 'json', boolean>>) => {
    const picked = COMPONENTS.filter(c => opts[c])
    process.exitCode = await runUpdate({
      components: opts.all || picked.length === 0 ? COMPONENTS : picked,
      check: opts.check,
      local: opts.local,
      json: opts.json,
    }, defaultUpdateDeps(version))
  })

program
  .command('currency [code]')
  .description('Set display currency (e.g. codeburn currency GBP)')
  .option('--symbol <symbol>', 'Override the currency symbol')
  .option('--reset', 'Reset to USD (removes currency config)')
  .action(async (code?: string, opts?: { symbol?: string; reset?: boolean }) => {
    if (opts?.reset) {
      const config = await readConfig()
      delete config.currency
      await saveConfig(config)
      console.log('\n  Currency reset to USD.\n')
      return
    }

    if (!code) {
      const { code: activeCode, rate, symbol } = getCurrency()
      if (activeCode === 'USD' && rate === 1) {
        console.log('\n  Currency: USD (default)')
        console.log(`  Config: ${getConfigFilePath()}\n`)
      } else {
        console.log(`\n  Currency: ${activeCode}`)
        console.log(`  Symbol: ${symbol}`)
        console.log(`  Rate: 1 USD = ${rate} ${activeCode}`)
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    const upperCode = code.toUpperCase()
    if (!isValidCurrencyCode(upperCode)) {
      console.error(`\n  "${code}" is not a valid ISO 4217 currency code.\n`)
      process.exitCode = 1
      return
    }

    const config = await readConfig()
    config.currency = {
      code: upperCode,
      ...(opts?.symbol ? { symbol: opts.symbol } : {}),
    }
    await saveConfig(config)

    await loadCurrency()
    const { code: activeCode, rate, symbol } = getCurrency()

    if (activeCode !== upperCode) {
      console.log(`\n  Currency set to ${upperCode}, but no exchange rate is available yet (offline?).`)
      console.log(`  Showing USD until a rate can be fetched.`)
      console.log(`  Config saved to ${getConfigFilePath()}\n`)
      return
    }

    console.log(`\n  Currency set to ${upperCode}.`)
    console.log(`  Symbol: ${symbol}`)
    console.log(`  Rate: 1 USD = ${rate} ${upperCode}`)
    console.log(`  Config saved to ${getConfigFilePath()}\n`)
  })

program
  .command('import <tool> [file]')
  .description('Replace local estimates with usage a tool exported itself. Supported: cursor (Export CSV at cursor.com/dashboard/usage, or --sync)')
  .option('--from <date>', 'Start of the exported range (date, ISO time or epoch ms). Default: the first event\'s local day')
  .option('--to <date>', 'End of the exported range (date, ISO time or epoch ms). Default: the last event\'s local day')
  .option('--remove', 'Delete the imported usage and go back to local estimates')
  .option('--sync', 'Download the usage export from cursor.com now, with the Cursor app\'s login')
  .action(async (tool: string, file: string | undefined, opts: { from?: string; to?: string; remove?: boolean; sync?: boolean }) => {
    if (tool !== 'cursor') {
      console.error(`\n  Unknown import "${tool}". Supported: cursor\n`)
      process.exitCode = 1
      return
    }
    const { cursorImportPath, importCursorCsv, parseBoundary, removeCursorImport, replacedProviders } = await import('./cursor-import.js')
    const { invalidateProviderDays } = await import('./daily-cache.js')
    const invalidate = async (ranges: Array<{ start: string; end: string }>) => {
      for (const r of ranges) {
        await invalidateProviderDays(replacedProviders(), toDateString(new Date(r.start)), toDateString(new Date(r.end)))
      }
    }
    try {
      if (opts.remove) {
        const ranges = await removeCursorImport()
        if (!ranges) {
          console.log('\n  No Cursor import to remove.\n')
          return
        }
        await invalidate(ranges)
        console.log('\n  Removed the Cursor import. Local Grok Build estimates are back for the days it covered.')
        const { cursorSyncEnabled } = await import('./cursor-sync.js')
        if (await cursorSyncEnabled()) console.log('  Automatic Cursor sync downloads it again within the hour; set "cursorSync": false in config.json or CODEBURN_CURSOR_SYNC=0 to stop it.')
        console.log()
        return
      }
      let summary
      if (opts.sync) {
        if (file || opts.from || opts.to) throw new Error('--sync takes no file, --from or --to')
        const { maybeSyncCursor } = await import('./cursor-sync.js')
        summary = await maybeSyncCursor({ force: true })
        if (!summary) {
          console.log('\n  Cursor sync: cursor.com holds no usage events for the sync window.\n')
          return
        }
      } else {
        if (!file) throw new Error('give the path of the CSV exported at cursor.com/dashboard/usage, or pass --sync')
        summary = await importCursorCsv(file, {
          ...(opts.from ? { from: parseBoundary(opts.from, 'from') } : {}),
          ...(opts.to ? { to: parseBoundary(opts.to, 'to') } : {}),
        })
        if (summary.changed) await invalidate([summary.coverage])
      }
      const pct = summary.tokens > 0 ? ` (${(summary.grokBotTokens / summary.tokens * 100).toFixed(1)}%)` : ''
      console.log(`\n  Imported Cursor usage from ${opts.sync ? 'cursor.com' : file}`)
      console.log(`  Events:   ${summary.added.toLocaleString()} added, ${summary.skipped.toLocaleString()} already imported (${summary.total.toLocaleString()} stored)`)
      console.log(`  Covers:   ${summary.coverage.start} to ${summary.coverage.end} UTC`)
      if (summary.coverage.inferred) console.log('            (range taken from the events; pass --from/--to from the export to set it)')
      console.log(`  Events:   ${summary.firstEvent} to ${summary.lastEvent}`)
      console.log(`  Tokens:   ${summary.tokens.toLocaleString()}, Grok Bot ${summary.grokBotTokens.toLocaleString()} in ${summary.grokBotEvents.toLocaleString()} events${pct}`)
      console.log(`  Local Grok Build${summary.grokBotEvents > 0 ? ' and Grok Bot' : ''} estimates in that window are replaced by these events.`)
      console.log(`  Stored in ${cursorImportPath()}. Nothing was uploaded.\n`)
    } catch (err) {
      console.error(`\n  codeburn import cursor: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    }
  })

program
  .command('model-alias [from] [to]')
  .description('Map a provider model name to a canonical one for pricing (e.g. codeburn model-alias my-model claude-opus-4-6)')
  .option('--remove <from>', 'Remove an alias')
  .option('--list', 'List configured aliases')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (from?: string, to?: string, opts?: { remove?: string; list?: boolean; format?: string }) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'model-alias')
    const config = await readConfig()
    const aliases = config.modelAliases ?? {}

    if (opts?.list || (!from && !opts?.remove)) {
      if (format === 'json') {
        console.log(JSON.stringify(toAliasRows(aliases), null, 2))
        return
      }
      const entries = Object.entries(aliases)
      if (entries.length === 0) {
        console.log('\n  No model aliases configured.')
        console.log(`  Config: ${getConfigFilePath()}\n`)
      } else {
        console.log('\n  Model aliases:')
        for (const [src, dst] of entries) {
          console.log(`    ${src} -> ${dst}`)
        }
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    if (opts?.remove) {
      if (!(opts.remove in aliases)) {
        console.error(`\n  Alias not found: ${opts.remove}\n`)
        process.exitCode = 1
        return
      }
      delete aliases[opts.remove]
      config.modelAliases = Object.keys(aliases).length > 0 ? aliases : undefined
      await saveConfig(config)
      console.log(`\n  Removed alias: ${opts.remove}\n`)
      return
    }

    if (!from || !to) {
      console.error('\n  Usage: codeburn model-alias <from> <to>\n')
      process.exitCode = 1
      return
    }

    aliases[from] = to
    config.modelAliases = aliases
    await saveConfig(config)
    console.log(`\n  Alias saved: ${from} -> ${to}`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('price-override [model]')
  .description('Override or add local model pricing. Rates are USD per 1,000,000 tokens (e.g. --input 0.27).')
  .option('--input <usd-per-1M>', 'Input token price in USD per 1,000,000 tokens', parseNumber)
  .option('--output <usd-per-1M>', 'Output token price in USD per 1,000,000 tokens', parseNumber)
  .option('--cache-read <usd-per-1M>', 'Cache-read token price in USD per 1,000,000 tokens', parseNumber)
  .option('--cache-creation <usd-per-1M>', 'Cache-creation token price in USD per 1,000,000 tokens', parseNumber)
  .option('--remove <model>', 'Remove a price override')
  .option('--list', 'List configured price overrides')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (model?: string, opts?: PriceOverrideOptions) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'price-override')
    const config = await readConfig()
    const overrides = new Map<string, PriceOverrideConfig>(Object.entries(config.priceOverrides ?? {}))

    if (opts?.list || (!model && !opts?.remove)) {
      if (format === 'json') {
        console.log(JSON.stringify({ overrides: toPriceOverrideRows(overrides), configPath: getConfigFilePath() }, null, 2))
        return
      }
      const entries = [...overrides.entries()]
      if (entries.length === 0) {
        console.log('\n  No price overrides configured.')
        console.log('  Rates use USD per 1,000,000 tokens.')
        console.log(`  Config: ${getConfigFilePath()}`)
        console.log('  Add one with: codeburn price-override <model> --input <usd-per-1M> --output <usd-per-1M>\n')
      } else {
        console.log('\n  Price overrides (USD per 1,000,000 tokens):')
        for (const [name, rates] of entries) {
          console.log(`    ${name}: ${formatPriceOverrideParts(rates)}`)
        }
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    if (opts?.remove) {
      if (!overrides.has(opts.remove)) {
        console.error(`\n  Price override not found: ${opts.remove}\n`)
        process.exitCode = 1
        return
      }
      overrides.delete(opts.remove)
      config.priceOverrides = overrides.size > 0 ? Object.fromEntries(overrides) : undefined
      await saveConfig(config)
      console.log(`\n  Removed price override: ${opts.remove}\n`)
      return
    }

    const input = opts?.input
    const output = opts?.output
    const cacheRead = opts?.cacheRead
    const cacheCreation = opts?.cacheCreation
    if (!model || input === undefined || output === undefined) {
      console.error('\n  Usage: codeburn price-override <model> --input <usd-per-1M> --output <usd-per-1M> [--cache-read <usd-per-1M>] [--cache-creation <usd-per-1M>]\n')
      process.exitCode = 1
      return
    }

    const invalidRate = [
      invalidUsdPerMillionRate('--input', input),
      invalidUsdPerMillionRate('--output', output),
      invalidUsdPerMillionRate('--cache-read', cacheRead),
      invalidUsdPerMillionRate('--cache-creation', cacheCreation),
    ].find((message): message is string => message !== null)
    if (invalidRate) {
      console.error(`\n  ${invalidRate}\n`)
      process.exitCode = 1
      return
    }

    const override: PriceOverrideConfig = {
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    }
    overrides.set(model, override)
    config.priceOverrides = Object.fromEntries(overrides)
    await saveConfig(config)
    console.log(`\n  Price override saved: ${model}: ${formatPriceOverrideParts(override)}`)
    console.log('  Unit: USD per 1,000,000 tokens')
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('price-discount [action] [scope] [percent]')
  .description('Contracted discount off list price on calculated costs: price-discount set <scope> <percent>, price-discount remove <scope>, price-discount list. <scope> is a provider (claude), a model (claude-opus-4-8) or a model and token kind (claude-opus-4-8:output; kinds: input, output, cacheWrite, cacheRead). The most specific scope wins.')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (action?: string, scope?: string, percent?: string, opts?: { format?: string }) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'price-discount')
    const config = await readConfig()
    const discounts = { ...config.discounts }

    if (!action || action === 'list') {
      if (format === 'json') {
        console.log(JSON.stringify({ discounts: Object.entries(discounts).map(([s, p]) => ({ scope: s, percent: p })), configPath: getConfigFilePath() }, null, 2))
        return
      }
      if (Object.keys(discounts).length === 0) {
        console.log('\n  No price discounts configured.')
        console.log('  Add one with: codeburn price-discount set <provider|model|model:kind> <percent>\n')
        return
      }
      console.log('\n  Price discounts (percent off list price):')
      for (const [s, p] of Object.entries(discounts)) console.log(`    ${s}: ${p}%`)
      console.log(`  Config: ${getConfigFilePath()}\n`)
      return
    }

    if (action === 'remove') {
      if (!scope || !Object.hasOwn(discounts, scope)) {
        console.error(`\n  Price discount not found: ${scope ?? '(no scope given)'}\n`)
        process.exitCode = 1
        return
      }
      delete discounts[scope]
      config.discounts = Object.keys(discounts).length > 0 ? discounts : undefined
      await saveConfig(config)
      console.log(`\n  Removed price discount: ${scope}\n`)
      return
    }

    if (action !== 'set' || !scope || percent === undefined) {
      console.error('\n  Usage: codeburn price-discount set <scope> <percent> | price-discount remove <scope> | price-discount list\n')
      process.exitCode = 1
      return
    }
    const value = Number(percent.replace(/%$/, ''))
    if (percent.trim() === '' || !isValidDiscountPercent(value)) {
      console.error(`\n  Invalid percent: ${percent}. Expected a number from 0 to 100.\n`)
      process.exitCode = 1
      return
    }
    await loadPricing()
    const kind = DISCOUNT_KINDS.find(k => scope.endsWith(`:${k}`))
    const model = kind ? scope.slice(0, -kind.length - 1) : scope
    const isProvider = !kind && allProviderNames().includes(scope)
    if (!isProvider && (!getModelCosts(model) || (!kind && /:[a-zA-Z]+$/.test(scope)))) {
      console.error(`\n  Unknown scope: ${scope}. Use a provider id (e.g. claude, codex, cursor), a priced model id, or <model>:<${DISCOUNT_KINDS.join('|')}>.\n`)
      process.exitCode = 1
      return
    }
    discounts[scope] = value
    config.discounts = discounts
    await saveConfig(config)
    console.log(`\n  Price discount saved: ${scope}: ${value}% off list price`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('model-savings [local] [baseline]')
  .description('Track a local model as "savings" rather than cost. Maps a local-model name to a paid baseline so the dashboard can show what the same tokens would have cost on the baseline (e.g. codeburn model-savings "llama3.1:8b" gpt-4o). The local call itself still costs $0 — actual cost is left untouched.')
  .option('--remove <local>', 'Remove a savings mapping for the given local model')
  .option('--list', 'List configured savings mappings')
  .action(async (local?: string, baseline?: string, opts?: { remove?: string; list?: boolean }) => {
    const config = await readConfig()
    const mappings = { ...(config.localModelSavings ?? {}) }

    if (opts?.list || (!local && !opts?.remove)) {
      const entries = Object.entries(mappings)
      if (entries.length === 0) {
        console.log('\n  No local-model savings mappings configured.')
        console.log(`  Config: ${getConfigFilePath()}`)
        console.log('  Add one with: codeburn model-savings <local-model> <baseline-model>\n')
      } else {
        console.log('\n  Local-model savings mappings:')
        for (const [src, dst] of entries) {
          console.log(`    ${src} -> ${dst}`)
        }
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    if (opts?.remove) {
      if (!(opts.remove in mappings)) {
        console.error(`\n  No savings mapping found for: ${opts.remove}\n`)
        process.exitCode = 1
        return
      }
      delete mappings[opts.remove]
      config.localModelSavings = Object.keys(mappings).length > 0 ? mappings : undefined
      await saveConfig(config)
      console.log(`\n  Removed savings mapping: ${opts.remove}\n`)
      return
    }

    if (!local || !baseline) {
      console.error('\n  Usage: codeburn model-savings <local-model> <baseline-model>\n')
      process.exitCode = 1
      return
    }

    mappings[local] = baseline
    config.localModelSavings = mappings
    await saveConfig(config)

    // Warn when the same model is also in modelAliases so the user is
    // not surprised that `savings` wins for actual cost.
    if (config.modelAliases && Object.hasOwn(config.modelAliases, local)) {
      console.log(`\n  Note: ${local} is also in modelAliases (-> ${config.modelAliases[local]}).`)
      console.log('  Local-model savings take precedence: the call is treated as $0 actual cost and the baseline is used for counterfactual savings.')
    }

    console.log(`\n  Savings mapping saved: ${local} -> ${baseline}`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('model-flat-rate [model]')
  .description('Mark a model as subscription / flat-rate billed. $0 is the correct cost and the unpriced warning is silenced. Do not use model-alias for these — that maps them onto another model\'s per-token rate and invents spend (e.g. codeburn model-flat-rate auto-genius).')
  .option('--remove <model>', 'Remove a flat-rate mark, including a built-in SKU')
  .option('--list', 'List configured flat-rate models and built-in opt-outs')
  .action(async (model?: string, opts?: { remove?: string; list?: boolean }) => {
    const config = await readConfig()
    const marked = [...(config.flatRateModels ?? [])]
    const removed = [...(config.flatRateModelsRemoved ?? [])]

    if (opts?.list || (!model && !opts?.remove)) {
      if (marked.length === 0 && removed.length === 0) {
        console.log('\n  No flat-rate models configured.')
        console.log(`  Config: ${getConfigFilePath()}`)
        console.log('  Add one with: codeburn model-flat-rate <model>\n')
      } else {
        if (marked.length > 0) {
          console.log('\n  Flat-rate / subscription models:')
          for (const name of marked) {
            console.log(`    ${name}`)
          }
        }
        if (removed.length > 0) {
          console.log('\n  Built-in flat-rate opt-outs (unpriced warning fires again):')
          for (const name of removed) {
            console.log(`    ${name}`)
          }
        }
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    if (opts?.remove) {
      const target = opts.remove
      const idx = marked.indexOf(target)
      const builtIn = isBuiltInFlatRateModel(target)
      const alreadyOptedOut = removed.some(id => isSameFlatRateModel(id, target))
      if (idx < 0 && (!builtIn || alreadyOptedOut)) {
        console.error(`\n  No flat-rate mark found for: ${target}\n`)
        process.exitCode = 1
        return
      }
      if (idx >= 0) {
        marked.splice(idx, 1)
        config.flatRateModels = marked.length > 0 ? marked : undefined
      }
      if (builtIn && !alreadyOptedOut) {
        removed.push(target)
        config.flatRateModelsRemoved = removed
      }
      await saveConfig(config)
      console.log(`\n  Removed flat-rate mark: ${target}`)
      if (builtIn) {
        console.log('  Built-in SKU opted out; the unpriced warning will fire again until you re-add it.')
      }
      console.log()
      return
    }

    if (!model) {
      console.error('\n  Usage: codeburn model-flat-rate <model>\n')
      process.exitCode = 1
      return
    }

    if (!marked.includes(model)) marked.push(model)
    config.flatRateModels = marked
    const remainingOptOuts = removed.filter(id => !isSameFlatRateModel(id, model))
    config.flatRateModelsRemoved = remainingOptOuts.length > 0 ? remainingOptOuts : undefined
    await saveConfig(config)

    if (config.modelAliases && Object.hasOwn(config.modelAliases, model)) {
      console.log(`\n  Note: ${model} is also in modelAliases (-> ${config.modelAliases[model]}).`)
      console.log('  The alias still invents per-token spend. Remove it if $0 is the correct cost.')
    }

    console.log(`\n  Flat-rate mark saved: ${model}`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('proxy-path [path]')
  .description('Mark a project directory as routed through a subscription-backed LLM proxy (e.g. Claude Code over GitHub Copilot). Sessions whose canonical path is under it keep their full API-rate cost as the "would-be" figure, but that amount is reported as subscription-covered so the report can show net out-of-pocket (e.g. codeburn proxy-path ~/work/copilot-repo). Actual API-key sessions elsewhere are untouched.')
  .option('--remove <path>', 'Remove a configured proxy path')
  .option('--list', 'List configured proxy paths')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (path?: string, opts?: { remove?: string; list?: boolean; format?: string }) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'proxy-path')
    const config = await readConfig()
    // Sanitize the on-disk shape the same way setProxyPaths does: a hand-edited
    // config.json could have proxyPaths as a non-array or hold non-string
    // entries, which would otherwise throw when spread or normalized below.
    const paths = (Array.isArray(config.proxyPaths) ? config.proxyPaths : [])
      .filter((p): p is string => typeof p === 'string')
    const samePath = (a: string, b: string) => normalizeProxyPath(a) === normalizeProxyPath(b)

    if (opts?.list || (!path && !opts?.remove)) {
      if (format === 'json') {
        console.log(JSON.stringify(paths, null, 2))
        return
      }
      if (paths.length === 0) {
        console.log('\n  No proxy paths configured.')
        console.log(`  Config: ${getConfigFilePath()}`)
        console.log('  Add one with: codeburn proxy-path <project-dir>\n')
      } else {
        console.log('\n  Proxy paths (sessions under these are subscription-covered):')
        for (const p of paths) console.log(`    ${p}`)
        console.log(`  Config: ${getConfigFilePath()}\n`)
      }
      return
    }

    if (opts?.remove) {
      const idx = paths.findIndex(p => samePath(p, opts.remove!))
      if (idx === -1) {
        console.error(`\n  No proxy path found matching: ${opts.remove}\n`)
        process.exitCode = 1
        return
      }
      paths.splice(idx, 1)
      config.proxyPaths = paths.length > 0 ? paths : undefined
      await saveConfig(config)
      console.log(`\n  Removed proxy path: ${opts.remove}\n`)
      return
    }

    if (!path) {
      console.error('\n  Usage: codeburn proxy-path <project-dir>\n')
      process.exitCode = 1
      return
    }

    const trimmed = path.trim()
    if (!isAbsolute(trimmed) || normalizeProxyPath(trimmed) === '') {
      console.error(`\n  Proxy path must be an absolute project directory (got: ${path}).`)
      console.error('  codeburn matches sessions by their recorded absolute cwd; the')
      console.error('  filesystem root is too broad and is not accepted.\n')
      process.exitCode = 1
      return
    }
    if (paths.some(p => samePath(p, trimmed))) {
      console.log(`\n  Proxy path already configured: ${trimmed}\n`)
      return
    }
    paths.push(trimmed)
    config.proxyPaths = paths
    await saveConfig(config)
    console.log(`\n  Proxy path saved: ${trimmed}`)
    console.log('  Sessions under it keep their full API-rate cost as the would-be figure; that amount is reported as subscription-covered (net out-of-pocket excludes it).')
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('project [action] [folder] [project]')
  .description('Put a folder (and everything under it) in a repository project: project link <folder> <project>, project unlink <folder>, project links. <project> is the name shown in the project list (e.g. codeburn project link ~/crewroom crewroom).')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (action?: string, folder?: string, project?: string, opts?: { format?: string }) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'project')
    const config = await readConfig()
    const links = config.projectLinks && typeof config.projectLinks === 'object' ? { ...config.projectLinks } : {}
    const sameFolder = (a: string, b: string) => normalizeProxyPath(projectLinkFolder(a)) === normalizeProxyPath(projectLinkFolder(b))

    if (!action || action === 'links') {
      if (format === 'json') {
        console.log(JSON.stringify(Object.entries(links).map(([f, origin]) => ({ folder: f, project: originRepoName(origin), origin })), null, 2))
        return
      }
      if (Object.keys(links).length === 0) {
        console.log('\n  No project links.')
        console.log('  Add one with: codeburn project link <folder> <project>\n')
        return
      }
      console.log('\n  Project links:')
      for (const [f, origin] of Object.entries(links)) console.log(`    ${f} -> ${originRepoName(origin)} (${origin})`)
      console.log(`  Config: ${getConfigFilePath()}\n`)
      return
    }

    if (action === 'unlink') {
      const key = folder && Object.keys(links).find(f => sameFolder(f, folder))
      if (!key) {
        console.error(`\n  No project link for: ${folder ?? '(no folder given)'}\n`)
        process.exitCode = 1
        return
      }
      delete links[key]
      config.projectLinks = Object.keys(links).length ? links : undefined
      await saveConfig(config)
      console.log(`\n  Removed project link: ${key}\n`)
      return
    }

    if (action !== 'link' || !folder || !project) {
      console.error('\n  Usage: codeburn project link <folder> <project> | project unlink <folder> | project links\n')
      process.exitCode = 1
      return
    }
    const target = projectLinkFolder(folder)
    if (normalizeProxyPath(target) === '') {
      console.error('\n  The filesystem root is too broad to link.\n')
      process.exitCode = 1
      return
    }
    // The names the project list shows for repository rows: "repo", or
    // "org/repo" when two repositories share a name.
    const wanted = project.trim().toLowerCase()
    const origins = knownOriginKeys()
    const matches = origins.filter(o => [o, o.split('/').slice(-2).join('/'), originRepoName(o)].includes(wanted))
    if (matches.length !== 1) {
      if (matches.length > 1) {
        console.error(`\n  Several repositories are named "${project}": ${matches.map(o => o.split('/').slice(-2).join('/')).join(', ')}. Use one of those names.\n`)
      } else {
        const close = [...new Set(origins.map(originRepoName))].filter(n => n.includes(wanted) || wanted.includes(n)).sort().slice(0, 5)
        console.error(`\n  No repository project named "${project}".${close.length ? ` Did you mean: ${close.join(', ')}?` : ''}`)
        console.error('  A folder can join a project that is a git repository CodeBurn has seen.\n')
      }
      process.exitCode = 1
      return
    }
    for (const f of Object.keys(links)) if (sameFolder(f, target)) delete links[f]
    links[target] = matches[0]!
    config.projectLinks = links
    await saveConfig(config)
    console.log(`\n  Linked ${target} -> ${originRepoName(matches[0]!)} (${matches[0]})`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('gateway-totals [mode]')
  .description('Include or exclude Vercel AI Gateway spend in headline totals. Gateway reports are daily per-model aggregates with no request identity, so the same spend is usually already counted by the local tools you pointed at the gateway (Claude Code, Codex, OpenCode, Cline/Kilo, Cursor). Excluded by default; the gateway is always shown as its own row either way. Modes: include, exclude.')
  .option('--format <format>', 'Output format: text, json', 'text')
  .action(async (mode?: string, opts?: { format?: string }) => {
    const format = opts?.format ?? 'text'
    assertFormat(format, ['text', 'json'], 'gateway-totals')
    const config = await readConfig()
    if (mode !== undefined) {
      if (mode !== 'include' && mode !== 'exclude') {
        console.error(`\n  Usage: codeburn gateway-totals [include|exclude] (got: ${mode})\n`)
        process.exitCode = 1
        return
      }
      config.includeGatewayInTotals = mode === 'include' ? true : undefined
      await saveConfig(config)
    }
    const included = config.includeGatewayInTotals === true
    if (format === 'json') {
      console.log(JSON.stringify({ includeGatewayInTotals: included }, null, 2))
      return
    }
    console.log(included
      ? '\n  Vercel AI Gateway spend is INCLUDED in headline totals.\n  Its daily aggregates may duplicate spend your local tools already report.\n  Exclude it with: codeburn gateway-totals exclude'
      : '\n  Vercel AI Gateway spend is EXCLUDED from headline totals (default).\n  It is still shown as its own provider row.\n  Include it with: codeburn gateway-totals include')
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

program
  .command('plan [action] [id]')
  .description('Show or configure a subscription plan for overage tracking')
  .option('--format <format>', 'Output format: text or json', 'text')
  .option('--monthly-usd <n>', 'Monthly plan price in USD (for custom)', parseNumber)
  .option('--credits <n>', 'Monthly AI credits (copilot custom plans)', parseNumber)
  .option('--provider <name>', `Provider scope: ${PLAN_PROVIDERS.join(', ')}`)
  .option('--reset-day <n>', 'Day of month plan resets (1-28)', parseInteger, 1)
  .action(async (action?: string, id?: string, opts?: { format?: string; monthlyUsd?: number; credits?: number; provider?: string; resetDay?: number }) => {
    assertFormat(opts?.format ?? 'text', ['text', 'json'], 'plan')
    const mode = action ?? 'show'
    const providerOption = opts?.provider
    if (providerOption !== undefined && !isPlanProvider(providerOption)) {
      console.error(`\n  --provider must be one of: ${PLAN_PROVIDERS.join(', ')}; got "${providerOption}".\n`)
      process.exitCode = 1
      return
    }

    if (mode === 'show') {
      const plans = sortedPlans(await readPlans())
        .filter(plan => plan.id !== 'none')
        .filter(plan => !providerOption || providerOption === 'all' || plan.provider === providerOption)
      if (opts?.format === 'json') {
        if (plans.length === 0) {
          console.log(JSON.stringify({ id: 'none', monthlyUsd: 0, provider: 'all', resetDay: 1, setAt: null }))
          return
        }
        console.log(JSON.stringify({
          ...toPlanDisplay(plans[0]!),
          plans: Object.fromEntries(plans.map(plan => [plan.provider, toPlanDisplay(plan)])),
        }))
        return
      }
      if (plans.length === 0) {
        console.log('\n  Plan: none')
        console.log('  API-pricing view is active.')
        console.log(`  Config: ${getConfigFilePath()}\n`)
        return
      }
      console.log(`\n  Plans: ${plans.length}`)
      for (const plan of plans) {
        console.log(`  ${plan.provider}: ${planLabel(plan)} (${plan.id})`)
        console.log(`    Budget: ${plan.provider === 'copilot' && plan.monthlyCredits != null ? `${plan.monthlyCredits} AI Credits` : `$${plan.monthlyUsd}/month`}`)
        console.log(`    Reset day: ${clampResetDay(plan.resetDay)}`)
        if (plan.setAt) console.log(`    Set at: ${plan.setAt}`)
      }
      console.log(`  Config: ${getConfigFilePath()}\n`)
      return
    }

    if (mode === 'reset') {
      await clearPlan(providerOption)
      if (providerOption) {
        console.log(`\n  Plan reset for ${providerOption}.\n`)
      } else {
        console.log('\n  Plan reset. API-pricing view is active.\n')
      }
      return
    }

    if (mode !== 'set') {
      console.error('\n  Usage: codeburn plan [set <id> | reset]\n')
      process.exitCode = 1
      return
    }

    if (!id || !isPlanId(id)) {
      console.error(`\n  Plan id must be one of: ${PLAN_IDS.join(', ')}; got "${id ?? ''}".\n`)
      process.exitCode = 1
      return
    }

    const resetDay = opts?.resetDay ?? 1
    if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 28) {
      console.error(`\n  --reset-day must be an integer from 1 to 28; got ${resetDay}.\n`)
      process.exitCode = 1
      return
    }

    if (id === 'none') {
      await clearPlan(providerOption)
      if (providerOption) {
        console.log(`\n  Plan reset for ${providerOption}.\n`)
      } else {
        console.log('\n  Plan reset. API-pricing view is active.\n')
      }
      return
    }

    if (id === 'custom') {
      const credits = opts?.credits
      const monthlyUsdOpt = opts?.monthlyUsd
      const provider = providerOption ?? 'all'

      if (credits !== undefined && provider !== 'copilot') {
        console.error('\n  --credits is only valid with --provider copilot.\n')
        process.exitCode = 1
        return
      }

      if (provider === 'copilot') {
        if (monthlyUsdOpt !== undefined) {
          console.error('\n  Copilot custom plans take --credits, not --monthly-usd (units mixed).\n')
          process.exitCode = 1
          return
        }
        if (credits === undefined) {
          console.error('\n  Custom copilot plans require --credits <positive number>.\n')
          process.exitCode = 1
          return
        }
        if (!Number.isFinite(credits) || credits <= 0) {
          console.error(`\n  --credits must be a positive finite number; got ${credits}.\n`)
          process.exitCode = 1
          return
        }
        await savePlan({
          id: 'custom',
          monthlyCredits: credits,
          monthlyUsd: credits * 0.01,
          provider: 'copilot',
          resetDay,
          setAt: new Date().toISOString(),
        })
        console.log(`\n  Plan set to custom (${credits} AI Credits, copilot, reset day ${resetDay}).`)
        console.log(`  Config saved to ${getConfigFilePath()}\n`)
        return
      }

      if (monthlyUsdOpt === undefined) {
        console.error('\n  Custom plans require --monthly-usd <positive number>.\n')
        process.exitCode = 1
        return
      }
      const monthlyUsd = monthlyUsdOpt
      if (!Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
        console.error(`\n  --monthly-usd must be a positive number; got ${monthlyUsdOpt}.\n`)
        process.exitCode = 1
        return
      }
      await savePlan({
        id: 'custom',
        monthlyUsd,
        provider,
        resetDay,
        setAt: new Date().toISOString(),
      })
      console.log(`\n  Plan set to custom ($${monthlyUsd}/month, ${provider}, reset day ${resetDay}).`)
      console.log(`  Config saved to ${getConfigFilePath()}\n`)
      return
    }

    const preset = getPresetPlan(id)
    if (!preset) {
      console.error(`\n  Unknown preset "${id}".\n`)
      process.exitCode = 1
      return
    }

    if (providerOption === 'all') {
      console.error(`\n  ${id} is a ${preset.provider} plan; omit --provider or use --provider ${preset.provider}.\n`)
      process.exitCode = 1
      return
    }

    if (providerOption && providerOption !== preset.provider) {
      console.error(`\n  ${id} is a ${preset.provider} plan; use --provider ${preset.provider} or omit --provider.\n`)
      process.exitCode = 1
      return
    }

    await savePlan({
      ...preset,
      resetDay,
      setAt: new Date().toISOString(),
    })
    console.log(`\n  Plan set to ${planDisplayName(preset.id)} ($${preset.monthlyUsd}/month).`)
    console.log(`  Provider: ${preset.provider}`)
    console.log(`  Reset day: ${resetDay}`)
    console.log(`  Config saved to ${getConfigFilePath()}\n`)
  })

program
  .command('optimize')
  .description('Find token waste and get exact fixes')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', '30days')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--format <format>', 'Output format: text, json', 'text')
  .option('--json', 'Output findings as JSON (alias for --format json)')
  .option('--apply', 'Interactively apply config-class fixes (backed up, journaled, undoable)')
  .option('--yes', 'With --apply: apply every appliable fix without prompting')
  .option('--dry-run', 'With --apply: print the plan and exit without changing anything')
  .option('--only <ids>', 'With --apply: restrict to a comma-separated list of finding ids')
  .option('--auto-revert', 'Undo applied fixes that measured no reduction (never CLAUDE.md rules)')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .addOption(new Option('--claude-config-source <id>').hideHelp())
  .action(async (opts) => {
    assertProvider(opts.provider, 'optimize')
    assertClaudeConfigSource(opts)
    const format = opts.json ? 'json' : opts.format
    if (opts.apply && format === 'json') {
      process.stderr.write('codeburn optimize: --apply cannot be combined with --json\n')
      process.exit(2)
    }
    await loadPricing()
    let range: DateRange
    let label: string
    if (opts.from || opts.to) {
      try {
        range = parseDateRangeFlags(opts.from, opts.to)!
        label = formatDateRangeLabel(opts.from, opts.to)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`\n  Error: ${message}\n`)
        process.exit(1)
      }
    } else {
      ({ range, label } = getDateRange(opts.period))
    }
    const parsed = await parseChosen(range, opts)
    await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
    await reportExcludedGatewayCost(range, opts.provider)
    const projects = filterProjectsByName(parsed, opts.project, opts.exclude)
    if (opts.apply) {
      const { runOptimizeApply } = await import('./act/optimize-apply.js')
      await runOptimizeApply(projects, range, { yes: opts.yes, dryRun: opts.dryRun, only: opts.only, provider: opts.provider })
      return
    }
    assertFormat(format, ['text', 'json'], 'optimize')
    // Surface realized savings from applied actions, and re-measure every one
    // of them. Best effort: optimize must never fail because of journal
    // contents, so any error just drops the extras. computeActReport returns
    // fast without scanning when the journal has no applied actions, so users
    // who never opted in see identical output.
    let appliedHeader: string | undefined
    let previouslyApplied: Record<string, string> | undefined
    let appliedFixes: AppliedFix[] | undefined
    try {
      const { computeActReport, buildOptimizeAppliedHeader, autoRevertNoEffect } = await import('./act/report.js')
      const applied = await computeActReport()
      appliedHeader = buildOptimizeAppliedHeader(applied) ?? undefined
      previouslyApplied = applied.appliedByFinding
      appliedFixes = applied.appliedFixes
      if (opts.autoRevert) {
        const { lines, revertedIds } = await autoRevertNoEffect(appliedFixes)
        appliedFixes = appliedFixes.filter(f => !revertedIds.has(f.id))
        // JSON output must stay parseable, so the revert log goes to stderr there.
        for (const line of lines) {
          if (format === 'json') process.stderr.write(`  ${line}\n`)
          else console.log(`  ${line}`)
        }
      }
    } catch { /* the applied section is optional; never block the findings */ }
    await runOptimize(projects, label, range, { format, appliedHeader, previouslyApplied, appliedFixes, provider: opts.provider })
  })

program
  .command('context [session]')
  .description('Context token breakdown per session: what fills the window, by role, block type, and tool (experimental). No session argument opens an interactive browser.')
  .option('--list', 'List recent sessions to pick from')
  .option('--full', 'Cover the whole session history instead of the live (post-compaction) window')
  .option('--json', 'JSON output')
  .option('--provider <provider>', 'Session source: claude, codex or grok', 'claude')
  .action(async (session: string | undefined, opts: { list?: boolean; full?: boolean; json?: boolean; provider?: string }) => {
    if (!isContextProvider(opts.provider)) {
      console.error('context: --provider must be claude, codex or grok')
      process.exitCode = 1
      return
    }
    if (!session && !opts.list && !opts.json && process.stdout.isTTY && process.stdin.isTTY) {
      const { runContextTui } = await import('./context-tui.js')
      await runContextTui({ initialScope: opts.full ? 'full' : 'effective' })
      return
    }
    await runContextCommand(session, opts)
  })

program
  .command('codex-tps [session]')
  .description('Retrospective Codex generated-tokens/sec estimate from rollout checkpoints (not live decode speed)')
  .option('--json', 'JSON output')
  .option('--limit <n>', 'Number of recent checkpoints to scan', parseCodexTpsLimit, 10)
  .option('--watch <seconds>', 'Refresh continuously while Codex writes checkpoints', parseCodexTpsWatch, 0)
  .action(async (session: string | undefined, opts: { json?: boolean; limit: number; watch: number }) => {
    const intervalMs = Math.max(0, opts.watch) * 1000
    if (opts.json && intervalMs > 0) {
      process.stderr.write('codeburn codex-tps: --json cannot be combined with --watch; use text watch output or one-shot JSON.\n')
      process.exitCode = 2
      return
    }
    const provider = await getProvider('codex')
    if (!provider) {
      process.stderr.write('codeburn codex-tps: Codex provider is unavailable.\n')
      process.exitCode = 1
      return
    }
    let cachedPath: string | undefined = session
    let throughputReader: CodexThroughputReader | undefined
    let lastFileState: { size: number; mtimeMs: number } | undefined
    let lastDiscoveryMs = 0
    let refreshInFlight = false
    const render = async (): Promise<void> => {
      if (refreshInFlight) return
      refreshInFlight = true
      try {
        let filePath = session ?? cachedPath
        // Keep an idle watcher on its chosen rollout. A full active+archive
        // discovery can be hundreds of milliseconds on large histories, so
        // only re-scan slowly to notice rotation; disappearance still triggers
        // an immediate discovery on the next tick.
        if (!session && (!filePath || Date.now() - lastDiscoveryMs >= 60_000)) {
          lastDiscoveryMs = Date.now()
          filePath = await newestCodexSession(await provider.discoverSessions())
        }
        if (!filePath) {
          process.stderr.write('codeburn codex-tps: no Codex rollout sessions found.\n')
          if (intervalMs === 0) process.exitCode = 1
          return
        }
        const previousPath = cachedPath
        cachedPath = filePath
        if (previousPath !== filePath || !throughputReader) throughputReader = new CodexThroughputReader()
        const fileInfo = await import('node:fs/promises').then(fs => fs.stat(filePath)).catch(() => null)
        if (!fileInfo) {
          process.stderr.write(`codeburn codex-tps: session file not found: ${filePath}\n`)
          if (intervalMs === 0) process.exitCode = 1
          if (!session) cachedPath = undefined
          return
        }
        if (intervalMs > 0 && lastFileState && fileInfo.size === lastFileState.size && fileInfo.mtimeMs === lastFileState.mtimeMs) return
        lastFileState = { size: fileInfo.size, mtimeMs: fileInfo.mtimeMs }
        const points = await throughputReader!.update(filePath, opts.limit, intervalMs === 0)
        if (opts.json) {
          process.stdout.write(JSON.stringify({ session: filePath, points, live: intervalMs > 0 }, null, 2) + '\n')
        } else {
          if (intervalMs > 0) process.stdout.write('\x1b[2J\x1b[H')
          process.stdout.write(renderCodexThroughput(points, filePath) + (intervalMs > 0 ? '\nWatching for new Codex checkpoints... (Ctrl-C to stop)\n' : '\n'))
        }
      } finally {
        refreshInFlight = false
      }
    }
    try {
      await render()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`codeburn codex-tps: refresh failed: ${message}\n`)
      if (intervalMs === 0) {
        process.exitCode = 1
        return
      }
    }
    if (intervalMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          void render().catch(error => {
            const message = error instanceof Error ? error.message : String(error)
            process.stderr.write(`codeburn codex-tps: refresh failed: ${message}\n`)
          })
        }, intervalMs)
        process.once('SIGINT', () => { clearInterval(timer); resolve() })
      })
    }
  })

program
  .command('compare')
  .description('Compare two AI models side-by-side')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', 'all')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, gemini, grok, copilot)', 'all')
  .option('--format <format>', 'Output format: tui, json, cohort-json', 'tui')
  .option('--model-a <model>', 'First model to compare')
  .option('--model-b <model>', 'Second model to compare')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--category <category>', 'cohort-json only: keep edit-turn observations of one activity category')
  .option('--project-id <id>', 'cohort-json only: exact canonical project identity (repeatable)', collect, [])
  .addOption(new Option('--claude-config-source <id>').hideHelp())
  .action(async (opts) => {
    assertProvider(opts.provider, 'compare')
    assertClaudeConfigSource(opts)
    assertFormat(opts.format, ['tui', 'json', 'cohort-json'], 'compare')
    if (opts.projectId.length > 0 && opts.format !== 'cohort-json') {
      process.stderr.write('codeburn compare: --project-id requires --format cohort-json.\n')
      process.exit(1)
    }
    await loadPricing()
    let customRange: DateRange | null = null
    try {
      customRange = parseDateRangeFlags(opts.from, opts.to)
    } catch (err) {
      console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
    const { range, label } = customRange
      ? { range: customRange, label: formatDateRangeLabel(opts.from, opts.to) }
      : getDateRange(opts.period)
    if (opts.format === 'cohort-json') {
      if (opts.category !== undefined) assertCategory(opts.category)
      const { aggregateModelStats, buildCohortComparison, buildCohortFacets, findModelStat, renderCohortJson, selectCohortProjects } = await import('./compare-cohorts.js')
      const parsed = await parseChosen(range, opts)
      await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
      await reportExcludedGatewayCost(range, opts.provider)
      const projects = selectCohortProjects(filterProjectsByName(parsed, opts.project, opts.exclude), opts.projectId)

      // Without --model-a/--model-b the cohort format answers the FACET query:
      // the models, canonical project identities, and activity categories the
      // desktop cohort pickers are built from (one parse, one contract).
      if (!opts.modelA && !opts.modelB) {
        process.stdout.write(renderCohortJson(buildCohortFacets(projects)) + '\n')
        return
      }
      if (!opts.modelA || !opts.modelB) {
        process.stderr.write('codeburn compare: --model-a and --model-b must be provided together.\n')
        process.exit(1)
      }
      // Resolve against the same period/provider population as the desktop
      // model picker. A selected project may have zero work for either model.
      const models = aggregateModelStats(parsed)
      const modelA = findModelStat(models, opts.modelA)
      const modelB = findModelStat(models, opts.modelB)
      if (!modelA) {
        process.stderr.write(`codeburn compare: model not found: "${opts.modelA}".\n`)
        process.exit(1)
      }
      if (!modelB) {
        process.stderr.write(`codeburn compare: model not found: "${opts.modelB}".\n`)
        process.exit(1)
      }
      process.stdout.write(renderCohortJson(buildCohortComparison(
        projects, modelA.model, modelB.model, label, opts.provider,
        { category: opts.category as TaskCategory | undefined, from: opts.from ?? null, to: opts.to ?? null },
      )) + '\n')
      return
    }
    if (opts.format === 'json') {
      const { aggregateModelStats, buildCompareJson, findModelStat, projectSessionIds, renderCompareJson, scanSelfCorrections } = await import('./compare-stats.js')
      const { comparePrompts, withNames } = await import('./compare-prompts.js')
      const parsed = await parseChosen(range, opts)
      await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
      await reportExcludedGatewayCost(range, opts.provider)
      const projects = filterProjectsByName(parsed, opts.project, opts.exclude)
      const models = aggregateModelStats(projects)

      const providers = await getAllProviders()
      const dirs: string[] = []
      for (const provider of providers) {
        const sessions = await safeDiscoverSessions(provider)
        for (const session of sessions) dirs.push(session.path)
      }
      const corrections = await scanSelfCorrections(dirs, projectSessionIds(projects), range)
      for (const model of models) {
        model.selfCorrections = corrections.get(model.model) ?? 0
      }

      if (!opts.modelA && !opts.modelB) {
        process.stdout.write(JSON.stringify(withNames(models), null, 2) + '\n')
        return
      }
      if (!opts.modelA || !opts.modelB) {
        process.stderr.write('codeburn compare: --model-a and --model-b must be provided together.\n')
        process.exit(1)
      }
      const modelA = findModelStat(models, opts.modelA)
      const modelB = findModelStat(models, opts.modelB)
      if (!modelA) {
        process.stderr.write(`codeburn compare: model not found: "${opts.modelA}".\n`)
        process.exit(1)
      }
      if (!modelB) {
        process.stderr.write(`codeburn compare: model not found: "${opts.modelB}".\n`)
        process.exit(1)
      }
      process.stdout.write(renderCompareJson({ ...buildCompareJson(projects, modelA, modelB, label, opts.provider), prompts: comparePrompts(projects, modelA.model, modelB.model) }) + '\n')
      return
    }
    if (opts.modelA || opts.modelB) {
      if (!opts.modelA || !opts.modelB) {
        process.stderr.write('codeburn compare: --model-a and --model-b must be provided together.\n')
        process.exit(1)
      }
    }
    await renderCompare(range, label, opts.provider, opts.modelA, opts.modelB, opts.project, opts.exclude)
  })

program
  .command('compare-periods')
  .description('Compare usage and cost between two periods (B minus A: B is analyzed, A is the reference)')
  .option('--from-a <date>', 'Reference period A start (YYYY-MM-DD)')
  .option('--to-a <date>', 'Reference period A end (YYYY-MM-DD)')
  .option('--from-b <date>', 'Analyzed period B start (YYYY-MM-DD)')
  .option('--to-b <date>', 'Analyzed period B end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--format <format>', 'Output format: json, sessions', 'json')
  .option('--dimension <dimension>', 'Drill-down dimension for --format sessions: project, model, tool, branch, work')
  .option('--key <key>', 'Canonical contribution key for --format sessions (the key of a row in the report)')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--no-with-history', 'Skip the durable daily-history cross-check (aggregate-only carried days)')
  .addOption(new Option('--claude-config-source <id>').hideHelp())
  .action(async (opts) => {
    assertProvider(opts.provider, 'compare-periods')
    assertClaudeConfigSource(opts)
    assertFormat(opts.format, ['json', 'sessions'], 'compare-periods')

    // Explicit ranges must come as two complete pairs; otherwise the default
    // horizon is the last seven complete local days (B) vs the seven before
    // (A). Same local-date conventions as --from/--to everywhere else.
    const flagsGiven = [opts.fromA, opts.toA, opts.fromB, opts.toB].filter(v => v !== undefined)
    let keyRangeA: DateRange
    let keyRangeB: DateRange
    if (flagsGiven.length > 0) {
      if (flagsGiven.length !== 4) {
        process.stderr.write('codeburn compare-periods: --from-a/--to-a/--from-b/--to-b must be provided together.\n')
        process.exit(1)
      }
      // parseDateRangeFlags THROWS on a bad date (it never returns null for a
      // provided pair), so the same try/catch every other date-flag command
      // uses is what turns that into one clean line instead of a stack trace.
      try {
        keyRangeA = parseDateRangeFlags(opts.fromA, opts.toA)!
        keyRangeB = parseDateRangeFlags(opts.fromB, opts.toB)!
      } catch (err) {
        console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`)
        process.exit(1)
      }
    } else {
      const defaults = defaultSevenDayRanges()
      keyRangeA = dayKeyToRange(defaults.A.from, defaults.A.to)
      keyRangeB = dayKeyToRange(defaults.B.from, defaults.B.to)
    }

    if (opts.format === 'sessions') {
      const dimension = opts.dimension
      if (!DIFF_DIMENSIONS.includes(dimension)) {
        process.stderr.write(`codeburn compare-periods: --dimension must be one of ${DIFF_DIMENSIONS.join(', ')} for --format sessions.\n`)
        process.exit(1)
      }
      if (!opts.key) {
        process.stderr.write('codeburn compare-periods: --key is required for --format sessions.\n')
        process.exit(1)
      }
      await loadPricing()
      const [parsedSessionsA, parsedSessionsB] = await Promise.all([
        parseChosen(keyRangeA, opts),
        parseChosen(keyRangeB, opts),
      ])
      // Same project filter as the report: a drill-down must never surface a
      // session from a project the active filter hides.
      const projectsA = filterProjectsByName(parsedSessionsA, opts.project, opts.exclude)
      const projectsB = filterProjectsByName(parsedSessionsB, opts.project, opts.exclude)
      process.stdout.write(JSON.stringify({
        dimension,
        key: opts.key,
        provider: opts.provider,
        rangeA: localRangeInfo(keyRangeA),
        rangeB: localRangeInfo(keyRangeB),
        sessions: diffSessions(projectsA, projectsB, dimension, opts.key),
        listed: diffSessions(projectsA, projectsB, dimension, opts.key, true),
      }, null, 2) + '\n')
      return
    }

    await loadPricing()
    const [parsedA, parsedB] = await Promise.all([
      parseChosen(keyRangeA, opts),
      parseChosen(keyRangeB, opts),
    ])
    await reportUnmatchedProjectPatterns([...parsedA, ...parsedB], opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(keyRangeB))
    await reportExcludedGatewayCost(keyRangeB, opts.provider)
    const projectsA = filterProjectsByName(parsedA, opts.project, opts.exclude)
    const projectsB = filterProjectsByName(parsedB, opts.project, opts.exclude)

    // Cross-check the durable daily history so usage whose sources aged off
    // disk (aggregate-only carried days) is visible instead of silently
    // missing from a transcript-based report. Best-effort: an unavailable
    // daily cache degrades to the report's explicit "detail only" basis note.
    let history
    let firstDay: string | undefined
    if (opts.withHistory) {
      try {
        const { ensureCacheHydrated } = await import('./daily-cache.js')
        const cache = await ensureCacheHydrated(
          // Cache writer: seals whole days, gateway slice included (see
          // parseAllSessions' includeAggregateOnly).
          range => parseAllSessions(range, 'all', { includeAggregateOnly: true }),
          aggregateProjectsIntoDays,
          getDailyCacheConfigHash(),
          isSessionHydrationComplete,
          (projects, tz) => aggregateProjectsIntoDays(projects, (iso) => dateKeyInTz(iso, tz)),
        )
        // The daily history of one config isn't kept apart.
        if (!opts.claudeConfigSource) history = historyBasis(
          cache,
          localRangeInfo(keyRangeA),
          localRangeInfo(keyRangeB),
          opts.provider,
          aggregateProjectsIntoDays(projectsA),
          aggregateProjectsIntoDays(projectsB),
        )
        firstDay = firstKnownDay(cache, projectsA, projectsB)
      } catch (err) {
        process.stderr.write(`codeburn compare-periods: daily history check skipped (${err instanceof Error ? err.message : String(err)}).\n`)
      }
    }

    const report = buildPeriodDiffReport({
      provider: opts.provider,
      rangeA: localRangeInfo(keyRangeA),
      rangeB: localRangeInfo(keyRangeB),
      projectsA,
      projectsB,
      history,
      firstDay,
      toolNames: new Map((await getAllProviders()).map(tool => [tool.name, tool.displayName])),
    })
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  })

program
  .command('audit')
  .description("Token audit: raw provider token fields vs codeburn's displayed totals and cost derivation")
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', '30days')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--route <route>', `Filter by billing route (${ROUTE_FILTER_VALUES.join('|')}; direct includes unknown)`)
  .option('--billing <mode>', `Filter by billing mode (${BILLING_FILTER_VALUES.join('|')})`)
  .option('--format <format>', 'Output format: table, json', 'table')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertProvider(opts.provider, 'audit')
    assertRoute(opts.route, 'audit')
    assertBilling(opts.billing, 'audit')
    const { aggregateAudit, renderAuditTable, renderAuditJson } = await import('./audit-report.js')
    await loadPricing()

    let range
    if (opts.from || opts.to) {
      const customRange = parseDateRangeFlags(opts.from, opts.to)
      if (!customRange) {
        process.stderr.write('codeburn: --from and --to must be valid YYYY-MM-DD dates\n')
        process.exit(1)
      }
      range = customRange
    } else {
      range = getDateRange(opts.period).range
    }

    const parsed = await parseAllSessions(range, opts.provider)
    await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
    await reportExcludedGatewayCost(range, opts.provider)
    const projects = filterProjectsByBillingRoute(
      filterProjectsByName(parsed, opts.project, opts.exclude),
      { route: opts.route, billing: opts.billing },
    )
    const rows = await aggregateAudit(projects)

    const fmt = (opts.format ?? 'table').toLowerCase()
    if (fmt === 'json') {
      process.stdout.write(renderAuditJson(rows) + '\n')
    } else {
      if (rows.length === 0) {
        process.stdout.write('No model usage found for the selected period.\n')
        return
      }
      process.stdout.write(renderAuditTable(rows) + '\n')
    }
  })

program
  .command('models')
  .description('Per-model token + cost table, optionally exploded by task type or agent')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', '30days')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--route <route>', `Filter by billing route (${ROUTE_FILTER_VALUES.join('|')}; direct includes unknown)`)
  .option('--billing <mode>', `Filter by billing mode (${BILLING_FILTER_VALUES.join('|')})`)
  .option('--task <category>', 'Filter to one task type (e.g. feature, debugging, refactoring)')
  .option('--by-task', 'One row per (provider, model, task) instead of one row per (provider, model)')
  .option('--by-agent', 'One row per (provider, model, agent) instead of one row per (provider, model). Claude subagent transcripts only; other providers and main sessions bucket under "main"')
  .option('--top <n>', 'Show only the top N rows', (v: string) => parseInt(v, 10))
  .option('--min-cost <usd>', 'Hide rows below this cost threshold', (v: string) => parseFloat(v))
  .option('--unpriced', 'Show only models with usage that currently price at $0')
  .option('--no-totals', 'Suppress the footer totals row')
  .option('--format <format>', 'Output format: table, markdown, json, csv', 'table')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertProvider(opts.provider, 'models')
    assertRoute(opts.route, 'models')
    assertBilling(opts.billing, 'models')
    if (opts.byTask && opts.byAgent) {
      process.stderr.write('codeburn: --by-task and --by-agent cannot be combined. Pick one breakdown.\n')
      process.exit(1)
    }
    const { aggregateModels, renderTable, renderMarkdown, renderJson, renderCsv, isDiscounted } = await import('./models-report.js')
    await loadPricing()

    let range
    if (opts.from || opts.to) {
      const customRange = parseDateRangeFlags(opts.from, opts.to)
      if (!customRange) {
        process.stderr.write('codeburn: --from and --to must be valid YYYY-MM-DD dates\n')
        process.exit(1)
      }
      range = customRange
    } else {
      range = getDateRange(opts.period).range
    }

    const parsed = await parseAllSessions(range, opts.provider)
    await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
    await reportExcludedGatewayCost(range, opts.provider)
    const projects = filterProjectsByBillingRoute(
      filterProjectsByName(parsed, opts.project, opts.exclude),
      { route: opts.route, billing: opts.billing },
    )
    const topN = typeof opts.top === 'number' && Number.isFinite(opts.top) ? opts.top : undefined
    const explicitMinCost = typeof opts.minCost === 'number' && Number.isFinite(opts.minCost)
    // `aggregateModels` filters and slices before the unpriced filter. Its
    // rows are sorted cost-first, so a small --top would remove exactly the
    // rows `--unpriced` exists to show, and its default $0.01 floor would drop
    // them before the default flow can say what the table omitted (#1420).
    // Take the whole set here; apply floor and slice after instead.
    const all = await aggregateModels(projects, {
      byTask: !!opts.byTask,
      byAgent: !!opts.byAgent,
      taskFilter: opts.task,
      topN: undefined,
      minCost: explicitMinCost ? opts.minCost : 0,
    })
    // A route/billing filter is itself an explicit request for those rows.
    // Subscription-covered and free routed calls legitimately cost $0, so
    // the ordinary noise floor must not erase the complete filtered answer.
    const floor = (opts.unpriced || opts.route || opts.billing)
      ? undefined
      : explicitMinCost ? opts.minCost : 0.01
    let rows = floor === undefined ? all : all.filter(r => r.costUSD >= floor || r.savingsUSD >= floor)
    if (!opts.unpriced && topN !== undefined) rows = rows.slice(0, topN)
    // Models the default floor removed carry $0 by definition, so the default
    // table read "cheap" and "uncounted" identically. Say they exist — but only
    // when the floor was the default: an explicit --min-cost is a user's own
    // cut and gets no nagging. Breakdown modes emit several rows per model, so
    // the count needs the set folded per model first.
    let droppedUnpriced: ReturnType<typeof findUnpricedModels> = []
    if (!explicitMinCost && floor !== undefined) {
      const perModel = new Map<string, { model: string; calls: number; cost: number; tokens: number }>()
      for (const r of all) {
        // Here floor is always the implicit default: the guard above excludes
        // --unpriced, a route/billing filter, and an explicit --min-cost.
        if (r.costUSD >= floor! || r.savingsUSD >= floor!) continue
        const agg = perModel.get(r.model) ?? { model: r.model, calls: 0, cost: 0, tokens: 0 }
        agg.calls += r.calls
        agg.cost += r.costUSD
        agg.tokens += r.totalTokens
        perModel.set(r.model, agg)
      }
      droppedUnpriced = findUnpricedModels(perModel.values())
    }
    const unpricedLine = droppedUnpriced.length > 0
      ? `${droppedUnpriced.length} more model${droppedUnpriced.length === 1 ? '' : 's'} price${droppedUnpriced.length === 1 ? 's' : ''} at $0 (${formatTokens(droppedUnpriced.reduce((sum, u) => sum + u.tokens, 0))} tok) — codeburn models --unpriced to see them`
      : null
    if (opts.unpriced) {
      const unpriced = findUnpricedModels(rows.map(row => ({
        model: row.model,
        calls: row.calls,
        cost: row.costUSD,
        tokens: row.totalTokens,
      })))
      const unpricedRank = new Map<string, number>()
      for (const [rank, usage] of unpriced.entries()) {
        // Breakdown modes can emit several rows for one model. Keep the first
        // rank so all rows for that model stay together and N still counts rows.
        if (!unpricedRank.has(usage.model)) unpricedRank.set(usage.model, rank)
      }
      rows = rows
        .filter(row => unpricedRank.has(row.model))
        .sort((a, b) => (unpricedRank.get(a.model)! - unpricedRank.get(b.model)!))
      if (topN !== undefined) rows = rows.slice(0, topN)
    }

    const fmt = (opts.format ?? 'table').toLowerCase()
    if (rows.length === 0 && (fmt === 'table' || fmt === 'markdown')) {
      process.stdout.write(opts.unpriced
        ? 'No unpriced models found for the selected period.\n'
        : 'No model usage found for the selected period.\n')
      // An empty default table with unpriced usage behind it is the whole of
      // #1420 in one screen: "no usage found" while millions of tokens ran.
      if (!opts.unpriced && fmt === 'table' && unpricedLine) process.stdout.write(unpricedLine + '\n')
      return
    }
    // The friendly name is useless for `model-alias`, which keys on the raw ID.
    // Sanitized because this bypasses the shared display path in models-report.
    const renderRows = opts.unpriced && fmt !== 'json'
      ? rows.map(row => ({ ...row, modelDisplayName: sanitizeModelForDisplay(row.model) }))
      : rows
    if (fmt === 'json') {
      process.stdout.write(renderJson(rows) + '\n')
    } else if (fmt === 'csv') {
      process.stdout.write(renderCsv(renderRows, { byTask: !!opts.byTask, byAgent: !!opts.byAgent }) + '\n')
    } else if (fmt === 'markdown' || fmt === 'md') {
      process.stdout.write(renderMarkdown(renderRows, { byTask: !!opts.byTask, byAgent: !!opts.byAgent, showTotals: opts.totals !== false }) + '\n')
    } else if (fmt === 'table') {
      process.stdout.write(renderTable(renderRows, { byTask: !!opts.byTask, byAgent: !!opts.byAgent, showTotals: opts.totals !== false }) + '\n')
      if (renderRows.some(r => isEstimatedCost(r.costUSD, r.estimatedCostUSD))) process.stdout.write(ESTIMATED_COST_LEGEND + '\n')
      if (renderRows.some(isDiscounted)) process.stdout.write('-N% effective contracted discount off list price (codeburn price-discount list)\n')
      if (renderRows.some(r => r.peakUSD != null || r.offPeakUSD != null)) {
        process.stdout.write('Peak / Off-peak: consumption shares of the list-rate cost — DeepSeek peak hours are Mon–Fri 01:00–04:00 and 06:00–10:00 UTC (excl. Chinese public holidays), GLM/Z.ai peak hours are Mon–Fri 14:00–18:00 Singapore time. The vendors discount off-peak usage on their own bills (DeepSeek USD at 0.5x, Z.ai plan credits at 0.5x); the split only shows where usage ran. First-party routes only (dsh, zcode).\n')
      }
      // Never advise aliasing unconditionally: a subscription or flat-rate model
      // is correctly $0, and mapping it onto another model's rate invents spend.
      if (opts.unpriced) process.stdout.write(unpricedModelHint() + '\n')
      else if (unpricedLine) process.stdout.write(unpricedLine + '\n')
    } else {
      process.stderr.write(`codeburn: unknown --format "${opts.format}". Choose table, markdown, json, or csv.\n`)
      process.exit(1)
    }
  })

program
  .command('recap')
  .description('Your year or your last 30 days with AI as a card, a short film and a ready-made post')
  .option('-p, --period <period>', `What it covers: ${RECAP_PERIODS.join(', ')} (a year needs more than a month of history)`, 'year')
  .option('--scope <scope>', 'Whose work it counts: local, or combined with every paired computer', 'local')
  .option('--port <number>', 'Port to listen on (falls back to a free port if taken)', parseInteger, 4748)
  .option('--no-open', 'Do not open the browser automatically')
  .action(async (opts) => {
    if (!RECAP_PERIODS.includes(opts.period)) {
      process.stderr.write(`codeburn recap: unknown period "${opts.period}". Valid values: ${RECAP_PERIODS.join(', ')}.\n`)
      process.exit(1)
    }
    assertScope(opts.scope, ['local', 'combined'], 'recap')
    const { runRecap } = await import('./recap-page.js')
    await syncCursor('all', true)
    process.exitCode = await runRecap(opts)
  })

program
  .command('sessions')
  .description('Full per-session usage report')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', '30days')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--route <route>', `Filter by billing route (${ROUTE_FILTER_VALUES.join('|')}; direct includes unknown)`)
  .option('--billing <mode>', `Filter by billing mode (${BILLING_FILTER_VALUES.join('|')})`)
  .option('--format <format>', 'Output format: table, json', 'table')
  .option('--by-pr', 'Group spend by the pull requests each session referenced')
  .option('--by-work-unit', 'Group sessions into provider-recorded work units: one row per orchestration root with its delegated children folded beneath')
  .option('--contributions', 'JSON only: attach per-session contribution segments (day, category, branch, model, PR) to each row')
  .option('--part <i/n>', 'With --contributions: only slice i of n (0-based), as {index, row} entries in report order')
  .option('--id <id>', 'With --why: the Claude Code, Grok Build, Antigravity, Copilot or Codex session to explain. With --contributions: only this session')
  .option('--why', 'Explain why one session cost what it did: findings, spend by prompt, steps (needs --id; Claude Code and Grok Build, or Antigravity, Copilot and Codex from their stored data)')
  .option('--no-pager', 'Print the complete table directly instead of opening the interactive browser')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .option('--identity <label|hash>', 'Show only Claude sessions of one identity (see `codeburn identity list`)')
  .addOption(new Option('--claude-config-source <id>').hideHelp())
  .action(async (opts) => {
    assertProvider(opts.provider, 'sessions')
    assertClaudeConfigSource(opts)
    assertFormat(opts.format, ['table', 'json'], 'sessions')
    assertRoute(opts.route, 'sessions')
    assertBilling(opts.billing, 'sessions')
    const identity = await resolveIdentityFlag(opts.identity, 'sessions')
    if (opts.why || (opts.id && !opts.contributions)) {
      if (!opts.why || !opts.id) {
        process.stderr.write('codeburn sessions: --why and --id go together (codeburn sessions --id <id> --why).\n')
        process.exit(1)
      }
      const { runSessionWhy } = await import('./session-why.js')
      await loadPricing()
      process.exitCode = await runSessionWhy(opts.id, opts.format)
      return
    }
    if (opts.byWorkUnit && (opts.route || opts.billing)) {
      process.stderr.write('codeburn sessions: --by-work-unit cannot be combined with --route or --billing.\n')
      process.exit(1)
    }
    if (opts.contributions && (opts.byPr || opts.byWorkUnit || opts.format !== 'json')) {
      process.stderr.write('codeburn: --contributions requires plain --format json (no --by-pr/--by-work-unit)\n')
      process.exit(1)
    }
    const part = opts.part === undefined ? null : (await import('./session-contributions.js')).parseContributionPart(opts.part)
    if (opts.part !== undefined && (!opts.contributions || !part)) {
      process.stderr.write('codeburn: --part takes i/n (0 <= i < n <= 64) and requires --contributions\n')
      process.exit(1)
    }
    const { aggregateSessions, buildPrAttribution, foldSubagentRows, renderJson, renderTable, renderWorkUnitJson, renderWorkUnitTable } = await import('./sessions-report.js')
    const wantsInteractive = opts.format === 'table' && !opts.byPr && !opts.byWorkUnit && opts.pager !== false && process.stdin.isTTY === true && process.stdout.isTTY === true
    if (wantsInteractive) setInteractiveScanUI()
    await loadPricing()

    let range
    if (opts.from || opts.to) {
      const customRange = parseDateRangeFlags(opts.from, opts.to)
      if (!customRange) {
        process.stderr.write('codeburn: --from and --to must be valid YYYY-MM-DD dates\n')
        process.exit(1)
      }
      range = customRange
    } else {
      range = getDateRange(opts.period).range
    }

    const parsed = await parseChosen(range, opts)
    await reportUnmatchedProjectPatterns(parsed, opts.project, opts.exclude, () => cachedProjectIdentitiesForRange(range))
    await reportExcludedGatewayCost(range, opts.provider)
    const projects = mergeProjectSplits(filterProjectsByBillingRoute(
      filterProjectsByName(identity ? filterProjectsByIdentity(await applyClaudeIdentities(parsed, true), identity) : parsed, opts.project, opts.exclude),
      { route: opts.route, billing: opts.billing },
    ))
    if (opts.byPr) {
      const { rows: prRows, totals } = buildPrAttribution(projects)
      if (opts.format === 'json') {
        process.stdout.write(JSON.stringify({ prs: prRows, distinct: totals }, null, 2) + '\n')
        return
      }
      if (prRows.length === 0) {
        process.stdout.write('No sessions with captured PR links in this period. Links are captured as sessions are parsed; older transcripts gain them on their next re-parse.\n')
        return
      }
      const { unattributedCost, sessions, subagentSessions } = totals
      const { renderTable: renderTextTable } = await import('./text-table.js')
      const modelsCell = (models: string[]): string =>
        models.length === 0 ? '' : models.slice(0, 2).join(', ') + (models.length > 2 ? ` +${models.length - 2}` : '')
      const table = renderTextTable(
        [
          { header: 'PR' },
          { header: 'Cost', right: true },
          { header: 'Saved', right: true },
          { header: 'Runs', right: true },
          { header: 'Calls', right: true },
          { header: 'Models' },
          { header: 'First' },
          { header: 'Last' },
        ],
        prRows.map(r => [
          r.label,
          `${r.approx ? '~' : ''}$${r.cost.toFixed(2)}`,
          `$${r.savingsUSD.toFixed(2)}`,
          String(r.runs),
          String(r.calls),
          modelsCell(r.models),
          dateKey(r.firstStarted),
          dateKey(r.lastEnded),
        ]),
      )
      // Footer reconciles to the ROUNDED row values actually printed (not the
      // exact float sum), so the visible column adds up to the stated total.
      const shownAttributed = prRows.reduce((sum, r) => sum + Number(r.cost.toFixed(2)), 0)
      const approxNote = prRows.some(r => r.approx)
        ? ' ~ marks rows estimated from a whole-session even split (transcript expired before per-turn capture).'
        : ''
      const subagentNote = subagentSessions > 0
        ? ` + ${subagentSessions} folded-in subagent run${subagentSessions === 1 ? '' : 's'}`
        : ''
      const runs = sessions + subagentSessions
      process.stdout.write(table + `\nRows sum to $${shownAttributed.toFixed(2)} attributed across ${runs} run${runs === 1 ? '' : 's'} (${sessions} PR-linked session${sessions === 1 ? '' : 's'}${subagentNote}). $${unattributedCost.toFixed(2)} of that spend was not tied to a specific PR.${approxNote}\n`)
      return
    }
    const { describeSessions } = await import('./session-name.js')
    const rows = describeSessions(aggregateSessions(projects), projects, projectPlaces(projects))
    const { resolveWorkUnits } = await import('./work-units.js')
    const { sessionTool } = await import('./session-output.js')
    const resolution = resolveWorkUnits(projects.flatMap(project => project.sessions.map(session => ({
      sessionId: session.sessionId,
      provider: sessionTool(session),
      lineage: session.lineage,
    }))))
    if (opts.contributions) {
      const { foldContributionRows, selectContributionPart, withContributions } = await import('./session-contributions.js')
      const all = foldContributionRows(withContributions(rows, projects), resolution)
      const report = opts.id ? all.filter(row => row.sessionId === opts.id) : all
      process.stdout.write(JSON.stringify(part ? selectContributionPart(report, part) : report, null, 2) + '\n')
      return
    }
    if (opts.byWorkUnit) {
      if (opts.format === 'json') {
        process.stdout.write(renderWorkUnitJson(rows, resolution) + '\n')
        return
      }
      process.stdout.write(renderWorkUnitTable(rows, resolution) + '\n')
      return
    }
    const grouped = foldSubagentRows(rows, resolution)
    if (opts.format === 'json') {
      process.stdout.write(renderJson(grouped) + '\n')
      return
    }

    if (wantsInteractive) {
      const { runSessionsTui } = await import('./sessions-tui.js')
      await runSessionsTui(grouped, { period: opts.from || opts.to ? formatDateRangeLabel(opts.from, opts.to) : getDateRange(opts.period).label, provider: opts.provider })
      return
    }
    process.stdout.write(renderTable(grouped) + '\n')
  })

program
  .command('yield')
  .description('Track which AI spend shipped to main vs reverted, not merged yet or with no commit (experimental)')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', 'week')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--format <format>', 'Output format: text, json', 'text')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertFormat(opts.format, ['text', 'json'], 'yield')
    assertProvider(opts.provider, 'yield')
    const { computeYield, formatYieldSummary, buildYieldJsonReport } = await import('./yield.js')
    await loadPricing()
    let range: DateRange
    let label: string
    if (opts.from || opts.to) {
      try {
        range = parseDateRangeFlags(opts.from, opts.to)!
        label = formatDateRangeLabel(opts.from, opts.to)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`\n  Error: ${message}\n`)
        process.exit(1)
      }
    } else {
      ({ range, label } = getDateRange(opts.period))
    }
    if (opts.format !== 'json') {
      console.log(`\n  Analyzing yield for ${label}...\n`)
    }
    const summary = await computeYield(range, opts.provider, opts.project, opts.exclude)
    if (opts.format === 'json') {
      console.log(JSON.stringify(buildYieldJsonReport(summary, label, range), null, 2))
      return
    }
    console.log(formatYieldSummary(summary))
  })

program
  .command('lines')
  .description('Show how many of the lines your sessions committed are still on main, by the month they were written (experimental)')
  .option('--from <date>', 'Count commits from this day (YYYY-MM-DD); default: 12 calendar months, this one included')
  .option('--to <date>', 'Count commits up to this day (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--format <format>', 'Output format: text, json', 'text')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertFormat(opts.format, ['text', 'json'], 'lines')
    assertProvider(opts.provider, 'lines')
    const { computeLines, formatLines, linesRange } = await import('./lines.js')
    await loadPricing()
    let range = linesRange()
    try {
      range = parseDateRangeFlags(opts.from, opts.to) ?? range
    } catch (err) {
      console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
    if (opts.format !== 'json') console.log('\n  Reading git, this can take a few minutes...')
    const report = await computeLines(range, opts.provider, opts.project, opts.exclude)
    console.log(opts.format === 'json' ? JSON.stringify(report, null, 2) : formatLines(report))
  })

program
  .command('spend')
  .description('Emit model x project spend flow data')
  .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all, lifetime', '30days')
  .option('--from <date>', 'Custom range start (YYYY-MM-DD)')
  .option('--to <date>', 'Custom range end (YYYY-MM-DD)')
  .option('--provider <provider>', 'Filter by provider (e.g. claude, codex, grok)', 'all')
  .option('--format <format>', 'Output format: flow-json, branch-json', 'flow-json')
  .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
  .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
  .action(async (opts) => {
    assertFormat(opts.format, ['flow-json', 'branch-json'], 'spend')
    assertProvider(opts.provider, 'spend')
    const { computeSpendFlow } = await import('./spend-flow.js')
    await loadPricing()

    let range: DateRange
    if (opts.from || opts.to) {
      try {
        range = parseDateRangeFlags(opts.from, opts.to)!
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`\n  Error: ${message}\n`)
        process.exit(1)
      }
    } else {
      range = getDateRange(opts.period).range
    }

    if (opts.format === 'branch-json') {
      // Spend per canonical project x branch (the desktop "By branch" lens).
      const { computeBranchSpend } = await import('./branch-spend.js')
      console.log(JSON.stringify(await computeBranchSpend(range, opts.provider, opts.project, opts.exclude)))
      return
    }

    console.log(JSON.stringify(await computeSpendFlow(range, opts.provider, opts.project, opts.exclude)))
  })

program
  .command('antigravity-hook')
  .description('Install or remove exact Antigravity CLI usage capture')
  .argument('<action>', 'install or uninstall')
  .option('--force', 'Replace an existing custom Antigravity CLI statusLine command')
  .action(async (action: string, opts: { force?: boolean }) => {
    try {
      if (action === 'install') {
        const result = await installAntigravityStatusLineHook(!!opts.force)
        const headline = result === 'already-installed'
          ? 'Antigravity CLI usage capture is already installed.'
          : 'Antigravity CLI usage capture installed.'
        console.log(`\n  ${headline}\n  Note: this captures CLI (agy) sessions only. IDE sessions are read from .db files automatically.\n`)
        return
      }
      if (action === 'uninstall') {
        const result = await uninstallAntigravityStatusLineHook()
        console.log(result === 'not-installed'
          ? '\n  Antigravity CLI usage capture is not installed.\n'
          : result === 'restored'
            ? '\n  Antigravity CLI usage capture removed; previous statusLine restored.\n'
          : '\n  Antigravity CLI usage capture removed.\n')
        return
      }
      console.error('\n  Usage: codeburn antigravity-hook <install|uninstall>\n')
      process.exit(1)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`\n  Antigravity hook failed: ${message}\n`)
      process.exit(1)
    }
  })

program
  .command('agy-statusline-hook', { hidden: true })
  .description('Internal Antigravity CLI statusLine hook')
  .action(async () => {
    await runAgyStatusLineHook()
  })

program
  .command('mcp')
  .description('Run a Model Context Protocol server (stdio) exposing usage + savings to AI agents')
  .action(async () => {
    // stdout MUST carry only JSON-RPC; route stray logs to stderr.
    // NOTE: only console.log is guarded here. process.stdout.write is left intact
    // because the MCP StdioServerTransport relies on it for JSON-RPC output.
    console.log = ((...args: unknown[]) => process.stderr.write(args.join(' ') + '\n')) as typeof console.log
    const { startStdioServer } = await import('./mcp/server.js')
    await startStdioServer(version)
  })

program
  .command('doctor')
  .description('Per-provider detection status: paths probed, sessions found, parse health (diagnose empty or wrong numbers)')
  .option('--provider <provider>', 'Diagnose a single provider (e.g. claude, codex, opencode)', 'all')
  .option('--json', 'Output machine-readable JSON')
  .option('--no-color', 'Disable ANSI colors')
  .action(async (opts) => {
    assertProvider(opts.provider, 'doctor')
    const { collectDoctorReport, renderDoctorTable, renderDoctorJson } = await import('./doctor.js')
    const report = await collectDoctorReport(opts.provider)
    if (opts.json) {
      process.stdout.write(renderDoctorJson(report) + '\n')
      return
    }
    process.stdout.write(renderDoctorTable(report, { color: opts.color }))
  })

program
  .command('quota')
  .description('Live provider capacity: quota windows for each signed-in coding tool on this machine')
  .option('--format <format>', 'Output format: table, json', 'table')
  .option('--provider <provider>', 'Read a single provider (e.g. claude, codex, antigravity)', 'all')
  .option('--claude-profiles', 'Read each Claude config directory\'s own quota (windows-dock separate mode); without it the payload lists profiles without reading them')
  .addHelpText('after', '\nIn a terminal, the table reads the login of every listed Claude folder and shows one block per account.')
  .option('--no-color', 'Disable ANSI colors')
  .action(async (opts) => {
    const { collectQuota, quotaCommandOptions, QUOTA_PROVIDER_IDS, renderQuotaTable } = await import('./quota/index.js')
    const { awaitCredentialWrites } = await import('./quota/security.js')
    if (opts.provider !== 'all' && !QUOTA_PROVIDER_IDS.includes(opts.provider)) {
      process.stderr.write(`codeburn quota: unknown provider "${opts.provider}". Valid values: all, ${QUOTA_PROVIDER_IDS.join(', ')}.\n`)
      process.exit(1)
    }
    try {
      const json = opts.format === 'json'
      const report = await collectQuota(quotaCommandOptions({ json, claudeProfiles: opts.claudeProfiles, tty: process.stdout.isTTY === true, provider: opts.provider }))
      const out = json
        ? JSON.stringify(report, null, 2) + '\n'
        // Only Grok Bot has no row at all, when its app is not installed.
        : report.providers.length === 0 ? 'Grok Bot is not installed on this computer.\n'
        : renderQuotaTable(report, { color: opts.color }) + '\n'
      await new Promise<void>(resolve => { process.stdout.write(out, () => resolve()) })
    } finally {
      // A provider the per-provider timeout gave up on may still be between an
      // accepted token grant and the credential file it has to rewrite. That
      // token is already dead on disk, so exiting through it signs the user out.
      // In a finally because a throw anywhere above leaves through the same
      // door: one provider failing must not strand another's rotation.
      await awaitCredentialWrites()
    }
    // A keychain lookup or local-server probe abandoned by the per-provider
    // timeout keeps its child alive long past the output, so leave on purpose
    // once the output has flushed and nothing is mid-rotation.
    process.exit(0)
  })

program
  .command('claude-accounts [action] [folder] [label]')
  .description('Claude accounts `quota` shows: listed config folders and remembered accounts. The listed folders are also the ones the usage reports read. claude-accounts list, add <folder> [label], remove <folder|account> [--yes], rename <folder|account> <label>')
  .option('--yes', 'With remove: remove the default ~/.claude or the last listed folder')
  .option('--format <format>', 'With list: text, json', 'text')
  .action(async (action: string | undefined, folder: string | undefined, label: string | undefined, opts: { yes?: boolean; format: string }) => {
    const { addClaudeAccount, claudeAccountsListing, claudeAccountsReport, cleanLabel, cleanText, removeClaudeAccount, renameClaudeAccount } = await import('./quota/accounts.js')
    try {
      if ((!action || action === 'list') && opts.format === 'json') {
        console.log(JSON.stringify(await claudeAccountsReport(), null, 2))
        return
      }
      if (!action || action === 'list') {
        console.log(`\n  Claude accounts:\n${await claudeAccountsListing()}`)
      } else if (action === 'add' && folder) {
        console.log(`\n  ${await addClaudeAccount(folder, label)}`)
      } else if (action === 'remove' && folder) {
        console.log(`\n  ${await removeClaudeAccount(folder, { yes: opts.yes })}`)
      } else if (action === 'rename' && folder && label) {
        console.log(`\n  ${cleanText(await renameClaudeAccount(folder, label))} is now "${cleanLabel(label)}"`)
      } else {
        console.error('\n  Usage: codeburn claude-accounts list | add <folder> [label] | remove <folder|account> [--yes] | rename <folder|account> <label>\n')
        process.exitCode = 1
        return
      }
    } catch (err) {
      console.error(`\n  ${(err as Error).message}\n`)
      process.exitCode = 1
      return
    }
    const env = ['CLAUDE_CONFIG_DIRS', 'CLAUDE_CONFIG_DIR'].find(name => process.env[name])
    if (env) console.log(`  ${env} is set in this shell and takes the place of this list.`)
    console.log(`  Config: ${getConfigFilePath()}\n`)
  })

registerActCommands(program)
registerGuardCommands(program)
registerSyncCommands(program)
registerPluginCommands(program)

program
  .command('serve')
  .description('Run a resident query server over stdio (used by the desktop app to avoid per-fetch CLI startup cost)')
  .option('--stdio', 'Serve JSON requests over stdin/stdout')
  .option('--shared [name]', 'Hold the history for every open app (started by --stdio when it is needed)')
  .action(() => {
    // Never reached: the serve entry is dispatched before commander parses,
    // because serving needs the buildProgram factory itself. Registered so
    // `codeburn serve` appears in help and never falls through to `report`.
  })

return program
}

if (process.argv[2] === 'serve') {
  const [, , , how, name] = process.argv
  const { runStdioServe } = await import('./serve.js'), { runSharedServe } = await import('./shared-serve.js')
  // Bind the REAL exit before serving. runCaptured() replaces process.exit with
  // a throw for the duration of a request, and a request still in flight when
  // the drain bound expires never restores it - so the exit below would throw
  // instead of exiting, which is exactly the orphan this line prevents.
  const hardExit = process.exit.bind(process)
  await (how === '--shared' ? runSharedServe(buildProgram, name) : runStdioServe(buildProgram))
  // No app needs this process any longer. Exit outright: any handle that
  // outlives the transport (a watcher, a pending timer) would otherwise leave
  // this child running as an orphan for as long as the machine is up. A reading
  // it cuts short still holds its lock.
  const { exitAfterCacheCleanup } = await import('./session-cache.js')
  exitAfterCacheCleanup(0, hardExit)
} else {
  // Beat for the app watchdogs from the first moment, not just inside a parse:
  // a one-shot is also silent while it waits on another process's cold
  // hydration lock or aggregates after the parse. Never stopped; the timer is
  // unref'd and the process exits when the command does. Serve beats per
  // request instead, so it must not take this.
  startProgressKeepalive()
  const program = buildProgram()
  await registerLoadedPluginCommands(program)
  // A background Cursor sync applies its download once the command is done,
  // never under the command's own parse.
  let commandDone = () => {}
  const done = new Promise<void>(resolve => { commandDone = resolve })
  program.hook('postAction', () => commandDone())
  const { setCursorImportRunner } = await import('./cursor-sync.js')
  setCursorImportRunner(apply => done.then(apply))
  program.parse()
}
