import { homedir } from 'node:os'
import { CATEGORY_LABELS, type ProjectSummary, type SessionSummary, type TaskCategory, type DateRange } from './types.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { type PeriodData, type ProviderCost, type BreakdownArrays, type MenubarPayload, type ClaudeConfigSelector, type HydrationState, buildMenubarPayload } from './menubar-json.js'
import { type SessionCountBasis } from './session-count-label.js'
import { parseAllSessions, filterProjectsByName, mergeProjectSplits, filterProjectsByDays, filterProjectsByClaudeConfigSource, filterProjectsByIdentity, filterProjectsByDateRange, isSessionHydrationComplete, makeProjectFilter, type ProjectFilterTarget, sessionHydrationSnapshot } from './parser.js'
type ProjectFilter = (entry: ProjectFilterTarget) => boolean

import { findUnpricedModels, getFlatRateModelsConfigHash, getLocalModelSavingsConfigHash, getModelAliasesConfigHash, getPriceOverridesConfigHash, getShortModelName, isExpectedFreeModel, billableOutputTokens, modelRowKey, ownValue } from './models.js'
import { getAllProviders, safeDiscoverSessions } from './providers/index.js'
import { loadPlugins, pluginPayloadSections } from './plugins/loader.js'
import { buildLiveSessions, collectLiveSessions } from './live-sessions.js'
import { claude, getClaudeConfigDirs, getDesktopSessionsDirs } from './providers/claude.js'
import { stat } from 'node:fs/promises'
import { aggregateProjectsIntoDays, buildPeriodDataFromDays, dateKeyInTz } from './day-aggregator.js'
import { aggregateModelEfficiency, buildRetryTax, reworkByWork } from './model-efficiency.js'
import { aggregateAudit } from './audit-report.js'
import { aggregateModels } from './models-report.js'
import { aggregateModelTaskTurns, sessionDurationMinutes } from './telemetry-snapshot.js'
import { scanUserCorrections, medianTimeToFirstEditMs, aggregateFileChurn, computePricingCoverage } from './workflow-insights.js'
import { buildPrAttribution, aggregateByBranch, cleanSessionProjectLabel, foldedSessionRows, rowFinder } from './sessions-report.js'
import { scanAndDetect } from './optimize.js'
import { callBillableOutputTokens, costBasisShares, sessionBillableOutput, sessionBillableOutputTokens, inferSessionProvider, sessionTool } from './session-output.js'
import { readersOf, toolOf } from './tools.js'
import { getDateRange, shiftDay } from './cli-date.js'
import { heldHistory } from './held-history.js'
import { activityStreak } from './streak.js'
import { recapOffer, recapRange } from './recap.js'
import { getDaysInRange, ensureCacheHydrated, loadDailyCache, withProviderRederived, daysInRange, currentTzKey, cachedProjectIdentities, projectDayIdentity, emptyCache, mergeDayEntries, addSliceInto, BACKFILL_DAYS, toDateString, type DailyCache, type DailyEntry, type ProjectDayStats, type ProviderDaySlice } from './daily-cache.js'
import { buildGranularHistory, extendGranularHistory } from './granular-history.js'
import { applyClaudeIdentities, identitySplit } from './claude-identity.js'
import { spendProjectIdentity } from './spend-flow.js'
import { nameRuns } from './session-name.js'
import type { BreakdownReports } from './breakdown-block.js'
import { apart, buildOverviewBlock, daysBefore, FIRST_POSSIBLE_DAY, rangeOfDays, type OverviewBlock, type OverviewPeriod } from './overview-block.js'
import { folderNameOriginKey, isTemporaryProjectPath, linkedOriginKey, originRepoName, projectOriginKey, TEMPORARY_PROJECTS } from './git-origin.js'
import { AGGREGATE_ONLY_PROVIDER, excludeAggregateOnlyProjects, excludesAggregateOnlyProviders } from './parser.js'

// Row caps for the by-PR / by-branch payload aggregations, ranked by cost.
const TOP_BRANCHES = 15
type SubagentRow = NonNullable<BreakdownArrays['subagents']>[number]

export type ProviderSliceTotal = {
  cost: number
  calls: number
  hasUsage: boolean
  inputTokens?: number
  outputTokens?: number
  sessions?: number
  sessionCountBasis?: SessionCountBasis
  cacheReadTokens?: number
  /// True when at least one active day slice in this fold carried no
  /// per-provider cache accounting (a day finalized before the field existed).
  /// The caller uses it to keep the period total UNKNOWN rather than a partial
  /// known sum: an incomplete total must not masquerade as a complete one.
  cacheReadIncomplete?: boolean
}

/// Folds one day's provider slice into the period total. Tokens and sessions are
/// optional on the slice (a day finalized before they were cached carries
/// neither), and stay absent in the total until some day actually reports them,
/// so a consumer can tell "no breakdown" from "zero".
export function addProviderSlice(totals: Record<string, ProviderSliceTotal>, name: string, slice: ProviderDaySlice): void {
  const total = totals[name] ?? { cost: 0, calls: 0, hasUsage: false }
  total.cost += slice.cost
  total.calls += slice.calls
  total.hasUsage ||= providerSliceHasUsage(slice)
  if (slice.inputTokens !== undefined) total.inputTokens = (total.inputTokens ?? 0) + slice.inputTokens
  if (slice.outputTokens !== undefined) total.outputTokens = (total.outputTokens ?? 0) + slice.outputTokens
  // Per-day session ticks are not distinct identities. Keep the max day as a
  // lower bound; never sum occupancy across dates.
  if (slice.sessions !== undefined) total.sessions = Math.max(total.sessions ?? 0, slice.sessions)
  // Cache reads ARE per-call token counts, so they do sum across dates; only
  // the session occupancy above is a non-additive identity signal.
  if (slice.cacheReadTokens !== undefined) {
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + slice.cacheReadTokens
  } else if (providerSliceHasUsage(slice)) {
    // An active day recorded before per-provider cache accounting has no
    // cache read to contribute; an idle day (no usage) is a genuine zero and
    // leaves the total alone. Marking incomplete here lets the consumer drop
    // the partial sum rather than label it complete.
    total.cacheReadIncomplete = true
  }
  totals[name] = total
}

export function providerSliceHasUsage(slice: ProviderDaySlice): boolean {
  return slice.cost > 0
    || slice.savingsUSD > 0
    || slice.calls > 0
    || (slice.sessions ?? 0) > 0
    || (slice.inputTokens ?? 0) > 0
    || (slice.outputTokens ?? 0) > 0
    || (slice.cacheReadTokens ?? 0) > 0
    || (slice.cacheWriteTokens ?? 0) > 0
}

/// Preserve the optional cache-read contract when a provider-scoped durable
/// query projects a day down to one provider. `sliceDayToProvider` keeps the
/// original provider slice under `day.providers`, while the day-level numeric
/// fields use zero-compatible legacy defaults for the older aggregates. The
/// provider detail must inspect that slice directly or an active legacy row
/// with no cache field would become a fabricated known zero.
function cacheReadForProviderDays(days: DailyEntry[], provider: string): Pick<ProviderSliceTotal, 'cacheReadTokens' | 'cacheReadIncomplete'> {
  let cacheReadTokens = 0
  let hasCacheReadValue = false
  let cacheReadIncomplete = false
  for (const day of days) {
    const slice = day.providers[provider]
    if (!slice) continue
    // An explicit zero is a real known value even when the rest of the slice
    // is idle (for example, a configured provider with a finalized zero row).
    // Check field presence before the activity predicate so scoped queries do
    // not turn that contract value into unknown.
    if (slice.cacheReadTokens !== undefined) {
      cacheReadTokens += slice.cacheReadTokens
      hasCacheReadValue = true
      continue
    }
    if (!providerSliceHasUsage(slice)) continue
    cacheReadIncomplete = true
  }
  return {
    ...(hasCacheReadValue ? { cacheReadTokens } : {}),
    ...(cacheReadIncomplete ? { cacheReadIncomplete: true } : {}),
  }
}


export function buildPeriodData(label: string, projects: ProjectSummary[]): PeriodData {
  const sessions = projects.flatMap(p => p.sessions)
  const catTotals: Record<string, { turns: number; cost: number; savingsUSD: number; editTurns: number; oneShotTurns: number }> = {}
  const modelTotals: Record<string, {
    calls: number
    cost: number
    savingsUSD: number
    estimatedCostUSD: number
    tokens: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    providers: Set<string>
  }> = Object.create(null)
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0

  for (const sess of sessions) {
    inputTokens += sess.totalInputTokens
    // Per-model output uses the same billable-output rule as the headline:
    // reasoning tokens are added only where the provider reports them
    // separately from output (never twice where output already includes
    // them, #1075). modelBreakdown's raw token counters cannot be summed
    // for display without it. A bucket no surviving call maps to falls
    // back to its own counters under the session's provider.
    //
    // One walk yields both: the headline total and the per-model split come
    // out of the same pass over this session's assistant calls.
    const { total: sessionOut, byModel: sessionModelOut } = sessionBillableOutput(sess)
    outputTokens += sessionOut
    cacheReadTokens += sess.totalCacheReadTokens
    cacheWriteTokens += sess.totalCacheWriteTokens
    for (const [cat, d] of Object.entries(sess.categoryBreakdown)) {
      if (!catTotals[cat]) catTotals[cat] = { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
      catTotals[cat].turns += d.turns
      catTotals[cat].cost += d.costUSD
      catTotals[cat].savingsUSD += d.savingsUSD
      catTotals[cat].editTurns += d.editTurns
      catTotals[cat].oneShotTurns += d.oneShotTurns
    }
    const sessProvider = inferSessionProvider(sess)
    for (const [model, d] of Object.entries(sess.modelBreakdown)) {
      if (!Object.hasOwn(modelTotals, model)) modelTotals[model] = { calls: 0, cost: 0, savingsUSD: 0, estimatedCostUSD: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, providers: new Set<string>() }
      const acc = modelTotals[model]
      acc.calls += d.calls
      acc.cost += d.costUSD
      acc.savingsUSD += d.savingsUSD
      acc.estimatedCostUSD += d.estimatedCostUSD ?? 0
      acc.tokens += d.tokens.inputTokens + d.tokens.outputTokens + d.tokens.cacheReadInputTokens + d.tokens.cacheCreationInputTokens
      acc.inputTokens += d.tokens.inputTokens
      acc.outputTokens += ownValue(sessionModelOut, model) ?? billableOutputTokens(sessProvider, d.tokens.outputTokens, d.tokens.reasoningTokens)
      acc.cacheReadTokens += d.tokens.cacheReadInputTokens
      acc.cacheWriteTokens += d.tokens.cacheCreationInputTokens
      acc.providers.add(sessProvider)
    }
  }

  const singleProviderOf = (providers: ReadonlySet<string>): string | undefined =>
    providers.size === 1 ? [...providers][0] : undefined
  const unpricedModels = findUnpricedModels(Object.entries(modelTotals)
    .map(([model, d]) => ({ model, calls: d.calls, cost: d.cost, tokens: d.tokens, provider: singleProviderOf(d.providers) })))
  const costBearingCalls = Object.entries(modelTotals)
    .reduce((s, [model, d]) => s + (model === '<synthetic>' || isExpectedFreeModel(model, singleProviderOf(d.providers)) ? 0 : d.calls), 0)
  const unpricedCalls = unpricedModels.reduce((s, m) => s + m.calls, 0)
  const corrections = scanUserCorrections(projects)

  return {
    label,
    cost: projects.reduce((s, p) => s + p.totalCostUSD, 0),
    savingsUSD: projects.reduce((s, p) => s + p.totalSavingsUSD, 0),
    estimatedCostUSD: projects.reduce((s, p) => s + (p.totalEstimatedCostUSD ?? 0), 0),
    costBasis: costBasisShares(sessions.flatMap(sess => sess.turns.flatMap(turn => turn.assistantCalls))),
    calls: projects.reduce((s, p) => s + p.totalApiCalls, 0),
    sessions: uniqueCanonicalSessionCountFromProjects(projects),
    sessionCountBasis: 'identity',
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    categories: Object.entries(catTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([cat, d]) => ({ name: CATEGORY_LABELS[cat as TaskCategory] ?? cat, rawCategory: cat, ...d })),
    models: Object.entries(modelTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([name, d]) => {
        const provider = singleProviderOf(d.providers)
        return {
          name,
          ...(provider ? { provider } : {}),
          calls: d.calls,
          cost: d.cost,
          savingsUSD: d.savingsUSD,
          estimatedCostUSD: d.estimatedCostUSD,
          inputTokens: d.inputTokens,
          outputTokens: d.outputTokens,
          cacheReadTokens: d.cacheReadTokens,
          cacheWriteTokens: d.cacheWriteTokens,
        }
      }),
    unpricedModels,
    workflow: {
      corrections: corrections.corrections,
      correctionRate: corrections.correctionRate,
      medianTimeToFirstEditMs: medianTimeToFirstEditMs(projects),
      medianPromptToFirstEditMs: medianTimeToFirstEditMs(projects, true),
    },
    topReworkedFiles: aggregateFileChurn(projects),
    pricingCoverage: computePricingCoverage(costBearingCalls, unpricedCalls),
  }
}

export function getDailyCacheConfigHash(): string {
  const savingsHash = getLocalModelSavingsConfigHash()
  const overridesHash = getPriceOverridesConfigHash()
  const flatRateHash = getFlatRateModelsConfigHash()
  return `localModelSavings=${savingsHash}\u0002priceOverrides=${overridesHash}\u0002flatRateModels=${flatRateHash}\u0002modelAliases=${getModelAliasesConfigHash()}`
}

function hydrateCacheFrom(parse: (range: DateRange) => Promise<ProjectSummary[]>): Promise<DailyCache> {
  return ensureCacheHydrated(
    parse,
    aggregateProjectsIntoDays,
    getDailyCacheConfigHash(),
    // Never finalize the daily history off a partial (interrupted) session
    // hydration — that is what froze empty older days into the chart.
    isSessionHydrationComplete,
    // On a tz-change re-derive the same parse is re-aggregated under the old
    // tzKey so carried slices can be reduced by the turns that re-bucketed
    // across local midnight (issue #770).
    (projects, tz) => aggregateProjectsIntoDays(projects, (iso) => dateKeyInTz(iso, tz)),
  )
}

async function hydrateCache(): Promise<DailyCache> {
  const held = heldHistory()
  if (held) return held.dailyCache()
  try {
    // The cache writer seals whole days, gateway slice included: a past
    // day's aggregate row can never be fetched again, so the opt-in has to
    // work retroactively off what was stored.
    return await hydrateCacheFrom((range) => parseAllSessions(range, 'all', { includeAggregateOnly: true }))
  } catch (err) {
    // Previously swallowed silently, which turned any backfill failure into an
    // empty trend/history with no signal (issue #441). Per-file parse errors no
    // longer reach here (they're isolated in parseProviderSources), so anything
    // that does is exceptional and worth surfacing.
    process.stderr.write(
      `codeburn: daily history backfill failed; the trend chart may be incomplete. ` +
      `${err instanceof Error ? err.message : String(err)}\n`
    )
    return emptyCache()
  }
}

/// The days a full read counts: a year back, up to yesterday.
function savedDaysRange(now: Date): DateRange {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return { start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS), end: new Date(midnight.getTime() - 1) }
}

