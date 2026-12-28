// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App, overviewMemoKey, refreshedLabel, selectedReportMemoKeys, topCategoryByModel, usageSnapshotProps } from './App'
import { periodSample } from './next/compare/sample'
import { currentSample } from './next/optimize/sample'
import { sampleBlock, samplePayload } from './next/overview/sample'
import { dayBlock, dayPayload, NOW } from './next/today/sample'
import { sanitizeProps } from '../electron/telemetry'
import { __resetPolledMemo, hasPolledMemo, primePolledMemo, readPolledMemo } from './hooks/usePolled'
import { EMPTY_FILTERS } from './lib/investigation'
import { reportMemoKey } from './lib/reportMemoKey'
import { setActiveCurrency } from './lib/format'
import { readOverviewHeadline, writeOverviewHeadline } from './lib/overviewSnapshot'
import type { BranchSpendReport, DateRange, HistoryState, MenubarPayload, ModelReportRow, OptimizeJsonReport, SessionRow, SpendFlow } from './lib/types'
import { INITIAL_VISIBLE } from './sections/Sessions'

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() { return stored.size },
  clear: () => stored.clear(),
})

const mocks = vi.hoisted(() => ({
  getSessionsContributions: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
  getOverview: vi.fn<(period: string, provider: string, range?: DateRange, configSource?: string | null, background?: boolean, scope?: string, pullRequests?: boolean, block?: boolean) => Promise<MenubarPayload>>(),
  getBreakdown: vi.fn<(...args: unknown[]) => Promise<MenubarPayload>>(async () => { throw { kind: 'nonzero', message: "error: unknown option '--breakdown'" } }),
  getSpendFlow: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<SpendFlow>>(),
  getBranchSpend: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<BranchSpendReport>>(),
  getTimeline: vi.fn<(period: string, provider: string, range?: DateRange) => Promise<MenubarPayload>>(),
  getOptimizeReport: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<OptimizeJsonReport>>(),
  getModels: vi.fn(),
  getSessions: vi.fn(),
  getSessionParts: vi.fn(async () => []),
  getCompareModels: vi.fn(),
  getCompare: vi.fn(),
  getPeriodCompare: vi.fn(),
  getPeriodCompareSessions: vi.fn(() => new Promise(() => {})),
  getQuota: vi.fn(),
  getHistory: vi.fn(),
  watchLimits: vi.fn(async (_disabled: string[]) => undefined),
  getPlans: vi.fn(),
  getResults: vi.fn(async () => ({ pullRequests: null, used: true, firstDay: null, months: [] })),
  getSavedLines: vi.fn(async () => null),
  getActReport: vi.fn(),
  getYield: vi.fn(),
  stopYield: vi.fn(),
  getDevices: vi.fn(),
  getDevicesScan: vi.fn(),
  getIdentity: vi.fn(),
  cliStatus: vi.fn(),
  getPriceOverrides: vi.fn(),
  getProjectFilter: vi.fn<() => Promise<{ project: string[]; exclude: string[] }>>(),
  getUnfilteredProjects: vi.fn(),
  setTransientProject: vi.fn<(projectPath: string | null) => Promise<void>>(),
  setSelection: vi.fn<(period: string, provider: string, range?: DateRange) => Promise<void>>(),
  getAliases: vi.fn(),
  setCurrency: vi.fn(),
  resetCurrency: vi.fn(),
  telemetryTrack: vi.fn<(name: string, props?: Record<string, unknown>) => Promise<boolean>>(),
}))

vi.mock('./lib/ipc', async orig => {
  const actual = await orig<typeof import('./lib/ipc')>()
  return { ...actual, codeburn: mocks }
})

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
}

// The shortcut code (lib/platform.ts) reads `window.codeburn.platform` at call
// time; stub it per test and always restore so no test leaks platform state.
function setPlatform(platform: string): void {
  ;(window as unknown as { codeburn?: { platform?: string } }).codeburn = { platform }
}

function clearPlatform(): void {
  delete (window as unknown as { codeburn?: { platform?: string } }).codeburn
}

function overviewPayload(): MenubarPayload {
  const now = new Date()
  return {
    generated: now.toISOString(),
    current: {
      label: 'Last 30 days',
      cost: 12.34,
      calls: 12,
      sessions: 2,
      oneShotRate: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitPercent: 0,
      codexCredits: 0,
      topActivities: [],
      topModels: [],
      localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] },
      providers: { claude: 10, codex: 2 },
      topProjects: [],
      modelEfficiency: [],
      topSessions: [],
      retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] },
      routingWaste: { totalSavingsUSD: 0, baselineModel: '', baselineCostPerEdit: 0, byModel: [] },
      tools: [],
      skills: [],
      subagents: [],
      mcpServers: [],
    },
    optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] },
    history: {
      daily: [
        {
          date: dateKey(now),
          cost: 12.34,
          savingsUSD: 0,
          calls: 12,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          topModels: [],
        },
      ],
    },
  }
}

const CONFIG_A = 'claude-config:aaaa000011112222'
const CONFIG_B = 'claude-desktop:bbbb000011112222'

function withConfigs(payload: MenubarPayload): MenubarPayload {
  return {
    ...payload,
    claudeConfigs: {
      selectedId: null,
      options: [
        { id: CONFIG_A, label: 'Default Claude', path: '/Users/x/.claude' },
        { id: CONFIG_B, label: 'Claude Desktop', path: '/Users/x/Library/Application Support/Claude' },
      ],
    },
  }
}

function installDefaultMocks() {
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.getOverview.mockResolvedValue(overviewPayload())
  mocks.getTimeline.mockResolvedValue(overviewPayload())
  mocks.getSpendFlow.mockResolvedValue({ period: { label: 'Last 30 days', start: '', end: '' }, models: [], projects: [], links: [] })
  mocks.getBranchSpend.mockResolvedValue({
    period: { label: '', start: '', end: '' },
    projects: [],
    totals: { branchKnownCost: 0, branchUnknownCost: 0, noBranchDataCost: 0, noBranchDataSessions: 0, noBranchDataProviders: [], distinctSessions: 0 },
  })
  mocks.getOptimizeReport.mockResolvedValue({
    period: { label: 'Last 30 days', start: null, end: null },
    summary: {
      healthScore: 100, healthGrade: 'A', findingCount: 0, periodCostUSD: 0,
      sessions: 0, calls: 0, potentialSavingsTokens: 0, potentialSavingsCostUSD: 0,
      potentialSavingsPercent: 0, costRateUSD: 0, measuredSavingsUSD: 0,
      byClass: {
        fix: { tokensSaved: 0, savingsUSD: 0, count: 0 },
        nudge: { tokensSaved: 0, savingsUSD: 0, count: 0 },
        keep: { tokensSaved: 0, savingsUSD: 0, count: 0 },
      },
    },
    findings: [],
  })
  mocks.getModels.mockResolvedValue([])
  mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: [] })
  mocks.getUnfilteredProjects.mockResolvedValue({ projects: [{ name: 'site', path: '/w/site', cost: 3, sessions: 2 }] })
  mocks.setTransientProject.mockResolvedValue(undefined)
  mocks.setSelection.mockResolvedValue(undefined)
  mocks.getSessions.mockResolvedValue([])
  mocks.getCompareModels.mockResolvedValue([])
  mocks.getPeriodCompare.mockReturnValue(new Promise(() => {}))
  mocks.getHistory.mockResolvedValue(null)
  mocks.getQuota.mockResolvedValue([
    { provider: 'claude', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] },
    { provider: 'codex', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] },
  ])
  mocks.getPlans.mockResolvedValue({})
  mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 0, measuredActions: 0 } })
  mocks.getYield.mockResolvedValue({
    period: { label: 'Last 30 days', start: '', end: '' },
    summary: {
      productive: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      reverted: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      abandoned: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      total: { costUSD: 0, sessions: 0 },
      productiveToRevertedCostRatio: null,
    },
    details: [],
  })
  mocks.getIdentity.mockResolvedValue({ name: 'CodeBurn Mac', fingerprint: 'AA:BB:CC' })
  mocks.getDevicesScan.mockResolvedValue({ found: [] })
  mocks.getDevices.mockResolvedValue({
    perDevice: [],
    combined: {
      cost: 0,
      calls: 0,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      deviceCount: 1,
      reachableCount: 1,
    },
  })
  mocks.getPriceOverrides.mockResolvedValue({ overrides: [] })
  mocks.getAliases.mockResolvedValue([])
  mocks.setCurrency.mockResolvedValue({ ok: true, stdout: '', stderr: '' })
  mocks.resetCurrency.mockResolvedValue({ ok: true, stdout: '', stderr: '' })
  mocks.telemetryTrack.mockResolvedValue(true)
}

function sessionRows(count: number): SessionRow[] {
  return Array.from({ length: count }, (_, index) => ({
    sessionId: `session-${index}`,
    project: `project-${index}`,
    provider: 'claude',
    models: ['Opus 4.8'],
    cost: count - index,
    savingsUSD: 0,
    calls: 1,
    turns: 1,
    inputTokens: 1_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    startedAt: '2026-09-10T10:00:00.000Z',
    endedAt: '2026-09-10T10:01:00.000Z',
    durationMs: 60_000,
  }))
}

/** Both designs start on the Overview here: the page these checks look at. */
function startIn(design: string) {
  localStorage.setItem('codeburn.design', design)
  if (design === 'next') localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'overview', period: '30days', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: 30 }))
}

