import { ExportScope, type ExportWindow } from './next/sync/SyncExport'
import {viewReports} from '../../src/sharing/sync-view'
import { RemoteData } from './next/sync/native'
import { SyncSlot } from './next/overview/Card'
import { SyncPanel, useSynced } from './next/sync/SyncPanel'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { isColdHydrating } from './components/CliErrorPanel'
import { EmptyNote } from './components/EmptyState'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Hint } from './components/Hint'
import { Panel } from './components/Panel'
import { Sidebar } from './components/Sidebar'
import { ToastHost } from './components/ToastHost'
import { SplashThenNudge } from './components/StarNudge'
import { UpdateBanner } from './components/UpdateBanner'
import { rangeLabel, TopBar } from './components/TopBar'
import { Window } from './components/Window'
import { stopYield } from './hooks/useYieldOnRequest'
import { clearPolledMemo, hasPolledMemo, pausePolledPersistence, polledMemoSavedAt, polledMemoTimestamp, primePolledMemo, readPolledMemo, usePolled, usePolledInFlight } from './hooks/usePolled'
import { closeDailyBudget, dailyBudgetUse } from './lib/budget'
import { formatCompact, formatUsd, setActiveCurrency, shortenProjectPath } from './lib/format'
import {
  EMPTY_FILTERS,
  filtersActive,
  modelFilters,
  projectFilters,
  unionFilters,
  type InvestigationFilters,
} from './lib/investigation'
import {
  backState,
  EMPTY_NAV_HISTORY,
  forwardState,
  persistNavState,
  pushState,
  readPersistedNavState,
  sameState,
  type NavHistory,
  type NavState,
} from './lib/navHistory'
import { motionClass } from './lib/motion'
import { clearOverviewHeadlines, readOverviewHeadline, writeOverviewHeadline } from './lib/overviewSnapshot'
import { codeburn, normalizeCliError } from './lib/ipc'
import { showToast } from './lib/toast'
import { effectiveLocale, isLocaleChoice, LocaleContext, setCurrentLocale, t, type Locale, type LocaleChoice } from './i18n'
import { trackEvent } from './lib/track'
import { isIdeHost, isMacPlatform, isModifierChord, shortcutLabel } from './lib/platform'
import { localDateKey, PERIOD_LABELS, periodWindowStart } from './lib/period'
import { generationAt } from './lib/generation'
import { applyTheme } from './lib/theme'
import { detectedProviders as detectedProviderList, providerLabel, readDisabledProviders, toolOf, type DetectedProvider } from './lib/providers'
import { useRefreshedLabel, type Refreshed } from './lib/refreshed'
import { readDesign, useAccentColors, useDesign } from './next/design'
import { BreakdownPage } from './next/breakdown/Breakdown'
import { ComparePage } from './next/compare/Compare'
import { coversOf } from './next/Covers'
import { HistoryContext, ViewBar } from './next/frame/Bar'
import { isPeriodOpen, ReadContext, useReading } from './next/history'
import { pageName, Sidebar as NextSidebar } from './next/frame/Sidebar'
import { Notices } from './next/notices/Notices'
import { Offer } from './next/offer/Offer'
import { useNews } from './next/offer/useNews'
import { Crash, RetryContext } from './next/notices/Trouble'
import { OptimizePage } from './next/optimize/Optimize'
import type { Ways } from './next/overview/open'
import { OverviewPage } from './next/overview/Overview'
import { PlansPage } from './next/plans/Plans'
import { PluginsPage } from './next/plugins/Plugins'
import { PullsPage } from './next/pulls/Pulls'
import { chosenChips } from './next/sessions/chips'
import { SessionsPage } from './next/sessions/Sessions'
import { SettingsPage } from './next/settings/Settings'
import { nothingText } from './next/text'
import { TodayPage } from './next/today/Today'
import { sinceText } from './next/today/rules'
import { ResultsPage } from './next/results/Results'
import { installReel } from './next/reel'
import { kindOfWork } from './next/names'
import { Place } from './next/place'
import { reportMemoKey } from './lib/reportMemoKey'
import { earlyLoads, isPage, isShown, pageForKey, pageLoads, type Section, pageOf } from './pages'
import { persistRefreshValue, readRefreshValue, resolveCadenceMs, useOnBattery, RefreshCadenceContext, type RefreshCadence } from './lib/refreshCadence'
import { OverviewContent, type InvestigateRequest } from './sections/Overview'
import { OptimizeContent } from './sections/Optimize'
import { Models } from './sections/Models'
import { INITIAL_VISIBLE, Sessions, type SessionSort } from './sections/Sessions'
import { PullRequestsContent, pullRequestsMemoKey } from './sections/PullRequests'
import { Compare } from './sections/Compare'
import { PeriodCompare } from './sections/PeriodCompare'
import { Plans } from './sections/Plans'
import { Settings, type SettingsPane } from './sections/Settings'
import { SpendContent } from './sections/Spend'
import { PluginsSection } from './sections/Plugins'
import type { DateRange, MenubarPayload, ModelReportRow, Period, Scope } from './lib/types'
import { Icon } from './components/icons'
import { IdeScopePicker } from './components/IdeScopePicker'
import { ProjectScopePicker, type TransientProject } from './components/ProjectScopePicker'
import { projectVisible } from './lib/projectMatch'

export { refreshedLabel } from './lib/refreshed'

// Bucket raw dollar amounts before they leave the machine: telemetry carries
// coarse ranges, never exact spend.
function costBucket(usd: number): string {
  if (usd < 1) return '<1'
  if (usd < 10) return '1-10'
  if (usd < 50) return '10-50'
  if (usd < 200) return '50-200'
  if (usd < 1000) return '200-1k'
  return '1k+'
}

// Bucket occurrence counts (MCP-server / skill invocations) the same way costBucket
// coarsens dollars: telemetry carries usage magnitude, never an exact tally.
function countBucket(n: number): string {
  if (!(n > 0)) return '0'
  if (n < 10) return '1-10'
  if (n < 100) return '10-100'
  if (n < 1000) return '100-1k'
  return '1k+'
}

/** Map each model to its dominant task category from the default models report.
 * `topCategory` is computed only in that view (not `--by-task`). The overview's
 * `topModels[].name` is the provider display name — for Claude that's exactly
 * `modelDisplayName`, so we key on both it and the raw `model` id and take the
 * highest-cost row per key (rows arrive cost-descending). */
export function topCategoryByModel(rows: ModelReportRow[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const row of rows) {
    if (!row.topCategory) continue
    if (!map.has(row.modelDisplayName)) map.set(row.modelDisplayName, row.topCategory)
    if (!map.has(row.model)) map.set(row.model, row.topCategory)
  }
  return map
}

/** The once-per-day anonymous aggregate, built in the renderer.
 * Fallback only: current CLIs compute the richer `payload.telemetrySnapshot`
 * (src/telemetry-snapshot.ts) so the desktop app and the Windows tray send the
 * identical shape. This builder covers a CLI that predates that field.
 * The main process dedups the event by calendar day either way. */
export function usageSnapshotProps(payload: MenubarPayload, modelCategories?: Map<string, string>): Record<string, unknown> {
  return {
    period: payload.current.label,
    providerCount: Object.keys(payload.current.providers).length,
    costBucket: costBucket(payload.current.cost),
    // Each top model with its coarse cost bucket, and — when the once-daily
    // by-model report joins — its dominant task category (a single name string,
    // never an array, so the sanitizer keeps it). This is the model x purpose cross.
    models: (payload.current.topModels ?? []).slice(0, 8).map(model => {
      const entry: Record<string, unknown> = { name: model.name, costBucket: costBucket(model.cost) }
      const topCategory = modelCategories?.get(model.name)
      if (topCategory) entry.topCategory = topCategory
      return entry
    }),
    // Per-provider spend, same cost-bucketing as models. `providers` maps lowercased
    // display name -> cost USD; sort by cost so the top spenders survive the cap.
    providers: Object.entries(payload.current.providers ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, cost]) => ({ name, costBucket: costBucket(cost) })),
    // Aggregate task categories (the "purpose" dimension across all models).
    categories: (payload.current.topActivities ?? []).slice(0, 12).map(activity => ({
      name: activity.name,
      // Task-completion signal: share of turns resolved in one shot, 2dp.
      oneShotRate: activity.oneShotRate == null ? -1 : Math.round(activity.oneShotRate * 100) / 100,
    })),
    // MCP servers and skills by name + bucketed usage. Names are config identifiers
    // (like model names), never args/paths/descriptions. Skills are measured in turns.
    mcpServers: (payload.current.mcpServers ?? []).slice(0, 12).map(server => ({
      name: server.name,
      callBucket: countBucket(server.calls),
    })),
    skills: (payload.current.skills ?? []).slice(0, 12).map(skill => ({
      name: skill.name,
      callBucket: countBucket(skill.turns),
    })),
  }
}

const STANDARD_PERIODS: Period[] = ['today', 'week', '30days', 'month', 'all', 'lifetime']