/// A provider-scoped read loads the cache as-is, except when a full report
/// would re-derive that provider's days first: the cache still owes it a
/// re-derive, or the zone changed since the cache was written. Then its slices
/// are re-derived in memory from its own parse over the backfill window, the
/// same way, and nothing is written.
export async function loadDailyCacheForProvider(provider: string): Promise<DailyCache> {
  const held = heldHistory()
  if (held) return held.dailyCache()
  let cache = await loadDailyCache()
  const pending = readersOf(provider).filter(id => cache.pendingRederive?.includes(id))
  const oldTz = cache.tzKey
  const tzChanged = oldTz !== undefined && oldTz !== currentTzKey()
  if (pending.length === 0 && !tzChanged) return cache
  const now = new Date()
  const range = savedDaysRange(now)
  const providers = pending.length > 0 && provider === 'cursor-agent' ? [provider, 'cursor'] : [provider]
  const parse = async (r: DateRange) => (await Promise.all(providers.map(p => parseAllSessions(r, p, { includeAggregateOnly: true })))).flat()
  const freshDays = daysInRange(aggregateProjectsIntoDays(await parse(range)), range)
  const tzChange = tzChanged ? {
    daysUnderOldTz: aggregateProjectsIntoDays(await parse({ start: range.start, end: now }), (iso) => dateKeyInTz(iso, oldTz)),
    sameConfig: cache.savingsConfigHash === getDailyCacheConfigHash(),
  } : undefined
  for (const id of tzChange ? readersOf(provider) : pending) {
    cache = await withProviderRederived(cache, id, freshDays, pending.includes(id), tzChange)
  }
  return cache
}

/**
 * Finish the existing durable day cache from an already-normalized lifetime
 * session index. The parser callback is only a range projection of `projects`:
 * no source discovery, transcript read, or session-cache parse is repeated.
 *
 * With `isLifetime` false `projects` are only the newest part. They fill the
 * days that are not saved yet, in memory. Saving them would mark the file as
 * unfinished, and the lifetime pass would then let sealed days shrink.
 */
export async function hydrateDailyCacheFromNormalizedProjects(projects: ProjectSummary[], isLifetime = true): Promise<DailyCache> {
  if (isLifetime) return hydrateCacheFrom((range) => Promise.resolve(filterProjectsByDateRange(projects, range)))
  const cache = await loadDailyCache(), range = savedDaysRange(new Date())
  const days = daysInRange(aggregateProjectsIntoDays(filterProjectsByDateRange(projects, range)), range)
  return { ...cache, days: mergeDayEntries(daysInRange(cache.days, { start: new Date(0), end: range.end }), days, false) }
}

/// The `hydration` block is emitted ONLY inside the resident serve child, which
/// sets this marker on itself at startup. That is the whole one-shot safety
/// rule in one place: a one-shot CLI process never sets it, so `--format
/// menubar-json` from a spawn (including the desktop app's spawn fallback, the
/// Swift menubar, and `codeburn web`) is byte-identical to before and can never
/// carry a partial-data label — it has no second poll to converge with.
export const SERVE_HYDRATION_ENV = 'CODEBURN_SERVE_HYDRATION'

function hydrationStateFor(hydration: ReturnType<typeof sessionHydrationSnapshot> | undefined, range: DateRange): HydrationState | undefined {
  if (process.env[SERVE_HYDRATION_ENV] !== '1' || !hydration) return undefined
  // Emitted only while incomplete: absence means complete (the rule one-shot
  // consumers already live by), and a warm serve payload stays byte-identical
  // to the spawned one-shot — the upgrade-path gate asserts exactly that.
  if (hydration.complete) return undefined
  return {
    complete: hydration.complete,
    indexedFiles: hydration.indexedFiles,
    totalFiles: hydration.indexedFiles + hydration.pendingFiles,
    ...(heldHistory()?.covers(range.start) ? { wholePeriod: true as const } : {}),
  }
}

export type PeriodInfo = { range: DateRange; label: string }
export type AggregateOpts = {
  provider?: string
  project?: string[]
  exclude?: string[]
  daysSelection?: { range: DateRange; label: string; days: Set<string> } | null
  optimize?: boolean
  claudeConfigSourceId?: string | null
  /// Resolved Claude account hashes. Scopes every figure to those accounts'
  /// surviving sessions, since the day cache carries no identity.
  identity?: string[]
  /// Build the granular per-bucket timeline (`history.timeline`). Defaults to
  /// true. The desktop app never renders it, so it passes `--no-timeline` to
  /// skip the buildGranularHistory pass on every menubar poll.
  timeline?: boolean
  /// Build `current.pullRequests`. Defaults to true; the desktop Overview poll
  /// passes `--no-pull-requests` and asks for the list only on its own page.
  pullRequests?: boolean
  /// Build `overview`, everything the desktop Overview draws. Off by default:
  /// it reads the period before this one as well. 'month' holds this month
  /// against the same days of the last one, not against the days before it.
  overview?: boolean | 'month'
  /// With `overview`: also what is in every name of every split. The desktop
  /// Breakdown page asks for it.
  breakdown?: boolean
}

type ConfigOption = { id: string; label: string; path: string }

function buildSelector(byId: Map<string, ConfigOption>, selectedId?: string | null): ClaudeConfigSelector | undefined {
  const options = [...byId.values()].sort((a, b) => a.label.localeCompare(b.label))
  if (options.length <= 1) return undefined
  const validSelectedId = selectedId && options.some(option => option.id === selectedId) ? selectedId : null
  return { selectedId: validSelectedId, options, reports: true }
}

// Complete option list including configs with NO data in the period (so the
// user can still switch to one to confirm it is $0). Only worth the extra
// Claude discovery walk when the user actually has multiple config dirs; a
// single-config user can never have a >1 selector, so skip it and let the
// project-derived path (which also surfaces a Claude Desktop bucket with data)
// stand.
async function claudeConfigSelector(projects: ProjectSummary[], selectedId?: string | null): Promise<ClaudeConfigSelector | undefined> {
  const byId = new Map<string, ConfigOption>()
  for (const session of projects.flatMap(project => project.sessions)) {
    const source = session.source
    if (source?.kind !== 'claude-config' && source?.kind !== 'claude-desktop') continue
    if (!byId.has(source.id)) byId.set(source.id, { id: source.id, label: source.label, path: source.path })
  }
  // The discovery walk lists sources that have no data in the period (so an
  // idle config or Claude Desktop is still selectable). Only worth it when a
  // second source is possible: more than one config dir, or a Claude Desktop
  // sessions dir exists. A plain single-config user skips it entirely.
  const desktopExists = (
    await Promise.all(
      getDesktopSessionsDirs().map(dir => stat(dir).then(s => s.isDirectory()).catch(() => false)),
    )
  ).some(Boolean)
  if ((await getClaudeConfigDirs()).length > 1 || desktopExists) {
    for (const source of await claude.discoverSessions()) {
      if (
        (source.sourceKind !== 'claude-config' &&
          source.sourceKind !== 'claude-desktop' &&
          source.sourceKind !== 'claude-desktop-ledger') ||
        !source.sourceId ||
        !source.sourceLabel ||
        !source.sourcePath
      ) continue
      if (!byId.has(source.sourceId)) byId.set(source.sourceId, { id: source.sourceId, label: source.sourceLabel, path: source.sourcePath })
    }
  }
  return buildSelector(byId, selectedId)
}

/** The sessions of one Claude config, or null for an id that none has. Such an id limits nothing in `status` either. */
export async function claudeConfigProjects(range: DateRange, sourceId: string): Promise<ProjectSummary[] | null> {
  const projects = await parseAllSessions(range, 'claude')
  const id = (await claudeConfigSelector(projects, sourceId))?.selectedId
  return id ? filterProjectsByClaudeConfigSource(projects, id) : null
}

/// `d.models` keys by the raw provider id (day-aggregator), same as
/// PeriodData.models — buildTopModels (menubar-json.ts) already merges those
/// into display names for `current.topModels`. Merge here too, so
/// `history.daily[].topModels` (the Spend/Trend charts) cannot disagree with
/// it or with `codeburn models` about what counts as one model (#1239). Raw
/// ids that collapse into one row are kept as `rawModels` so a cached vs
/// uncached route stays visible.
export function mergeDayModelsByDisplayName(
  models: DailyEntry['models'],
  providers?: DailyEntry['providers'],
): Array<{
  name: string
  cost: number
  savingsUSD: number
  calls: number
  inputTokens: number
  outputTokens: number
  rawModels: string[]
}> {
  const merged = new Map<string, { cost: number; savingsUSD: number; calls: number; inputTokens: number; outputTokens: number; rawModels: string[] }>()
  for (const [raw, m] of Object.entries(models)) {
    if (raw === '<synthetic>') continue
    let onlyProvider: string | undefined
    if (providers) {
      const owners = Object.entries(providers)
        .filter(([, slice]) => slice.models && Object.hasOwn(slice.models, raw))
        .map(([prov]) => prov)
      if (owners.length === 1) onlyProvider = owners[0]
    }
    const name = modelRowKey(raw, undefined, onlyProvider)
    const acc = merged.get(name) ?? { cost: 0, savingsUSD: 0, calls: 0, inputTokens: 0, outputTokens: 0, rawModels: [] }
    acc.cost += m.cost
    acc.savingsUSD += m.savingsUSD ?? 0
    acc.calls += m.calls
    acc.inputTokens += m.inputTokens
    acc.outputTokens += m.outputTokens
    if (!acc.rawModels.includes(raw)) acc.rawModels.push(raw)
    merged.set(name, acc)
  }
  return [...merged.entries()].map(([name, d]) => ({ name, ...d }))
}

function dailyEntriesToHistory(days: ReturnType<typeof aggregateProjectsIntoDays>): MenubarPayload['history']['daily'] {
  return days.map(d => {
    const topModels = mergeDayModelsByDisplayName(d.models, d.providers)
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 5)
      .map(m => ({
        name: m.name,
        cost: m.cost,
        savingsUSD: m.savingsUSD,
        calls: m.calls,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        ...(m.rawModels.length > 1 ? { rawModels: m.rawModels } : {}),
      }))
    return {
      date: d.date,
      cost: d.cost,
      savingsUSD: d.savingsUSD,
      calls: d.calls,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens,
      cacheWriteTokens: d.cacheWriteTokens,
      topModels,
    }
  })
}

function sumSlices(slices: ProviderDaySlice[]): ProviderDaySlice | undefined {
  if (slices.length < 2) return slices[0]
  const sum = slices.slice(1).reduce(addSliceInto, structuredClone(slices[0]!))
  // One slice from before per-provider cache accounting leaves the sum's unknown.
  if (slices.some(slice => slice.cacheReadTokens === undefined && providerSliceHasUsage(slice))) delete sum.cacheReadTokens
  return sum
}

/// The day with its slices under the tools they are shown as.
function dayByTool(day: DailyEntry): DailyEntry {
  const tools = new Set(Object.keys(day.providers).map(toolOf))
  return { ...day, providers: Object.fromEntries([...tools].map(tool => [tool, sumSlices(slicesOf(day, tool))!])) }
}

function slicesOf(day: DailyEntry, provider: string): ProviderDaySlice[] {
  return readersOf(provider).filter(id => Object.hasOwn(day.providers, id)).map(id => day.providers[id]!)
}

function costWithoutProject(day: DailyEntry, provider: string): number {
  if (provider === 'all') return day.projects ? 0 : day.cost
  return slicesOf(day, provider).reduce((sum, slice) => sum + (!day.projects || !slice.projects ? slice.cost : 0), 0)
}

/// Collapse a day to a single provider's slice, promoting the slice's totals to
/// the day-level fields buildPeriodDataFromDays reads. A day with no slice for
/// the provider becomes a zero day (so the date is still present but contributes
/// nothing). The `carried` flag is inherited so a per-provider total can still
/// account for expired-source days.
function sliceDayToProvider(day: DailyEntry, provider: string): DailyEntry {
  const s = sumSlices(slicesOf(day, provider))
  if (!s) {
    return {
      date: day.date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
      ...(day.carried ? { carried: true as const } : {}),
    }
  }
  return {
    date: day.date,
    cost: s.cost,
    savingsUSD: s.savingsUSD ?? 0,
    calls: s.calls,
    sessions: s.sessions ?? 0,
    inputTokens: s.inputTokens ?? 0,
    outputTokens: s.outputTokens ?? 0,
    cacheReadTokens: s.cacheReadTokens ?? 0,
    cacheWriteTokens: s.cacheWriteTokens ?? 0,
    editTurns: s.editTurns ?? 0,
    oneShotTurns: s.oneShotTurns ?? 0,
    models: s.models ?? {},
    categories: s.categories ?? {},
    providers: Object.fromEntries(readersOf(provider).filter(id => Object.hasOwn(day.providers, id)).map(id => [id, day.providers[id]!])),
    ...(s.projects ? { projects: s.projects } : {}),
    ...(day.carried ? { carried: true as const } : {}),
  }
}

/// Same rule as the parse-level corpus filter (see AGGREGATE_ONLY_PROVIDER in
/// parser.ts), applied to day entries. The parse filter cannot be used on the
/// paths below: they derive the day entries the daily cache seals, which must
/// keep the gateway slice — it can never be re-fetched for a past day — so the
/// provider is held out of the day's TOTALS here while its slice survives.
export const excludesGatewayFromTotals = excludesAggregateOnlyProviders