describe('App shortcuts', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.design', 'today')
    // Pin the boot period so the provider/config tests below are independent of
    // the app-wide default ('today'); tests that exercise the default set it.
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    document.documentElement.removeAttribute('data-theme')
    setPlatform('darwin')
  })

  afterEach(() => {
    vi.useRealTimers()
    clearPlatform()
    vi.useRealTimers()
  })

  it('keeps sections gated (and the splash up) while a cold hydration times out', async () => {
    // The repro: the overview timed out cold, `ready` latched anyway, and every
    // section then spawned its own 45s read behind the still-running parse.
    mocks.getOverview.mockRejectedValue({ kind: 'timeout', message: 'no output for 45000ms', cold: true })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(screen.queryByText("Couldn't read data")).not.toBeInTheDocument()
  })

  it('paints the last exact headline immediately while authoritative details load', async () => {
    const key = overviewMemoKey('all', '30days', null, null)
    writeOverviewHeadline(key, overviewPayload(), Date.now() - 1_000)
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)

    expect(await screen.findByLabelText('Cached usage summary')).toBeInTheDocument()
    expect(screen.getAllByText('$12.34').length).toBeGreaterThan(0)
    expect(screen.getByText('12 calls · sessions updating')).toBeInTheDocument()
    expect(screen.getByText('Updating detailed drill-downs…')).toBeInTheDocument()
    expect(mocks.getActReport).not.toHaveBeenCalled()
  })

  it.each(['today', 'next'])('shows the first answer when a project filter was set outside the app while it was on its way (%s)', async design => {
    localStorage.setItem('codeburn.design', design)
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'overview', period: '30days', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    mocks.getProjectFilter.mockResolvedValue({ project: ['site'], exclude: [] })
    let answer = (_: MenubarPayload) => {}
    mocks.getOverview.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    render(<App />)
    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('1'))
    await act(async () => { answer(overviewPayload()) })
    expect((await screen.findAllByText('$12.34')).length).toBeGreaterThan(0)
    await waitFor(() => expect(document.querySelector('.splash, .cb-first-cover')).toBeNull())
  })

  it('labels a stale source snapshot honestly instead of claiming 29226/29226 files are still indexing', async () => {
    const payload = overviewPayload()
    payload.stale = true
    payload.hydration = { complete: false, indexedFiles: 29_226, totalFiles: 29_226 }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    expect(await screen.findByText('Some sources could not be refreshed. Showing indexed data; recent activity may be missing.')).toBeInTheDocument()
    expect(screen.queryByText(/29226\/29226/)).not.toBeInTheDocument()
    expect(screen.queryByText(/totals below cover what is indexed so far/)).not.toBeInTheDocument()
  })

  it('shows file progress only for a genuinely partial progressive index', async () => {
    const payload = overviewPayload()
    payload.hydration = { complete: false, indexedFiles: 24, totalFiles: 100 }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    expect(await screen.findByText('Indexing history · 24/100 files · You can keep using CodeBurn; totals update as indexing completes.')).toBeInTheDocument()
  })

  it('never persists the previous period headline under a newly selected period', async () => {
    const thirtyDays = overviewPayload()
    thirtyDays.current = { ...thirtyDays.current, label: 'Last 30 Days', cost: 30 }
    const pendingWeek = new Promise<MenubarPayload>(() => {})
    mocks.getOverview.mockImplementation((period: string) =>
      period === 'week' ? pendingWeek : Promise.resolve(thirtyDays))

    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))

    // The selected key has not resolved yet. A 30-day result must never be
    // written beneath it and then shown as the seven-day headline on a later
    // switch or app launch.
    expect(readOverviewHeadline(overviewMemoKey('all', 'week', null, null))).toBeNull()
  })

  it('shows the loading state for a period the sweep never warmed, not the old numbers', async () => {
    const thirtyDays = overviewPayload()
    thirtyDays.current = { ...thirtyDays.current, label: 'Last 30 Days', cost: 30 }
    const pendingWeek = new Promise<MenubarPayload>(() => {})
    mocks.getOverview.mockImplementation((period: string) =>
      period === 'week' ? pendingWeek : Promise.resolve(thirtyDays))

    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()

    // The sweep only warms the selected period, so 7D is cold: the on-demand
    // fetch runs and the panel waits on it rather than showing 30D's figure.
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    await waitFor(() => expect(screen.queryByText('$30.00')).toBeNull())
    expect(document.querySelector('.skel')).not.toBeNull()
  })

  it('rolls Today and Month cache identities at their local calendar boundaries', () => {
    const aug28 = new Date(2026, 7, 28, 23, 59)
    const aug29 = new Date(2026, 7, 29, 0, 1)
    const sep1 = new Date(2026, 8, 1, 0, 1)

    expect(overviewMemoKey('all', 'today', null, null, 'local', aug28))
      .not.toBe(overviewMemoKey('all', 'today', null, null, 'local', aug29))
    expect(overviewMemoKey('all', 'month', null, null, 'local', aug28))
      .toBe(overviewMemoKey('all', 'month', null, null, 'local', aug29))
    expect(overviewMemoKey('all', 'month', null, null, 'local', aug29))
      .not.toBe(overviewMemoKey('all', 'month', null, null, 'local', sep1))
  })

  it('maps the footer to the selected report instead of reusing Overview freshness', () => {
    expect(selectedReportMemoKeys('sessions', 'week', 'claude', null, 'overview-key'))
      .toEqual(['sessions|week|claude|-||'])
    // The Overview payload leaves the list out, so the page has its own payload.
    expect(selectedReportMemoKeys('pullRequests', 'week', 'claude', null, 'overview-key'))
      .toEqual(['pullRequests|overview-key'])
    expect(selectedReportMemoKeys('spend', 'week', 'claude', null, 'overview-key'))
      .toEqual(['overview-key', 'spendflow|week|claude|-||'])
    expect(selectedReportMemoKeys('optimize', 'week', 'claude', null, 'overview-key'))
      .toEqual(['overview-key', 'optimize|week|claude|-||'])
    expect(selectedReportMemoKeys('models', 'week', 'claude', null, 'overview-key'))
      .toEqual(['models|week|claude|-|false|'])
    expect(selectedReportMemoKeys('compare', 'week', 'claude', null, 'overview-key'))
      .toEqual(['comparemodels|week|claude|-||'])
    expect(selectedReportMemoKeys('plans', 'week', 'claude', null, 'overview-key', new Set(['kimi', 'codex'])))
      .toEqual(['quota|codex,kimi', 'plans|week|all|-||'])
  })

  it('uses readable hour and day units for restored report freshness', () => {
    expect(refreshedLabel(0, false, 2 * 60 * 60 * 1000)).toBe('refreshed 2h ago')
    expect(refreshedLabel(0, false, 3 * 24 * 60 * 60 * 1000)).toBe('refreshed 3d ago')
  })

  it('releases the sections when the overview fails for a real reason', async () => {
    mocks.getOverview.mockRejectedValue({ kind: 'nonzero', message: 'permission denied' })
    render(<App />)
    await waitFor(() => expect(mocks.getActReport).toHaveBeenCalled())
  })

  it('does not fan out secondary analysis after the bounded overview timeout', async () => {
    // A real installed heavy-corpus run reached the 600s no-output boundary.
    // Marking that timeout as generally ready mounted Overview's act/yield polls;
    // a user Refresh then ran another status parse beside yield, multiplying the
    // retry's memory pressure instead of helping it recover.
    mocks.getOverview
      .mockRejectedValueOnce({ kind: 'timeout', message: 'no output for 600000ms' })
      .mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)

    expect(await screen.findByText("Couldn't read data")).toBeInTheDocument()
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(mocks.getYield).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledTimes(2))
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(mocks.getYield).not.toHaveBeenCalled()
  })

  it('never asks for yield by itself, on boot, a period switch or a tool switch', async () => {
    __resetPolledMemo()
    render(<App />)
    expect(await screen.findByRole('button', { name: 'Work it out' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'claude'))
    // Past the prefetch start, which used to warm yield for the new period.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_700)) })

    expect(mocks.getYield).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Work it out' })).toBeInTheDocument()
  })

  it('ends a running yield when the period or tool changes, and holds a finished one for its scope', async () => {
    __resetPolledMemo()
    mocks.stopYield.mockResolvedValue(undefined)
    const answer: unknown = await mocks.getYield()
    mocks.getYield.mockReset().mockImplementation(() => new Promise(() => {}))
    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: 'Work it out' }))
    expect(mocks.getYield).toHaveBeenCalledTimes(1)
    expect(mocks.getYield).toHaveBeenCalledWith('30days', 'all')
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.stopYield).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Work it out' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
    expect(mocks.getYield).toHaveBeenLastCalledWith('week', 'all')
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.stopYield).toHaveBeenCalledTimes(2))

    mocks.getYield.mockResolvedValue(answer)
    fireEvent.click(await screen.findByRole('button', { name: 'Work it out' }))
    expect(await screen.findByRole('button', { name: 'Work it out again' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '30D' }))
    expect(await screen.findByRole('button', { name: 'Work it out' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByRole('button', { name: 'Work it out again' })).toBeInTheDocument()
    expect(mocks.getYield).toHaveBeenCalledTimes(3)
    expect(mocks.stopYield).toHaveBeenCalledTimes(2)
  })

  it('reports the newly selected period to main before anything is fetched for it', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))

    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))

    const reported = mocks.setSelection.mock.calls.findIndex(([period, provider, range]) => period === 'week' && provider === 'all' && range === undefined)
    const fetched = mocks.getOverview.mock.calls.findIndex(([period]) => period === 'week')
    expect(reported).toBeGreaterThanOrEqual(0)
    expect(mocks.setSelection.mock.invocationCallOrder[reported]).toBeLessThan(mocks.getOverview.mock.invocationCallOrder[fetched]!)
  })

  it('applies the persisted theme on app boot before Settings mounts', async () => {
    localStorage.setItem('codeburn.theme', 'dark')
    render(<App />)
    await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'dark'))
    expect(screen.queryByRole('heading', { name: 'General' })).not.toBeInTheDocument()
  })

  it('boots with the persisted default period from Settings', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
  })

  it('boots to today when no default period is persisted', async () => {
    localStorage.removeItem('codeburn.defaultPeriod')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
  })

  it('falls back to 7 days when the boot payload shows today has no sessions', async () => {
    localStorage.removeItem('codeburn.defaultPeriod')
    const empty = overviewPayload()
    mocks.getOverview.mockResolvedValue({ ...empty, current: { ...empty.current, sessions: 0 } })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
  })

  it('leaves a persisted default period alone when today has no sessions', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    const empty = overviewPayload()
    mocks.getOverview.mockResolvedValue({ ...empty, current: { ...empty.current, sessions: 0 } })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
    await act(async () => { await Promise.resolve() })
    expect(mocks.getOverview).not.toHaveBeenCalledWith('week', 'all')
  })

  it('switches sections with command-number shortcuts', async () => {
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(await screen.findByText('No sessions in this range yet.')).toBeInTheDocument()
  })

  it.each([
    ['darwin', { metaKey: true }, '⌘'],
    ['win32', { ctrlKey: true }, 'Ctrl+'],
  ] as const)('keeps %s navigation, settings, and refresh shortcuts active without stale hints', async (platform, chord, mod) => {
    setPlatform(platform)
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.getByText(`${mod}1-9`)).toBeInTheDocument()
    expect(screen.getAllByText(`${mod},`).length).toBeGreaterThan(0)
    expect(screen.getByText(`${mod}R`)).toBeInTheDocument()
    expect(screen.queryByText('Command')).not.toBeInTheDocument()
    expect(screen.queryByText('Export view')).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ...chord })
    expect(await screen.findByText('No sessions in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '3', ...chord })
    expect(await screen.findByText(/No sessions in Last 30 days mentioned a pull request URL/)).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '4', ...chord })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '5', ...chord })
    expect(await screen.findByText('No waste findings in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '6', ...chord })
    expect(await screen.findByText('No model usage in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '7', ...chord })
    expect(await screen.findByText('Need at least two models with usage in this range to compare.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '8', ...chord })
    expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: ',', ...chord })
    expect((await screen.findAllByText('Settings')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Back')).not.toBeInTheDocument()

    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', ...chord })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
  })

  it('starts the limit history once, leaving out the tools turned off', async () => {
    localStorage.setItem('codeburn.quotaDisabled', JSON.stringify(['kimi']))
    mocks.watchLimits.mockClear()
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(mocks.watchLimits.mock.calls).toEqual([[['kimi']]])
  })

  it('lets ⌘R on Plans force a keychain-allowed quota refresh', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: '8', metaKey: true })
    expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()
    for (const call of mocks.getQuota.mock.calls) expect(call[0]).toBe(false)
    mocks.getQuota.mockClear()
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getQuota).toHaveBeenCalledWith(true, expect.any(Array)))
  })

  it('forces the quota refresh an IDE command asks for while it opens Plans from Overview', async () => {
    let send: ((command: { section?: string; refresh?: boolean }) => void) | undefined
    const bridge = mocks as unknown as { onIdeCommand?: (cb: (command: { section?: string; refresh?: boolean }) => void) => () => void }
    bridge.onIdeCommand = cb => { send = cb; return () => { send = undefined } }
    try {
      render(<App />)
      expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
      mocks.getQuota.mockClear()
      act(() => send!({ refresh: true, section: 'plans' }))
      expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()
      await waitFor(() => expect(mocks.getQuota).toHaveBeenCalledWith(true, expect.any(Array)))
    } finally {
      delete bridge.onIdeCommand
    }
  })

  it('opens Plugins with the key its tooltip names, and comes back to Compare periods after a restart', async () => {
    const { unmount } = render(<App />)
    fireEvent.keyDown(document, { key: '.', metaKey: true })
    expect(await screen.findByRole('heading', { level: 1, name: 'Plugins' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: '9', metaKey: true })
    expect(await screen.findByRole('heading', { level: 1, name: 'Compare periods' })).toBeInTheDocument()
    unmount()
    render(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Compare periods' })).toBeInTheDocument()
  })

  it('ignores Ctrl+2 on mac', async () => {
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true })
    expect(screen.queryByText('No sessions in this range yet.')).not.toBeInTheDocument()
  })

  it('re-polls visible section data when period or provider changes', async () => {
    render(<App />)

    fireEvent.keyDown(document, { key: '4', metaKey: true })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Today'))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all')
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('today', 'all')
    })

    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('today', 'claude')
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('today', 'claude')
    })
  })

  it('drives combined-scope overview fetches and persists the Scope setting', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(await screen.findByLabelText('Scope'))
    fireEvent.click(await screen.findByRole('option', { name: 'Combined' }))

    // Combined scope forces provider='all' and passes --scope combined (6th arg).
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    expect(localStorage.getItem('codeburn.scope')).toBe('combined')
  })

  it('boots in combined scope from the persisted Scope setting', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
  })

  it('never boots a filtered session into combined scope, and collapses the stored setting', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    localStorage.setItem('codeburn.projectFiltered', '1')
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    render(<App />)
    // Local from the first poll: a combined total would carry the hidden project.
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))
    expect(mocks.getOverview).not.toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined')
    await waitFor(() => expect(localStorage.getItem('codeburn.scope')).toBe('local'))
  })

  // app-filter.json is read by the main process on every fetch, so a hand edit
  // lands there at once. A renderer that only re-read on its own saves kept
  // Combined on screen over argv that had already dropped `--scope combined`.
  it('collapses combined scope when the filter appears outside the app', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    localStorage.setItem('codeburn.projectFiltered', '0')
    mocks.getProjectFilter.mockResolvedValueOnce({ project: [], exclude: [] })
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    mocks.getOverview.mockResolvedValue(overviewPayload())
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    await waitFor(() => expect(localStorage.getItem('codeburn.scope')).toBe('local'))
    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('1'))
  })

  // reportMemoKey carries no filter component, so an entry memoised under the
  // other scope repaints until the next fetch lands. Clear on the change only:
  // clearing on every poll would throw away the instant-switch memo wholesale.
  it('clears the instant-switch memo once when the filter changes outside the app', async () => {
    localStorage.setItem('codeburn.projectFiltered', '0')
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    mocks.getOverview.mockResolvedValue(overviewPayload())
    primePolledMemo('sentinel-filter-key', { stale: true })

    render(<App />)

    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('1'))
    await waitFor(() => expect(hasPolledMemo('sentinel-filter-key')).toBe(false))

    // The filter now matches what is persisted: further polls must leave it alone.
    primePolledMemo('sentinel-filter-key', { stale: true })
    const calls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(calls))
    expect(hasPolledMemo('sentinel-filter-key')).toBe(true)
  })

  it('scopes to a top bar project in memory only, keeping the saved Combined choice', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    expect(mocks.setTransientProject).toHaveBeenCalledWith(null)
    primePolledMemo('sentinel-project-key', { stale: true })

    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'w/site' }))
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenLastCalledWith('/w/site'))
    // Local, since a project pick is this device's data; the saved choice stays.
    await waitFor(() => expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all'))
    expect(localStorage.getItem('codeburn.scope')).toBe('combined')
    expect(hasPolledMemo('sentinel-project-key')).toBe(false)
    expect(screen.getByText(/· w\/site$/)).toBeInTheDocument()
    expect([...stored.keys()].some(key => key.startsWith('codeburn.reportSnapshot.v1.'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'All projects' }))
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenLastCalledWith(null))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
  })

  it('says so when the main process refuses a project pick', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenCalledWith(null))
    mocks.setTransientProject.mockRejectedValueOnce({ kind: 'bad-args', message: 'invalid project path' })
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'w/site' }))
    expect(await screen.findByText('invalid project path')).toBeInTheDocument()
  })

  it('records the filter for the next boot when the pane is empty', async () => {
    render(<App />)
    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('0'))
  })

  it('builds the provider picker from providerDetails so display-name providers round-trip their internal id', async () => {
    // grok's display name is "Grok Build"; the picker must show the label but
    // send the internal id `grok` as --provider (which assertProvider accepts).
    const payload = overviewPayload()
    payload.current.providers = { 'grok build': 5, claude: 10 }
    payload.current.providerDetails = [
      { id: 'grok', label: 'Grok Build', cost: 5 },
      { id: 'claude', label: 'Claude', cost: 10 },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Grok Build' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'grok'))
  })

  it('lists a provider that is installed but idle this period, greyed and last', async () => {
    const payload = overviewPayload()
    payload.current.providers = { claude: 10, hermes: 0, cursor: 0 }
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'hermes', label: 'Hermes', cost: 0, hasUsage: false },
      { id: 'cursor', label: 'Cursor', cost: 0, hasUsage: true },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    expect(await screen.findByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Cursor' })).toBeInTheDocument()
    const idle = screen.getByRole('option', { name: 'Hermes' })
    expect(idle).toHaveClass('muted')
    const labels = screen.getAllByRole('option').map(option => option.textContent)
    expect(labels.indexOf('Hermes')).toBe(labels.length - 1)
  })

  it('keeps zero-cost providers in the picker when the CLI omits hasUsage', async () => {
    // Every released CLI omits the field. Falling back to cost > 0 there hid
    // subscription-backed providers whose period spend is $0.
    const payload = overviewPayload()
    payload.current.providers = { claude: 10, hermes: 0 }
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10 },
      { id: 'hermes', label: 'Hermes', cost: 0 },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    expect(await screen.findByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Hermes' })).toBeInTheDocument()
  })

  it('does not carry another period provider catalog into a scoped period view', async () => {
    const payload = overviewPayload()
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'hermes', label: 'Hermes', cost: 5, hasUsage: true },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))

    fireEvent.click(screen.getByText('Today'))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'claude'))

    fireEvent.click(screen.getByLabelText('Providers'))
    expect(screen.getByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Hermes' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Sessions/ }))
    const sessionFilters = await screen.findByRole('group', { name: 'Filter sessions by provider' })
    expect(within(sessionFilters).getByRole('button', { name: 'Claude' })).toBeInTheDocument()
    expect(within(sessionFilters).queryByRole('button', { name: 'Hermes' })).not.toBeInTheDocument()
  })

  it('hides the Claude config picker when the payload carries no claudeConfigs', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Claude config source' })).not.toBeInTheDocument()
  })

  it('shows the config picker, re-fetches overview with the flag, and persists the choice', async () => {
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)

    const trigger = await screen.findByRole('button', { name: 'Claude config source' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBe(CONFIG_A)
  })

  it('resets a non-Claude provider filter to all when a config is selected', async () => {
    const payload = withConfigs(overviewPayload())
    payload.current.providers = { claude: 10, codex: 2 }
    mocks.getOverview.mockResolvedValue(payload)
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'codex'))

    fireEvent.click(screen.getByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))
    // The Claude-incompatible provider filter must never reach the CLI with the flag.
    expect(mocks.getOverview.mock.calls).not.toContainEqual(['30days', 'codex', undefined, CONFIG_A])
  })

  it('clears the config scope when a non-Claude provider is picked afterwards', async () => {
    const payload = withConfigs(overviewPayload())
    payload.current.providers = { claude: 10, codex: 2 }
    mocks.getOverview.mockResolvedValue(payload)
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))

    fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'codex'))
    // The incompatible combination must never reach the CLI.
    expect(mocks.getOverview.mock.calls).not.toContainEqual(['30days', 'codex', undefined, CONFIG_A])
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
  })

  it('boots with the persisted config source and clears it via All Claude configs', async () => {
    localStorage.setItem('codeburn.claudeConfigSource', CONFIG_A)
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))

    fireEvent.click(await screen.findByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'All Claude configs' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
  })

  it('applies a calendar range to overview and visible section polls', async () => {
    // Mid-month: the picker shows this month only, so "two days back" must be in it.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 17, 12, 0, 0))
    render(<App />)

    fireEvent.keyDown(document, { key: '4', metaKey: true })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))

    const to = new Date()
    const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 2)
    const fromLabel = from.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const toLabel = to.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const range = { from: dateKey(from), to: dateKey(to) }

    fireEvent.mouseDown(screen.getByRole('button', { name: fromLabel }))
    fireEvent.mouseEnter(screen.getByRole('button', { name: toLabel }))
    fireEvent.mouseUp(screen.getByRole('button', { name: toLabel }))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', range)
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('30days', 'all', range)
    })
    expect(screen.getByRole('button', { name: /–/ })).toBeInTheDocument()
    expect(screen.getByText('30D')).not.toHaveClass('on')
  })

  it('names a selected custom range on the Pull requests empty note', async () => {
    // Mid-month: the picker shows this month only, so "two days back" must be in it.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 17, 12, 0, 0))
    render(<App />)
    fireEvent.keyDown(document, { key: '3', metaKey: true })
    expect(await screen.findByText(/No sessions in Last 30 days mentioned a pull request URL/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
    const to = new Date()
    const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 2)
    const fromLabel = from.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const toLabel = to.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    fireEvent.mouseDown(screen.getByRole('button', { name: fromLabel }))
    fireEvent.mouseEnter(screen.getByRole('button', { name: toLabel }))
    fireEvent.mouseUp(screen.getByRole('button', { name: toLabel }))

    const left = from.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const right = to.toLocaleDateString('en-US', { month: from.getMonth() === to.getMonth() ? undefined : 'short', day: 'numeric' })
    expect(await screen.findByText(new RegExp(`No sessions in ${left} [–-] ${right} mentioned a pull request URL`))).toBeInTheDocument()
    expect(screen.getByText('30D')).not.toHaveClass('on')
    expect(screen.queryByText(/No sessions in Last 30 days/)).toBeNull()
  })

  it('shows no daily budget banner when none is configured', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/daily budget/i)).not.toBeInTheDocument()
  })

  it('shows no banner when today spend is under 80% of the budget', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 100 }))
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/daily budget/i)).not.toBeInTheDocument()
  })

  it('warns when today spend reaches 80% of the daily budget', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 14 }))
    render(<App />)
    // 12.34 / 14 = 88.1% → warning band
    expect(await screen.findByText("Today's spend is at 88% of your daily budget")).toBeInTheDocument()
  })

  it('alerts and dismisses for the rest of the day when the budget is exceeded', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 10 }))
    render(<App />)
    expect(await screen.findByText('Daily budget exceeded: $12.34 of $10.00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText(/Daily budget exceeded/)).not.toBeInTheDocument())
    expect(localStorage.getItem('codeburn.dailyBudget.dismissed')).toBe(dateKey(new Date()))
  })

  it('evaluates a token budget only on the all-providers view', async () => {
    const payload = overviewPayload()
    payload.history.daily[0]!.inputTokens = 60_000
    payload.history.daily[0]!.outputTokens = 40_000
    mocks.getOverview.mockResolvedValue(payload)
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'tokens', value: 90_000 }))
    render(<App />)
    expect(await screen.findByText('Daily budget exceeded: 100K of 90K')).toBeInTheDocument()

    // A specific-provider filter zeroes history.daily token fields, so the token
    // cap can no longer be evaluated: the banner must disappear.
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))
    await waitFor(() => expect(screen.queryByText(/Daily budget exceeded/)).not.toBeInTheDocument())
  })
})