// Instant-switch memo key for an overview result. Shared by the overview poll
// and the provider prefetcher so the two never drift out of sync. Exported so
// the prefetch-storm test can assert warmed keys survive between polls.
export function overviewMemoKey(provider: string, period: Period, range: DateRange | null, configSource: string | null, scope: Scope = 'local', now = new Date()): string {
  const boundary = period === 'today'
    ? localDateKey(now)
    : period === 'month'
      ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
      : ''
  return `overview|${provider}|${period}|${range?.from ?? ''}-${range?.to ?? ''}|${configSource ?? ''}|${scope}|${boundary}`
}

/** Exact report identities that make a top-level destination complete enough
 * for its footer to claim a refresh time. Composite destinations use the oldest
 * constituent timestamp; a missing constituent remains "not refreshed yet". */
export function selectedReportMemoKeys(
  section: Section,
  period: Period,
  provider: string,
  range: DateRange | null,
  activeOverviewKey: string,
  disabledProviders: Iterable<string> = readDisabledProviders(),
  account: string | null = null,
): string[] {
  return pageLoads(section, { period, provider, range, account, overviewKey: activeOverviewKey, disabledProviders }).map(load => load.key)
}

// Prefetch pacing: wait a short idle after the first paint, then warm one
// provider at a time at low priority so the background scan never competes with
// the interaction the user is actually having.
const PREFETCH_START_DELAY_MS = 1500
/** The times a tool that holds its history has first (src/history-reader.ts). */
const NEAR_PERIODS: Period[] = ['30days', 'week', 'month', 'today']
// A warm spawn takes seconds, so a 400ms stagger let the loop fire the whole set
// almost at once; pace it wide enough that each warm genuinely trails the last.
const PREFETCH_STAGGER_MS = 2000
// Heavy-corpus report reads can briefly use more than a gigabyte while the CLI
// materializes a view. Leave a real cooling window between them: the queue still
// finishes comfortably while an app is left open, without keeping a laptop at
// sustained high CPU simply to make every possible future click instant.
const REPORT_PREFETCH_STAGGER_MS = 5000
function isPeriod(value: string): value is Period {
  return (STANDARD_PERIODS as string[]).includes(value)
}

/** The persisted "Default period" Settings writes, when there is one. */
function savedPeriod(): Period | null {
  let saved: string | null = null
  try { saved = globalThis.localStorage?.getItem('codeburn.defaultPeriod') ?? null } catch { /* storage can be unavailable */ }
  return saved && isPeriod(saved) ? saved : null
}

/** Boot period = the persisted "Default period" Settings writes, else today. */
function initialPeriod(): Period {
  return savedPeriod() ?? 'today'
}

/** Persisted Claude config override (empty/absent = aggregate all configs). */
function initialConfigSource(): string | null {
  try { return globalThis.localStorage?.getItem('codeburn.claudeConfigSource') || null } catch { return null }
}

function persistConfigSource(id: string | null): void {
  try {
    if (id) globalThis.localStorage?.setItem('codeburn.claudeConfigSource', id)
    else globalThis.localStorage?.removeItem('codeburn.claudeConfigSource')
  } catch { /* storage can be unavailable */ }
}

/** Boot scope = the persisted dashboard Scope setting, else local. */
function initialScope(): Scope {
  try { return globalThis.localStorage?.getItem('codeburn.scope') === 'combined' ? 'combined' : 'local' } catch { return 'local' }
}

function persistScope(scope: Scope): void {
  try { globalThis.localStorage?.setItem('codeburn.scope', scope) } catch { /* storage can be unavailable */ }
}

/// Boot mirror of the main-process filter, which arrives after the first poll.
function initialProjectFiltered(): boolean {
  try { return globalThis.localStorage?.getItem('codeburn.projectFiltered') === '1' } catch { return false }
}

function persistProjectFiltered(active: boolean): void {
  try { globalThis.localStorage?.setItem('codeburn.projectFiltered', active ? '1' : '0') } catch { /* storage can be unavailable */ }
}

/** Provides the app-wide refresh cadence (read persisted at boot, applied live)
 *  so every usePolled below reads it as its default interval. */
export function App() {
  const [refreshValue, setRefreshValue] = useState(readRefreshValue)
  const setValue = useCallback((value: string) => {
    setRefreshValue(value)
    persistRefreshValue(value)
  }, [])
  // On battery the live tier runs half as often; the user's chosen value is
  // still the base, and AC restores it.
  const onBattery = useOnBattery()
  const cadence = useMemo<RefreshCadence>(
    () => ({ value: refreshValue, intervalMs: resolveCadenceMs(refreshValue, onBattery), setValue }),
    [refreshValue, onBattery, setValue],
  )
  // Above the locale remount, so a language switch keeps the pick. A renderer
  // reload keeps the main process, and with it the last pick, so clear it there
  // before the first poll goes out.
  const [transientProject, setTransientProject] = useState<TransientProject | null>(() => {
    void codeburn.setTransientProject?.(null).catch(() => {})
    return null
  })
  return (
    <RefreshCadenceContext.Provider value={cadence}>
      <LocaleProvider>
        <ErrorBoundary>
          <AppMain transientProject={transientProject} onTransientProject={setTransientProject} />
        </ErrorBoundary>
      </LocaleProvider>
    </RefreshCadenceContext.Provider>
  )
}

/**
 * Resolves the active locale from the shared config `language` field (the same
 * key the CLI uses) and, when that is System, the OS locale the preload exposes.
 * Stage 1 renders English everywhere; this only wires the switch: it feeds the
 * Intl formatters (setCurrentLocale) and the <html lang> attribute, and lets the
 * Settings picker persist a new choice through the config-write IPC path.
 */
function LocaleProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<LocaleChoice>('system')
  useEffect(() => {
    void codeburn.getLanguage?.().then(saved => {
      if (saved && isLocaleChoice(saved)) setChoiceState(saved)
    }).catch(() => {})
  }, [])

  const locale: Locale = effectiveLocale(choice, codeburn.appLocale)
  useEffect(() => {
    setCurrentLocale(locale)
    document.documentElement.lang = locale
  }, [locale])

  const setChoice = useCallback((next: LocaleChoice) => {
    setChoiceState(next)
    void codeburn.setLanguage?.(next === 'system' ? null : next).catch(() => {})
  }, [])

  const value = useMemo(() => ({ locale, choice, setChoice }), [locale, choice, setChoice])
  // Remount the subtree on locale change so components using bare t() re-read the
  // active catalog. Switching language is a rare, deliberate action, so the brief
  // reload of transient UI state is acceptable.
  return <LocaleContext.Provider value={value}><Fragment key={locale}>{children}</Fragment></LocaleContext.Provider>
}

/** Boot position: the best-effort restart snapshot when it is still valid
 *  (section and period re-validated; a stale drawer revalidates itself once
 *  the destination data lands), else the plain defaults. */
function initialNavState(): NavState {
  const restored = readPersistedNavState()
  if (restored
    && isPage(restored.section)
    && isPeriod(restored.period)) {
    return { ...restored, range: restored.range ?? null, filters: restored.filters ?? EMPTY_FILTERS }
  }
  return {
    section: readDesign() === 'next' ? 'today' : 'overview',
    period: initialPeriod(),
    provider: 'all',
    range: null,
    filters: EMPTY_FILTERS,
    sessionId: null,
    sort: 'cost',
    visibleCount: INITIAL_VISIBLE,
  }
}