/// The complement of `sliceDayToProvider`: the day with one provider's slice
/// subtracted out of every day-level rollup buildPeriodDataFromDays reads,
/// while the slice itself stays under `day.providers` so the provider still
/// reports its own (clearly labelled) total.
///
/// Read-side only. The daily cache seals the whole day including the gateway
/// slice, so flipping `includeGatewayInTotals` re-includes sealed days with no
/// re-fetch — which matters because a gateway row cannot be re-derived from
/// anything on disk.
export function excludeProviderFromDay(day: DailyEntry, provider: string): DailyEntry {
  const s = Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  if (!s) return day
  // Clamped: a slice adopted from a cache generation that recorded more than
  // the day-level field can account for must leave a zero, never a negative
  // headline.
  const sub = (total: number, part: number | undefined): number => Math.max(0, total - (part ?? 0))

  const models: DailyEntry['models'] = {}
  for (const [key, m] of Object.entries(day.models)) {
    const mine = s.models?.[key]
    const left = {
      calls: sub(m.calls, mine?.calls),
      cost: sub(m.cost, mine?.cost),
      savingsUSD: sub(m.savingsUSD ?? 0, mine?.savingsUSD),
      inputTokens: sub(m.inputTokens, mine?.inputTokens),
      outputTokens: sub(m.outputTokens, mine?.outputTokens),
      cacheReadTokens: sub(m.cacheReadTokens, mine?.cacheReadTokens),
      cacheWriteTokens: sub(m.cacheWriteTokens, mine?.cacheWriteTokens),
    }
    // A model id the gateway shares with a locally-parsed provider keeps its
    // remainder; one only the gateway saw drops out of the row list entirely.
    if (Object.values(left).some(v => v > 0)) models[key] = left
  }

  // The provider's own synthetic project ("Vercel AI Gateway") must leave the
  // day's project split too, or `buildPayloadProjects` and the JSON
  // `projects[]` would list spend the headline beside them does not count.
  const projects: DailyEntry['projects'] = day.projects ? {} : undefined
  if (day.projects && projects) {
    for (const [key, p] of Object.entries(day.projects)) {
      const mine = s.projects?.[key]
      const left = {
        cost: sub(p.cost, mine?.cost),
        calls: sub(p.calls, mine?.calls),
        savingsUSD: sub(p.savingsUSD ?? 0, mine?.savingsUSD),
        sessions: sub(p.sessions ?? 0, mine?.sessions),
      }
      if (Object.values(left).some(v => v > 0)) {
        Object.defineProperty(projects, key, {
          value: { ...left, ...(p.path ? { path: p.path } : {}), ...(p.originKey ? { originKey: p.originKey } : {}) },
          enumerable: true, writable: true, configurable: true,
        })
      }
    }
  }

  const categories: DailyEntry['categories'] = {}
  for (const [key, c] of Object.entries(day.categories)) {
    const mine = s.categories?.[key]
    const left = {
      turns: sub(c.turns, mine?.turns),
      cost: sub(c.cost, mine?.cost),
      savingsUSD: sub(c.savingsUSD ?? 0, mine?.savingsUSD),
      editTurns: sub(c.editTurns, mine?.editTurns),
      oneShotTurns: sub(c.oneShotTurns, mine?.oneShotTurns),
    }
    if (Object.values(left).some(v => v > 0)) categories[key] = left
  }

  return {
    ...day,
    cost: sub(day.cost, s.cost),
    savingsUSD: sub(day.savingsUSD, s.savingsUSD),
    calls: sub(day.calls, s.calls),
    sessions: sub(day.sessions, s.sessions),
    inputTokens: sub(day.inputTokens, s.inputTokens),
    outputTokens: sub(day.outputTokens, s.outputTokens),
    cacheReadTokens: sub(day.cacheReadTokens, s.cacheReadTokens),
    cacheWriteTokens: sub(day.cacheWriteTokens, s.cacheWriteTokens),
    editTurns: sub(day.editTurns, s.editTurns),
    oneShotTurns: sub(day.oneShotTurns, s.oneShotTurns),
    models,
    categories,
    ...(projects ? { projects } : {}),
  }
}

/// `days` read for totals, with the aggregate-only provider held out when the
/// scope and the opt-in say so. The provider slices survive untouched, so the
/// provider list built from the same day set still reports the full amount.
export function excludeGatewayFromDays(days: DailyEntry[], providerFilter: string): DailyEntry[] {
  if (!excludesGatewayFromTotals(providerFilter)) return days
  return days.map(day => excludeProviderFromDay(day, AGGREGATE_ONLY_PROVIDER))
}

/// What the caller's day set is NOT counting, so every surface can show the
/// gateway once, clearly labelled. All zero whenever nothing is excluded.
export type ExcludedGatewayTotals = { costUSD: number; calls: number; tokens: number }

export function excludedGatewayTotals(days: DailyEntry[], providerFilter: string): ExcludedGatewayTotals {
  const totals: ExcludedGatewayTotals = { costUSD: 0, calls: 0, tokens: 0 }
  if (!excludesGatewayFromTotals(providerFilter)) return totals
  for (const day of days) {
    const s = Object.hasOwn(day.providers, AGGREGATE_ONLY_PROVIDER) ? day.providers[AGGREGATE_ONLY_PROVIDER] : undefined
    if (!s) continue
    totals.costUSD += s.cost
    totals.calls += s.calls
    totals.tokens += (s.inputTokens ?? 0) + (s.outputTokens ?? 0) + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0)
  }
  return totals
}

/// Overlay surviving provider-scoped source data onto the durable all-provider
/// cache without touching unrelated providers. The result is provider-sliced so
/// headline and history consumers cannot accidentally count unrelated providers.
///
/// A settled day's sources age off disk continuously, so a fresh
/// provider-scoped parse of a historical date is a LOWER BOUND, not a
/// correction. Setting it unconditionally (what this did) replaced finalized
/// cache days with whatever the shrunken parse could still see, so the scoped
/// view reported a fraction of the day the all-provider view served off the
/// same cache.
///
/// The rule is therefore: fresh may FILL a (date, provider) the cache lacks,
/// and wins on any day still inside the settle window, but it may never SHRINK
/// a settled day the cache already holds. That is exactly mergeDayEntries with
/// guardPartialSurvival, whose argument order matters: `fresh` is primary and
/// the cache baseline is secondary, so the guard reads the shrink in the
/// direction it expects. Filling still has to work, because on a cold cache
/// the scoped parse is the only source a historical day has.
export function overlayProviderDaySlices(
  baseline: DailyEntry[],
  fresh: DailyEntry[],
  provider: string,
): DailyEntry[] {
  const freshSliced = fresh
    .filter(day => slicesOf(day, provider).length > 0)
    .map(day => sliceDayToProvider(day, provider))
  const sliced = baseline.map(day => sliceDayToProvider(day, provider))
  return mergeDayEntries(freshSliced, sliced, false, undefined, true)
}

/// `path` is absent on entries whose sessions were gone before it could be
/// recorded; the name is then all there is to match on, as it is for the
/// display layers.
function sumMatchingProjects(
  projects: Record<string, ProjectDayStats>,
  matches: ProjectFilter,
): { cost: number; calls: number; savingsUSD: number; sessions: number; projects: Record<string, ProjectDayStats>; matched: number } {
  const out = { cost: 0, calls: 0, savingsUSD: 0, sessions: 0, projects: {} as Record<string, ProjectDayStats>, matched: 0 }
  for (const [name, p] of Object.entries(projects)) {
    if (!matches(projectDayIdentity(name, p))) continue
    out.cost += p.cost
    out.calls += p.calls
    out.savingsUSD += p.savingsUSD ?? 0
    out.sessions += p.sessions ?? 0
    out.matched += 1
    Object.defineProperty(out.projects, name, { value: p, enumerable: true, writable: true, configurable: true })
  }
  return out
}

/// Collapse a day to the slice matching the active --project/--exclude filters,
/// the project-level counterpart of sliceDayToProvider. Without this a
/// project-filtered headline counted every historical day WHOLE — excluded
/// projects included — while every detail panel (By Project / By Activity / By
/// Model, all built from the name-filtered live parse) left them out, so the two
/// could not be reconciled.
///
/// `DailyEntry.projects` (cache v15+) carries cost/calls/savingsUSD/sessions per
/// project, so those four are recomputed EXACTLY. The day's tokens, models and
/// categories have no per-project split to slice, so they are dropped here
/// rather than reported as if they belonged to the surviving projects;
/// buildDurablePeriod refills them from the project-filtered live parse, which
/// is exact for every session that still exists.
///
/// A day recorded before v15 has no `projects` at all and nothing can
/// reconstruct one once the sources are gone. Such a day cannot be attributed to
/// any project, so it contributes nothing to a project-filtered total and its
/// cost is surfaced as `unattributedCostUSD` instead of being silently folded in
/// (understating with a stated figure beats overstating with excluded spend).
export function sliceDayToProject(day: DailyEntry, matches: ProjectFilter): DailyEntry {
  const zeroDay = (): DailyEntry => ({
    date: day.date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
    ...(day.carried ? { carried: true as const } : {}),
  })
  if (!day.projects) return zeroDay()
  const totals = sumMatchingProjects(day.projects, matches)
  if (totals.matched === 0) return zeroDay()

  // Provider slices carry their own per-project split, so `--provider X` on top
  // of a project filter stays consistent with the day-level slice. A slice
  // adopted from a pre-v15 cache has no split and is dropped for the same
  // reason the day-level one is.
  const providers: Record<string, ProviderDaySlice> = {}
  for (const [name, slice] of Object.entries(day.providers)) {
    if (!slice.projects) continue
    const sliced = sumMatchingProjects(slice.projects, matches)
    if (sliced.matched === 0) continue
    Object.defineProperty(providers, name, {
      value: { cost: sliced.cost, calls: sliced.calls, savingsUSD: sliced.savingsUSD, sessions: sliced.sessions, projects: sliced.projects },
      enumerable: true, writable: true, configurable: true,
    })
  }

  return {
    date: day.date,
    cost: totals.cost,
    savingsUSD: totals.savingsUSD,
    calls: totals.calls,
    sessions: totals.sessions,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {},
    providers,
    projects: totals.projects,
    ...(day.carried ? { carried: true as const } : {}),
  }
}

/// The durable day set behind a period's headline: historical days from the
/// carry-forward cache (up to yesterday, INCLUDING days whose session files have
/// expired) unioned with today parsed live, then narrowed to the requested range
/// and (when given) the heatmap day selection. Identical construction to the
/// menubar's all-provider headline — this IS that construction, extracted.
///
/// `sliceHistorical` narrows the cache-sourced days only. Today's days come from
/// a parse the caller already name-filtered, so re-slicing them would be a no-op
/// at best and could only lose data the filter meant to keep.
function unionDaysForPeriod(
  cache: DailyCache,
  todayAllDays: DailyEntry[],
  periodInfo: PeriodInfo,
  daysSelection: Set<string> | null,
  sliceHistorical?: (day: DailyEntry) => DailyEntry,
  /// Historical days from the parse this period already ran. They are evidence
  /// about the same dates the cache is answering for, so where one explains
  /// more of a day than the other, that one is used (#1217).
  liveHistoricalDays: DailyEntry[] = [],
): DailyEntry[] {
  const now = new Date()
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const historicalRangeEndStr = rangeEndStr < yesterdayStr ? rangeEndStr : yesterdayStr
  const cacheDays = rangeStartStr <= historicalRangeEndStr
    ? getDaysInRange(cache, rangeStartStr, historicalRangeEndStr)
    : []
  // Apply the day selection BEFORE slicing so a day the heatmap filtered out
  // never reaches the slicer (which tallies what it could not attribute).
  const selectedCacheDays = daysSelection ? cacheDays.filter(d => daysSelection.has(d.date)) : cacheDays
  const historicalDays = sliceHistorical ? selectedCacheDays.map(d => sliceHistorical(d)) : selectedCacheDays
  // A cached day is derived once and then frozen behind the watermark, so a
  // derivation that missed sources stays the answer forever — the Overview
  // headline reading below the live panels beneath it (#1217). This run already
  // parsed these dates. Reconcile the two per (date, provider), keeping
  // whichever explains MORE calls: a cached day whose transcripts have expired
  // still wins (nothing live can outbid it), and an under-read cached row stops
  // suppressing evidence that is sitting on disk. Only dates the cache already
  // holds are reconciled, and a past date the cache has no row for at all is
  // filled from the live day, as the provider-scoped overlay does: otherwise
  // one provider could total more than all providers. The cache day's own
  // `carried` flag is the only provenance there is: re-flagging here would mark
  // every date the live parse agrees on (the common case) as preserved from
  // expired logs.
  // Only days a live slice could actually win are handed to the merge. On a
  // healthy cache that is none, so the lifetime period skips cloning every day
  // it holds — and a date the cache already explains is passed through as the
  // cache wrote it rather than rebuilt from a live day it would have to
  // reconstruct back to the same numbers.
  const cachedByDate = new Map(historicalDays.map(d => [d.date, d]))
  const liveForCachedDates = liveHistoricalDays.filter(d => {
    if (daysSelection && !daysSelection.has(d.date)) return false
    if (d.date < rangeStartStr || d.date > historicalRangeEndStr) return false
    const cached = cachedByDate.get(d.date)
    if (cached == null) return true
    return Object.entries(d.providers).some(
      ([provider, slice]) => slice.calls > (Object.hasOwn(cached.providers, provider) ? cached.providers[provider].calls : 0),
    )
  })
  const reconciledDays = liveForCachedDates.length > 0
    ? mergeDayEntries(liveForCachedDates, historicalDays, false, undefined, 'prefer-richer')
    : historicalDays
  const todayInRange = todayAllDays.filter(d => d.date >= rangeStartStr && d.date <= rangeEndStr)
  const unfiltered = [...reconciledDays, ...todayInRange].sort((a, b) => a.date.localeCompare(b.date))
  return daysSelection ? unfiltered.filter(d => daysSelection.has(d.date)) : unfiltered
}

export type IndexedDurableOverview = {
  cost: number
  savingsUSD: number
  calls: number
  sessions: number
  sessionCountBasis?: SessionCountBasis
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  carriedCostUSD: number
  excludedGateway: ExcludedGatewayTotals
}

/**
 * Project a dashboard headline from one normalized lifetime index. Existing
 * durable cache days remain authoritative (so expired transcripts do not
 * disappear); normalized days fill only dates the durable cache does not yet
 * contain, which is the cold first-index case. A provider-scoped index
 * overlays its days the way buildDurablePeriod does. Today always comes from
 * the live normalized index. No parser is called here.
 */
export function buildDurableOverviewFromNormalizedIndex(
  periodInfo: PeriodInfo,
  normalizedProjects: ProjectSummary[],
  cache: DailyCache,
  opts: AggregateOpts = {},
): IndexedDurableOverview {
  const pf = opts.provider ?? 'all'
  const hasProjectFilter = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
  const matchesFilter = makeProjectFilter(opts.project, opts.exclude)
  const filteredProjects = filterProjectsByName(normalizedProjects, opts.project ?? [], opts.exclude ?? [])
  // Detail/enrichment population only: same exclusion as the headline below,
  // while `normalizedDays` keeps the whole corpus so the day entries (and the
  // durable cache they fill) still carry the gateway slice.
  const scanProjects = excludeAggregateOnlyProjects(filterProjectsByDateRange(filteredProjects, periodInfo.range), pf)
  const now = new Date()
  const todayStr = toDateString(now)
  const normalizedDays = aggregateProjectsIntoDays(filteredProjects)
  const todayDays = normalizedDays
    .filter(day => day.date === todayStr)
  const historicalSlice = hasProjectFilter
    ? (day: DailyEntry): DailyEntry => sliceDayToProject(day, matchesFilter)
    : undefined
  // The union fills a historical date the durable cache has no row for from
  // this same normalized index; existing rows stay authoritative so expired
  // history is preserved.
  const allDays = unionDaysForPeriod(
    cache,
    todayDays,
    periodInfo,
    null,
    historicalSlice,
    normalizedDays.filter(day => day.date !== todayStr),
  )
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  // The shared cache can be complete yet predate this provider's sources, so a
  // provider-scoped index applies the same overlay as buildDurablePeriod: the
  // headline then matches report and the first paint after every refresh.
  const days = excludeGatewayFromDays(pf === 'all'
    ? allDays
    : overlayProviderDaySlices(allDays, normalizedDays.filter(day => day.date >= rangeStartStr && day.date <= rangeEndStr), pf), pf)
  const data = buildPeriodDataFromDays(days, periodInfo.label)

  // Fields whose durable day rows cannot project under a project filter come
  // from the same normalized period slice that feeds the visible detail panels.
  const scan = buildPeriodData(periodInfo.label, scanProjects)
  // Today is always sourced from the normalized index, with session IDs.
  const sessionCount = uniquePeriodSessionCount(scanProjects, days.filter(day => day.date !== todayStr))
  data.sessions = sessionCount.sessions
  data.sessionCountBasis = sessionCount.basis
  if (hasProjectFilter) {
    data.inputTokens = scan.inputTokens
    data.outputTokens = scan.outputTokens
    data.cacheReadTokens = scan.cacheReadTokens
    data.cacheWriteTokens = scan.cacheWriteTokens
  }

  return {
    cost: data.cost,
    savingsUSD: data.savingsUSD,
    calls: data.calls,
    sessions: data.sessions,
    sessionCountBasis: data.sessionCountBasis,
    inputTokens: data.inputTokens,
    outputTokens: data.outputTokens,
    cacheReadTokens: data.cacheReadTokens,
    cacheWriteTokens: data.cacheWriteTokens,
    carriedCostUSD: days.reduce((sum, day) => sum + (day.carried ? day.cost : 0), 0),
    excludedGateway: excludedGatewayTotals(days, pf),
  }
}