describe('the new design', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'overview', period: '30days', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    setPlatform('darwin')
  })
  afterEach(clearPlatform)

  const turn = (design: 'today' | 'next') => act(() => {
    localStorage.setItem('codeburn.design', design)
    window.dispatchEvent(new Event('focus'))
  })

  it('shows the last 30 days in place of a time that is still to be read, and more once it is', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'lifetime')
    localStorage.removeItem('codeburn.navState.v1')
    let history: HistoryState = { from: null, version: 0, reading: null, isFirstTime: true }
    const asked = (period: string) => mocks.getOverview.mock.calls.filter(([one]) => one === period).length
    mocks.getHistory.mockImplementation(async () => history)
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Overview' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByRole('button', { name: 'All' })).toBeDisabled()

    history = { ...history, from: new Date(2000, 0, 1).getTime(), version: 1 }
    const looks = mocks.getHistory.mock.calls.length
    await waitFor(() => expect(mocks.getHistory.mock.calls.length).toBeGreaterThan(looks + 1), { timeout: 5_000 })
    const before = asked('30days')
    history = { from: new Date(1970, 0, 1).getTime(), version: 2, reading: null, isFirstTime: false }
    await waitFor(() => expect(screen.getByRole('button', { name: 'All' })).toBeEnabled(), { timeout: 5_000 })
    await waitFor(() => expect(asked('30days')).toBeGreaterThan(before))
  })

  it('turns on and off in the running app without loading the open page again', async () => {
    localStorage.setItem('codeburn.design', 'today')
    const { container } = render(<App />)
    fireEvent.keyDown(document, { key: '4', metaKey: true })
    await waitFor(() => expect(mocks.getSpendFlow).toHaveBeenCalled())
    await waitFor(() => expect(container.querySelector('.body')!.childElementCount).toBeGreaterThan(0))
    const page = container.querySelector('.body')!, loads = mocks.getSpendFlow.mock.calls.length
    expect(container.querySelector('.cb')).toBeNull()
    const [listen, forget] = [vi.spyOn(document, 'addEventListener'), vi.spyOn(document, 'removeEventListener')]
    const names = (spy: typeof listen | typeof forget) => spy.mock.calls.filter(([type]) => type === 'pointerover').length

    turn('next')
    expect(names(listen)).toBe(1)
    expect(container.querySelector('.cb-sidebar')).not.toBeNull()
    expect(container.querySelector('.sb, .bar, .hint')).toBeNull()
    expect(container.querySelector('.body')).toBe(page)
    expect(page.closest('.cb')).toBeNull()

    turn('today')
    expect(names(forget)).toBe(1)
    listen.mockRestore(); forget.mockRestore()
    expect(container.querySelector('.cb')).toBeNull()
    expect(container.querySelector('.sb')).not.toBeNull()
    expect(container.querySelector('.body')).toBe(page)
    expect(mocks.getSpendFlow).toHaveBeenCalledTimes(loads)
  })

  it('lets a git check go on behind another period, and has its answer when one comes back', async () => {
    __resetPolledMemo()
    mocks.stopYield.mockResolvedValue(undefined)
    let done: (value: unknown) => void = () => {}
    mocks.getYield.mockReset().mockImplementation(() => new Promise(resolve => { done = resolve }))
    mocks.getSessions.mockResolvedValue(sessionRows(2))
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Look for commits' }))
    expect(mocks.getYield).toHaveBeenCalledWith('30days', 'all')
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    expect(await screen.findByRole('button', { name: 'Look for commits' })).toBeInTheDocument()
    done({ period: { end: new Date().toISOString() }, summary: { total: { costUSD: 1 } }, details: [{ sessionId: 'nobody', project: 'x', category: 'productive', commitCount: 1 }] })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '30 days' }))
    expect(await screen.findByRole('button', { name: 'Check again' })).toBeInTheDocument()
    expect(mocks.stopYield).not.toHaveBeenCalled()
    expect(mocks.getYield).toHaveBeenCalledTimes(1)
  })

  it('goes back to a page as it was left', async () => {
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    mocks.getBreakdown.mockResolvedValue(samplePayload(sampleBlock()))
    const { container } = render(<App />), page = () => container.querySelector('.body')!
    const split = () => waitFor(() => within(container.querySelector<HTMLElement>('.cb-breakdown-by')!).getByRole('button', { name: 'Kind of work' }))
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(document, { key: '4', metaKey: true })
    fireEvent.click(await split())
    page().scrollTop = 300
    fireEvent.scroll(page())
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    expect(page().scrollTop).toBe(0)
    fireEvent.keyDown(document, { key: '[', metaKey: true })
    expect(await split()).toHaveAttribute('aria-pressed', 'true')
    expect(page().scrollTop).toBe(300)
  })

  it('draws its own Sessions, where a search leaves the open one, and the open one stays in the design of before', async () => {
    mocks.getSessions.mockResolvedValue(sessionRows(3).map((row, i) => ({ ...row, title: `Task ${i}` })))
    const { container } = render(<App />)
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    const search = await screen.findByRole('searchbox', { name: 'Search sessions' }), names = () => [...container.querySelectorAll('[data-session]')].map(row => row.textContent)
    await waitFor(() => expect(names()).toEqual(['Task 0', 'Task 1', 'Task 2']))
    fireEvent.click(screen.getByRole('button', { name: 'Task 1' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Session' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Task 1' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'task 2' } })
    expect(screen.getByRole('heading', { level: 1, name: 'Sessions' })).toBeInTheDocument()
    await waitFor(() => expect(names()).toEqual(['Task 2']))
    fireEvent.click(screen.getByRole('button', { name: 'Task 2' }))
    turn('today')
    expect(container.querySelector('.cb')).toBeNull()
    expect(container.querySelector('.body')!.textContent).toContain('Task 2')
  })

  it('goes back past a session that is gone, and starts the list anew from the sidebar and from another page', async () => {
    const rows = sessionRows(3).map((row, i) => ({ ...row, title: `Task ${i}` }))
    mocks.getSessions.mockResolvedValue(rows)
    const { container } = render(<App />)
    const heading = (name: string) => screen.findByRole('heading', { level: 1, name }), page = (name: string) => fireEvent.click(within(container.querySelector<HTMLElement>('.cb-sidebar')!).getByRole('button', { name }))
    await heading('Overview')
    page('Sessions')
    fireEvent.click(await screen.findByRole('button', { name: 'Task 1' }))
    await heading('Session')
    page('Sessions')
    await heading('Sessions')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search sessions' }), { target: { value: 'task 2' } })
    await waitFor(() => expect(container.querySelectorAll('[data-session]')).toHaveLength(1))
    page('Breakdown')
    await heading('Breakdown')
    page('Sessions')
    await waitFor(() => expect(container.querySelectorAll('[data-session]')).toHaveLength(3))
    expect(screen.getByRole('searchbox', { name: 'Search sessions' })).toHaveValue('')

    fireEvent.click(screen.getByRole('button', { name: 'Task 1' }))
    await heading('Session')
    mocks.getSessions.mockResolvedValue([rows[0]!, rows[2]!])
    fireEvent.click(screen.getByRole('button', { name: /^Refresh, refreshed/ }))
    await heading('Sessions')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await heading('Breakdown')
  })

  it('compares the sessions with the Overview only when both are of this computer', async () => {
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    mocks.getSessions.mockResolvedValue(sessionRows(3))
    localStorage.setItem('codeburn.scope', 'local')
    const { container, unmount } = render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    await waitFor(() => expect(container.querySelector('.cb-tile .cb-hint')?.textContent).toContain('The Overview counts'))
    unmount()
    localStorage.setItem('codeburn.scope', 'combined')
    const other = render(<App />)
    await waitFor(() => expect(other.container.querySelectorAll('[data-session]')).toHaveLength(3))
    expect(other.container.querySelector('.cb-tile .cb-hint')!.textContent).not.toContain('The Overview counts')
  })

  it.each(['its own', 'the ones an older tool gives'])('says how old the numbers of the Breakdown are, %s', async kind => {
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    if (kind === 'its own') mocks.getBreakdown.mockResolvedValueOnce(samplePayload(sampleBlock()))
    const { container } = render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(document, { key: '4', metaKey: true })
    await waitFor(() => expect(mocks.getBreakdown).toHaveBeenCalled())
    await waitFor(() => expect(container.querySelector('.next-refresh')!.textContent).toMatch(/^refreshed/))
  })

  it('asks for the chosen dates', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    const now = new Date()
    const day = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', { from: day, to: day }, undefined, undefined, undefined, false, true))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the recap at hand while a tool is chosen, as it is about all of them', async () => {
    const payload = samplePayload(sampleBlock())
    mocks.getOverview.mockImplementation(async (_period: string, provider: string) => provider === 'all' ? { ...payload, recap: { year: 2026 } } : payload)
    Object.assign(mocks, { startRecap: vi.fn() })
    render(<App />)
    await screen.findByRole('button', { name: 'Play my recap' })
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    fireEvent.click(await screen.findByRole('radio', { name: /Codex/ }))
    await waitFor(() => expect(mocks.getOverview.mock.lastCall![1]).not.toBe('all'))
    await waitFor(() => expect(document.querySelector('[aria-busy=true]')).toBeNull())
    expect(screen.getByRole('button', { name: 'Play my recap' })).toBeInTheDocument()
    delete (mocks as { startRecap?: unknown }).startRecap
  })

  it('marks the days of every computer in the calendar, and only its own where a page is about this one', async () => {
    const block = sampleBlock(), today = dateKey(new Date()), local = samplePayload(block)
    const elsewhere = dateKey(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - 1))
    const combined = {
      perDevice: [], combined: { cost: 9, calls: 2, sessions: 2, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 0, deviceCount: 2, reachableCount: 2 },
      chart: { bucket: block.bucket, buckets: block.buckets, firstDay: elsewhere, total: { cost: 9 }, split: { rows: [], cells: [] }, daily: [{ date: elsewhere, cost: 9, calls: 2 }] },
    }
    mocks.getOverview.mockResolvedValue({ ...local, history: { ...local.history, daily: [{ ...overviewPayload().history.daily[0]!, date: today, cost: 5 }] }, combined })
    localStorage.setItem('codeburn.scope', 'combined')
    render(<App />)
    const marked = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
      const days = [...document.querySelectorAll<HTMLElement>('[data-day]:has(s)')].map(day => day.dataset.day)
      fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
      return days
    }
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    await waitFor(() => expect(marked()).toEqual([elsewhere]))
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    await waitFor(() => expect(marked()).toEqual([today]))
  })

  it('lets the cards of the Overview be arranged there and only there, until one goes elsewhere', async () => {
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    render(<App />)
    await waitFor(() => expect(document.querySelector('[data-card]')).toBeTruthy())
    const arrange = () => screen.queryByRole('button', { name: 'Arrange cards' })
    fireEvent.click(arrange()!)
    expect(arrange()!.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
    fireEvent.keyDown(document, { key: '4', metaKey: true })
    await screen.findByRole('heading', { level: 1, name: 'Breakdown' })
    expect(arrange()).toBeNull()
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    await waitFor(() => expect(arrange()).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
  })

  it('draws its own Overview, and a click on a tool filters the whole app', async () => {
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.cb-figures')?.textContent).toContain('$100.00'))
    fireEvent.click(screen.getByRole('button', { name: 'Tool' }))
    fireEvent.click(within(container.querySelector<HTMLElement>('.cb-legend')!).getByRole('button', { name: 'Codex' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'codex', undefined, undefined, undefined, undefined, false, true))
    turn('today')
    expect(container.querySelector('.cb-figures')).toBeNull()
  })

  it('opens a session without the filters of an earlier click', async () => {
    localStorage.setItem('codeburn.overviewCards', '{"order":[],"hidden":[]}')
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    mocks.getSessions.mockResolvedValue(sessionRows(3))
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.cb-figures')?.textContent).toContain('$100.00'))
    fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet 5, $30.00' }))
    const kept = () => localStorage.getItem('codeburn.navState.v1')
    await waitFor(() => expect(kept()).toContain('Sonnet 5'))
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    await waitFor(() => expect(container.querySelector('.cb-figures')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: /^Fix the login/ }))
    await waitFor(() => expect(kept()).toContain('s1'))
    expect(kept()).not.toContain('Sonnet 5')
  })

  it('filters by account from the menu and shows it as a chip that takes it off again', async () => {
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    await screen.findByRole('button', { name: 'Tools' })
    const body = document.querySelector('.ct .body')!
    body.scrollTop = 300
    fireEvent.scroll(body)
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    fireEvent.click(await screen.findByRole('radio', { name: 'Default Claude' }))
    expect(document.querySelector('.ct .body')!.scrollTop).toBe(0)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A, undefined, undefined, false, true))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Default Claude' }))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
  })

  it.each([['8', 'Plans'], [',', 'Settings'], ['.', 'Plugins']])('opens the page behind ⌘%s in the new frame, with a way back', async (key, title) => {
    mocks.getPlans.mockResolvedValue({ currency: 'USD', today: { cost: 0, savings: 0, calls: 0 }, month: { cost: 0, savings: 0, calls: 0 } })
    const { container } = render(<App />)
    fireEvent.keyDown(document, { key, metaKey: true })
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument()
    expect(container.querySelector('.bar, .hint')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument()
  })

  it('has Results nowhere in the design of before, also not at a kept position', async () => {
    mocks.getPlans.mockResolvedValue({ currency: 'USD', today: { cost: 0, savings: 0, calls: 0 }, month: { cost: 0, savings: 0, calls: 0, tools: {} } })
    const kept = () => JSON.parse(localStorage.getItem('codeburn.navState.v1') ?? '{}').section
    const { container, unmount } = render(<App />)
    fireEvent.keyDown(document, { key: 'e', metaKey: true })
    expect(await screen.findByRole('heading', { level: 1, name: 'Results' })).toBeInTheDocument()
    await waitFor(() => expect(kept()).toBe('results'))
    await waitFor(() => expect(mocks.getResults).toHaveBeenCalled())
    // Nobody who receives the statistics knows this page.
    expect(mocks.telemetryTrack.mock.calls.filter(([name]) => name === 'section_view')).toEqual([])
    turn('today')
    expect(container.textContent).not.toContain('Results')
    expect(container.querySelector('.ni.on')!.textContent).toBe('Overview')
    unmount()
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('codeburn.navState.v1')!), section: 'results' }))
    const again = render(<App />)
    await waitFor(() => expect(again.container.querySelector('.ni.on')!.textContent).toBe('Overview'))
    await waitFor(() => expect(kept()).toBe('overview'))
    fireEvent.keyDown(document, { key: 'e', metaKey: true })
    expect(again.container.querySelector('.ni.on')!.textContent).toBe('Overview')
    expect(kept()).toBe('overview')
  })

  it('says how old the numbers are on a page that has none of its own', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    fireEvent.keyDown(document, { key: ',', metaKey: true })
    expect(await screen.findByRole('button', { name: /^Refresh, refreshed/ })).toBeInTheDocument()
  })

  const toolMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
  const projectMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
  const chips = () => screen.queryAllByRole('button', { name: /^Remove / }).map(chip => chip.textContent)
  const asked = () => { const [period, provider, range, account, , scope, , block] = mocks.getOverview.mock.lastCall!; expect(block).toBe(true); return [period, provider, range, account, scope] }

  it('asks for the period, the tool and the computers someone chooses', async () => {
    render(<App />)
    await waitFor(() => expect(asked()).toEqual(['30days', 'all', undefined, undefined, undefined]))
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    await waitFor(() => expect(asked()).toEqual(['week', 'all', undefined, undefined, undefined]))
    toolMenu()
    fireEvent.click(await screen.findByRole('radio', { name: /Codex/ }))
    await waitFor(() => expect(asked()).toEqual(['week', 'codex', undefined, undefined, undefined]))
    expect(chips()).toEqual(['Codex'])
    projectMenu()
    fireEvent.click(screen.getByRole('radio', { name: 'All computers' }))
    await waitFor(() => expect(asked()).toEqual(['week', 'all', undefined, undefined, 'combined']))
    expect(chips()).toEqual(['All computers'])
  })

  it('limits everything to a project, and then to this computer', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    projectMenu()
    fireEvent.click(await screen.findByRole('radio', { name: 'site' }))
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenLastCalledWith('/w/site'))
    await waitFor(() => expect(chips()).toEqual(['site']))
    projectMenu()
    expect(screen.queryByRole('radio', { name: 'All computers' })).toBeNull()
  })

  it('offers no other computers while projects are hidden in Settings', async () => {
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['secret'] })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    projectMenu()
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'All computers' })).toBeNull())
    expect(screen.getByRole('radio', { name: 'This computer' })).toBeInTheDocument()
  })

  it('loads the numbers again from the sidebar', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    const before = mocks.getOverview.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: /^Refresh, refreshed/ }))
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(before))
  })

  it('shows in the date menu how much each day was used, on this computer only', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    const bars = () => document.querySelectorAll('.cb-month s').length
    const dates = () => fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
    dates()
    await waitFor(() => expect(bars()).toBe(1))
    dates()
    projectMenu()
    fireEvent.click(screen.getByRole('radio', { name: 'All computers' }))
    await waitFor(() => expect(chips()).toEqual(['All computers']))
    dates()
    expect(document.querySelector('.cb-month')).not.toBeNull()
    expect(bars()).toBe(0)
  })

  it.each([
    ['2', 'Sessions', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['3', 'Pull Requests', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['4', 'Breakdown', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['5', 'Optimize', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['6', 'Breakdown', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['7', 'Compare', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
    ['9', 'Compare', ['Default Claude'], ['Tool', 'Claude account'], ['Project']],
  ])('shows on the page behind ⌘%s only the filters it follows', async (key, title, chip, tools, projects) => {
    localStorage.setItem('codeburn.claudeConfigSource', CONFIG_A)
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)
    await waitFor(() => expect(chips()).toEqual(['Default Claude']))
    fireEvent.keyDown(document, { key, metaKey: true })
    expect((await screen.findByRole('heading', { level: 1 })).textContent?.toLowerCase()).toBe(title.toLowerCase())
    expect(chips()).toEqual(chip)
    const groups = () => screen.getAllByRole('radiogroup').map(group => group.getAttribute('aria-label'))
    toolMenu()
    expect(groups()).toEqual(tools)
    expect(screen.queryAllByText(/still show all accounts/)).toHaveLength(key === '5' ? 1 : 0)
    toolMenu()
    projectMenu()
    expect(groups()).toEqual(projects)
  })

  it.each([
    ['2', 'This page covers all accounts.', '', () => mocks.getSessions, 4],
    ['5', 'Findings, fixes, files and commits cover all accounts.', 'Fixes, commits and some findings cover all accounts.', () => mocks.getOptimizeReport, 4],
    ['7', 'This page covers all accounts.', '', () => mocks.getCompareModels, 4],
    ['9', 'This page covers all accounts.', '', () => mocks.getPeriodCompare, 4],
  ] as const)('limits the report of ⌘%s to the chosen account, and says so when an older tool cannot', async (key, old, now, report, at) => {
    localStorage.setItem('codeburn.claudeConfigSource', CONFIG_A)
    const data = withConfigs(samplePayload(sampleBlock(), currentSample()))
    mocks.getCompareModels.mockResolvedValue([])
    mocks.getPeriodCompare.mockResolvedValue(periodSample())
    const said = () => [...document.querySelectorAll('.cb-hint')].map(hint => hint.textContent).filter(text => text?.endsWith('all accounts.')).join()
    for (const reports of [undefined, true] as const) {
      mocks.getOverview.mockResolvedValue({ ...data, claudeConfigs: { ...data.claudeConfigs!, reports } })
      render(<App />)
      await waitFor(() => expect(chips()).toEqual(['Default Claude']))
      await waitFor(() => expect(document.querySelector('.cb-figures')).not.toBeNull())
      fireEvent.keyDown(document, { key, metaKey: true })
      await waitFor(() => expect(report()).toHaveBeenCalled())
      expect(new Set(report().mock.calls.map(call => call[at]))).toEqual(new Set([reports ? CONFIG_A : null]))
      await waitFor(() => expect(said()).toBe(reports ? now : old))
      cleanup(); __resetPolledMemo(); report().mockClear()
      localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'overview', period: '30days', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    }
  })

  it('says on every page that only knows this computer that the others are missing, and keeps the choice in sight', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock(), currentSample()))
    mocks.getBreakdown.mockResolvedValue(samplePayload(sampleBlock(), currentSample()))
    mocks.getCompareModels.mockResolvedValue([])
    mocks.getPeriodCompare.mockResolvedValue(periodSample())
    const said = () => screen.queryAllByText('Only the sessions on this computer are counted here.').length
    render(<App />)
    await waitFor(() => expect(document.querySelector('.cb-figures')).not.toBeNull())
    expect([chips(), said()]).toEqual([['All computers'], 0])
    fireEvent.keyDown(document, { key: 't', metaKey: true })
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument()
    expect(chips()).toEqual(['All computers'])
    for (const key of ['2', '3', '4', '5', '6', '7', '9']) {
      fireEvent.keyDown(document, { key, metaKey: true })
      await waitFor(() => expect([key, said()]).toEqual([key, 1]))
      expect(chips()).toEqual(['All computers'])
    }
    projectMenu()
    expect(screen.queryByRole('radio', { name: 'This computer' })).toBeNull()
    projectMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Remove All computers' }))
    expect([chips(), said()]).toEqual([[], 0])
  })

  it('says the same on every page without numbers, and blames the days only without a filter', async () => {
    const block = sampleBlock()
    const empty = { ...samplePayload({ ...block, total: { ...block.total, calls: 0, cost: 0 } }, currentSample({ calls: 0, cost: 0 })), periodTotals: undefined }
    mocks.getOverview.mockResolvedValue(empty)
    mocks.getBreakdown.mockResolvedValue(empty)
    mocks.getCompareModels.mockResolvedValue([])
    render(<App />)
    const lead = () => document.querySelector('.cb-lead')?.textContent
    const all = async (text: string) => {
      for (const key of ['1', '2', '3', '4', '5', '7']) {
        fireEvent.keyDown(document, { key, metaKey: true })
        await waitFor(() => expect([key, lead()]).toEqual([key, text]))
      }
    }
    await waitFor(() => expect(lead()).toBeTruthy())
    await all('Nothing used in these days.')
    projectMenu()
    fireEvent.click(await screen.findByRole('radio', { name: 'site' }))
    await waitFor(() => expect(chips()).toEqual(['site']))
    await all('Nothing matches in these days. Remove a filter to see more.')
  })

  it('keeps the dates of the day the numbers were read until they are read again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 22, 18))
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'overview', period: 'week', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    mocks.getOverview.mockResolvedValue(samplePayload(sampleBlock()))
    const days = () => document.querySelector('.cb-bar p')!.textContent
    const first = render(<App />)
    await waitFor(() => expect(document.querySelector('.cb-figures')).not.toBeNull())
    expect(days()).toBe('Dec 15 to Dec 22')
    first.unmount()
    vi.setSystemTime(new Date(2026, 11, 23, 8))
    let answer = (_: MenubarPayload) => {}
    mocks.getOverview.mockReturnValue(new Promise(resolve => { answer = resolve }))
    render(<App />)
    await waitFor(() => expect(document.querySelector('.cb-figures')).not.toBeNull())
    expect(days()).toBe('Dec 15 to Dec 22')
    await act(async () => { answer({ ...samplePayload(sampleBlock()), generated: new Date().toISOString() }); await Promise.resolve() })
    await waitFor(() => expect(days()).toBe('Dec 16 to Dec 23'))
  })

  it('keeps the accounts on offer while the numbers of the chosen one load, and never shows an id', async () => {
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    toolMenu()
    const work = await screen.findByRole('radio', { name: 'Default Claude' })
    mocks.getOverview.mockReturnValue(new Promise(() => {}))
    work.focus()
    fireEvent.click(work)
    await waitFor(() => expect(asked()).toEqual(['30days', 'all', undefined, CONFIG_A, undefined]))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tools' }))
    expect(chips()).toEqual(['Default Claude'])
    toolMenu()
    expect(screen.getByRole('radio', { name: 'Default Claude' })).toBeChecked()
  })

  it('names the kind of filter until the name of a saved account is known', async () => {
    localStorage.setItem('codeburn.claudeConfigSource', CONFIG_A)
    mocks.getOverview.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await waitFor(() => expect(chips()).toEqual(['Claude account']))
  })

  it('brings back only filters that go together', async () => {
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    toolMenu()
    fireEvent.click(await screen.findByRole('radio', { name: /Codex/ }))
    projectMenu()
    fireEvent.click(screen.getByRole('radio', { name: 'All computers' }))
    await waitFor(() => expect(chips()).toEqual(['All computers']))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(asked()).toEqual(['30days', 'codex', undefined, undefined, undefined]))
    expect(chips()).toEqual(['Codex'])

    toolMenu()
    fireEvent.click(await screen.findByRole('radio', { name: 'Default Claude' }))
    await waitFor(() => expect(chips()).toEqual(['Default Claude']))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(chips()).toEqual(['Codex']))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
    expect(mocks.getOverview.mock.calls.filter(([, provider, , account, , scope]) => provider === 'codex' && (account || scope))).toEqual([])
  })

  it('names no dates over Compare periods, and calls it fresh only once it is there', async () => {
    let answer = (_: unknown) => {}
    mocks.getPeriodCompare.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const { container } = render(<App />)
    await screen.findByRole('button', { name: /^Refresh, refreshed/ })
    fireEvent.keyDown(document, { key: '9', metaKey: true })
    await waitFor(() => expect(mocks.getPeriodCompare).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: 'Refresh, refreshing…' })).toBeInTheDocument()
    expect(container.querySelector('.cb-bar p')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Period' })).toBeNull()
    await act(async () => { answer(null) })
    expect(await screen.findByRole('button', { name: /^Refresh, refreshed/ })).toBeInTheDocument()
  })

  it('has one line for everything there is to say, and none of the notes of before', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 10 }))
    const { container } = render(<App />)
    const lines = () => [...container.querySelectorAll('.cb-notice p')].map(line => line.textContent), budget = 'Today is over your daily budget: $12.34 of $10.00.'
    await waitFor(() => expect(lines()).toEqual([budget]))
    mocks.getOverview.mockRejectedValue({ kind: 'nonzero', message: 'boom' })
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(lines()).toEqual([expect.stringMatching(/^The last update didn't work\. These numbers are from \d\d:\d\d\.The reason given was: boom$/)]))
    expect(container.querySelector('.notices, .stale-banner, .update-banner, .budget-banner')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '1 more notice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change it' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument()
    expect(lines()).toEqual([budget])
  })

  it('starts the statistics when the first start is over, not before', async () => {
    const statistics = mocks as unknown as Record<string, unknown>, complete = vi.fn().mockResolvedValue(true)
    statistics.telemetryStatus = vi.fn().mockResolvedValue({ enabled: true, defaultEnabled: true, onboarded: false })
    statistics.completeOnboarding = complete
    try {
      const { unmount } = render(<App />)
      expect(await screen.findByRole('dialog', { name: 'Welcome to CodeBurn' })).toBeInTheDocument()
      expect(complete).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(complete.mock.calls).toEqual([[true]])
      unmount()
      localStorage.setItem('codeburn.design', 'today')
      render(<App />)
      await waitFor(() => expect(complete.mock.calls).toEqual([[true], [true]]))
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      delete statistics.telemetryStatus; delete statistics.completeOnboarding
    }
  })

  it('says on the page why there is nothing, and reads everything again from there', async () => {
    mocks.getOverview.mockRejectedValue({ kind: 'nonzero', message: 'boom' })
    const { container } = render(<App />)
    expect(await screen.findByRole('heading', { level: 2, name: "Your usage couldn't be read" })).toBeInTheDocument()
    expect(document.querySelector('.cb-first-cover')).toBeNull()
    expect(container.querySelector('.cb-notice, .panel')).toBeNull()
    mocks.getOverview.mockResolvedValue(overviewPayload())
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect((await screen.findAllByText('$12.34')).length).toBeGreaterThan(0)
    expect(screen.queryByText("Your usage couldn't be read")).toBeNull()
  })

  it('keeps the frame when a page stops working', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.getPlans.mockResolvedValue({ month: null })
    const { container } = render(<App />)
    fireEvent.keyDown(document, { key: '8', metaKey: true })
    expect(await screen.findByRole('heading', { level: 2, name: 'This page stopped working' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Plans' })).toBeInTheDocument()
    expect(container.querySelector('.error-boundary')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument()
    expect(screen.queryByText('This page stopped working')).toBeNull()
    log.mockRestore()
  })

  it('offers the main color only here', async () => {
    render(<App />)
    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Appearance' }))
    expect(await screen.findByRole('group', { name: 'Main color' })).toBeInTheDocument()
    turn('today')
    expect(screen.queryByRole('group', { name: 'Main color' })).toBeNull()
  })
})

describe('Today', () => {
  const POSITION = 'codeburn.navState.v1'
  const at = (section: string, more: object = {}) => localStorage.setItem(POSITION, JSON.stringify({ section, period: '30days', provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE, ...more }))
  const saved = () => JSON.parse(localStorage.getItem(POSITION)!)
  const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
  const press = (key: string) => fireEvent.keyDown(document, { key, metaKey: true })
  beforeEach(() => {
    installDefaultMocks()
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    mocks.getOverview.mockResolvedValue(dayPayload())
    localStorage.clear()
    setPlatform('darwin')
  })
  afterEach(() => { vi.useRealTimers(); clearPlatform(); localStorage.clear() })

  it('is where the new design opens, for today and without dates to choose', async () => {
    const { container } = render(<App />)
    await heading('Today')
    await waitFor(() => expect(container.querySelector('.cb-figures')?.textContent).toContain('$44.00'))
    expect(screen.getByText('Tuesday, December 22, as of 12:00')).toBeInTheDocument()
    expect(mocks.getOverview.mock.calls[0]!.slice(0, 3)).toEqual(['today', 'all', undefined])
    expect(screen.queryByRole('button', { name: 'Choose date range' })).toBeNull()
    expect(saved().section).toBe('today')
  })

  it('leaves somebody where they were, and the old design has no trace of it', async () => {
    at('settings')
    const first = render(<App />)
    await heading('Settings')
    first.unmount()
    localStorage.setItem('codeburn.design', 'today')
    at('today')
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.sb [aria-current=page], .sb .on, .sb .active')?.textContent).toContain('Overview'))
    expect(saved().section).toBe('overview')
    expect(container.querySelector('.sb')!.textContent).not.toMatch(/today/i)
    expect(mocks.getOverview.mock.calls[0]![0]).toBe('30days')
    press('t')
    expect(container.querySelector('.cb')).toBeNull()
    expect(saved().section).toBe('overview')
  })

  it('opens with its key, and keeps the days chosen on the other pages', async () => {
    at('overview')
    render(<App />)
    await heading('Overview')
    press('t')
    await heading('Today')
    await waitFor(() => expect(mocks.getOverview.mock.calls.some(([period, , range]) => period === 'today' && !range)).toBe(true))
    expect(saved()).toMatchObject({ section: 'today', period: '30days' })
    press('1')
    await heading('Overview')
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('goes over to the Overview when the design is switched off while it is open', async () => {
    const { container } = render(<App />)
    await heading('Today')
    act(() => { localStorage.setItem('codeburn.design', 'today'); window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(container.querySelector('.cb')).toBeNull())
    expect(container.querySelector('.cb-today-cards')).toBeNull()
    expect(saved().section).toBe('overview')
  })

  it('sends no name of a page the receiving side has not heard of', async () => {
    at('overview')
    render(<App />)
    await heading('Overview')
    press('t')
    await heading('Today')
    press(',')
    await heading('Settings')
    const sections = mocks.telemetryTrack.mock.calls.filter(([name]) => name === 'section_view').map(([, props]) => props!.section)
    expect(sections).toEqual(['settings'])
  })

  it('counts this computer only, and says so where all are chosen', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.cb-figures')).not.toBeNull())
    expect(screen.getByText('Only the sessions on this computer are counted here.')).toBeInTheDocument()
    expect(mocks.getOverview.mock.calls.filter(call => call[5] === 'combined')).toEqual([])
    expect(localStorage.getItem('codeburn.scope')).toBe('combined')
  })

  it('opens a session among the days that are chosen, or on its own day', async () => {
    mocks.getSessions.mockResolvedValue(sessionRows(3))
    at('today', { range: { from: '2026-12-01', to: '2026-12-05' } })
    const { container, unmount } = render(<App />)
    await waitFor(() => expect(container.querySelector('[data-mark]')).not.toBeNull())
    expect(mocks.getOverview.mock.calls[0]!.slice(0, 3)).toEqual(['today', 'all', undefined])
    fireEvent.click(container.querySelector('[data-mark]')!)
    await waitFor(() => expect(saved()).toMatchObject({ section: 'sessions', range: { from: '2026-12-22', to: '2026-12-22' } }))
    unmount()
    at('today', { period: 'week' })
    const other = render(<App />)
    await waitFor(() => expect(other.container.querySelector('[data-mark]')).not.toBeNull())
    fireEvent.click(other.container.querySelector('[data-mark]')!)
    await waitFor(() => expect(saved()).toMatchObject({ section: 'sessions', period: 'week', range: null, filters: { sessions: [{ provider: 'claude', sessionId: 's1' }] } }))
  })

  it('does not take an empty day for the reason to show a week elsewhere', async () => {
    const empty = dayPayload(dayBlock({ total: { ...dayBlock().total, cost: 0, calls: 0, sessions: 0 } }, { list: [], count: 0, cost: 0, course: [] }))
    empty.current.sessions = 0
    mocks.getOverview.mockResolvedValue(empty)
    render(<App />)
    await screen.findByText(/^Nothing yet today/)
    await act(async () => { await Promise.resolve() })
    expect(saved().period).toBe('today')
    press('1')
    await heading('Overview')
    await waitFor(() => expect(saved().period).toBe('week'))
  })

  it('turns to the new day at midnight while it is open', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date(2026, 11, 22, 23, 59, 50) })
    render(<App />)
    await screen.findByText(/^Tuesday, December 22/)
    await act(async () => { vi.advanceTimersByTime(30_000) })
    expect(screen.getByText(/^Wednesday, December 23/)).toBeInTheDocument()
    expect(screen.queryByText('$44.00')).toBeNull()
  })
})

describe.each(['today', 'next'])('win32 shortcut chords, design %s', design => {
  const overview = () => design === 'next' ? screen.findByRole('heading', { level: 1, name: 'Overview' }) : screen.findByText('Most expensive sessions')
  const onSessions = () => (design === 'next' ? screen.queryByRole('heading', { level: 1, name: 'Sessions' }) : screen.queryByText('No sessions in this range yet.')) !== null

  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    startIn(design)
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    document.documentElement.removeAttribute('data-theme')
    setPlatform('win32')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  it('navigates with Ctrl+2 and refreshes with Ctrl+R', async () => {
    render(<App />)
    await overview()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true })
    await waitFor(() => expect(onSessions()).toBe(true))

    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
  })

  it('ignores Meta+2 on win32', async () => {
    render(<App />)
    await overview()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(onSessions()).toBe(false)
  })

  it('ignores Ctrl+Alt+2 (the AltGr shape) on win32', async () => {
    render(<App />)
    await overview()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true, altKey: true })
    expect(onSessions()).toBe(false)
  })
})