function AppMain({ transientProject, onTransientProject }: { transientProject: TransientProject | null; onTransientProject: (project: TransientProject | null) => void }) {
  const next = useDesign() === 'next'
  const news = useNews()
  const read = useReading(), isHeld = read !== null
  useAccentColors(next)
  useEffect(() => next ? installReel() : undefined, [next])
  const [nav, setNav] = useState<NavState>(initialNavState)
  const [history, setHistory] = useState<NavHistory>(EMPTY_NAV_HISTORY)
  // Mirrors for synchronous reads inside callbacks (commit/back/forward must
  // reason about the CURRENT state, not the one from the last render).
  const navRef = useRef(nav)
  navRef.current = nav
  const historyRef = useRef(history)
  historyRef.current = history

  const { provider, filters, sessionId: openSessionId } = nav
  // The old design has neither Today nor Results: a position there opens the Overview.
  const section = isShown(nav.section, next) ? nav.section : 'overview'
  // It shows today whatever days are chosen, and leaves that choice to the other pages.
  const onToday = section === 'today'
  const period = onToday ? 'today' : nav.period
  const customRange = onToday ? null : nav.range
  const [query, setQuery] = useState('')
  useEffect(() => { if (section !== 'sessions') setQuery('') }, [section])
  const [pickedDay, setPickedDay] = useState<Parameters<typeof TodayPage>[0]['picked']>(null)
  const [arranging, setArranging] = useState(false)
  useEffect(() => { if (section !== 'overview') setArranging(false) }, [section])
  const [settingsPane, setSettingsPane] = useState<SettingsPane>('general')
  const [providerCatalog, setProviderCatalog] = useState<{
    key: string | null
    entries: DetectedProvider[]
  }>({ key: null, entries: [] })
  const detectedProviders = providerCatalog.entries
  const [claudeConfigSource, setClaudeConfigSource] = useState<string | null>(initialConfigSource)
  const [requestedScope, setScopeState] = useState<Scope>(initialScope)
  const [refreshToken, setRefreshToken] = useState(0)
  // Bumped only by an explicit refresh (⌘R, the IDE command): the one refreshToken
  // source that may count as asking for a keychain read.
  const [userRefreshToken, setUserRefreshToken] = useState(0)
  const [projectFiltered, setProjectFiltered] = useState(initialProjectFiltered)
  // Combined reports unfiltered paired-device usage, so a project filter would
  // come back inside the aggregate. The filter wins, from the first poll.
  const scope: Scope = projectFiltered || transientProject || onToday || (next && provider!=='all') ? 'local' : requestedScope
  // Rolls the shell once per local calendar day: the overview memo keys bake in
  // a today/month boundary, so midnight must produce a re-render — but ticking
  // a wall clock every second would re-render the whole tree for a label one
  // row wide, so the per-second "refreshed Ns ago" tick lives in RefreshedAt.
  const dayRef = useRef(localDateKey(new Date()))
  const [, bumpDay] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => {
      const today = localDateKey(new Date())
      if (today !== dayRef.current) {
        dayRef.current = today
        bumpDay(n => n + 1)
      }
    }, 15_000)
    return () => window.clearInterval(id)
  }, [])
  const [, setCurrencyTick] = useState(0)
  const [snapshotRevision, setSnapshotRevision] = useState(0)
  const configGenerationRef = useRef(0)

  /** Commit a new app position: one history entry per committed change, with
   *  identical consecutive states coalesced (poll refreshes never push). */
  const commitNav = useCallback((patch: Partial<NavState>) => {
    const current = navRef.current
    const next = { ...current, ...patch }
    if (next === current) return
    navRef.current = next
    setNav(next)
    setHistory(currentHistory => pushState(currentHistory, current, next))
  }, [])

  // Nobody chose to leave it: an entry of its own would bring Back here again and again.
  const dropSession = useCallback(() => {
    const next = { ...navRef.current, sessionId: null }
    navRef.current = next
    setNav(next)
    setHistory(before => before.past.length > 0 && sameState(before.past.at(-1)!, next) ? { ...before, past: before.past.slice(0, -1) } : before)
  }, [])

  // The new UI can scope remote session contributions alongside local provider reports.
  const dropScopesFor = useCallback((tool: string) => {
    if (tool === 'all') return
    if ((!next || !codeburn.deviceSync) && requestedScope === 'combined') { setScopeState('local'); persistScope('local') }
    if (claudeConfigSource && tool !== 'claude') { setClaudeConfigSource(null); persistConfigSource(null) }
  }, [next, requestedScope, claudeConfigSource])

  const restore = useCallback((result: ReturnType<typeof backState>) => {
    if (!result) return
    historyRef.current = result.history
    setHistory(result.history)
    navRef.current = result.state
    setNav(result.state)
    // The history holds the tool, but neither the computers nor the account.
    dropScopesFor(result.state.provider)
  }, [dropScopesFor])

  const goBack = useCallback(() => restore(backState(historyRef.current, navRef.current)), [restore])
  const goForward = useCallback(() => restore(forwardState(historyRef.current, navRef.current)), [restore])

  const canBack = history.past.length > 0
  const canForward = history.future.length > 0
  const navHistory = useMemo(() => ({ canBack, canForward, onBack: goBack, onForward: goForward }), [canBack, canForward, goBack, goForward])

  // Best-effort restart restore of the app position (section, selection,
  // drawer): the snapshot revalidates lazily — the Sessions drawer closes
  // itself when its session is no longer in the reloaded population.
  useEffect(() => { persistNavState(section === nav.section ? nav : { ...nav, section }) }, [nav, section])

  /** A drill-through entry from any report: navigate to Sessions with the
   *  selection applied (and the drawer pre-opened for a session entry). While
   *  an investigation is already active, a second aggregate click UNIONS into
   *  it (the OR rule within a dimension; the drawer closes for revalidation). */
  const investigate = useCallback((request: InvestigateRequest) => {
    const current = navRef.current
    // An active investigation survives going Back to the graph (that is the
    // point of returning with context), so a further aggregate click unions
    // into it instead of discarding it. With no active selection the click
    // starts a fresh one.
    const filters = filtersActive(current.filters)
      ? unionFilters(current.filters, request.filters)
      : request.filters
    commitNav({ section: 'sessions', filters, sessionId: request.sessionId ?? null, visibleCount: INITIAL_VISIBLE })
  }, [commitNav])

  // Preserve the 2/3-arg call shapes when no config is scoped so the CLI argv
  // stays flag-free; only add --claude-config-source once a config is picked.
  // Combined scope aggregates paired-device usage; the CLI rejects it alongside
  // a provider/config filter, so onScopeChange forces provider='all' and clears
  // the config scope before this poll runs. Passing scope='local' produces the
  // same flag-free argv as before, so local users are unaffected.
  // Layout, not passive: it must reach main before any section's fetch for the
  // new selection, and child passive effects run before this component's.
  const rangeFrom = customRange?.from
  const rangeTo = customRange?.to
  useLayoutEffect(() => {
    void codeburn.setSelection?.(period, provider, rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : undefined).catch(() => {})
  }, [period, provider, rangeFrom, rangeTo])
  useEffect(() => next ? undefined : stopYield, [next, period, provider, rangeFrom, rangeTo])
  const activeOverviewKey = overviewMemoKey(provider, period, customRange, claudeConfigSource, scope, new Date())
  // Provider membership is period/range-specific. Keep the catalog tied to the
  // exact unscoped local overview that produced it so a scoped view cannot leak
  // providers from a different time horizon while its own payload is loading.
  const allProviderOverviewKey = overviewMemoKey('all', period, customRange, null, 'local', new Date())
  // Only the Pull Requests page draws the list, so the shared poll asks for it
  // while that page is shown, under its own key, and runs lean everywhere else.
  const withPullRequests = section === 'pullRequests'
  const overviewPollKey = withPullRequests ? pullRequestsMemoKey(activeOverviewKey) : activeOverviewKey
  const polledOverview = usePolled<MenubarPayload>(
    () => next
      ? codeburn.getOverview(period, scope === 'combined' ? 'all' : provider, customRange ?? undefined, scope === 'combined' ? undefined : claudeConfigSource ?? undefined, undefined, scope === 'combined' ? 'combined' : undefined, withPullRequests, true)
      : withPullRequests
      ? codeburn.getOverview(period, scope === 'combined' ? 'all' : provider, customRange ?? undefined, scope === 'combined' ? undefined : claudeConfigSource, undefined, scope === 'combined' ? 'combined' : undefined, true)
      : scope === 'combined'
      ? codeburn.getOverview(period, 'all', customRange ?? undefined, undefined, undefined, 'combined')
      : claudeConfigSource
      ? codeburn.getOverview(period, provider, customRange ?? undefined, claudeConfigSource)
      : customRange
      ? codeburn.getOverview(period, provider, customRange)
      : codeburn.getOverview(period, provider),
    [period, provider, customRange?.from, customRange?.to, claudeConfigSource, scope, next],
    { memoKey: overviewPollKey },
  )
  // Until the list arrives, the shell keeps showing this selection's lean
  // payload; only the page's rows wait for the full one.
  const leanForShell = withPullRequests && (!polledOverview.data || (polledMemoTimestamp(activeOverviewKey) ?? 0) > (polledMemoTimestamp(overviewPollKey) ?? 0))
    ? readPolledMemo<MenubarPayload>(activeOverviewKey)
    : undefined
  useEffect(() => {
    if (!withPullRequests || !polledOverview.data || polledOverview.dataKey !== overviewPollKey) return
    // The lean copy keeps the list payload's own fetch time. A payload restored
    // from disk has none in this run, and an older one must not replace a newer
    // Overview answer.
    const fetchedAt = polledMemoTimestamp(overviewPollKey)
    if (fetchedAt == null || fetchedAt <= (polledMemoTimestamp(activeOverviewKey) ?? -Infinity)) return
    const { pullRequests: _list, ...current } = polledOverview.data.current
    primePolledMemo(activeOverviewKey, { ...polledOverview.data, current }, fetchedAt)
  }, [activeOverviewKey, overviewPollKey, polledOverview.data, polledOverview.dataKey, withPullRequests])
  const overview = leanForShell ? { ...polledOverview, data: leanForShell, dataKey: activeOverviewKey } : polledOverview
  const refreshOverview = overview.refresh
  // A compact, privacy-minimized last exact headline makes a returning launch or
  // an as-yet-unwarmed period useful immediately. It is never presented as the
  // current answer: the full authoritative fetch starts normally behind it.
  const headlineSnapshot = useMemo(
    () => customRange || scope !== 'local' || transientProject ? null : readOverviewHeadline(activeOverviewKey),
    [activeOverviewKey, customRange, scope, snapshotRevision, transientProject],
  )

  useEffect(() => {
    // React renders once with the previous hook result before the dependency-
    // change effect clears or swaps it. Never persist that previous payload
    // beneath the newly selected period/provider key.
    if (!overview.data || overview.lastSuccessAt == null || overview.dataKey !== overviewPollKey || customRange || scope !== 'local' || transientProject) return
    writeOverviewHeadline(activeOverviewKey, overview.data, overview.lastSuccessAt)
  }, [activeOverviewKey, customRange, overview.data, overview.dataKey, overview.lastSuccessAt, overviewPollKey, scope, transientProject])

  useEffect(() => {
    if (overview.data || !headlineSnapshot?.currency) return
    setActiveCurrency(headlineSnapshot.currency)
    setCurrencyTick(tick => tick + 1)
  }, [headlineSnapshot?.currency, overview.data])

  // Boot readiness: the overview poll is the single cold-cache warmer (long
  // timeout + progress). Other sections gate their first CLI spawn on this so a
  // cold first run hydrates ONCE here instead of fanning out into a parallel
  // full-history parse per section. Flips true the moment overview first has data
  // OR a (resolved) error; LATCHED, so a later uncached switch (which clears
  // overview.data to paint a skeleton) can never re-gate the sections.
  // A cold-hydration failure is NOT a resolution: flipping ready on it released
  // every section to spawn its own read behind the still-running parse, and each
  // one then died on its own timeout. Stay gated (and keep the splash) until the
  // hydration actually settles.
  // #1111: with no persisted default the app opens on Today and falls back to 7
  // days once, when the first payload shows today has no sessions yet. Disarmed
  // by the period picker, so it can never move a period the user chose.
  const autoPeriod = useRef(savedPeriod() === null)
  useEffect(() => {
    const sessions = overview.data?.combined?.combined.calls ?? overview.data?.current.sessions
    if (onToday || !autoPeriod.current || sessions === undefined) return
    autoPeriod.current = false
    if (period === 'today' && sessions === 0) commitNav({ period: 'week', visibleCount: INITIAL_VISIBLE })
  }, [overview.data, period, onToday])

  const overviewCold = isColdHydrating(overview.error)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (overview.data != null || (overview.error != null && !overviewCold)) setReady(true)
  }, [overview.data, overview.error, overviewCold])

  // Telemetry onboarding page is hidden for now (component kept for later). On
  // first launch, silently complete onboarding with the default (on); users
  // change it in Settings. Bridge
  // calls stay typeof-guarded so an older preload degrades to no tracking.
  // The new design does it when its first start is over (next/first).
  useEffect(() => {
    if (next || typeof codeburn.telemetryStatus !== 'function') return
    codeburn.telemetryStatus()
      .then(status => {
        if (status && !status.onboarded && typeof codeburn.completeOnboarding === 'function') {
          void codeburn.completeOnboarding(status.defaultEnabled).catch(() => {})
        }
      })
      .catch(() => { /* telemetry unavailable */ })
  }, [])

  useEffect(() => { void codeburn.watchLimits?.(readDisabledProviders()).catch(() => {}) }, [])

  // Once-per-day anonymous usage aggregate, only from the canonical view
  // (all providers, standard period, no config scope) so buckets are stable.
  // Gated to the first qualifying render per calendar day (main also dedups the
  // event). Current CLIs hand us the finished, already-bucketed snapshot and we
  // forward it verbatim; only an older CLI falls back to the renderer builder,
  // which needs an extra by-model report fetch to get the model x category cross
  // and still emits without it if that fetch fails.
  const snapshotDayRef = useRef<string | null>(null)
  useEffect(() => {
    if (!overview.data || provider !== 'all' || customRange || claudeConfigSource || scope !== 'local' || transientProject) return
    const today = localDateKey(new Date())
    if (snapshotDayRef.current === today) return
    snapshotDayRef.current = today
    const payload = overview.data
    const fromCli = payload.telemetrySnapshot
    if (fromCli && typeof fromCli === 'object') {
      trackEvent('usage_snapshot', fromCli)
      return
    }
    void (async () => {
      let modelCategories: Map<string, string> | undefined
      // A superseded read was never sent: ask again, behind whatever is on screen now.
      for (;;) {
        try {
          modelCategories = topCategoryByModel(await codeburn.getModels(period, 'all', false, undefined, true))
        } catch (err) {
          if (normalizeCliError(err).kind === 'superseded') continue
          /* degrade: emit the snapshot without per-model topCategory */
        }
        break
      }
      trackEvent('usage_snapshot', usageSnapshotProps(payload, modelCategories))
    })()
  }, [overview.data, provider, customRange, claudeConfigSource, scope, period, transientProject])

  useEffect(() => {
    let saved: string | null = null
    try { saved = globalThis.localStorage?.getItem('codeburn.theme') ?? null } catch { /* storage can be unavailable */ }
    // An explicit "system" choice still follows the OS; only a fresh install with no choice at
    // all defaults to light rather than to the OS setting.
    applyTheme(saved === 'dark' || saved === 'system' ? saved : 'light')
  }, [])

  useEffect(() => {
    // Only the all-provider payload is authoritative for the picker. A scoped
    // payload contains just the selected provider; merging it forever also
    // leaked idle providers across period changes.
    if (!overview.data || overview.switching || provider !== 'all' || claudeConfigSource || scope !== 'local') return
    setProviderCatalog({ key: allProviderOverviewKey, entries: detectedProviderList(overview.data.current) })
  }, [allProviderOverviewKey, claudeConfigSource, overview.data, overview.switching, provider, scope])

  const selectedProviderEntry = useMemo(() => provider === 'all'
    ? null
    : detectedProviders.find(entry => entry.id === provider) ?? { id: provider, label: providerLabel(provider), cost: 0, idle: false },
  [detectedProviders, provider])
  const visibleProviderEntries = useMemo(() => providerCatalog.key === allProviderOverviewKey
    ? detectedProviders
    : selectedProviderEntry
      ? [selectedProviderEntry]
      : [],
  [allProviderOverviewKey, detectedProviders, providerCatalog.key, selectedProviderEntry])
  // The sweep needs only WHICH providers to warm. Their costs move on every
  // poll, so depending on the entry objects tore the prefetch effect down and
  // restarted it every cadence tick, discarding any warm still in flight and
  // re-issuing it forever on a corpus where a warm outlives the interval.
  const warmProviderIds = useMemo(
    () => visibleProviderEntries.filter(entry => !entry.idle).map(entry => entry.id).join('\u0000'),
    [visibleProviderEntries])

  useEffect(() => {
    const currency = overview.data?.currency
    if (!currency) return
    // While `switching`, `data` is a memo-served payload from a previous key that
    // may carry a STALE currency (cached before a Settings currency change): never
    // let it regress the display. Apply currency only from a freshly-resolved
    // fetch; the fresh result (switching false) re-runs this and applies the real
    // one. clearPolledMemo() on a currency mutation also purges those stale entries.
    if (overview.switching) return
    setActiveCurrency(currency)
    setCurrencyTick(tick => tick + 1)
  }, [overview.data?.currency?.code, overview.data?.currency?.rate, overview.data?.currency?.symbol, overview.switching])

  // Prefetch for millisecond switches: once the first overview has resolved,
  // quietly warm the SELECTED period's first-click reports for the active
  // provider, then that same period for the other detected providers. Only the
  // selected period: sweeping all six horizons cost ~18 CPU-seconds a minute for
  // five minutes and 2.8 GB peak on a real corpus, to pre-answer switches most
  // users never make. A tool that holds its history in memory answers the near
  // ones for a second or two each, so they come first, once. Any other period
  // the user does select takes the ordinary on-demand
  // path (usePolled shows its loading state). The CLI's own read-cache +
  // in-flight coalescing keep it from double-spawning against a live user fetch;
  // hasPolledMemo skips any result already warm (including one warmed by a real
  // visit).
  //
  // `warmedKeys` is a session-lifetime once-per-key guard: a (provider,period)
  // memo key is marked once a usable result lands, so an effect re-run — e.g. an
  // overview poll that momentarily blanked `overview.data` — can never re-spawn
  // work already warmed. A warm that rejects or comes back partially hydrated
  // marks nothing, so a later pass retries that key. New keys (a new provider
  // id, or a period switch) still warm exactly once. Without this the prefetch
  // re-fired every poll: redundant full-history CLI parses every 30s, forever.
  // Mirror the visible overview's fetch state into a ref so the prefetch can hold
  // for a user-triggered fetch without re-arming the whole loop on each toggle.
  const overviewBusyRef = useRef(false)
  overviewBusyRef.current = overview.loading
  const warmedKeys = useRef<Set<string>>(new Set())
  useEffect(() => {
    // Keep this first slice local-only; combined scope has its own remote-data
    // lifecycle and must not inherit local-corpus assumptions by accident.
    if (!ready || overview.data == null || customRange || claudeConfigSource || scope !== 'local' || transientProject) return
    let cancelled = false
    // Pending hidden-window waiters, so teardown can release them instead of
    // leaving the sweep parked on a listener forever.
    const wakeups = new Set<() => void>()
    // Hold before every warm request: while a user-triggered fetch is in flight
    // (it takes priority) and while the window is hidden (nobody is waiting on a
    // speculative result, so the sweep pauses and resumes on its own). A hidden
    // window can stay hidden for hours, so that half waits on the event rather
    // than waking the renderer every couple of seconds for nothing.
    const holdWhileBusyOrHidden = async () => {
      while (!cancelled && (overviewBusyRef.current || document.visibilityState === 'hidden')) {
        if (document.visibilityState === 'hidden') {
          await new Promise<void>(resolve => {
            const wake = () => { document.removeEventListener('visibilitychange', wake); wakeups.delete(wake); resolve() }
            document.addEventListener('visibilitychange', wake)
            wakeups.add(wake)
          })
        } else {
          await new Promise(resolve => setTimeout(resolve, PREFETCH_STAGGER_MS))
        }
      }
    }
    /** Answers whether it had to be asked for. */
    const warmView = async (of: Period, targetProvider: string): Promise<boolean> => {
      const key = overviewMemoKey(targetProvider, of, null, null)
      const isWarm = () => cancelled || warmedKeys.current.has(key) || hasPolledMemo(key)
      if (isWarm()) return false
      await holdWhileBusyOrHidden()
      if (isWarm()) return false
      try {
        const configGeneration = configGenerationRef.current
        const value = next
          ? await codeburn.getOverview(of, targetProvider, undefined, undefined, true, undefined, false, true)
          : await codeburn.getOverview(of, targetProvider, undefined, undefined, true)
        // A result is kept, and the key marked warm, only when it is usable:
        // computed under the current config and fully hydrated. A rejection or
        // a partial parse marks nothing, so a later pass retries that key.
        if (configGeneration === configGenerationRef.current
          && value.hydration?.complete !== false) {
          primePolledMemo(key, value)
          writeOverviewHeadline(key, value)
          warmedKeys.current.add(key)
        }
      } catch { /* a real switch will retry and surface the error */ }
      return true
    }
    const warm = async () => {
      if (isHeld) for (const near of NEAR_PERIODS) await warmView(near, provider)

      // The selected period's first-click reports. (Its overview needs no warm:
      // the visible poll's own result is already under that exact memo key.) The
      // queue is deliberately serial. Results use the exact section memo keys,
      // then persist through usePolled so tomorrow's launch paints them before
      // revalidation.
      for (const target of earlyLoads(period, provider)) {
        if (cancelled) break
        if (hasPolledMemo(target.key)) continue
        await holdWhileBusyOrHidden()
        // The hold has no bound (a hidden window, a busy overview), so re-test
        // both gates on the way out: never spend a heavy query on a sweep the
        // user has already abandoned, nor on a section they visited meanwhile.
        if (cancelled) break
        if (hasPolledMemo(target.key)) continue
        try {
          const configGeneration = configGenerationRef.current
          const value = await target.early()
          // Deliberately NOT gated on `cancelled`: the memo key names its own
          // period and provider, so a result that lands after this effect was
          // torn down is still the right answer for its own key. Only a config
          // change (new generation) makes it wrong.
          if (configGeneration === configGenerationRef.current) primePolledMemo(target.key, value)
        } catch { /* on-demand visit will retry and surface the error */ }
        if (!cancelled) await new Promise(resolve => setTimeout(resolve, REPORT_PREFETCH_STAGGER_MS))
      }

      // Keep the current-main provider-switch contract while the shared Core
      // provider snapshot work is still held: warm the visible period for each
      // detected provider only after the higher-value report queue.
      for (const targetProvider of warmProviderIds ? warmProviderIds.split('\u0000') : []) {
        if (cancelled) break
        if (targetProvider === provider || !await warmView(period, targetProvider)) continue
        if (!cancelled) await new Promise(resolve => setTimeout(resolve, PREFETCH_STAGGER_MS))
      }
    }
    const start = setTimeout(() => { void warm() }, PREFETCH_START_DELAY_MS)
    return () => { cancelled = true; clearTimeout(start); for (const wake of [...wakeups]) wake() }
    // `overview.data == null` (a boolean) gates on first-resolution without
    // re-running every poll; the data content itself is intentionally not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, period, provider, warmProviderIds, customRange, claudeConfigSource, scope, snapshotRevision, overview.data == null, transientProject, next, isHeld])

  const refreshVisible = useCallback(() => {
    refreshOverview()
    setRefreshToken(token => token + 1)
  }, [refreshOverview])
  const userRefresh = useCallback(() => {
    setUserRefreshToken(token => token + 1)
    refreshVisible()
  }, [refreshVisible])
  // The first reading starts with the newest days, so a time that reaches back
  // further is not shown before it is over. Nobody chose this: no entry of its own.
  const isShut = next && !isPeriodOpen(read, period, customRange)
  useEffect(() => {
    if (!isShut) return
    commitNav({ period: '30days', range: null, visibleCount: INITIAL_VISIBLE })
  }, [isShut, commitNav])
  // More is read than the numbers on the page were made from: older days to compare with, or what is new since the last start.
  const readVersion = useRef(0)
  useEffect(() => {
    if (!read || read.from === null) return
    // The first look can come after the second version, and the numbers before it.
    if (read.version !== Math.max(readVersion.current, 1)) refreshVisible()
    readVersion.current = read.version
  }, [read, refreshVisible])
  // A refresh that arrives with a navigation runs after the new section has
  // mounted, so a quota view it opens sees the bump and forces once.
  const [refreshAfterNav, setRefreshAfterNav] = useState(false)
  useEffect(() => {
    if (!refreshAfterNav) return
    setRefreshAfterNav(false)
    userRefresh()
  }, [refreshAfterNav, userRefresh])

  // A Settings action changed config that alters computed costs/currency
  // (currency/alias/plan/price-override). The electron read-cache is flushed CLI-
  // side, but the renderer's instant-switch memo still holds payloads computed
  // under the OLD config — a later provider switch would repaint the stale currency.
  // Purge the memo, then force-refresh the active view so the new values land in a
  // couple seconds (quick like the menubar) instead of at the next poll.
  const onConfigMutated = useCallback(() => {
    configGenerationRef.current++
    warmedKeys.current.clear()
    clearPolledMemo()
    clearOverviewHeadlines()
    setSnapshotRevision(revision => revision + 1)
    refreshVisible()
  }, [refreshVisible])

  // Main first, so no fetch after the cache purge can run under the old scope.
  const selectProject = useCallback((next: TransientProject | null) => {
    void codeburn.setTransientProject?.(next?.path ?? null).then(() => {
      pausePolledPersistence(next !== null)
      onTransientProject(next)
      onConfigMutated()
    }).catch(err => showToast(normalizeCliError(err).message, 'error'))
  }, [onConfigMutated, onTransientProject])

  const navigate = useCallback((to: Section, pane: SettingsPane = 'general') => {
    setSettingsPane(pane)
    // "Sessions" in the new sidebar is the list, also while one of them is open.
    commitNav({ section: to, ...(next && to === 'sessions' ? { sessionId: null } : {}) })
    // The receiving side has never been told of a page with this name.
    if (to !== 'today' && to !== 'results') trackEvent('section_view', { section: to })
  }, [commitNav, next])

  /** Compare periods' contribution drill-down: the same Sessions destination
   *  every other drill-through lands on, scoped to the clicked side's range
   *  and filtered to the contribution's own key. Not a union: the range moves,
   *  so any previous selection no longer describes this population. */
  const inspectSessions = useCallback((range: DateRange, filters: InvestigationFilters, sessionId?: string) => {
    commitNav({ section: 'sessions', range, filters, sessionId: sessionId ?? null, visibleCount: INITIAL_VISIBLE })
  }, [commitNav])
  const inspectContribution = useCallback((range: DateRange, dimension: 'project' | 'model', key: string) => {
    inspectSessions(range, dimension === 'project' ? projectFilters(key) : modelFilters([key]))
  }, [inspectSessions])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Back/Forward in app history: the platform navigation chords (Cmd+[ /
      // Cmd+] on macOS, Alt+Left/Right elsewhere). Checked BEFORE
      // isModifierChord, which deliberately rejects Alt for layout reasons.
      const mac = isMacPlatform()
      const plainModifiers = !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (mac && event.metaKey && !event.ctrlKey && !event.altKey && event.key === '[') {
        event.preventDefault()
        goBack()
        return
      }
      if (mac && event.metaKey && !event.ctrlKey && !event.altKey && event.key === ']') {
        event.preventDefault()
        goForward()
        return
      }
      if (!mac && plainModifiers && event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault()
        goBack()
        return
      }
      if (!mac && plainModifiers && event.altKey && event.key === 'ArrowRight') {
        event.preventDefault()
        goForward()
        return
      }
      if (!isModifierChord(event)) return
      const key = event.key.toLowerCase()
      const page = pageForKey(key, next)
      if (page) navigate(page)
      else if (key === 'r') userRefresh()
      else return
      event.preventDefault()
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [userRefresh, navigate, goBack, goForward, next])

  useEffect(() => codeburn.onIdeCommand?.(command => {
    if (command.refresh) setRefreshAfterNav(true)
    const patch: Partial<NavState> = {}
    if (command.section && isPage(command.section)) patch.section = command.section
    if (command.period && isPeriod(command.period)) {
      autoPeriod.current = false
      Object.assign(patch, { period: command.period, range: null, visibleCount: INITIAL_VISIBLE })
    }
    if (Object.keys(patch).length > 0) commitNav(patch)
  }), [commitNav])

  const onPeriodChange = (value: string) => {
    if (isPeriod(value)) {
      autoPeriod.current = false
      commitNav({ period: value, range: null, visibleCount: INITIAL_VISIBLE })
    }
  }

  // A Claude config scopes Claude usage only, so a non-Claude provider filter
  // would make the CLI reject the flag: reset it to 'all' first (a 'claude'
  // filter is already compatible and is left alone). Picking a config also
  // implies a device-specific view, so drop combined scope back to local.
  const onConfigSelect = (id: string) => {
    const next = id || null
    if (next && provider !== 'all' && provider !== 'claude') commitNav({ provider: 'all' })
    if (next && requestedScope === 'combined') { setScopeState('local'); persistScope('local') }
    setClaudeConfigSource(next)
    persistConfigSource(next)
  }

  // Symmetric direction: picking a non-Claude provider while a config is
  // scoped would hit the same CLI rejection, so drop the config scope. A
  // provider filter is applied separately to remote session contributions.
  const onProviderSelect = (value: string) => {
    dropScopesFor(value)
    commitNav({ provider: value })
  }

  const ways: Ways = {
    // A click there is about what it says. Filters left over from an earlier one would narrow it unseen.
    sessions: (filters, sessionId) => commitNav({ section: 'sessions', filters, sessionId: sessionId ?? null, visibleCount: INITIAL_VISIBLE }),
    day: day => commitNav({ range: { from: day, to: day } }),
    tool: onProviderSelect,
    account: onConfigSelect,
    ...(codeburn.setTransientProject ? { project: selectProject } : {}),
    go: navigate,
  }

  // The days chosen elsewhere stay, unless this one isn't among them.
  const openOnDay = (day: string, filters: InvestigationFilters, sessionId: string) => {
    const among = nav.range ? nav.range.from <= day && day <= nav.range.to : periodWindowStart(nav.period) <= day
    commitNav({ section: 'sessions', filters, sessionId, visibleCount: INITIAL_VISIBLE, ...(among ? {} : { range: { from: day, to: day } }) })
  }

  const onFilters = (chosen: InvestigationFilters) => commitNav({ filters: chosen, visibleCount: INITIAL_VISIBLE })
  // What somebody looks for is in the list, not in the session that is open.
  const onSearch = (text: string) => { setQuery(text); if (openSessionId !== null) commitNav({ sessionId: null }) }
  const toolName = (id: string) => visibleProviderEntries.find(entry => entry.id === id)?.label ?? providerLabel(id)
  const workName = (key: string) => kindOfWork(overview.data?.overview?.splits.work.rows.find(row => (row.key ?? row.name) === key)?.name ?? key)

  // Re-read on config invalidation (another window can save the pane too), on a
  // manual refresh, and on every overview poll. The main process honours a hand
  // edit of app-filter.json the moment the file changes, so a renderer that only
  // re-read on its own saves kept offering Combined while buildOverviewArgs had
  // already dropped `--scope combined` — a local, filtered total under a
  // "Combined · …" headline, which is the one reading the pane must never give.
  useEffect(() => {
    let cancelled = false
    void Promise.resolve().then(() => codeburn.getProjectFilter())
      .then(filter => {
        if (cancelled) return
        const active = filter.project.length > 0 || filter.exclude.length > 0
        // reportMemoKey has no filter component, so a snapshot memoised under
        // the other scope would repaint until the next fetch lands.
        if (active !== initialProjectFiltered()) clearPolledMemo()
        setProjectFiltered(active)
        persistProjectFiltered(active)
        // The Projects pane hid the picked project: back to every project.
        if (transientProject && !projectVisible(transientProject, filter)) selectProject(null)
      })
      .catch(() => { /* an older preload has no getProjectFilter to honour */ })
    return () => { cancelled = true }
  }, [snapshotRevision, refreshToken, overview.data, transientProject, selectProject])

  // Collapse the stored preference too, so clearing the filter later starts
  // from local instead of silently restoring a combined view.
  useEffect(() => {
    if (!projectFiltered || requestedScope !== 'combined') return
    setScopeState('local')
    persistScope('local')
  }, [projectFiltered, requestedScope])

  // Combined scope reports unfiltered, all-provider usage across paired devices,
  // so switching to it resets the provider filter and Claude-config scope (which
  // the CLI would otherwise reject), mirroring the menubar's setMenubarScope.
  const onScopeChange = (value: string) => {
    const targetScope: Scope = value === 'combined' ? 'combined' : 'local'
    if (targetScope === 'combined') {
      if (provider !== 'all') commitNav({ provider: 'all' })
      if (claudeConfigSource) { setClaudeConfigSource(null); persistConfigSource(null) }
    }
    setScopeState(targetScope)
    persistScope(targetScope)
  }

  const claudeConfigs = overview.data?.claudeConfigs
  // The report that names the accounts is the one a new choice replaces.
  const knownAccounts = useRef(claudeConfigs)
  if (overview.data && scope === 'local') knownAccounts.current = claudeConfigs
  const page = pageOf(section)
  // An older tool can't limit the reports beside the overview to one account.
  const reportAccount = next && knownAccounts.current?.reports ? claudeConfigSource : null
  // Whether it can is not known before its first answer.
  const reportsReady = ready && (!claudeConfigSource || overview.data !== null || overview.error !== null)
  const filtered = provider !== 'all' || claudeConfigSource !== null || transientProject !== null
  const nothing = nothingText(overview.data, customRange, filtered)
  const allComputers = requestedScope === 'combined' && !projectFiltered && !transientProject
  // The film is about everything, so what is read with a filter or only in part doesn't say which one there is. Neither does Today, of all computers.
  const recap = useRef<MenubarPayload['recap']>(undefined)
  if (overview.data && overview.data.hydration?.complete !== false && provider === 'all' && !projectFiltered && !transientProject && !claudeConfigSource && !(onToday && allComputers && recap.current)) {
    recap.current = overview.data.combined?.recap ?? overview.data.recap
  }
  const synced = useSynced(next && ready && allComputers && !claudeConfigSource && section !== 'settings',refreshToken)
  const reports = useMemo(()=>provider==='all'?synced.reports:viewReports(synced.reports,provider),[synced.reports,provider])
  const exportWindow = useRef<ExportWindow | null>(null)
  const sync={...synced,reports}
  const remoteTools = new Set(synced.reports.flatMap(p=>p.local?[]:p.days.flatMap(d=>d.rows.filter(r=>r.kind==='tools').map(r=>r.name))))
  const covers = coversOf(section, { computers: allComputers && (filtered || !sync.reports.some(r=>!r.local&&r.categories.includes(section==='sessions'?'sessions':section==='pullRequests'?'pulls':section==='results'?'tools':'usage'))), account: claudeConfigSource !== null, limited: reportAccount !== null })
  const providerOptions = [
    { value: 'all', label: t('shell.provider.all') },
    ...visibleProviderEntries.map(entry => ({ value: entry.id, label: entry.label, muted: entry.idle && !remoteTools.has(entry.id) })),
    ...[...remoteTools].filter(id=>/^[a-z0-9_-]+$/i.test(id)&&id!=='all'&&!visibleProviderEntries.some(p=>p.id===id)).map(value=>({value,label:providerLabel(value),muted:false})),
  ]
  const activeProviderLabel = selectedProviderEntry?.label ?? providerLabel(provider)
  const activeConfigLabel = claudeConfigSource
    ? claudeConfigs?.options.find(option => option.id === claudeConfigSource)?.label ?? null
    : null
  // Combined scope reports unfiltered all-device usage, so the caption reads
  // "Combined" in place of the (forced-'all') provider label.
  const scopeCaption = scope === 'combined'
    ? `${customRange ? rangeLabel(customRange) : PERIOD_LABELS[period]} · ${t('shell.scope.combined')}`
    : `${customRange ? rangeLabel(customRange) : PERIOD_LABELS[period]} · ${activeProviderLabel}${activeConfigLabel ? ` · ${activeConfigLabel}` : ''}${transientProject ? ` · ${transientProject.label ?? shortenProjectPath(transientProject.path, 2)}` : ''}`
  const refreshing = usePolledInFlight() || overview.switching || (!!headlineSnapshot && overview.loading)
  const pageReportKeys = selectedReportMemoKeys(section, period, provider, customRange, activeOverviewKey, undefined, reportAccount)
  // The new sidebar always says how old the numbers are, also on Settings and Plugins, which have none.
  // Its Breakdown has a report of its own, and stands on the overview's numbers until that one is here.
  const breakdownKey = reportMemoKey('breakdown', period, provider, customRange, claudeConfigSource ?? '')
  const ownReportKeys = section !== 'spend' && section !== 'models' ? pageReportKeys : polledMemoTimestamp(breakdownKey) != null ? [breakdownKey] : []
  const selectedReportKeys = !next ? pageReportKeys : ownReportKeys.length > 0 ? ownReportKeys : [activeOverviewKey]
  const selectedReportTimestamps = selectedReportKeys.map(polledMemoTimestamp)
  const reportLastSuccessAt = selectedReportKeys.length > 0 && selectedReportTimestamps.every((value): value is number => value != null)
    ? Math.min(...selectedReportTimestamps)
    : null
  // Until this run has fetched every part of the page, a figure restored from
  // storage is labelled with the time it was fetched, never as refreshed.
  const headlineSavedAt = !overview.data && headlineSnapshot ? headlineSnapshot.capturedAt : null
  const selectedReportTimes = selectedReportKeys.map((key, index) =>
    selectedReportTimestamps[index] ?? polledMemoSavedAt(key) ?? (key === activeOverviewKey ? headlineSavedAt : null))
  const selectedSavedAt = reportLastSuccessAt == null && selectedReportKeys.length > 0 && selectedReportTimes.every((value): value is number => value != null)
    ? Math.min(...selectedReportTimes)
    : null
  // The headline on screen is the generation's, so the clock describes the
  // generation. Without this the footer aged with whichever period's detail
  // payload happened to be oldest, which is not what the numbers came from.
  // A filtered view shows its own payload, never the machine-wide generation, so
  // its clock stays the report's.
  const headlineFromGeneration = !customRange
    && scope === 'local'
    && !claudeConfigSource
    && provider === 'all'
    && !projectFiltered
    && !transientProject
    && !!overview.data?.periodTotals
  const generationClock = headlineFromGeneration ? generationAt() : null
  const selectedLastSuccessAt = generationClock != null && (reportLastSuccessAt == null || generationClock > reportLastSuccessAt)
    ? generationClock
    : reportLastSuccessAt
  const [PlansView, SettingsView, PluginsView] = next ? [PlansPage, SettingsPage, PluginsPage] : [Plans, Settings, PluginsSection]
  const refreshed: Refreshed = { lastSuccessAt: selectedLastSuccessAt, savedAt: selectedSavedAt, refreshing }

  return (
    <ReadContext.Provider value={read}>
    <HistoryContext.Provider value={navHistory}>
    <RetryContext.Provider value={userRefresh}>
    <Window next={next}>
      {next
        ? <NextSidebar active={section} onNavigate={navigate} recap={codeburn.startRecap && recap.current && { ...recap.current, scope: allComputers ? 'combined' : undefined }} refreshed={refreshed} onRefresh={userRefresh} />
        : <Sidebar active={section} onNavigate={navigate} status={<StatusLine polled={overview} snapshot={headlineSnapshot} />} />}
      <ToastHost />
      <SplashThenNudge
        hasData={overview.data != null || headlineSnapshot != null}
        hasError={overview.error != null && !overviewCold}
        first={{ slow: overviewCold, tools: visibleProviderEntries.map(entry => toolOf(entry.id)), onRetry: userRefresh }}
      />
      {next && <Offer payload={overview.data} scope={allComputers ? 'combined' : undefined} news={news} />}
      <div className="ct" aria-busy={refreshing}>
        <div className={`${next ? 'cb ' : ''}${refreshing ? 'switch-line on' : 'switch-line'}`} aria-hidden="true" />
        {next ? <Notices overview={overview} news={news} provider={provider} section={section} from={refreshed.lastSuccessAt ?? refreshed.savedAt} ready={ready} onRetry={userRefresh} onNavigate={navigate} /> : (
          <div className="notices">
            <UpdateBanner />
            <IndexingBanner payload={overview.degraded ?? overview.data ?? null} />
            <DailyBudgetBanner payload={overview.data ?? null} provider={provider} />
          </div>
        )}
        <Place on={next} nav={nav} filter={section === 'settings' ? '' : [transientProject?.path, claudeConfigSource, allComputers].join('|')}>
        <RemoteData.Provider value={next && allComputers && !claudeConfigSource && section!=='settings'?sync.reports:[]}>
        <SyncSlot.Provider value={next && allComputers && section !== 'settings' ? (comparison,children) => <SyncPanel exportWindow={exportWindow} comparison={comparison} key={section} state={sync} section={section} period={period} range={customRange}>{children}</SyncPanel> : null}>
        <ErrorBoundary key={section} fallback={next ? (error, stack) => <Crash page={pageName(section)} error={error} stack={stack} /> : undefined}>
        {section === 'plans' ? (
          <PlansView period={period} refreshToken={refreshToken} userRefreshToken={userRefreshToken} onNavigate={navigate} onConfigMutated={onConfigMutated} ready={ready} />
        ) : section === 'results' ? (
          <ResultsPage period={period} refreshToken={refreshToken} ready={ready} filtered={projectFiltered} onNavigate={navigate} />
        ) : section === 'settings' ? (
          <ExportScope.Provider value={allComputers ? exportWindow.current : null}>
          <SettingsView period={period} refreshToken={refreshToken} userRefreshToken={userRefreshToken} onNavigate={navigate} initialPane={settingsPane} claudeConfigs={claudeConfigs} claudeConfigSource={claudeConfigSource} onConfigMutated={onConfigMutated} scope={scope} onScopeChange={onScopeChange} projectFiltered={projectFiltered} />
          </ExportScope.Provider>
        ) : section === 'plugins' ? (
          <PluginsView onNavigate={navigate} />
        ) : (
          <>
            {next ? (
              <ViewBar
                title={section === 'sessions' && openSessionId !== null ? t('next.sess.one') : pageName(section)}
                {...(section === 'sessions' ? {
                  alone: openSessionId === null ? undefined : t('next.sess.one.sub'),
                  chosen: chosenChips(filters, onFilters, toolName, workName), onClear: () => onFilters(EMPTY_FILTERS),
                  search: { label: t('next.sess.search'), value: query, onChange: onSearch },
                } : section === 'overview' ? { arrange: { on: arranging, onChange: setArranging } } : {})}
                period={period}
                onPeriod={onPeriodChange}
                range={customRange}
                onRange={range => commitNav({ range, visibleCount: INITIAL_VISIBLE })}
                dated={page.dated === true}
                readAt={refreshed.lastSuccessAt ?? refreshed.savedAt}
                sub={onToday ? sinceText(overview.data) : undefined}
                daily={(scope === 'combined' && page.computers ? overview.data?.combined?.chart?.daily : overview.data?.history.daily) ?? []}
                filters={{
                  provider, providerOptions, onProvider: onProviderSelect,
                  ...(page.account ? { accounts: knownAccounts.current, account: claudeConfigSource, onAccount: onConfigSelect, accountInPart: page.account === 'part' } : {}),
                  project: transientProject, onProject: codeburn.setTransientProject && !codeburn.ideScope ? selectProject : undefined,
                  scope: allComputers ? 'combined' : 'local', scopeLocked: projectFiltered || transientProject !== null, onScope: onScopeChange, scopeElsewhere: !page.computers,
                  host: codeburn.ideScope?.label ? <IdeScopePicker scope={codeburn.ideScope} /> : undefined,
                }}
              />
            ) : <TopBar
              title={t(`shell.nav.${section}`)}
              canBack={canBack}
              canForward={canForward}
              onBack={goBack}
              onForward={goForward}
              scope={scopeCaption}
              period={period}
              onPeriodChange={onPeriodChange}
              customRange={customRange}
              onRangeSelect={range => commitNav({ range, visibleCount: INITIAL_VISIBLE })}
              provider={provider}
              providerLabel={activeProviderLabel}
              providerOptions={providerOptions}
              onProviderSelect={onProviderSelect}
              claudeConfigs={claudeConfigs}
              configSource={claudeConfigSource}
              onConfigSelect={onConfigSelect}
              projectScope={codeburn.ideScope
                ? <IdeScopePicker scope={codeburn.ideScope} />
                : codeburn.setTransientProject ? <ProjectScopePicker value={transientProject} onSelect={selectProject} /> : undefined}
            />}
            {/* A project switch remounts the section, so no panel keeps the last project's rows. */}
            <div key={transientProject?.path ?? ''} className={motionClass('body', 'section-fade')}>
              {onToday ? (
                <TodayPage
                  provider={provider} overview={overview} configSource={claudeConfigSource} project={!!transientProject} computers={requestedScope === 'combined'} ready={ready} refreshToken={refreshToken}
                  memoKey={overviewMemoKey} toolName={toolName} onSession={openOnDay} onPulls={() => commitNav({ section: 'pullRequests', period: '30days', range: null })} ways={ways} picked={pickedDay} onPicked={setPickedDay}
                />
              ) : section === 'overview' && next ? (
                <OverviewPage
                  period={period} provider={provider} range={customRange} overview={overview} headline={headlineSnapshot} scope={scope} configSource={claudeConfigSource} project={!!transientProject} ready={ready} refreshToken={refreshToken} arranging={arranging} onArranging={setArranging}
                  whole={provider === 'all' ? undefined : readPolledMemo<MenubarPayload>(allProviderOverviewKey)?.overview} ways={ways}
                />
              ) : section === 'overview' ? (
                <OverviewContent period={period} provider={provider} range={customRange} overview={overview} onNavigate={navigate} onInvestigate={investigate} ready={ready} scope={scope} configSource={claudeConfigSource} refreshToken={refreshToken} headlineSnapshot={headlineSnapshot} />
              ) : section === 'sessions' && next ? (
                <SessionsPage
                  period={period} provider={provider} account={reportAccount} covers={covers} range={customRange} refreshToken={refreshToken} ready={reportsReady} filters={filters} onFilters={onFilters} query={query} onQuery={setQuery}
                  open={openSessionId} onOpen={key => commitNav({ sessionId: key })} onGone={dropSession} sort={nav.sort} onSort={sort => commitNav({ sort, visibleCount: INITIAL_VISIBLE })} visible={nav.visibleCount} onVisible={count => commitNav({ visibleCount: count })}
                  tools={visibleProviderEntries} workName={workName} unpriced={(overview.data?.current.unpricedModels ?? []).map(model => model.model)} total={scope === 'local' && claudeConfigSource === reportAccount ? overview.data?.overview?.total.cost ?? null : null} nothing={nothing}
                />
              ) : section === 'sessions' ? (
                // A new sort or a changed selection reorders the whole list, so
                // the pagination depth resets IN THE SAME commit — one history
                // entry, and the depth a Back/Forward restores stays whatever it
                // was when that position was committed.
                <Sessions period={period} provider={provider} range={customRange} refreshToken={refreshToken} detectedProviders={visibleProviderEntries} onProviderChange={onProviderSelect} ready={ready} filters={filters} onFiltersChange={next => commitNav({ filters: next, visibleCount: INITIAL_VISIBLE })} openSessionId={openSessionId} onSessionOpen={key => commitNav({ sessionId: key })} onSessionClose={() => commitNav({ sessionId: null })} sort={nav.sort as SessionSort} onSortChange={value => commitNav({ sort: value, visibleCount: INITIAL_VISIBLE })} visibleCount={nav.visibleCount} onVisibleCountChange={value => commitNav({ visibleCount: value })} />
              ) : section === 'pullRequests' && next ? (
                <PullsPage covers={covers} nothing={nothing} overview={polledOverview} period={period} provider={provider} range={customRange} account={claudeConfigSource} onAccount={onConfigSelect} ways={ways} />
              ) : section === 'pullRequests' ? (
                <PullRequestsContent overview={polledOverview} period={period} provider={provider} range={customRange} onInvestigate={investigate} />
              ) : (section === 'spend' || section === 'models') && next ? (
                <BreakdownPage covers={covers} view={section} period={period} provider={provider} range={customRange} overview={overview} configSource={claudeConfigSource} project={!!transientProject} refreshToken={refreshToken} ready={ready} ways={ways} />
              ) : section === 'spend' ? (
                <SpendContent period={period} provider={provider} range={customRange} overview={overview} refreshToken={refreshToken} ready={ready} onInvestigate={investigate} />
              ) : section === 'optimize' && next ? (
                <OptimizePage period={period} provider={provider} range={customRange} overview={overview} refreshToken={refreshToken} ready={reportsReady} account={reportAccount} covers={covers} nothing={nothing} ways={ways} />
              ) : section === 'optimize' ? (
                <OptimizeContent period={period} provider={provider} range={customRange} overview={overview} refreshToken={refreshToken} ready={ready} configSource={claudeConfigSource} scope={scope} />
              ) : section === 'models' ? (
                <Models period={period} provider={provider} range={customRange} refreshToken={refreshToken} onNavigate={navigate} onInvestigate={investigate} ready={ready} />
              ) : (section === 'compare' || section === 'periods') && next ? (
                <ComparePage view={section} period={period} provider={provider} account={reportAccount} covers={covers} nothing={nothing} filtered={filtered} range={customRange} refreshToken={refreshToken} ready={reportsReady} daily={(scope === 'combined' ? overview.data?.combined?.daily : overview.data?.history.daily) ?? []} toolName={toolName} workName={workName} onInspect={inspectSessions} ways={ways} />
              ) : section === 'compare' ? (
                <Compare period={period} provider={provider} range={customRange} refreshToken={refreshToken} ready={ready} onInvestigate={investigate} />
              ) : section === 'periods' ? (
                <PeriodCompare provider={provider} refreshToken={refreshToken} ready={ready} onInspectContribution={inspectContribution} />
              ) : (
                <SectionPlaceholder title={t(`shell.nav.${section}`)} />
              )}
            </div>
          </>
        )}
        </ErrorBoundary>
        </SyncSlot.Provider>
        </RemoteData.Provider>
        </Place>
        {section !== 'settings' && !next && (
          <Hint
            items={isIdeHost() ? [] : [
              { k: shortcutLabel('1-9'), label: t('shell.hint.navigate') },
              { k: shortcutLabel(','), label: t('shell.nav.settings') },
              { k: shortcutLabel('R'), label: t('shell.action.refresh') },
            ]}
            right={<RefreshedAt {...refreshed} />}
          />
        )}
      </div>
    </Window>
    </RetryContext.Provider>
    </HistoryContext.Provider>
    </ReadContext.Provider>
  )
}

/** The footer's "refreshed Ns ago" note. The RefreshMark it renders keeps the
 *  fixed icon and screen-reader state main's footer added. */
function RefreshedAt(refreshed: Refreshed) {
  return <RefreshMark refreshing={refreshed.refreshing} label={useRefreshedLabel(refreshed)} />
}

/** Footer refresh state. The icon is always in the DOM at a fixed 12px so the
 *  "refreshed Ns ago" text never moves between idle and in-flight, and it sits
 *  LAST in a right-anchored row so the label re-flowing never shifts it. */
function RefreshMark({ refreshing, label }: { refreshing: boolean; label: string }) {
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{refreshing ? t('shell.status.refreshing') : ''}</span>
      <span>{label}</span>
      <Icon name="refresh-cw" className={refreshing ? 'refresh-mark spinning' : 'refresh-mark'} />
    </>
  )
}

function StatusLine({ polled, snapshot }: { polled: ReturnType<typeof usePolled<MenubarPayload>>; snapshot?: ReturnType<typeof readOverviewHeadline> }) {
  if (polled.data) {
    return (
      <>
        {polled.data.current.label} <b>{formatUsd(polled.data.combined?.combined.cost ?? polled.data.current.cost)}</b>
      </>
    )
  }
  if (snapshot) return <>{snapshot.label} <b>{formatUsd(snapshot.cost)}</b> · {t('shell.status.updating')}</>
  if (polled.error?.kind === 'not-found') return <>{t('shell.status.cliNotFound')}</>
  if (polled.loading) return <>{t('shell.status.scanning')}</>
  return <>—</>
}

function SectionPlaceholder({ title }: { title: string }) {
  return (
    <Panel title={title}>
      <EmptyNote>{t('shell.placeholder.body', { title })}</EmptyNote>
    </Panel>
  )
}

/** Honest partiality (#1110): on a cold cache the resident serve child answers
 * from the files the selected period can show and indexes the rest behind it.
 * Wording mirrors the TUI banner. Absent `hydration` means a full parse (a
 * one-shot spawn, or a CLI predating the field), so nothing is shown. */
function IndexingBanner({ payload }: { payload: MenubarPayload | null }) {
  const hydration = payload?.hydration
  if (payload?.stale) {
    return (
      <div role="status" className="stale-banner">
        {t('shell.indexing.stale')}
      </div>
    )
  }
  if (!hydration || hydration.complete || hydration.indexedFiles >= hydration.totalFiles) return null
  return (
    <div role="status" className="stale-banner">
      {t('shell.indexing.progress', { indexed: Math.min(hydration.indexedFiles, hydration.totalFiles), total: hydration.totalFiles })}
    </div>
  )
}

/** App-wide daily-budget alert: reads today's usage from the overview payload and
 * warns at >=80% / alerts at >=100% of the configured cap. Dismissible per day. */
function DailyBudgetBanner({ payload, provider }: { payload: MenubarPayload | null; provider: string }) {
  const [, bumpDismiss] = useState(0)
  const use = dailyBudgetUse(payload, provider)
  if (!use) return null
  const { budget, used, percent } = use

  const exceeded = percent >= 100
  const spent = budget.kind === 'usd' ? formatUsd(used) : formatCompact(used)
  const cap = budget.kind === 'usd' ? formatUsd(budget.value) : formatCompact(budget.value)
  const text = exceeded
    ? t('shell.budget.exceeded', { spent, cap })
    : t('shell.budget.warning', { percent: Math.floor(percent) })

  const dismiss = () => {
    closeDailyBudget()
    bumpDismiss(tick => tick + 1)
  }

  return (
    <div role="status" className={exceeded ? 'budget-banner exceeded' : 'budget-banner'}>
      <span>{text}</span>
      <button type="button" className="set-text-button" onClick={dismiss}>{t('shell.action.dismiss')}</button>
    </div>
  )
}