/// The single durable-totals builder every CLI/TUI surface and the menubar share.
/// Headline totals (cost/calls/sessions/tokens/models/categories/savings) come
/// from the carry-forward daily cache unioned with today's live parse and sliced
/// to the requested provider, so a period that includes days whose session files
/// have expired still counts them — the invariant the menubar already relies on.
/// Detail-only fields that day entries can't carry (estimatedCost, unpriced
/// models, workflow intelligence, per-session drill-down) are enriched from a
/// fresh parse of the surviving sessions.
export type DurablePeriod = {
  /// Durable headline totals for the period.
  data: PeriodData
  /// The exact provider-sliced, day-filtered day set behind `data`. Daily rows
  /// rendered by report/overview come from here so they reconcile to `data`.
  days: DailyEntry[]
  /// Every project identity this period could have matched, filter not applied:
  /// the live parse plus the carried days, whose sources are long gone. The
  /// command layer resolves --project/--exclude against it, once, after the last
  /// period it builds. Reporting from here instead judged `status` on its narrow
  /// `today` pass and contradicted its own monthly total.
  knownProjects: ProjectFilterTarget[]
  /// Sum of `cost` on `carried` days included in the period (footnote source).
  carriedCostUSD: number
  /// Cost the active --project/--exclude filter had to set aside: cached days
  /// recorded before per-project day stats existed (v15) carry no project split,
  /// so they cannot be attributed to the filtered projects. Always 0 when no
  /// project filter is active. Reported so a filtered total that is short of the
  /// unfiltered one says so instead of just looking wrong.
  unattributedCostUSD: number
  /// What `data` deliberately does NOT count (see `excludeProviderFromDay`).
  /// All zero under `--provider vercel-gateway` or with
  /// `includeGatewayInTotals` on, so a surface renders the labelled row
  /// whenever `costUSD` is non-zero.
  excludedGateway: ExcludedGatewayTotals
  /// Days whose accounting may contain sessions without live identities.
  /// Today is entirely live; historical reconciliations remain conservative.
  sessionCountCacheDays: DailyEntry[]
  /// Fresh per-period parse (provider + name filtered) for detail views that
  /// still need surviving session files.
  liveProjects: ProjectSummary[]
  /// `aggregateProjectsIntoDays(liveProjects)`, set on the provider-scoped path
  /// only, where the daily history needs it again.
  liveDays?: DailyEntry[]
  /// Shared durable cache. All-provider requests hydrate it; provider-scoped
  /// requests load it without triggering unrelated provider scans.
  cache: DailyCache
  /// Today-only, name-filtered slice for the active provider scope.
  todayAllDays: DailyEntry[]
  /// The scan range the live parse covered (today-only when the period is today).
  scanRange: DateRange
  /// Cost and calls for every headline window this call's live scan covered,
  /// from its own cache and today set. Switching period in a client must not mix
  /// two aggregations taken minutes apart, so the windows it can show come from
  /// one generation. Present only on the unscoped all-provider path with no
  /// project filter or day selection; a scoped path must not scan what it does
  /// not display.
  periodTotals?: PeriodTotals
}

export const HEADLINE_PERIODS = ['today', 'week', '30days', 'month', 'all', 'lifetime'] as const
export type HeadlinePeriod = typeof HEADLINE_PERIODS[number]
export type PeriodTotals = Partial<Record<HeadlinePeriod, { cost: number; calls: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>>

export async function buildDurablePeriod(
  periodInfo: PeriodInfo,
  opts: AggregateOpts = {},
  /// Another period's answer from the same moment, so a past period reads neither the cache nor today again.
  held?: Pick<DurablePeriod, 'cache' | 'todayAllDays'>,
): Promise<DurablePeriod> {
  const pf = opts.provider ?? 'all'
  const daysSelection = opts.daysSelection ?? null
  const seenProjects: ProjectFilterTarget[] = []
  const fp = (p: ProjectSummary[]) => {
    seenProjects.push(...p)
    return filterProjectsByName(p, opts.project ?? [], opts.exclude ?? [])
  }

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayRange: DateRange = { start: todayStart, end: now }
  const todayStr = toDateString(todayStart)
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const isTodayOnly = rangeStartStr === todayStr && rangeEndStr === todayStr

  // The shared daily cache is hydrated only by an all-provider request. A
  // provider tab must not turn into a hidden all-provider scan on a cold or
  // migrating cache; it loads the durable cache as-is (unless that provider is
  // pending re-derive or the zone changed) and overlays the selected
  // provider's surviving source data below.
  const cache = held?.cache ?? (pf === 'all' ? await hydrateCache() : await loadDailyCacheForProvider(pf))

  // The unscoped path parses all providers. A provider-scoped path parses only
  // that provider and overlays its fresh slices onto the durable cache below.
  // `todayAllDays` is the today bucket for whichever scope is active.
  let liveProjects: ProjectSummary[]
  let todayAllDays: DailyEntry[]
  let freshProviderDays: DailyEntry[] = []
  let liveDays: DailyEntry[] | undefined
  let scanRange: DateRange
  if (pf === 'all') {
    if (isTodayOnly) {
      const raw = fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true }))
      liveProjects = raw
      scanRange = todayRange
      todayAllDays = aggregateProjectsIntoDays(raw).filter(d => d.date === todayStr)
    } else {
      const raw = fp(await parseAllSessions(periodInfo.range, 'all', { includeAggregateOnly: true }))
      liveProjects = daysSelection ? filterProjectsByDays(raw, daysSelection.days) : raw
      scanRange = periodInfo.range
      // A period that reaches today contains today's turns already, so derive the
      // today slice from the same parse instead of scanning today again. Slice it
      // to today first (filterProjectsByDays re-anchors a midnight-straddling
      // turn to its surviving today calls), so today's category / turn count
      // lands on today rather than staying anchored on the turn's yesterday
      // start. Otherwise the post-midnight half vanishes from By Activity and the
      // JSON daily turn count while the per-call cost/calls still bucket to today.
      todayAllDays = rangeEndStr >= todayStr
        ? aggregateProjectsIntoDays(filterProjectsByDays(raw, new Set([todayStr]))).filter(d => d.date === todayStr)
        : (held?.todayAllDays ?? aggregateProjectsIntoDays(fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true })))).filter(d => d.date === todayStr)
    }
  } else {
    // Provider-filtered: one provider-scoped parse feeds both today's union
    // slice and the detail/enrichment fields. Scanning every unrelated provider
    // here made a first hover deserialize the entire multi-gigabyte cache even
    // though the returned payload contains only `pf`.
    const rawProv = fp(await parseAllSessions(isTodayOnly ? todayRange : periodInfo.range, pf))
    freshProviderDays = aggregateProjectsIntoDays(rawProv)
    todayAllDays = rangeEndStr >= todayStr
      ? aggregateProjectsIntoDays(filterProjectsByDays(rawProv, new Set([todayStr]))).filter(d => d.date === todayStr)
      : []
    liveProjects = daysSelection && !isTodayOnly ? filterProjectsByDays(rawProv, daysSelection.days) : rawProv
    liveDays = liveProjects === rawProv ? freshProviderDays : aggregateProjectsIntoDays(liveProjects)
    scanRange = isTodayOnly ? todayRange : periodInfo.range
  }

  // Name filters must reach the cache-sourced days too. Today's parse is already
  // name-filtered above (`fp`), but the historical remainder comes straight out
  // of the day cache, so without this slice a --project/--exclude headline
  // counted every expired-source day whole while the detail panels did not.
  const hasProjectFilter = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
  const matchesFilter = makeProjectFilter(opts.project, opts.exclude)
  // What a filtered total cannot claim, and therefore has to leave out: a cached
  // day with no project split at all, or — with a provider filter also active,
  // since the headline then reads that provider's slice — a slice carried from a
  // cache generation that predates per-project splits. Both are stated back to
  // the caller (footnoted by the overview) instead of vanishing from the total.
  let unattributedCostUSD = 0
  const sliceHistorical = hasProjectFilter
    ? (day: DailyEntry): DailyEntry => {
        unattributedCostUSD += costWithoutProject(day, pf)
        return sliceDayToProject(day, matchesFilter)
      }
    : undefined

  // The period parse above already read these dates; today is excluded because
  // the union takes it from `todayAllDays`, which re-anchors a turn straddling
  // midnight (see the todayAllDays note above) and must stay the today source.
  const liveHistoricalDays = (liveDays ?? aggregateProjectsIntoDays(liveProjects)).filter(d => d.date < todayStr)
  // Day derivation above needed the whole corpus (the cache seals the gateway
  // slice). Everything downstream of here is a DETAIL view of the same period
  // the headline reports, so it drops the aggregate-only provider under the
  // same rule — otherwise By Project / By Model / By Activity / topProjects /
  // the JSON `projects[]` would over-report beside an excluded headline.
  liveProjects = excludeAggregateOnlyProjects(liveProjects, pf)
  const allDays = unionDaysForPeriod(cache, todayAllDays, periodInfo, daysSelection?.days ?? null, sliceHistorical, liveHistoricalDays)
  const freshDaysInSelection = freshProviderDays.filter(day =>
    day.date >= rangeStartStr
      && day.date <= rangeEndStr
      && (!daysSelection || daysSelection.days.has(day.date)),
  )
  // Slices stay on the day (the provider list below reads them); only the
  // day-level rollups the headline is built from drop the gateway.
  const days = excludeGatewayFromDays(
    pf === 'all' ? allDays : overlayProviderDaySlices(allDays, freshDaysInSelection, pf),
    pf,
  ).map(dayByTool)
  const data = buildPeriodDataFromDays(days, periodInfo.label)

  // Enrich the cache-authoritative headline with fields DailyEntry cannot carry.
  // These are all derivable only from surviving sessions (estimated-cost markers,
  // unpriced-model detection, per-turn workflow intelligence), so they describe
  // the live population, a subset of the carried headline.
  const scanData = buildPeriodData(periodInfo.label, liveProjects)
  data.estimatedCostUSD = scanData.estimatedCostUSD
  data.costBasis = scanData.costBasis
  data.unpricedModels = scanData.unpricedModels
  data.workflow = scanData.workflow
  data.topReworkedFiles = scanData.topReworkedFiles
  data.pricingCoverage = scanData.pricingCoverage
  // Daily occupancy ticks are not unique across a period (one session file
  // active on two days is two ticks). Prefer canonical provider+sessionId
  // from the live parse; occupancy remains only for source-dead days.
  // The union always takes today from this parse, never from the cache.
  // Keep every day for money, but only historical rows can lack identities.
  const sessionCountCacheDays = days.filter(day => day.date !== todayStr)
  const sessionCount = uniquePeriodSessionCount(liveProjects, sessionCountCacheDays)
  data.sessions = sessionCount.sessions
  data.sessionCountBasis = sessionCount.basis
  // Tokens/models/categories have no per-project split in the day cache, so
  // sliceDayToProject drops them (see there). Under a project filter they come
  // from the live parse instead: exact for the filtered projects, bounded by
  // source retention like every other scan-derived field above, and consistent
  // with the By Model / By Activity panels that read the same parse. Cost, calls,
  // sessions and savings stay durable — sliced out of the cache, expired days
  // included.
  if (hasProjectFilter) {
    data.inputTokens = scanData.inputTokens
    data.outputTokens = scanData.outputTokens
    data.cacheReadTokens = scanData.cacheReadTokens
    data.cacheWriteTokens = scanData.cacheWriteTokens
    data.models = scanData.models
    data.categories = scanData.categories
  }
  const estimatedByModel = new Map(
    scanData.models.filter(m => m.estimatedCostUSD != null).map(m => [m.name, m.estimatedCostUSD!]),
  )
  if (estimatedByModel.size > 0) {
    data.models = data.models.map(m =>
      estimatedByModel.has(m.name) ? { ...m, estimatedCostUSD: estimatedByModel.get(m.name) } : m,
    )
  }

  const carriedCostUSD = days.reduce((s, d) => s + (d.carried ? d.cost : 0), 0)
  const knownProjects = [...seenProjects, ...cachedProjectIdentities(cache, rangeStartStr, rangeEndStr)]
  // Same cache, same today set, same live days as the headline above; only the
  // window moves, so each entry is what a direct request for that period would
  // return. A window that reaches back past `scanRange` is NOT emitted: the live
  // parse never read those dates, so the cache would stand there unreconciled
  // and the total would trail a direct request by whatever an under-read cached
  // day is missing (#1217). A client falls back to the period's own payload for
  // a window that is absent.
  const scanStartStr = toDateString(scanRange.start)
  const periodTotals = pf === 'all' && !daysSelection && !hasProjectFilter
    ? Object.fromEntries(HEADLINE_PERIODS
      .map(period => [period, getDateRange(period)] as const)
      .filter(([, info]) => toDateString(info.range.start) >= scanStartStr)
      .map(([period, info]) => {
        const windowDays = excludeGatewayFromDays(
          unionDaysForPeriod(cache, todayAllDays, info, null, undefined, liveHistoricalDays),
          pf,
        )
        const windowData = buildPeriodDataFromDays(windowDays, info.label)
        return [period, {
          cost: windowData.cost,
          calls: windowData.calls,
          inputTokens: windowData.inputTokens,
          outputTokens: windowData.outputTokens,
          cacheReadTokens: windowData.cacheReadTokens,
          cacheWriteTokens: windowData.cacheWriteTokens,
        }]
      })) as PeriodTotals
    : undefined
  const durable = { data, days, sessionCountCacheDays, carriedCostUSD, unattributedCostUSD, excludedGateway: excludedGatewayTotals(days, pf), liveProjects, liveDays, knownProjects, cache, todayAllDays, scanRange, periodTotals }
  if (!opts.identity) return durable
  const scoped = filterProjectsByIdentity(await applyClaudeIdentities(liveProjects, true), opts.identity)
  return { ...durable, data: buildPeriodData(periodInfo.label, scoped), days: aggregateProjectsIntoDays(scoped), sessionCountCacheDays: [], carriedCostUSD: 0, unattributedCostUSD: 0, excludedGateway: { costUSD: 0, calls: 0, tokens: 0 }, liveProjects: scoped, liveDays: undefined, periodTotals: undefined }
}