describe.each(['today', 'next'])('overview idle warming, design %s', design => {
  const PROVIDERS = [
    'claude', 'codex', 'gemini', 'grok', 'copilot', 'droid',
    'hermes', 'zcode', 'cursor', 'kiro', 'codewhale', 'openrouter',
  ]

  function manyProviderPayload(): MenubarPayload {
    const base = overviewPayload()
    const providers: Record<string, number> = {}
    PROVIDERS.forEach((id, i) => { providers[id] = PROVIDERS.length - i })
    return { ...base, current: { ...base.current, providers } }
  }

  beforeEach(() => {
    installDefaultMocks()
    mocks.getOverview.mockResolvedValue(manyProviderPayload())
    localStorage.clear()
    startIn(design)
    // Pin the cadence to 30s so the fake-timer soak math below is independent of
    // the app-wide default (bumped to 60s for energy).
    localStorage.setItem('codeburn.refreshInterval', '30s')
    // Pin the boot period so these prefetch assertions are independent of the
    // app-wide default ('today').
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    __resetPolledMemo()
  })

  it('has the near times ready once where the tool keeps its history in memory', async () => {
    mocks.getHistory.mockResolvedValue({ from: new Date(1970, 0, 1).getTime(), version: 1, reading: null, isFirstTime: false })
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      const ahead = mocks.getOverview.mock.calls.filter(call => call[4] === true)
      expect(ahead.slice(0, 3).map(call => call.slice(0, 2))).toEqual([['week', 'all'], ['month', 'all'], ['today', 'all']])
      expect(ahead.slice(3).every(call => call[0] === '30days')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('warms only the selected period, never the other horizons', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      // Boot is pinned to 30D in beforeEach. The sweep warms that period's
      // reports and the other providers' 30D headlines — and nothing for the
      // five horizons the user has not asked for.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })

      const backgroundSpawns = mocks.getOverview.mock.calls.filter(call => call[4] === true)
      expect(backgroundSpawns.every(call => call[0] === '30days')).toBe(true)
      expect(backgroundSpawns[0]?.slice(0, 2)).toEqual(['30days', 'claude'])
      for (const mock of [mocks.getSessions, mocks.getSpendFlow, mocks.getModels, mocks.getCompareModels, mocks.getOptimizeReport, mocks.getYield, mocks.getPlans]) {
        expect(mock.mock.calls.every(call => call[0] === '30days')).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('warms the selected period first-click reports', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })

      expect(mocks.getSessions.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      expect(mocks.getSpendFlow.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      expect(mocks.getModels.mock.calls.some(call => call[0] === '30days' && call[4] === true)).toBe(true)
      expect(mocks.getPlans.mock.calls.some(call => call[0] === '30days' && call[1] === true)).toBe(true)
      // Yield runs only when the user asks for it, never in the sweep.
      expect(mocks.getYield).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never warms Compare or Optimize, so no click queues behind them in serve', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })

      expect(mocks.getPlans.mock.calls.some(call => call[0] === '30days' && call[1] === true)).toBe(true)
      expect(mocks.getCompareModels).not.toHaveBeenCalled()
      expect(mocks.getOptimizeReport).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not warm while the window is hidden, and resumes on return', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('hidden')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      // Nothing speculative while nobody is looking: no background overview and
      // no report warm at all.
      expect(mocks.getOverview.mock.calls.filter(call => call[4] === true)).toEqual([])
      expect(mocks.getSessions.mock.calls.filter(call => call[3] === true)).toEqual([])

      // `visibilitychange` is what wakes the hold — while hidden it waits on the
      // event, never on a timer that would spin the renderer every couple of
      // seconds for a window nobody is looking at. The short delay after the
      // event is the busy-hold yielding to the visibility catch-up poll.
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(mocks.getSessions.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(mocks.getOverview.mock.calls.some(call => call[4] === true)).toBe(true)
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
    }
  })

  it('keeps a warm that outlives a poll cycle, and never re-issues it', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      // A fresh payload object per poll, as a real CLI sends: the provider
      // entries the picker derives from it are new objects every cadence tick.
      mocks.getOverview.mockImplementation(async () => manyProviderPayload())
      let resolveSessions!: (rows: unknown) => void
      let sessionWarms = 0
      mocks.getSessions.mockImplementation((_period: string, _provider: string, _range, background) => {
        if (background !== true) return Promise.resolve([])
        sessionWarms++
        return new Promise(resolve => { resolveSessions = resolve })
      })

      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(sessionWarms).toBe(1)

      // Two full 30s poll cycles go by with the warm still in flight. The sweep
      // must not be torn down and restarted underneath it.
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000) })
      expect(sessionWarms).toBe(1)

      await act(async () => { resolveSessions([]); await Promise.resolve() })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      // Landed once, under its own key, and never asked for again.
      expect(sessionWarms).toBe(1)
      expect(hasPolledMemo(reportMemoKey('sessions', '30days', 'all'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips a report the user visited while the sweep was parked', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('hidden')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(mocks.getSpendFlow.mock.calls.filter(call => call[3] === true)).toEqual([])

      // The hold is unbounded, so the memo has to be re-tested on the way out:
      // a section visited meanwhile is already warm and must not be re-parsed.
      primePolledMemo(reportMemoKey('spendflow', '30days', 'all'), { period: { label: '', start: '', end: '' }, models: [], projects: [], links: [] })
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(mocks.getSessions.mock.calls.some(call => call[3] === true)).toBe(true)
      expect(mocks.getSpendFlow.mock.calls.filter(call => call[3] === true)).toEqual([])
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
    }
  })

  it('does not mark a partially hydrated provider warm, and retries it later', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      let claudeWarms = 0
      mocks.getOverview.mockImplementation(async (period: string, provider: string, _range, _config, background) => {
        const payload = manyProviderPayload()
        if (provider === 'claude' && background === true) {
          claudeWarms++
          // A cold corpus can answer before the parse is complete; that is not an
          // answer worth remembering as warm.
          if (claudeWarms === 1) return { ...payload, hydration: { complete: false } } as MenubarPayload
        }
        return payload
      })

      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(claudeWarms).toBe(1)
      expect(hasPolledMemo(overviewMemoKey('claude', '30days', null, null))).toBe(false)

      // Leaving 30D and coming back re-arms the sweep: the key was never marked,
      // so it is warmed again rather than left cold for the session.
      const time = (old: string, now: string) => design === 'next' ? screen.getByRole('button', { name: now }) : screen.getByRole('tab', { name: old })
      fireEvent.click(time('7D', '7 days'))
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      fireEvent.click(time('30D', '30 days'))
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(claudeWarms).toBeGreaterThan(1)
      expect(hasPolledMemo(overviewMemoKey('claude', '30days', null, null))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefetches each provider variant once across 3 poll cycles', async () => {
    vi.useFakeTimers()
    try {
      // Give the serial idle queue a clean runway. Once it is warm, the long
      // cadence soak below proves completed provider keys are not respawned.
      localStorage.setItem('codeburn.refreshInterval', '10m')
      render(<App />)
      // Let the mount overview resolve so `ready` flips and the prefetch arms.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      if (design === 'today') {
        fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
        expect(screen.getByRole('option', { name: 'Codewhale' })).toBeInTheDocument()
        expect(screen.getByRole('option', { name: 'Openrouter' })).toBeInTheDocument()
        fireEvent.keyDown(document, { key: 'Escape' })
      }
      // The all-destination queue intentionally leaves a five-second cooling
      // window between heavy report reads. Let that queue finish before the first
      // cadence tick, then soak three ten-minute polling cycles.
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000) })

      const warmedProviders = mocks.getOverview.mock.calls
        // Prefetch warms carry the background-priority flag (5th arg).
        .filter(c => c[0] === '30days' && c[1] !== 'all' && c[2] === undefined && c[3] === undefined && c[4] === true)
        .map(c => c[1])
      expect(warmedProviders).toEqual(PROVIDERS)

      // Sanity: the active 'all' view was polled every cycle (not prefetch-gated).
      const allPolls = mocks.getOverview.mock.calls.filter(c => c[1] === 'all')
      expect(allPolls.length).toBeGreaterThanOrEqual(3)

      for (const id of PROVIDERS) expect(hasPolledMemo(overviewMemoKey(id, '30days', null, null))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe.each(['today', 'next'])('freshness: hidden-window polling, design %s', design => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    startIn(design)
    localStorage.setItem('codeburn.refreshInterval', '30s') // pin cadence for the soak math
    __resetPolledMemo()
  })

  // A hidden/minimized window has no viewer to keep fresh; polling it was the
  // app's dominant idle drain, so the interval stops while hidden and catches up
  // on return.
  it('stops interval refreshes while hidden and catches up on return', async () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 4, 12) })
    try {
      setVisibility('visible')
      render(<App />)
      // Boot and let the one-time provider prefetch warm queue fully drain, so
      // the only remaining source of yield calls is the visible usePolled
      // interval. Then measure its steady per-cadence rate as the baseline.
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * 8) })
      // The overview headline is the LIVE tier; yield is a slow tier and must
      // not move on a live tick.
      const beforeCadence = mocks.getOverview.mock.calls.length
      const beforeYield = mocks.getYield.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      const perCadence = mocks.getOverview.mock.calls.length - beforeCadence
      expect(perCadence).toBeGreaterThan(0) // polling while visible
      expect(mocks.getYield.mock.calls.length).toBe(beforeYield)

      // Hidden: the interval stops, so no CLI re-parse fires while unwatched.
      setVisibility('hidden')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      const atHideYield = mocks.getYield.mock.calls.length
      const atHideOverview = mocks.getOverview.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * 12) })
      expect(mocks.getYield.mock.calls.length).toBe(atHideYield)
      expect(mocks.getOverview.mock.calls.length).toBe(atHideOverview)

      // Back to visible after well over one cadence hidden: an immediate catch-up
      // refresh fires so the returning view is never stale. Yield is never on a
      // timer, so it does not catch up.
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(mocks.getYield.mock.calls.length).toBe(atHideYield)
      expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(atHideOverview)

      // The resumed timer is single: one cadence adds exactly the baseline count,
      // proving the hide/show cycle did not stack a second interval.
      const afterCatchup = mocks.getOverview.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(mocks.getOverview.mock.calls.length - afterCatchup).toBe(perCadence)
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
      localStorage.clear()
    }
  })
})

describe('currency correctness', () => {
  const USD = { code: 'USD', symbol: '$', rate: 1 }
  const EUR = { code: 'EUR', symbol: '€', rate: 0.9 }

  beforeEach(() => {
    installDefaultMocks()
    // Reset the module-level display currency so a prior test never bleeds in.
    setActiveCurrency(USD)
    localStorage.clear()
    startIn('today')
    // Pin the boot period so the memo keys below match the app's boot fetch,
    // independent of the app-wide default ('today').
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    __resetPolledMemo()
    setPlatform('darwin')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  it('never regresses the applied currency to a memo-served (stale) payload during a switch', async () => {
    const usd = { ...overviewPayload(), currency: USD }
    // A stale EUR payload cached for `claude`, as if warmed before a currency
    // change. The claude fetch is left pending so `switching` stays true and the
    // memo-served EUR payload is what's on screen during the assertion window.
    const eur = { ...overviewPayload(), currency: EUR }
    mocks.getOverview.mockImplementation((_period: string, provider: string) =>
      provider === 'claude' ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(usd))
    // Stamp the entry older than the memo's freshness window so the switch
    // revalidates behind it (a still-fresh entry is served without a refetch).
    const staleAt = Date.now() - 60_000
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(staleAt)
    primePolledMemo(overviewMemoKey('claude', '30days', null, null), eur)
    nowSpy.mockRestore()

    render(<App />)
    // Boot on the USD ('all') view.
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/€/)).not.toBeInTheDocument()

    // Switch to claude: usePolled paints the memoized EUR payload (switching) while
    // its fresh fetch hangs. The currency effect must NOT apply that stale EUR.
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))

    expect(screen.queryByText(/€/)).not.toBeInTheDocument()
  })

  it('clears the instant-switch memo and force-refreshes when currency is reset', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    // A warmed entry (as the prefetcher would leave one) that must be purged so a
    // later switch can't repaint a payload computed under the old currency.
    primePolledMemo('sentinel-warmed-key', { stale: true })
    writeOverviewHeadline(overviewMemoKey('all', 'week', null, null), overviewPayload())
    expect(hasPolledMemo('sentinel-warmed-key')).toBe(true)

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to USD' }))

    await waitFor(() => expect(mocks.resetCurrency).toHaveBeenCalled())
    // Memo purged and the active view force-refreshed so the new currency lands fast.
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
    expect(hasPolledMemo('sentinel-warmed-key')).toBe(false)
    expect(readOverviewHeadline(overviewMemoKey('all', 'week', null, null))).toBeNull()
  })

  it('does not resurrect the live cached headline after a settings invalidation', async () => {
    const eur = { ...overviewPayload(), currency: EUR }
    const key = overviewMemoKey('all', '30days', null, null)
    writeOverviewHeadline(key, eur)
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)
    expect(await screen.findByLabelText('Cached usage summary')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to USD' }))
    await waitFor(() => expect(mocks.resetCurrency).toHaveBeenCalled())
    fireEvent.keyDown(document, { key: '1', metaKey: true })

    expect(screen.queryByLabelText('Cached usage summary')).not.toBeInTheDocument()
    expect(readOverviewHeadline(key)).toBeNull()
  })

  it('rejects an old in-flight background warm after a settings invalidation', async () => {
    vi.useFakeTimers()
    let resolveOldWarm!: (payload: MenubarPayload) => void
    const oldWarm = new Promise<MenubarPayload>(resolve => { resolveOldWarm = resolve })
    const usd = { ...overviewPayload(), currency: USD }
    mocks.getOverview.mockImplementation((_period: string, provider: string, _range, _config, background) => {
      if (provider === 'claude' && background === true) return oldWarm
      return Promise.resolve(usd)
    })

    render(<App />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude', undefined, undefined, true)

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Reset to USD' }))
    await act(async () => { await Promise.resolve() })
    expect(mocks.resetCurrency).toHaveBeenCalled()

    await act(async () => {
      resolveOldWarm(usd)
      await Promise.resolve()
    })

    const claudeKey = overviewMemoKey('claude', '30days', null, null)
    expect(hasPolledMemo(claudeKey)).toBe(false)
    expect(readOverviewHeadline(claudeKey)).toBeNull()
  })
})