/// What each tool's work in the period cost, and which part of it is an estimate, as far as its sessions still
/// exist. The gateway says it is not in the total, as in the menu bar answer.
export function costByTool({ days, liveProjects }: Pick<DurablePeriod, 'days' | 'liveProjects'>, provider = 'all'): Record<string, { cost: number; calls: number; estimated: number; excludedFromTotal?: true }> {
  const tools: ReturnType<typeof costByTool> = {}
  for (const day of days) {
    for (const [tool, slice] of Object.entries(day.providers)) {
      const total = tools[tool] ??= { cost: 0, calls: 0, estimated: 0 }
      total.cost += slice.cost
      total.calls += slice.calls
    }
  }
  for (const project of liveProjects) for (const session of project.sessions) for (const turn of session.turns) for (const call of turn.assistantCalls) {
    const total = tools[toolOf(call.provider)]
    if (total && call.isEstimated) total.estimated += call.estimatedCostUSD ?? call.costUSD
  }
  const gateway = tools[AGGREGATE_ONLY_PROVIDER]
  if (gateway && excludesGatewayFromTotals(provider)) gateway.excludedFromTotal = true
  return tools
}

type PayloadProject = NonNullable<PeriodData['projects']>[number]
type PayloadSessionDetail = NonNullable<PayloadProject['sessionDetails']>[number]

/// Period unique-count key: provider + cwd/project + canonical sessionId.
/// Filename-colliding `sess.jsonl` in two folders stay distinct. Same file
/// spanning days stays one. Not fingerprint/cost/calls.
export function canonicalSessionCountKey(session: SessionSummary, projectPath?: string): string {
  const loc = session.projectSplit?.primaryProjectPath || projectPath || session.workingDirectory || session.project
  return `${inferSessionProvider(session)}\0${loc}\0${session.sessionId}`
}

export function uniqueCanonicalSessionCount(
  sessions: Iterable<SessionSummary>,
  projectPath?: string,
): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const session of sessions) {
    if (session.sessionId) ids.add(canonicalSessionCountKey(session, projectPath))
    else anonymous += 1
  }
  return ids.size + anonymous
}

export function uniqueCanonicalSessionCountFromProjects(projects: Iterable<ProjectSummary>): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const project of projects) {
    for (const session of project.sessions) {
      if (session.sessionId) ids.add(canonicalSessionCountKey(session, project.projectPath))
      else anonymous += 1
    }
  }
  return ids.size + anonymous
}

export function uniqueCanonicalSessionCountForProvider(
  projects: Iterable<ProjectSummary>,
  provider: string,
): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const project of projects) {
    for (const session of project.sessions) {
      if (sessionTool(session) !== provider) continue
      if (session.sessionId) ids.add(canonicalSessionCountKey(session, project.projectPath))
      else anonymous += 1
    }
  }
  return ids.size + anonymous
}

/// Live unique IDs are a lower bound. Per-day cache ticks are another.
/// Never sum those bounds; never sum ticks across dates; never treat matching
/// counts as identity. Exact only when accounting did not use cache rows that
/// lack identities (including empty source-only data → 0).
export function boundSessionCount(
  liveUnique: number,
  cacheDayBound: number,
  unknownCache: boolean,
): { sessions: number, basis: SessionCountBasis } {
  if (!unknownCache) return { sessions: liveUnique, basis: 'identity' }
  return { sessions: Math.max(liveUnique, cacheDayBound), basis: 'partial' }
}

export function maxDaySessionBound(days: Array<{ sessions?: number }>): number {
  let max = 0
  for (const day of days) {
    const n = day.sessions ?? 0
    if (n > max) max = n
  }
  return max
}

function hasUnknownCacheAccounting(entry: {
  cost?: number
  calls?: number
  savingsUSD?: number
  sessions?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}): boolean {
  return (entry.cost ?? 0) > 0
    || (entry.calls ?? 0) > 0
    || (entry.savingsUSD ?? 0) > 0
    || (entry.sessions ?? 0) > 0
    || (entry.inputTokens ?? 0) > 0
    || (entry.outputTokens ?? 0) > 0
    || (entry.cacheReadTokens ?? 0) > 0
    || (entry.cacheWriteTokens ?? 0) > 0
}

/// Cache rows have no session identities. Any retained accounting on a row
/// (cost, calls, tokens, savings, or a positive session tick) is unknown
/// provenance — including sessions 0 / absent. A truly empty row is not.
function dayLacksSessionIdentities(day: DailyEntry): boolean {
  if (day.carried) return true
  if (hasUnknownCacheAccounting(day)) return true
  for (const project of Object.values(day.projects ?? {})) {
    if (hasUnknownCacheAccounting(project)) return true
  }
  for (const slice of Object.values(day.providers ?? {})) {
    if (hasUnknownCacheAccounting(slice)) return true
  }
  return false
}

export function uniquePeriodSessionCount(
  liveProjects: ProjectSummary[],
  days: DailyEntry[],
): { sessions: number, basis: SessionCountBasis } {
  const liveUnique = uniqueCanonicalSessionCountFromProjects(liveProjects)
  const unknownCache = days.some(dayLacksSessionIdentities)
  return boundSessionCount(liveUnique, maxDaySessionBound(days), unknownCache)
}

function applyProviderSessionCounts(
  providers: ProviderCost[],
  liveProjects: ProjectSummary[],
  unknownCache: boolean,
): void {
  for (const provider of providers) {
    const liveUnique = uniqueCanonicalSessionCountForProvider(liveProjects, provider.name)
    if (!unknownCache) {
      if (liveUnique > 0 || provider.sessions !== undefined) {
        provider.sessions = liveUnique
        provider.sessionCountBasis = 'identity'
      }
      continue
    }
    const cacheBound = provider.sessions ?? 0
    const counted = boundSessionCount(liveUnique, cacheBound, true)
    if (counted.sessions === 0 && provider.sessions === undefined && liveUnique === 0) {
      if ((provider.cost ?? 0) > 0) {
        provider.sessions = 0
        provider.sessionCountBasis = 'partial'
      }
      continue
    }
    provider.sessions = counted.sessions
    provider.sessionCountBasis = counted.basis
  }
}

function sessionDetailsOf(sessions: SessionSummary[]): PayloadSessionDetail[] {
  return [...sessions]
    .sort((a, b) => b.totalCostUSD - a.totalCostUSD)
    .slice(0, 10)
    .map(s => ({
      cost: s.totalCostUSD,
      savingsUSD: s.totalSavingsUSD,
      calls: s.apiCalls,
      inputTokens: s.totalInputTokens,
      outputTokens: sessionBillableOutputTokens(s),
      date: s.firstTimestamp?.split('T')[0] ?? '',
      models: Object.entries(s.modelBreakdown)
        .map(([name, m]) => ({ name, cost: m.costUSD, savingsUSD: m.savingsUSD }))
        .sort((a, b) => b.cost - a.cost)
        .slice(0, 3),
      // Drill-through identity (additive, optional): provider + session id let
      // the desktop open the exact session, not a lookalike row.
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      ...(s.sessionId ? { provider: sessionTool(s) } : {}),
    }))
}

const TEMPORARY_KEY = '\0temporary'
const TEMPORARY_NAME = 'Temporary folders'
const MAX_CHECKOUTS = 50

function displayBasename(path: string | undefined, fallback: string, home: string): string {
  if (!path) return fallback
  if (path === home || path === home + '/') return 'Home'
  return path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || fallback
}

function disambiguatedProjectName(
  path: string | undefined,
  basename: string,
  fallback: string,
  basenameCounts: Map<string, number>,
): string {
  if (basename === 'Home') return 'Home'
  if ((basenameCounts.get(basename) ?? 0) <= 1) return basename
  const normalized = (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) return parts.slice(-2).join('/')
  return normalized || fallback || basename
}

/// Join cache project slugs with live parse rows by abs-cwd identity (#1260).
/// Canonical identity is case-preserving: POSIX `/tmp/Case/Vault` and
/// `/tmp/case/vault` are distinct. Same cwd across providers coalesces once;
/// distinct cwd with the same basename stays distinct.
///
/// Explicit known cache paths are identities of their own — a later day of the
/// same slug at a different path does not fold into the first path. Pathless
/// cache days attach only when cache+live agree on exactly one known identity.
/// Otherwise the pathless total stays at the legacy slug (unallocated) and is
/// cache-authoritative for matching live rows of that slug: do not add those
/// live costs again. Without a day set, a different live-only slug still counts.
///
/// Cost/savings stay per-contributor (cache ?? live) except for the
/// unallocated matching-slug case above. With a day set, money comes from the
/// days alone: they are what the headline sums, and a live parse can resolve
/// sealed calls to another identity (a deleted worktree, a bare cursor-agent
/// label), which counted them twice. Session *counts* are live unique IDs
/// when accounting is source-only; any cache row without identities is a
/// lower bound (max of live unique and the max per-day tick, never a sum).
/// Session details follow the same allocation: only matching sessions, never
/// the whole grouped project, and an unresolved legacy row does not inherit a
/// live folder path or name.
export function buildPayloadProjects(
  scanProjects: ProjectSummary[],
  cacheDays: DailyEntry[] | null,
  home: string,
  sessionCountCacheDays: DailyEntry[] | null = cacheDays,
  /// Filled with the row each identity (or cached slug) ended up in.
  placed?: Map<string, { key: string; name: string }>,
  /// The row of the sessions list a session is in.
  rowOf?: (session: SessionSummary) => number,
): PayloadProject[] {
  // Money still comes from the complete day set. Only rows actually eligible
  // for cache-only accounting can make the corresponding project count partial.
  const sessionCountCacheDaySet = new Set(sessionCountCacheDays ?? [])
  type Contrib = {
    cacheCost: number
    cacheSavings: number
    cacheSessionDays: number
    cacheMaxDaySessions: number
    cacheCalls: number
    hasCache: boolean
    unknownSessions: boolean
    liveCost: number
    liveSavings: number
    liveSessions: number
    liveCalls: number
  }
  type Acc = {
    id: string
    path?: string
    originKey?: string
    fallbackName: string
    contribs: Map<string, Contrib>
    sessions: SessionSummary[]
    seen: Set<SessionSummary>
  }
  const byKey = new Map<string, Acc>()
  const take = (project: string, projectPath: string | undefined, fallbackName: string): Acc => {
    const ident = spendProjectIdentity({ project, projectPath })
    const key = ident.id
    let acc = byKey.get(key)
    if (!acc) {
      acc = {
        id: ident.id,
        path: projectPath,
        fallbackName,
        contribs: new Map(),
        sessions: [],
        seen: new Set(),
      }
      byKey.set(key, acc)
    } else if (projectPath && !acc.path) {
      acc.path = projectPath
      acc.id = ident.id
    }
    return acc
  }
  const contribOf = (acc: Acc, slug: string): Contrib => {
    let c = acc.contribs.get(slug)
    if (!c) {
      c = {
        cacheCost: 0,
        cacheSavings: 0,
        cacheSessionDays: 0,
        cacheMaxDaySessions: 0,
        cacheCalls: 0,
        hasCache: false,
        unknownSessions: false,
        liveCost: 0,
        liveSavings: 0,
        liveSessions: 0,
        liveCalls: 0,
      }
      acc.contribs.set(slug, c)
    }
    return c
  }
  const addSessionOnce = (acc: Acc, s: SessionSummary): void => {
    if (acc.seen.has(s)) return
    acc.seen.add(s)
    acc.sessions.push(s)
  }
  const placeCache = (
    slug: string,
    path: string | undefined,
    cost: number,
    savingsUSD: number,
    occupancy: { sessions: number, sessionDays: number, maxDaySessions: number, calls: number, unknownSessions: boolean, originKey?: string },
  ): Acc => {
    const acc = take(slug, path, slug)
    acc.originKey ??= occupancy.originKey
    const c = contribOf(acc, slug)
    c.hasCache = true
    c.unknownSessions ||= occupancy.unknownSessions
    c.cacheCost += cost
    c.cacheSavings += savingsUSD
    c.cacheCalls += occupancy.calls
    c.cacheSessionDays += occupancy.sessionDays
    if (occupancy.maxDaySessions > c.cacheMaxDaySessions) c.cacheMaxDaySessions = occupancy.maxDaySessions
    return acc
  }

  const livePathsBySlug = new Map<string, Set<string>>()
  const rememberLiveSlug = (slug: string, projectPath: string | undefined): void => {
    if (!projectPath) return
    const id = spendProjectIdentity({ project: slug, projectPath }).id
    let paths = livePathsBySlug.get(slug)
    if (!paths) {
      paths = new Set()
      livePathsBySlug.set(slug, paths)
    }
    paths.add(id)
  }
  for (const p of scanProjects) {
    rememberLiveSlug(p.project, p.projectPath)
    for (const s of p.sessions) rememberLiveSlug(s.project, p.projectPath)
  }

  type Totals = { cost: number; savingsUSD: number; sessions: number; sessionDays: number; maxDaySessions: number; calls: number; unknownSessions: boolean; originKey?: string }
  const knownBySlug = new Map<string, Map<string, Totals>>()
  const pathlessBySlug = new Map<string, Totals>()
  const emptyTotals = (): Totals => ({ cost: 0, savingsUSD: 0, sessions: 0, sessionDays: 0, maxDaySessions: 0, calls: 0, unknownSessions: false })
  const addTotals = (into: Totals, cost: number, savingsUSD: number, sessions: number, calls: number, unknownSessions: boolean): void => {
    into.unknownSessions ||= unknownSessions
    into.cost += cost
    into.savingsUSD += savingsUSD
    into.calls += calls
    into.sessions += sessions
    if (unknownSessions && sessions > 0) {
      into.sessionDays += 1
      if (sessions > into.maxDaySessions) into.maxDaySessions = sessions
    }
  }
  if (cacheDays) {
    for (const d of cacheDays) {
      for (const [key, p] of Object.entries(d.projects ?? {})) {
        const name = projectDayIdentity(key, p).project
        const unknownSessions = sessionCountCacheDaySet.has(d)
          && (d.carried === true || hasUnknownCacheAccounting(p))
        if (p.path) {
          const id = spendProjectIdentity({ project: name, projectPath: p.path }).id
          let byId = knownBySlug.get(name)
          if (!byId) {
            byId = new Map()
            knownBySlug.set(name, byId)
          }
          const acc = byId.get(id) ?? emptyTotals()
          addTotals(acc, p.cost, p.savingsUSD, p.sessions, p.calls, unknownSessions)
          acc.originKey ??= p.originKey
          byId.set(id, acc)
        } else {
          const acc = pathlessBySlug.get(name) ?? emptyTotals()
          addTotals(acc, p.cost, p.savingsUSD, p.sessions, p.calls, unknownSessions)
          pathlessBySlug.set(name, acc)
        }
      }
    }
  }

  const cacheIdentities = new Map<string, Set<string>>()
  const unallocatedSlugs = new Set<string>()
  const rememberCacheIdentity = (slug: string, id: string): void => {
    let ids = cacheIdentities.get(slug)
    if (!ids) {
      ids = new Set()
      cacheIdentities.set(slug, ids)
    }
    ids.add(id)
  }

  for (const [slug, byId] of knownBySlug) {
    for (const [id, totals] of byId) {
      placeCache(slug, id, totals.cost, totals.savingsUSD, totals)
      rememberCacheIdentity(slug, id)
    }
  }
  for (const [slug, totals] of pathlessBySlug) {
    const known = new Set(cacheIdentities.get(slug) ?? [])
    for (const id of livePathsBySlug.get(slug) ?? []) known.add(id)
    if (known.size === 1) {
      const id = [...known][0]!
      placeCache(slug, id, totals.cost, totals.savingsUSD, totals)
      rememberCacheIdentity(slug, id)
    } else {
      const acc = placeCache(slug, undefined, totals.cost, totals.savingsUSD, totals)
      unallocatedSlugs.add(slug)
      rememberCacheIdentity(slug, acc.id)
    }
  }

  const policyFor = (slug: string, liveId: string): 'use-cache' | 'use-live' | 'suppress' => {
    if (cacheIdentities.get(slug)?.has(liveId)) return 'use-cache'
    if (unallocatedSlugs.has(slug)) return 'suppress'
    return 'use-live'
  }

  for (const p of scanProjects) {
    const liveId = spendProjectIdentity({ project: p.project, projectPath: p.projectPath }).id
    if (p.sessions.length === 0) {
      const policy = policyFor(p.project, liveId)
      if (policy === 'suppress') continue
      const acc = take(p.project, p.projectPath, p.project)
      if (policy === 'use-live' && !cacheDays) {
        const c = contribOf(acc, p.project)
        c.liveCost += p.totalCostUSD
        c.liveSavings += p.totalSavingsUSD
        c.liveCalls += p.totalApiCalls
      }
      continue
    }
    for (const s of p.sessions) {
      const policy = policyFor(s.project, liveId)
      if (policy === 'suppress') {
        const cacheAcc = byKey.get(s.project)
        if (cacheAcc) addSessionOnce(cacheAcc, s)
        continue
      }
      const acc = take(p.project, p.projectPath, p.project)
      addSessionOnce(acc, s)
      const c = contribOf(acc, s.project)
      if (policy === 'use-live' && !cacheDays) {
        c.liveCost += s.totalCostUSD
        c.liveSavings += s.totalSavingsUSD
        c.liveSessions += 1
        c.liveCalls += s.apiCalls
      } else {
        c.liveSessions += 1
      }
    }
  }

  const rows = [...byKey.values()].map(acc => {
    const path = acc.path
    let cost = 0
    let savingsUSD = 0
    let calls = 0
    for (const c of acc.contribs.values()) {
      cost += c.hasCache ? c.cacheCost : c.liveCost
      savingsUSD += c.hasCache ? c.cacheSavings : c.liveSavings
      calls += c.hasCache ? c.cacheCalls : c.liveCalls
    }
    const liveUnique = uniqueCanonicalSessionCount(acc.sessions, acc.path)
    let cacheDayBound = 0
    let unknownCache = false
    for (const c of acc.contribs.values()) {
      if (!c.hasCache) continue
      unknownCache ||= c.unknownSessions
      if (c.cacheMaxDaySessions > cacheDayBound) cacheDayBound = c.cacheMaxDaySessions
    }
    const counted = boundSessionCount(liveUnique, cacheDayBound, unknownCache)
    const sessions = counted.sessions
    const sessionCountBasis = counted.basis
    return {
      acc,
      path,
      basename: displayBasename(path, acc.fallbackName, home),
      cost,
      savingsUSD,
      calls,
      sessions,
      sessionCountBasis,
      liveUnique,
    }
  })
  const basenameCounts = new Map<string, number>()
  for (const row of rows) basenameCounts.set(row.basename, (basenameCounts.get(row.basename) ?? 0) + 1)

  // Every checkout of one repository is one row, folded only after each
  // checkout's cache-or-live choice is made: folding first would let one clone's
  // cache row hide another clone's live-only spend under the same slug.
  const groups = new Map<string, typeof rows>()
  const byFolderName = new Set<(typeof rows)[number]>()
  for (const row of rows) {
    const realOrigin = linkedOriginKey(row.path) ?? row.acc.originKey ?? projectOriginKey(row.path)
    const nameOrigin = realOrigin ? null : folderNameOriginKey(row.path)
    if (nameOrigin) byFolderName.add(row)
    const key = realOrigin ?? nameOrigin ?? (isTemporaryProjectPath(row.path) ? TEMPORARY_KEY : `\0${row.acc.id}`)
    const held = groups.get(key)
    if (held) held.push(row)
    else groups.set(key, [row])
  }
  const repoNames = new Map<string, number>()
  for (const key of groups.keys()) if (!key.startsWith('\0')) repoNames.set(originRepoName(key), (repoNames.get(originRepoName(key)) ?? 0) + 1)

  const list = [...groups].map(([key, members]) => {
    members.sort((a, b) => b.cost - a.cost)
    const lead = members[0]!
    const repo = key.startsWith('\0') ? null : key
    const temporary = key === TEMPORARY_KEY
    // A session with slices in two checkouts counts once for the repository.
    const keys = new Set<string>()
    let anonymous = 0
    for (const m of members) {
      for (const session of m.acc.sessions) {
        if (session.sessionId) keys.add(canonicalSessionCountKey(session, m.acc.path))
        else anonymous += 1
      }
    }
    const shared = members.reduce((sum, m) => sum + m.liveUnique, 0) - keys.size - anonymous
    const sessions = members.reduce((sum, m) => sum + m.sessions, 0) - shared
    const sessionCountBasis = members.some(m => m.sessionCountBasis === 'partial') ? 'partial' as const : lead.sessionCountBasis
    const details = sessionDetailsOf(members.flatMap(m => m.acc.sessions))
    const row = {
      id: lead.acc.id,
      name: temporary ? TEMPORARY_NAME
        : repo ? (repoNames.get(originRepoName(repo))! > 1 ? repo.split('/').slice(-2).join('/') : originRepoName(repo))
        : disambiguatedProjectName(lead.path, lead.basename, lead.acc.fallbackName, basenameCounts),
      ...(temporary ? { temporary: true } : {}),
      // A rooted path that still resolves to the repository, so selecting the
      // row scopes to all of it (Codex records cwds without the leading slash).
      path: temporary ? TEMPORARY_PROJECTS
        : ((repo && members.find(m => m.path && /^(\/|[a-zA-Z]:[\\/])/.test(m.path) && projectOriginKey(m.path) === repo)) || lead).path ?? lead.acc.id,
      cost: members.reduce((sum, m) => sum + m.cost, 0),
      savingsUSD: members.reduce((sum, m) => sum + m.savingsUSD, 0),
      calls: members.reduce((sum, m) => sum + m.calls, 0),
      sessions,
      sessionCountBasis,
      ...(rowOf && members.some(m => m.acc.sessions.length) ? { listedSessions: new Set(members.flatMap(m => m.acc.sessions).map(rowOf)).size } : {}),
      // Capped: the temporary row can hold thousands, and this rides every poll.
      ...(members.length > 1 ? { checkouts: members.slice(0, MAX_CHECKOUTS).map(m => ({ id: m.acc.id, cost: m.cost, ...(byFolderName.has(m) ? { matchedByFolderName: true } : {}) })), checkoutCount: members.length } : {}),
      ...(details.length ? { sessionDetails: details } : {}),
    }
    for (const m of members) placed?.set(m.acc.id, { key: row.path, name: row.name })
    return row
  }).sort((a, b) => b.cost - a.cost)
  for (const [slug, ids] of cacheIdentities) {
    const row = !placed?.has(slug) && ids.size === 1 ? placed?.get([...ids][0]!) : undefined
    if (row) placed!.set(slug, row)
  }
  return list
}