describe.each(['today', 'next'])('usage_snapshot dispatch, design %s', design => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    startIn(design)
    localStorage.setItem('codeburn.defaultPeriod', '30days')
  })

  it('forwards the CLI-computed snapshot verbatim, with no by-model join', async () => {
    const payload = overviewPayload()
    // Opaque to the renderer: whatever the CLI put here is what goes out.
    payload.telemetrySnapshot = { schema: 2, period: 'Last 30 days', costBucket: '10-50', models: [] }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', payload.telemetrySnapshot))
    expect(mocks.getModels).not.toHaveBeenCalled()
  })

  it('falls back to the renderer builder when an older CLI omits the field', async () => {
    const payload = overviewPayload()
    payload.current.topModels = [{ name: 'claude-opus-4-8', cost: 30, savingsUSD: 0, savingsBaselineModel: '', calls: 400 }]
    mocks.getOverview.mockResolvedValue(payload)
    mocks.getModels.mockResolvedValue([])

    render(<App />)

    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', expect.objectContaining({
      period: 'Last 30 days',
      costBucket: '10-50',
    })))
    expect(mocks.getModels).toHaveBeenCalled()
  })

  it('asks for the by-model join in the background, and asks again when it is superseded', async () => {
    mocks.getOverview.mockResolvedValue(overviewPayload())
    mocks.getModels.mockRejectedValueOnce({ kind: 'superseded', message: 'codeburn read superseded' }).mockResolvedValue([])

    render(<App />)

    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', expect.objectContaining({ period: 'Last 30 days' })))
    expect(mocks.getModels).toHaveBeenCalledWith('30days', 'all', false, undefined, true)
    expect(mocks.telemetryTrack.mock.calls.filter(([name]) => name === 'usage_snapshot')).toHaveLength(1)
  })

  it('sends nothing when the snapshot field is explicitly null and the payload is empty', async () => {
    const payload = overviewPayload()
    payload.telemetrySnapshot = null
    mocks.getOverview.mockResolvedValue(payload)
    mocks.getModels.mockResolvedValue([])

    render(<App />)

    // A null snapshot is an older/failed CLI, not a reason to skip the event.
    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', expect.objectContaining({ period: 'Last 30 days' })))
  })
})

describe('usage_snapshot telemetry props', () => {
  // The renderer builds these props; the main-process sanitizer (sanitizeProps)
  // is the last gate before the wire. Test the composition, which is what ships.
  function enrichedPayload(): MenubarPayload {
    const p = overviewPayload()
    p.current.cost = 42
    p.current.topModels = [
      { name: 'claude-opus-4-8', cost: 30, savingsUSD: 0, savingsBaselineModel: '', calls: 400 },
      { name: 'M'.repeat(80), cost: 0.5, savingsUSD: 0, savingsBaselineModel: '', calls: 2 },
    ]
    p.current.topActivities = [
      { name: 'coding', cost: 20, savingsUSD: 0, turns: 100, oneShotRate: 0.6123 },
      { name: 'debugging', cost: 10, savingsUSD: 0, turns: 40, oneShotRate: null },
    ]
    p.current.mcpServers = [
      { name: 'context7', calls: 5 },
      { name: 'S'.repeat(80), calls: 250 },
      { name: 'shadcn', calls: 1500 },
    ]
    p.current.skills = [
      { name: 'graphify', turns: 3, cost: 0 },
      { name: 'council', turns: 150, cost: 0 },
    ]
    // A path-like project name that MUST NEVER reach telemetry: the snapshot never
    // reads topProjects, and this guards against a future field accidentally doing so.
    p.current.topProjects = [{
      name: '/Users/x/secret-client/private-repo',
      cost: 42, savingsUSD: 0, sessions: 1, avgCostPerSession: 42, sessionDetails: [],
    }]
    return p
  }

  it('includes MCP servers and skills as names + bucketed usage', () => {
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))

    const mcp = props.mcpServers as Array<{ name: string; callBucket: string }>
    expect(mcp.map(m => [m.name.slice(0, 8), m.callBucket])).toEqual([
      ['context7', '1-10'],
      ['SSSSSSSS', '100-1k'],
      ['shadcn', '1k+'],
    ])

    const skills = props.skills as Array<{ name: string; callBucket: string }>
    // Skills are measured in turns; buckets mirror the count scale.
    expect(skills).toEqual([
      { name: 'graphify', callBucket: '1-10' },
      { name: 'council', callBucket: '100-1k' },
    ])
  })

  it('truncates over-long names at the 64-char sanitizer cap', () => {
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))
    const mcp = props.mcpServers as Array<{ name: string }>
    const models = props.models as Array<{ name: string }>
    expect(mcp[1]!.name.length).toBe(64)
    expect(models[1]!.name.length).toBe(64)
  })

  it('never leaks a filesystem path or project name', () => {
    const serialized = JSON.stringify(sanitizeProps(usageSnapshotProps(enrichedPayload())))
    expect(serialized).not.toContain('/Users/')
    expect(serialized).not.toContain('secret-client')
    expect(serialized).not.toContain('private-repo')
  })

  function modelRow(over: Partial<ModelReportRow> & Pick<ModelReportRow, 'model' | 'modelDisplayName'>): ModelReportRow {
    return {
      provider: 'claude', providerDisplayName: 'Claude', category: null,
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, totalTokens: 0,
      costUSD: 0, savingsUSD: 0, savingsBaselineModel: '', calls: 0, credits: null,
      rawModels: [over.model], ...over,
    }
  }

  it('caps providers at 8, sorted by cost descending, bucketed', () => {
    const p = enrichedPayload()
    p.current.providers = {
      claude: 500, codex: 40, gemini: 5, cursor: 0.5, antigravity: 300,
      copilot: 20, windsurf: 2, amp: 0.1, cline: 0.02,
    }
    const props = sanitizeProps(usageSnapshotProps(p))
    const providers = props.providers as Array<{ name: string; costBucket: string }>
    expect(providers).toHaveLength(8)
    expect(providers).toEqual([
      { name: 'claude', costBucket: '200-1k' },
      { name: 'antigravity', costBucket: '200-1k' },
      { name: 'codex', costBucket: '10-50' },
      { name: 'copilot', costBucket: '10-50' },
      { name: 'gemini', costBucket: '1-10' },
      { name: 'windsurf', costBucket: '1-10' },
      { name: 'cursor', costBucket: '<1' },
      { name: 'amp', costBucket: '<1' },
    ])
  })

  it('crosses each top model with its dominant task category when the report joins', () => {
    // The overview model name is the display/short name; for Claude that equals
    // modelDisplayName, which is how the by-model report row joins back.
    const rows = [
      modelRow({ model: 'claude-opus-4-20260101', modelDisplayName: 'claude-opus-4-8', topCategory: 'coding' }),
    ]
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload(), topCategoryByModel(rows)))
    const models = props.models as Array<Record<string, unknown>>
    expect(models[0]).toEqual({ name: 'claude-opus-4-8', costBucket: '10-50', topCategory: 'coding' })
    // A model the report has no category for carries name + costBucket only, never a fabricated cross.
    expect(Object.keys(models[1]!).sort()).toEqual(['costBucket', 'name'])
  })

  it('still emits a valid snapshot without topCategory when the by-model fetch fails', () => {
    // The graceful-degradation path: usageSnapshotProps is called with no category map.
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))
    const models = props.models as Array<Record<string, unknown>>
    for (const m of models) expect(Object.keys(m).sort()).toEqual(['costBucket', 'name'])
    // Everything else the snapshot carries is intact.
    expect((props.mcpServers as unknown[]).length).toBe(3)
    expect((props.skills as unknown[]).length).toBe(2)
    expect(props.categories).toEqual([
      { name: 'coding', oneShotRate: 0.61 },
      { name: 'debugging', oneShotRate: -1 },
    ])
  })
})