/**
 * A payload built earlier from the same session files, with every part that
 * depends on the clock rather than on those files recomputed for `now`. A
 * session's activity times come from its file's mtime, so unchanged files can
 * only drop sessions out of the live window, never add one.
 */
export function advancePayloadClock(payload: MenubarPayload, timelineRange: DateRange, now = new Date()): MenubarPayload {
  payload.generated = now.toISOString()
  if (payload.history.timeline) payload.history.timeline = extendGranularHistory(payload.history.timeline, timelineRange, now)
  if (payload.liveSessions) {
    const { windowSeconds, sessions } = payload.liveSessions
    payload.liveSessions = buildLiveSessions(sessions.map(({ startedAt, lastActivityAt, idleSeconds: _idle, ...rest }) => ({
      ...rest,
      startedMs: Date.parse(startedAt),
      lastActivityMs: Date.parse(lastActivityAt),
      subagentActivityMs: [],
    })), now.getTime(), windowSeconds)
  }
  return payload
}

type Placed = Map<string, { key: string; name: string }>

/// The project a folder belongs to, by the name the Overview shows for it.
export function projectPlaces(projects: ProjectSummary[]): (project: Pick<ProjectSummary, 'project' | 'projectPath'>) => { key: string; name: string } | undefined {
  const placed: Placed = new Map()
  buildPayloadProjects(projects, null, homedir(), null, placed)
  const names = apart(new Map([...placed.values()].map(row => [row.key, row.name])))
  return ({ project, projectPath }) => {
    const row = placed.get(spendProjectIdentity({ project, projectPath }).id) ?? placed.get(project)
    return row && { key: row.key, name: names.get(row.key) ?? row.name }
  }
}

/// The same name for text output, where each project needs one.
export function projectNames(projects: ProjectSummary[]): (project: Pick<ProjectSummary, 'project' | 'projectPath'>) => string {
  const placeOf = projectPlaces(projects)
  return project => placeOf(project)?.name ?? cleanSessionProjectLabel(project.project)
}

/// The accounts of the filter when there are several folders of them, else the logins of the one there is.
function accountsOf(projects: ProjectSummary[]): BreakdownReports['accountOf'] {
  const sessions = projects.flatMap(project => project.sessions)
  const source = ({ source: own }: SessionSummary) => own?.kind === 'claude-config' || own?.kind === 'claude-desktop' ? { key: own.id, name: own.label } : undefined
  const login = ({ identity }: SessionSummary) => identity && { key: identity.hash, name: identity.label }
  return [source, login].find(of => new Set(sessions.flatMap(session => of(session)?.key ?? [])).size > 1)
}
type OverviewRead = Omit<OverviewPeriod, 'dayProject' | 'liveProject'>

/// The day before one that is still running, up to the same time of day. Null when its calls do not account for
/// what that day cost: then nobody knows how much of it was spent by now.
function untilNow(yesterday: OverviewRead, now: Date): OverviewRead | null {
  const { range, projects, days } = yesterday
  const calls = projects.flatMap(project => project.sessions).flatMap(session => session.turns).flatMap(turn => turn.assistantCalls)
  const known = calls.reduce((a, call) => a + call.costUSD, 0), total = days.reduce((a, day) => a + day.cost, 0)
  if (Math.abs(known - total) > Math.max(0.005, total / 100) || calls.some(call => call.provider === AGGREGATE_ONLY_PROVIDER)) return null
  const end = new Date(range.start)
  end.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds())
  const part = { start: range.start, end }, left = filterProjectsByDateRange(projects, part)
  return {
    range: part, projects: left, days: daysInRange(aggregateProjectsIntoDays(left), part), sessions: uniquePeriodSessionCount(left, []).sessions,
    until: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
  }
}

async function overviewBlock(o: {
  period: OverviewRead
  /// Where the project list beside it put each identity of this period.
  placed: Placed
  sessions: ReturnType<typeof foldedSessionRows>
  today: string
  thisMonth: boolean
  now: Date
  home: string
  projectFilter: boolean
  excludedTool: string | null
  toolNames: ReadonlyMap<string, string>
  firstDay: string | null
  /// Every settled day there is, for the first use of a name. Null for one account: they don't say whose they were.
  settled: DailyEntry[] | null
  untraced: (range: DateRange) => Promise<ReadonlyMap<string, number>>
  read: (range: DateRange) => Promise<OverviewRead>
  breakdown?: BreakdownReports
}): Promise<OverviewBlock> {
  const from = toDateString(o.period.range.start), to = toDateString(o.period.range.end)
  const earlier = daysBefore(from, to, o.thisMonth)
  // Older days that are still being read are added once they are there. Nobody waits for them.
  const isRead = ({ start }: DateRange): boolean => heldHistory()?.covers(start) ?? true
  const lastWeek = rangeOfDays(shiftDay(to, -6), to)
  const week = from === to && isRead(lastWeek) ? await o.read(lastWeek) : undefined
  let before: OverviewRead | null = null
  const range = earlier && rangeOfDays(earlier.from, earlier.to)
  if (range && o.firstDay && o.firstDay <= earlier.from && isRead(range)) {
    if (week) {
      const projects = filterProjectsByDateRange(week.projects, range), days = week.days.filter(day => day.date === earlier.from)
      before = { range, days, projects, sessions: uniquePeriodSessionCount(projects, days).sessions }
    } else before = await o.read(range)
    if (from === to && to === o.today) before = untilNow(before, o.now)
  }
  // An earlier period can hold more folders of a project, and so name or join it differently. What this period
  // knows keeps the name it has in the project list.
  const all: Placed = new Map(), renamed: Placed = new Map()
  const reads = [o.period, before, week].filter((period): period is OverviewRead => Boolean(period))
  buildPayloadProjects(reads.flatMap(period => period.projects), reads.flatMap(period => period.days), o.home, [], all)
  for (const [id, row] of all) if (o.placed.has(id) && !renamed.has(row.key)) renamed.set(row.key, o.placed.get(id)!)
  const names = apart(new Map([...o.placed.values(), ...[...all.values()].filter(row => !renamed.has(row.key))].map(row => [row.key, row.name])))
  const idOf = (project: string, projectPath: string | undefined): string => spendProjectIdentity({ project, ...(projectPath ? { projectPath } : {}) }).id
  const placeNow = (project: string, projectPath: string | undefined): { key: string; name: string } | undefined => o.placed.get(idOf(project, projectPath)) ?? o.placed.get(project)
  const placeThen = (project: string, projectPath: string | undefined): { key: string; name: string } | undefined => {
    const id = idOf(project, projectPath), row = all.get(id) ?? all.get(project)
    return (projectPath && o.placed.get(id)) || (row && (renamed.get(row.key) ?? row))
  }
  // A day stored before it knew folders says only what the project was called. One folder of that name must be it.
  const folders = new Map<string, Set<string>>()
  const folderIs = (project: string, projectPath: string | undefined): void => { if (projectPath) folders.set(project, (folders.get(project) ?? new Set()).add(idOf(project, projectPath))) }
  for (const { projects, days } of reads) {
    for (const { project, projectPath } of projects) folderIs(project, projectPath)
    for (const day of days) for (const [key, stats] of Object.entries(day.projects ?? {})) { const own = projectDayIdentity(key, stats); folderIs(own.project, own.projectPath) }
  }
  const folderOf = (key: string, stats: ProjectDayStats): string => {
    const own = projectDayIdentity(key, stats), known = folders.get(own.project)
    return !own.projectPath && known?.size === 1 ? [...known][0]! : idOf(own.project, own.projectPath)
  }
  const named = (period: OverviewRead, place: typeof placeNow): OverviewPeriod => {
    const told = (project: string, projectPath: string | undefined): { key: string; name: string } | undefined => {
      const row = place(project, projectPath)
      return row && { key: row.key, name: names.get(row.key) ?? row.name }
    }
    return {
      ...period,
      dayProject: (key, stats) => { const own = projectDayIdentity(key, stats); return told(own.project, own.projectPath) },
      liveProject: summary => told(summary.project, summary.projectPath),
      dayFolder: folderOf,
    }
  }
  const ever: Placed = new Map(), firstUse = { model: new Map<string, string>(), project: new Map<string, string>(), tool: new Map<string, string>(), work: new Map<string, string>() }
  const everyDay = [...o.settled ?? [], ...o.period.days]
  buildPayloadProjects([], everyDay, o.home, [], ever)
  const used = (split: keyof typeof firstUse, id: string, day: string): void => { if (day < (firstUse[split].get(id) ?? '~')) firstUse[split].set(id, day) }
  for (const day of everyDay) {
    for (const [raw, m] of Object.entries(day.models)) {
      if (!m.calls && !m.cost) continue
      const owners = Object.entries(day.providers)
        .filter(([, slice]) => slice.models && Object.hasOwn(slice.models, raw))
        .map(([prov]) => prov)
      used('model', modelRowKey(raw, undefined, owners.length === 1 ? owners[0] : undefined), day.date)
    }
    for (const [raw, slice] of Object.entries(day.providers)) if (slice.calls || slice.cost) used('tool', toolOf(raw), day.date)
    for (const [raw, kind] of Object.entries(day.categories)) if (kind.turns || kind.cost) used('work', raw, day.date)
    for (const [key, stats] of Object.entries(day.projects ?? {})) {
      const own = projectDayIdentity(key, stats), id = idOf(own.project, own.projectPath)
      for (const place of [placeNow(own.project, own.projectPath)?.key, ever.get(id)?.key, id]) if (place) used('project', place, day.date)
    }
  }
  return buildOverviewBlock({
    firstUse: o.settled && firstUse,
    untraced: await o.untraced(rangeOfDays(earlier?.from ?? from, to)),
    period: { ...named(o.period, placeNow), listedSessions: o.sessions.length },
    before: before && { ...named(before, placeThen), listedSessions: foldedSessionRows(mergeProjectSplits(before.projects)).length }, ...(week ? { week: named(week, placeThen) } : {}), sessions: o.sessions,
    firstDay: o.firstDay, projectFilter: o.projectFilter, excludedTool: o.excludedTool, toolNames: o.toolNames,
    ...(o.breakdown ? { breakdown: o.breakdown } : {}),
  })
}