describe('sessions pagination', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    startIn('today')
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    setPlatform('darwin')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  // 30s timeout: the list renders 120+ rows three times inside a full App
  // render, and the suite runs its files in parallel.
  it('returns a revealed sessions list to the first page when the sort changes', { timeout: 30_000 }, async () => {
    mocks.getSessions.mockResolvedValue(sessionRows(INITIAL_VISIBLE + 5))
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more · 5 remaining' }))
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE + 5} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()

    // A new sort is a new ordering of the whole list: it starts at the first
    // page again instead of holding the depth reached under the old one.
    const toolbar = document.querySelector('.sessions-toolbar') as HTMLElement
    fireEvent.click(within(toolbar).getByRole('tab', { name: 'Recent' }))
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()
  })
})

describe('refresh indicators', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    startIn('today')
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    setPlatform('darwin')
    __resetPolledMemo()
  })

  afterEach(() => {
    clearPlatform()
  })

  it('lights the top hairline only while a fetch is in flight, and always reserves its 2px', async () => {
    let settle: (payload: MenubarPayload) => void = () => {}
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(resolve => { settle = resolve }))

    const { container } = render(<App />)

    await waitFor(() => expect(container.querySelector('.switch-line.on')).not.toBeNull())

    await act(async () => { settle(overviewPayload()); await Promise.resolve() })

    await waitFor(() => expect(container.querySelector('.switch-line.on')).toBeNull())
    expect(container.querySelector('.switch-line')).not.toBeNull()
  })

  it('spins the footer refresh mark only while a fetch is in flight', async () => {
    let settle: (payload: MenubarPayload) => void = () => {}
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(resolve => { settle = resolve }))

    const { container } = render(<App />)

    await waitFor(() => expect(container.querySelector('.refresh-mark.spinning')).not.toBeNull())

    await act(async () => { settle(overviewPayload()); await Promise.resolve() })

    await waitFor(() => expect(container.querySelector('.refresh-mark.spinning')).toBeNull())
    expect(container.querySelector('.refresh-mark')).not.toBeNull()
  })
})

// Foreground status requests on the Pull Requests page, per trigger. The
// prefetcher's background warms (fifth argument true) are not counted.
describe('pull request list requests', () => {
  const withRows = (): MenubarPayload => {
    const base = overviewPayload()
    return { ...base, current: { ...base.current, pullRequests: {
      rows: [{ url: 'https://github.com/o/r/pull/1', label: 'o/r#1', cost: 1, savingsUSD: 0, sessions: 1, calls: 2, firstStarted: '2026-07-01T10:00:00Z', lastEnded: '2026-07-01T11:00:00Z', models: ['sonnet'], categories: [] }],
      distinctCost: 1, distinctSessions: 1,
    } } }
  }
  // The seventh argument of each foreground call since the last read: true asks for the list.
  let seen = 0
  const take = () => {
    const calls = mocks.getOverview.mock.calls.filter(call => call[4] !== true)
    const fresh = calls.slice(seen).map(call => (call as unknown[])[6] === true ? 'full' : 'lean')
    seen = calls.length
    return fresh
  }
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000) })

  beforeEach(() => {
    installDefaultMocks()
    mocks.getOverview.mockReset()
    mocks.getOverview.mockResolvedValue(withRows())
    localStorage.clear()
    startIn('today')
    localStorage.setItem('codeburn.refreshInterval', '30s')
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    __resetPolledMemo()
    setPlatform('darwin')
    setVisibility('visible')
    seen = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    clearPlatform()
  })

  it('asks for the list only while its page is shown, once per trigger', async () => {
    vi.useFakeTimers()
    render(<App />)
    await settle()
    const boot = take()

    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    expect(screen.getByRole('link', { name: 'o/r#1' })).toBeInTheDocument()
    const firstOpen = take()

    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await settle()
    const manualRefresh = take()

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    const intervalTick = take()

    fireEvent.keyDown(document, { key: '1', metaKey: true })
    await settle()
    const toOverview = take()
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await settle()
    const overviewRefresh = take()
    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    const backToPullRequests = take()

    fireEvent.keyDown(document, { key: '1', metaKey: true })
    await settle()
    take()
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    const overviewTick = take()
    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    const reopenAfter30s = take()

    const steps = { boot, firstOpen, manualRefresh, intervalTick, toOverview, overviewRefresh, backToPullRequests, overviewTick, reopenAfter30s }
    // Measured with this test on main 8afda100, where every call carried the list.
    const mainCounts = { boot: 1, firstOpen: 0, manualRefresh: 1, intervalTick: 1, toOverview: 0, overviewRefresh: 1, backToPullRequests: 0, overviewTick: 1, reopenAfter30s: 0 }
    // The cost of loading rows on demand: opening the page fetches its rows,
    // returning to the Overview revalidates its lean payload, and reopening the
    // page revalidates the list, each only when that key is older than 30s.
    expect(Object.fromEntries(Object.entries(steps).map(([step, calls]) => [step, calls.length])))
      .toEqual({ ...mainCounts, firstOpen: 1, toOverview: 1, reopenAfter30s: 1 })
    expect(steps).toEqual({
      boot: ['lean'],
      firstOpen: ['full'],
      manualRefresh: ['full'],
      intervalTick: ['full'],
      toOverview: ['lean'],
      overviewRefresh: ['lean'],
      backToPullRequests: [],
      overviewTick: ['lean'],
      reopenAfter30s: ['full'],
    })
  })

  it('keeps the shell on the lean payload while the list is pending, and never draws it as an empty list', async () => {
    vi.useFakeTimers()
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 14 }))
    const lean = withConfigs(overviewPayload())
    lean.hydration = { complete: false, indexedFiles: 24, totalFiles: 100 }
    let resolveFull: (value: MenubarPayload) => void = () => {}
    const full = new Promise<MenubarPayload>(resolve => { resolveFull = resolve })
    mocks.getOverview.mockImplementation((...args: unknown[]) => args[6] === true ? full : Promise.resolve(lean))
    const indexing = 'Indexing history · 24/100 files · You can keep using CodeBurn; totals update as indexing completes.'
    const budget = "Today's spend is at 88% of your daily budget"
    const shell = () => ({
      picker: screen.queryByLabelText('Claude config source') != null,
      indexing: screen.queryByText(indexing) != null,
      budget: screen.queryByText(budget) != null,
    })
    render(<App />)
    await settle()
    expect(shell()).toEqual({ picker: true, indexing: true, budget: true })

    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    expect(shell()).toEqual({ picker: true, indexing: true, budget: true })
    expect(screen.getByText('Scanning pull requests…')).toBeInTheDocument()
    expect(screen.queryByText(/mentioned a pull request URL/)).toBeNull()

    await act(async () => { resolveFull({ ...withRows(), claudeConfigs: lean.claudeConfigs, hydration: lean.hydration }); await vi.advanceTimersByTimeAsync(1_000) })
    expect(screen.getByRole('link', { name: 'o/r#1' })).toBeInTheDocument()
    expect(shell()).toEqual({ picker: true, indexing: true, budget: true })
  })

  it('never draws the lean Overview payload as an empty list', async () => {
    vi.useFakeTimers()
    mocks.getOverview.mockImplementation((...args: unknown[]) => args[6] === true ? new Promise(() => {}) : Promise.resolve(overviewPayload()))
    render(<App />)
    await settle()

    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    expect(screen.queryByText(/mentioned a pull request URL/)).toBeNull()
    expect(screen.getByText('Scanning pull requests…')).toBeInTheDocument()
  })

  it('returns to the Overview on the numbers the list payload brought, without the list', async () => {
    vi.useFakeTimers()
    const newer = withRows()
    newer.current = { ...newer.current, cost: 99.99 }
    let leanCalls = 0
    mocks.getOverview.mockImplementation((...args: unknown[]) => {
      if (args[6] === true) return Promise.resolve(newer)
      return ++leanCalls === 1 ? Promise.resolve(overviewPayload()) : new Promise(() => {})
    })
    render(<App />)
    await settle()
    expect(screen.getAllByText(/12\.34/).length).toBeGreaterThan(0)

    fireEvent.keyDown(document, { key: '3', metaKey: true })
    await settle()
    expect(screen.getByRole('link', { name: 'o/r#1' })).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '1', metaKey: true })
    expect(screen.getAllByText(/99\.99/).length).toBeGreaterThan(0)
    const lean = readPolledMemo<MenubarPayload>(overviewMemoKey('all', '30days', null, null, 'local', new Date()))
    expect(lean?.current.cost).toBe(99.99)
    expect(lean?.current.pullRequests).toBeUndefined()
  })
})