/**
 * Resolved-range aggregation shared by `status --format menubar-json` and the MCP server.
 * Pricing must already be loaded (callers run loadPricing first). When opts.optimize is
 * false, the expensive scanAndDetect pass is skipped (retryTax/routingWaste still computed).
 */
export async function buildMenubarPayloadForRange(periodInfo: PeriodInfo, opts: AggregateOpts = {}): Promise<MenubarPayload> {
  const pf = opts.provider ?? 'all'
  const daysSelection = opts.daysSelection ?? null
  const fp = (p: ProjectSummary[]) => filterProjectsByName(p, opts.project ?? [], opts.exclude ?? [])

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayRange: DateRange = { start: todayStart, end: now }
  const todayStr = toDateString(todayStart)
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const historicalRangeEndStr = rangeEndStr < yesterdayStr ? rangeEndStr : yesterdayStr
  const isAllProviders = pf === 'all'

  let todayAllProjects: ProjectSummary[] | null = null
  let todayAllDays: ReturnType<typeof aggregateProjectsIntoDays> | null = null

  const getTodayAllProjects = async (): Promise<ProjectSummary[]> => {
    if (!todayAllProjects) {
      todayAllProjects = fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true }))
    }
    return todayAllProjects
  }

  const getTodayAllDays = async (): Promise<ReturnType<typeof aggregateProjectsIntoDays>> => {
    if (!todayAllDays) {
      todayAllDays = aggregateProjectsIntoDays(await getTodayAllProjects())
    }
    return todayAllDays
  }

  // Assigned in every branch below (scoped-valid, or the !effectivelyScoped
  // fallthrough); the `!` tells the compiler what the flag guarantees.
  let currentData!: PeriodData
  let scanProjects!: ProjectSummary[]
  let scanRange!: DateRange
  let cache: DailyCache = emptyCache()
  let durablePeriodTotals: PeriodTotals | undefined
  /// The exact day set behind the all-provider headline (cache-backed
  /// historical days + today's live days, day-filtered). Non-null only on the
  /// unscoped all-provider path; it is the authority the projects view merges
  /// from, so carried days count even after their session files are gone.
  let cacheDaysForPeriod: DailyEntry[] | null = null
  let sessionCountCacheDays: DailyEntry[] | null = null
  let scanDays: DailyEntry[] | undefined
  let claudeConfigs: ClaudeConfigSelector | undefined
  const requestedClaudeConfigSourceId = opts.claudeConfigSourceId?.trim() || null
  const isClaudeConfigScoped = requestedClaudeConfigSourceId !== null

  // Captured synchronously right after whichever branch's primary parse resolves —
  // the ONLY safe read point for the module-level hydration global. Re-reading the
  // global later would race against this function's own history-block re-parse and
  // against concurrent requests (web-dashboard SWR, parallel MCP calls).
  let hydration: ReturnType<typeof sessionHydrationSnapshot> | undefined
  let effectivelyScoped = false
  if (isClaudeConfigScoped) {
    // A config source scopes Claude usage only, so scan just Claude (main.ts
    // rejects a contradictory non-Claude --provider). This also avoids parsing
    // every other provider's corpus on each scoped refresh.
    const rawProjects = fp(await parseAllSessions(periodInfo.range, 'claude'))
    hydration = sessionHydrationSnapshot(periodInfo.range.start)
    const fullProjects = daysSelection ? filterProjectsByDays(rawProjects, daysSelection.days) : rawProjects
    claudeConfigs = await claudeConfigSelector(fullProjects, requestedClaudeConfigSourceId)
    const selectedSourceId = claudeConfigs?.selectedId ?? null
    if (selectedSourceId) {
      effectivelyScoped = true
      scanProjects = filterProjectsByClaudeConfigSource(fullProjects, selectedSourceId)
      scanRange = periodInfo.range
      currentData = buildPeriodData(periodInfo.label, scanProjects)
    }
    // A stale/invalid id does NOT validate: fall through to the normal path so
    // an --provider all query returns real all-provider totals instead of the
    // Claude-only scan. claudeConfigs (selectedId null) is kept so the selector
    // still renders.
  }
  if (!effectivelyScoped) {
    // Every non-config-scoped headline is built by the shared durable-totals
    // builder. The all-provider path hydrates the cache; a provider-filtered
    // path overlays that provider's surviving source slices without scanning
    // unrelated providers. Expired-source history remains durable in both.
    const durable = await buildDurablePeriod(periodInfo, {
      provider: pf,
      project: opts.project,
      exclude: opts.exclude,
      daysSelection,
    })
    hydration = sessionHydrationSnapshot(periodInfo.range.start)
    currentData = durable.data
    scanProjects = durable.liveProjects
    scanRange = durable.scanRange
    cacheDaysForPeriod = durable.days
    sessionCountCacheDays = durable.sessionCountCacheDays
    cache = durable.cache
    todayAllDays = durable.todayAllDays
    scanDays = durable.liveDays
    durablePeriodTotals = durable.periodTotals
  }
  claudeConfigs = claudeConfigs ?? await claudeConfigSelector(scanProjects, null)

  // Codex credits for the period. Reuses the models aggregation (billable output
  // already includes reasoning for codex, keeps non-cached input + cached-read
  // separate) so the figure matches the official credit rates.
  const modelRows = await aggregateModels(scanProjects)
  currentData.codexCredits = modelRows.reduce(
    (sum, r) => sum + (r.provider === 'codex' && r.credits != null ? r.credits : 0),
    0,
  )

  // PROVIDERS
  // For .all: enumerate every provider with usage across the period (from cache) + installed-but-idle.
  // `hasUsage` preserves token-only and subscription-backed activity while
  // distinguishing a provider merely discovered on disk.
  // For specific: just this single provider with its scoped totals.
  const allProviders = await getAllProviders()
  const displayNameByName = new Map(allProviders.map(p => [p.name, p.displayName]))
  const providers: ProviderCost[] = []
  if (isClaudeConfigScoped) {
    const providerTotals: Record<string, ProviderSliceTotal> = {}
    for (const d of aggregateProjectsIntoDays(scanProjects)) {
      for (const [name, p] of Object.entries(d.providers)) addProviderSlice(providerTotals, name, p)
    }
    for (const [name, total] of Object.entries(providerTotals)) {
      providers.push({ name, displayName: displayNameByName.get(name) ?? name, ...total })
    }
    if (providers.length === 0 && claudeConfigs?.selectedId) {
      providers.push({ name: 'claude', displayName: displayNameByName.get('claude') ?? 'Claude', cost: 0, calls: 0, hasUsage: false })
    }
  } else if (isAllProviders) {
    // Reuse the day set the headline was built from instead of rebuilding one
    // straight out of the cache. The rebuilt version unioned unfiltered historical
    // days with an already-filtered today, so per-provider costs counted every
    // carried day whole while today honoured --project/--exclude, and the provider
    // list could not be reconciled with the By Project panel (#865).
    //
    // durable.days is that same union, already narrowed by range, day selection and
    // the project filter, which is what the comment above the buildDurablePeriod
    // call already promised this section would use. Non-null here: this branch
    // implies !isClaudeConfigScoped, which forces the !effectivelyScoped path that
    // assigns it.
    const allDaysForProviders = cacheDaysForPeriod ?? []
    const providerTotals: Record<string, ProviderSliceTotal> = {}
    for (const d of allDaysForProviders) {
      for (const [name, p] of Object.entries(d.providers)) addProviderSlice(providerTotals, name, p)
    }
    // The gateway slice is still on every day (only the day-level rollups drop
    // it), so its row carries the full amount and says it is not in the total.
    const gatewayExcluded = excludesGatewayFromTotals(pf)
    for (const [name, total] of Object.entries(providerTotals)) {
      providers.push({
        name,
        displayName: displayNameByName.get(name) ?? name,
        ...total,
        ...(gatewayExcluded && name === AGGREGATE_ONLY_PROVIDER ? { excludedFromTotal: true as const } : {}),
      })
    }
    for (const p of allProviders) {
      if (providers.some(pc => pc.name === toolOf(p.name))) continue
      const sources = await safeDiscoverSessions(p)
      if (sources.length > 0) providers.push({ name: toolOf(p.name), displayName: p.displayName, cost: 0, calls: 0, hasUsage: false })
    }
  } else {
    const providerCacheRead = cacheReadForProviderDays(cacheDaysForPeriod ?? [], pf)
    providers.push({
      name: pf,
      displayName: displayNameByName.get(pf) ?? pf,
      cost: currentData.cost,
      calls: currentData.calls,
      // The whole period is this one provider, so the period totals ARE its
      // per-provider breakdown.
      inputTokens: currentData.inputTokens,
      outputTokens: currentData.outputTokens,
      sessions: currentData.sessions,
      sessionCountBasis: currentData.sessionCountBasis,
      ...providerCacheRead,
      hasUsage: currentData.cost > 0
        || currentData.savingsUSD > 0
        || currentData.calls > 0
        || currentData.sessions > 0
        || currentData.inputTokens > 0
        || currentData.outputTokens > 0
        || currentData.cacheReadTokens > 0
        || currentData.cacheWriteTokens > 0,
    })
  }

  if (isAllProviders || (isClaudeConfigScoped && effectivelyScoped)) {
    applyProviderSessionCounts(
      providers,
      scanProjects,
      !(isClaudeConfigScoped && effectivelyScoped)
        && (sessionCountCacheDays ?? []).some(dayLacksSessionIdentities),
    )
  }
  // Day slices carry no estimated split, so it comes from the live parse, the
  // same overlay the per-model rows get in buildDurablePeriod.
  const estimatedByProvider = new Map<string, number>()
  for (const r of modelRows) estimatedByProvider.set(r.provider, (estimatedByProvider.get(r.provider) ?? 0) + r.estimatedCostUSD)
  for (const p of providers) {
    const estimated = estimatedByProvider.get(p.name)
    if (estimated) p.estimatedCostUSD = estimated
  }

  // DAILY HISTORY (last 365 days)
  // Cache stores per-provider cost+calls per day in DailyEntry.providers, so we can derive
  // a provider-filtered history without re-parsing. Tokens aren't broken down per provider
  // in the cache, so the filtered view shows zero tokens (heatmap/trend still works on cost).
  const historyStartStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS))
  // Under a project filter the headline is sliced by buildDurablePeriod while
  // today's days come from the name-filtered parse, so without this the heatmap,
  // streak and month-to-date beside that headline were every project's spend for
  // all 364 days before today. Same slice the headline uses, same cost: a cache
  // day with no project split contributes nothing rather than everything.
  const rawCacheDays = getDaysInRange(cache, historyStartStr, yesterdayStr)
  const historyFilter = makeProjectFilter(opts.project, opts.exclude)
  const allCacheDays = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
    ? rawCacheDays.map(day => sliceDayToProject(day, historyFilter))
    : rawCacheDays

  let dailyHistory
  if (isClaudeConfigScoped && claudeConfigs?.selectedId) {
    const historyRange: DateRange = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS),
      end: now,
    }
    const historyProjects = filterProjectsByClaudeConfigSource(
      fp(await parseAllSessions(historyRange, 'claude')),
      claudeConfigs.selectedId,
    )
    dailyHistory = dailyEntriesToHistory(aggregateProjectsIntoDays(historyProjects))
  } else if (isAllProviders) {
    const todayDays = (await getTodayAllDays()).filter(d => d.date === todayStr)
    const fullHistory = excludeGatewayFromDays([...allCacheDays, ...todayDays], pf)
    dailyHistory = dailyEntriesToHistory(fullHistory)
  } else {
    const freshHistory = [...(scanDays ?? aggregateProjectsIntoDays(scanProjects)), ...(todayAllDays ?? [])]
      .filter(day => day.date >= historyStartStr && day.date <= todayStr)
    dailyHistory = dailyEntriesToHistory(overlayProviderDaySlices(allCacheDays, freshHistory, pf))
  }

  const home = homedir()
  const friendlyProject = (p: ProjectSummary) => displayBasename(p.projectPath || p.project, p.project, home)

  // Project totals come from the SAME day set as the headline when a cache
  // day set exists, so carried days count here too. Join is by case-preserving
  // abs-cwd identity, not provider slug: same cwd coalesces once; distinct cwd
  // with the same basename stays distinct. Explicit known cache paths never
  // fold into each other; pathless cache attaches only when cache+live agree
  // on one identity. Ambiguous pathless cache stays at the legacy slug and is
  // authoritative for matching live rows of that slug. Cost is per-contributor
  // (cache ?? live) otherwise. Days recorded before the projects rollup existed
  // have totals but no project split, so this list can sum to less than the
  // headline — an honest gap.
  const placedInPeriod: Placed = new Map()
  const sessionRows = foldedSessionRows(mergeProjectSplits(scanProjects))
  currentData.projects = buildPayloadProjects(scanProjects, cacheDaysForPeriod, home, sessionCountCacheDays, placedInPeriod, rowFinder(sessionRows))

  const effMap = aggregateModelEfficiency(scanProjects)
  currentData.modelEfficiency = [...effMap.entries()].map(([name, eff]) => ({
    name,
    costPerEdit: eff.costPerEditUSD,
    oneShotRate: eff.oneShotRate,
  }))

  const retryTax = { ...buildRetryTax(effMap.values()), byWork: reworkByWork(scanProjects) }

  currentData.listedSessions = sessionRows.length
  currentData.topSessions = sessionRows.map(row => ({
    project: friendlyProject(row.summary),
    cost: row.cost,
    savingsUSD: row.savingsUSD,
    calls: row.calls,
    date: row.startedAt?.split('T')[0] ?? '',
    // Drill-through identity (additive): provider + id let the desktop open
    // the exact session even when another provider reuses the id or title.
    // `projectKey` is the RAW session project (the sessions-list row key);
    // `project` above stays the friendly display name.
    sessionId: row.sessionId,
    provider: row.provider,
    projectKey: row.project,
  })).sort((a, b) => (b.cost + b.savingsUSD) - (a.cost + a.savingsUSD)).slice(0, 5)

  // PULL REQUESTS + BRANCHES (all-provider path only). Both are session-layer
  // aggregations over the surviving-session parse, so carried history cannot
  // contribute — expected and fine. PR links and per-turn git branches are
  // captured natively by Claude or correlated from any provider's saved session
  // through explicit references, exact launcher prompts, or unambiguous cwds.
  // Set only when non-empty so the payload omits them (and the app renders its
  // quiet empty state) whenever there is nothing to show. Excluded on the
  // Claude-config-scoped path (which replaces scanProjects with one config's
  // sessions) so this stays the genuine unscoped all-provider aggregation.
  if (isAllProviders && !effectivelyScoped) {
    if (opts.pullRequests !== false) {
      // One pass yields both rows and totals, so they never disagree.
      const { rows: prRows, totals: prTotals } = buildPrAttribution(mergeProjectSplits(scanProjects))
      if (prRows.length > 0) {
        currentData.pullRequests = {
          // PRs are user-auditable spend records, so never collapse the tail into
          // an opaque "Other" bucket. The desktop list scrolls with the page.
          rows: opts.overview ? nameRuns(prRows, sessionRows) : prRows,
          distinctCost: prTotals.cost,
          distinctSessions: prTotals.sessions,
          attributedCost: prTotals.attributedCost,
          unattributedCost: prTotals.unattributedCost,
          ...(prTotals.subagentSessions > 0 ? { subagentSessions: prTotals.subagentSessions } : {}),
        }
      }
    }
    const branchRows = aggregateByBranch(scanProjects)
    if (branchRows.length > 0) currentData.byBranch = branchRows.slice(0, TOP_BRANCHES)
  }
  const identities = identitySplit(scanProjects)
  if (identities) currentData.identities = identities

  // Routing waste: find cheapest reliable model (≥90% 1-shot, ≥5 edits),
  // then compute how much each pricier model overpaid.
  const reliableModels = [...effMap.values()]
    .filter(m => m.oneShotRate !== null && m.oneShotRate >= 90 && m.editTurns >= 5
      && (m.costPerEditUSD ?? 0) >= 0.01)
    .sort((a, b) => (a.costPerEditUSD ?? Infinity) - (b.costPerEditUSD ?? Infinity))
  const baseline = reliableModels[0]
  const routingWasteByModel = baseline
    ? [...effMap.values()]
        .filter(m => m.model !== baseline.model && m.editTurns > 0 && (m.costPerEditUSD ?? 0) > (baseline.costPerEditUSD ?? 0))
        .map(m => {
          const counterfactual = m.editTurns * (baseline.costPerEditUSD ?? 0)
          return {
            name: m.model,
            costPerEdit: m.costPerEditUSD ?? 0,
            editTurns: m.editTurns,
            actualUSD: m.editCostUSD,
            counterfactualUSD: counterfactual,
            savingsUSD: m.editCostUSD - counterfactual,
          }
        })
        .filter(m => m.savingsUSD > 0)
        .sort((a, b) => b.savingsUSD - a.savingsUSD)
    : []
  const routingWaste = {
    totalSavingsUSD: routingWasteByModel.reduce((s, m) => s + m.savingsUSD, 0),
    baselineModel: baseline?.model ?? '',
    baselineCostPerEdit: baseline?.costPerEditUSD ?? 0,
    byModel: routingWasteByModel.slice(0, 5),
  }

  const breakdowns: BreakdownArrays = (() => {
    const toolMap: Record<string, number> = Object.create(null)
    const skillMap: Record<string, { turns: number; cost: number }> = Object.create(null)
    const subagentMap: Record<string, { calls: number; cost: number }> = Object.create(null)
    const ompSubagentMap = new Map<string, {
      agentName: string
      model: string
      startedAt: string
      calls: number
      cost: number
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
    }>()
    const mcpMap: Record<string, number> = Object.create(null)
    // Local-model savings rollup: avoided spend (cost forced to $0, baseline
    // recorded) grouped by model and provider. Mirrors the per-call savingsUSD
    // that applyLocalModelSavings stamps in the parser.
    const savingsByModel = new Map<string, { calls: number; actualUSD: number; savingsUSD: number; baselineModel: string; inputTokens: number; outputTokens: number }>()
    const savingsByProvider = new Map<string, { calls: number; savingsUSD: number }>()
    let totalSavings = 0
    let totalSavingsCalls = 0
    for (const p of scanProjects) for (const s of p.sessions) {
      for (const [t, d] of Object.entries(s.toolBreakdown)) { if (!t.startsWith('lang:')) toolMap[t] = (ownValue(toolMap, t) ?? 0) + d.calls }
      for (const [sk, d] of Object.entries(s.skillBreakdown)) { const e = ownValue(skillMap, sk) ?? { turns: 0, cost: 0 }; e.turns += d.turns; e.cost += d.costUSD; skillMap[sk] = e }
      for (const [sa, d] of Object.entries(s.subagentBreakdown)) { const e = ownValue(subagentMap, sa) ?? { calls: 0, cost: 0 }; e.calls += d.calls; e.cost += d.costUSD; subagentMap[sa] = e }
      if (s.agentName && s.turns.some(turn => turn.assistantCalls.some(call => call.provider === 'omp'))) {
        const calls = s.turns.flatMap(turn => turn.assistantCalls)
        const models = Array.from(new Set(calls.map(call => call.model))).sort()
        const model = models.join(', ') || 'unknown'
        const startedAt = s.agentStartedAt ?? s.firstTimestamp
        const key = `${s.agentName}\u0000${model}\u0000${startedAt}`
        const entry = ompSubagentMap.get(key) ?? {
          agentName: s.agentName,
          model,
          startedAt,
          calls: 0,
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        }
        entry.calls += s.apiCalls
        entry.cost += s.totalCostUSD
        entry.inputTokens += s.totalInputTokens
        entry.outputTokens += s.totalOutputTokens
        entry.cacheReadTokens += s.totalCacheReadTokens
        entry.cacheWriteTokens += s.totalCacheWriteTokens
        ompSubagentMap.set(key, entry)
      }
      for (const [m, d] of Object.entries(s.mcpBreakdown)) { mcpMap[m] = (ownValue(mcpMap, m) ?? 0) + d.calls }
      for (const turn of s.turns) for (const call of turn.assistantCalls) {
        if (!call.savingsUSD || call.savingsUSD <= 0) continue
        // Saved DOLLARS/tokens keep every call, but the `calls` figures are
        // request counts: a supplementary accounting call (copilot rollup /
        // paired store row) can carry configured model-savings too and must
        // not count as a request.
        const callWeight = behavioralCallWeight(call)
        totalSavings += call.savingsUSD
        totalSavingsCalls += callWeight
        const modelKey = modelRowKey(call.model, call.route, call.provider)
        const acc = savingsByModel.get(modelKey) ?? { calls: 0, actualUSD: 0, savingsUSD: 0, baselineModel: call.savingsBaselineModel ?? '', inputTokens: 0, outputTokens: 0 }
        acc.calls += callWeight
        acc.actualUSD += call.costUSD
        acc.savingsUSD += call.savingsUSD
        acc.baselineModel = acc.baselineModel || (call.savingsBaselineModel ?? '')
        acc.inputTokens += call.usage.inputTokens
        acc.outputTokens += callBillableOutputTokens(call)
        savingsByModel.set(modelKey, acc)
        const provAcc = savingsByProvider.get(toolOf(call.provider)) ?? { calls: 0, savingsUSD: 0 }
        provAcc.calls += callWeight
        provAcc.savingsUSD += call.savingsUSD
        savingsByProvider.set(toolOf(call.provider), provAcc)
      }
    }
    const localModelSavings = {
      totalUSD: totalSavings,
      calls: totalSavingsCalls,
      byModel: Array.from(savingsByModel.entries()).sort(([, a], [, b]) => b.savingsUSD - a.savingsUSD).slice(0, 5).map(([name, d]) => ({ name, ...d })),
      byProvider: Array.from(savingsByProvider.entries()).sort(([, a], [, b]) => b.savingsUSD - a.savingsUSD).slice(0, 5).map(([name, d]) => ({ name, ...d })),
    }
    const subagents: SubagentRow[] = [
      ...Object.entries(subagentMap).map(([name, d]) => ({ name, ...d })),
      ...Array.from(ompSubagentMap.values()).map(entry => ({
        name: entry.agentName,
        ...entry,
        totalTokens: entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens,
      })),
    ]
    return {
      // Telemetry-only inputs: the model x task cross and session lengths, which
      // the payload itself does not carry. Bucketed inside the snapshot builder.
      telemetry: {
        modelTasks: aggregateModelTaskTurns(scanProjects),
        sessionMinutes: sessionDurationMinutes(scanProjects),
      },
      tools: Object.entries(toolMap).sort(([, a], [, b]) => b - a).slice(0, 10).map(([name, calls]) => ({ name, calls })),
      skills: Object.entries(skillMap).sort(([, a], [, b]) => b.cost - a.cost).slice(0, 10).map(([name, d]) => ({ name, ...d })),
      subagents: subagents.sort((a, b) => b.cost - a.cost || (b.totalTokens ?? 0) - (a.totalTokens ?? 0)),
      mcpServers: Object.entries(mcpMap).sort(([, a], [, b]) => b - a).slice(0, 10).map(([name, calls]) => ({ name, calls })),
      localModelSavings,
    }
  })()

  const overview = opts.overview && !daysSelection
    ? await overviewBlock({
      period: { range: periodInfo.range, days: cacheDaysForPeriod ?? daysInRange(aggregateProjectsIntoDays(scanProjects), periodInfo.range), projects: scanProjects, sessions: currentData.sessions },
      placed: placedInPeriod,
      sessions: sessionRows,
      today: todayStr,
      thisMonth: opts.overview === 'month',
      now,
      home,
      projectFilter: (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0,
      excludedTool: isAllProviders && !effectivelyScoped && excludesGatewayFromTotals(pf) ? AGGREGATE_ONLY_PROVIDER : null,
      toolNames: displayNameByName,
      // Of the whole machine: a project that began last week was at zero before, not unknown.
      // Not while the files are still being read: the days before them would look empty.
      firstDay: hydration?.complete === false ? null : [...cache.days, ...dailyHistory].find(day => day.date >= FIRST_POSSIBLE_DAY && (day.cost > 0 || day.calls > 0))?.date ?? null,
      settled: effectivelyScoped ? null : cache.days,
      ...(opts.breakdown ? { breakdown: { models: modelRows, work: await aggregateModels(scanProjects, { byTask: true }), audit: await aggregateAudit(scanProjects), accountOf: accountsOf(scanProjects) } } : {}),
      untraced: async range => {
        const from = toDateString(range.start), to = toDateString(range.end)
        if (!effectivelyScoped) {
          return new Map((opts.project?.length ?? 0) + (opts.exclude?.length ?? 0) > 0 ? daysInRange(cache.days, range).map(day => [day.date, costWithoutProject(day, pf)]) : [])
        }
        // An account is known from session files alone. Where the stored day cost clearly more than all files of
        // that day still say, some are gone, and nobody knows whose they were.
        const left = new Map(aggregateProjectsIntoDays(await parseAllSessions(range, 'claude')).map(day => [day.date, day.cost]))
        const stored = (await loadDailyCacheForProvider('claude')).days.filter(day => day.date >= from && day.date <= to)
        return new Map(stored.map(day => [day.date, slicesOf(day, 'claude').reduce((sum, slice) => sum + slice.cost, 0)] as const)
          .map(([date, cost]) => [date, cost - (left.get(date) ?? 0)] as const).filter(([date, lost]) => lost > (left.get(date) ?? 0) / 10))
      },
      read: effectivelyScoped
        ? async range => {
          const projects = filterProjectsByClaudeConfigSource(fp(await parseAllSessions(range, 'claude')), claudeConfigs!.selectedId!)
          return { range, days: daysInRange(aggregateProjectsIntoDays(projects), range), projects, sessions: buildPeriodData('', projects).sessions }
        }
        : async range => {
          const other = await buildDurablePeriod({ range, label: '' }, { provider: pf, project: opts.project, exclude: opts.exclude }, { cache, todayAllDays: todayAllDays ?? [] })
          return { range, days: other.days, projects: other.liveProjects, sessions: other.data.sessions }
        },
    })
    : undefined

  const optimize = opts.optimize === false ? null : await scanAndDetect(scanProjects, scanRange, opts.provider)
  const granularRange = opts.daysSelection?.range ?? scanRange
  const granularHistory = opts.timeline === false ? undefined : buildGranularHistory(scanProjects, granularRange)
  // `stale` keeps its original meaning: a read-only serve that could not see
  // real files. A first paint is incomplete for a different reason (files
  // deliberately sequenced behind it) and reports that through `hydration`
  // instead, so the two are never conflated.
  const partialFirstPaint = hydration?.deferredForFirstPaint === true
  const stale = hydration?.complete === false && !partialFirstPaint ? true : undefined
  const payload = buildMenubarPayload(currentData, providers, optimize, dailyHistory, retryTax, routingWaste, breakdowns, claudeConfigs, granularHistory, stale, hydrationStateFor(hydration, periodInfo.range))
  // Deliberately NOT derived from this payload's own history: that is narrowed
  // by the period, which made the same pill read a different number on every
  // tab. Emitted only from the all-provider path, whose cache and today set are
  // already the whole machine's: a provider-scoped render must not scan
  // unrelated providers just to count days, so it omits the field and consumers
  // keep the last one they were given.
  if (durablePeriodTotals) payload.periodTotals = durablePeriodTotals
  if (overview) payload.overview = overview
  if (isAllProviders) {
    const daysFrom = async (start: string) => [...getDaysInRange(cache, start, yesterdayStr), ...(await getTodayAllDays()).filter(d => d.date === todayStr)]
    payload.streak = activityStreak(await daysFrom(historyStartStr), now)
    // The days the recap itself reads: in January they go back further than the history above.
    const recap = hydration?.complete === false ? undefined : recapOffer(excludeGatewayFromDays(await daysFrom(toDateString(recapRange('year', now).start)), pf), now)
    if (recap) payload.recap = recap
  }
  // Plugin socket: add-only sections from loaded plugins (empty socket by
  // default, so the payload is byte-identical without plugins installed).
  const pluginSections = await pluginPayloadSections(await loadPlugins())
  if (Object.keys(pluginSections).length > 0) payload.plugins = pluginSections
  // Add-only live-session block. Its own disk pass is independent of the
  // aggregation above, so a failure here must leave the rest of the payload
  // intact rather than blank the menubar.
  const liveSessions = await collectLiveSessions(makeProjectFilter(opts.project, opts.exclude)).catch(() => null)
  if (liveSessions) payload.liveSessions = liveSessions
  return payload
}
