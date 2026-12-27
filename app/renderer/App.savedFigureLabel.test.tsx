// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App, overviewMemoKey } from './App'
import { __resetPolledMemo, primePolledMemo } from './hooks/usePolled'
import { __resetGeneration } from './lib/generation'
import { readOverviewHeadline, writeOverviewHeadline } from './lib/overviewSnapshot'
import type { MenubarPayload } from './lib/types'
import { pullRequestsMemoKey } from './sections/PullRequests'

// A figure restored from storage at start-up must carry the time it was fetched,
// never a "refreshed Ns ago" counted from when this run started.

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() { return stored.size },
  clear: () => stored.clear(),
})

const bridge = vi.hoisted(() => ({
  getOverview: vi.fn(),
  getActReport: vi.fn(),
  getYield: vi.fn(),
  getModels: vi.fn(),
  getSessions: vi.fn(),
  getSpendFlow: vi.fn(),
  getPlans: vi.fn(),
  getOptimizeReport: vi.fn(),
  setSelection: vi.fn(),
  getProjectFilter: vi.fn(),
  telemetryTrack: vi.fn(),
}))

vi.mock('./lib/ipc', async orig => {
  const actual = await orig<typeof import('./lib/ipc')>()
  return { ...actual, codeburn: bridge }
})

const NOW = new Date(2026, 11, 13, 15, 0)
const SAVED = new Date(2026, 11, 13, 10, 0)

function payload(cost: number, extra: Partial<MenubarPayload> = {}): MenubarPayload {
  return {
    generated: new Date().toISOString(),
    current: {
      label: 'Last 30 Days', cost, calls: 12, sessions: 2, oneShotRate: null,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitPercent: 0, codexCredits: 0,
      topActivities: [], topModels: [], localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] },
      providers: { claude: cost }, topProjects: [], modelEfficiency: [], topSessions: [],
      retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] },
      routingWaste: { totalSavingsUSD: 0, baselineModel: '', baselineCostPerEdit: 0, byModel: [] },
      tools: [], skills: [], subagents: [], mcpServers: [],
    },
    optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] },
    history: { daily: [] },
    ...extra,
  }
}

const thirtyDays = () => overviewMemoKey('all', '30days', null, null)

function footerLabel(): string | undefined {
  return document.querySelector('.refresh-mark')?.previousElementSibling?.textContent ?? undefined
}

function saveReport(key: string, value: MenubarPayload, at: Date): void {
  vi.setSystemTime(at)
  primePolledMemo(key, value)
  vi.setSystemTime(NOW)
  __resetPolledMemo()
}

async function settle(ms = 50): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  stored.clear()
  stored.set('codeburn.design', 'today')
  __resetPolledMemo()
  __resetGeneration()
  stored.set('codeburn.defaultPeriod', '30days')
  for (const fn of Object.values(bridge)) fn.mockReset()
  for (const name of ['getOverview', 'getActReport', 'getYield', 'getModels', 'getSessions', 'getSpendFlow', 'getPlans', 'getOptimizeReport'] as const) {
    bridge[name].mockReturnValue(new Promise(() => {}))
  }
  bridge.setSelection.mockResolvedValue(undefined)
  bridge.getProjectFilter.mockResolvedValue({ project: [], exclude: [] })
  bridge.telemetryTrack.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('footer label for a figure restored from storage', () => {
  it('makes no claim while nothing is saved and the first answer is pending', async () => {
    render(<App />)
    await settle()
    expect(footerLabel()).toBe('refreshing…')
  })

  it('dates a restored report by its own fetch time', async () => {
    saveReport(thirtyDays(), payload(800), SAVED)
    render(<App />)
    await settle()
    expect(screen.getAllByText('$800.00').length).toBeGreaterThan(0)
    expect(footerLabel()).toBe('as of 10:00 AM')
  })

  it('dates the saved headline by its capture time in the footer and the headline', async () => {
    writeOverviewHeadline(thirtyDays(), payload(800), SAVED.getTime())
    render(<App />)
    await settle()
    expect(screen.getByText('exact at 10:00 AM')).toBeInTheDocument()
    expect(footerLabel()).toBe('as of 10:00 AM')
  })

  it('carries the date when the saved figure is from an earlier day', async () => {
    saveReport(thirtyDays(), payload(800), new Date(2026, 11, 11, 9, 30))
    render(<App />)
    await settle()
    expect(footerLabel()).toBe('as of Dec 11, 9:30 AM')
  })

  it('never re-saves a restored report as a headline captured now', async () => {
    writeOverviewHeadline(thirtyDays(), payload(800), SAVED.getTime())
    saveReport(thirtyDays(), payload(800), SAVED)
    render(<App />)
    await settle()
    expect(readOverviewHeadline(thirtyDays())?.capturedAt).toBe(SAVED.getTime())
  })

  it('does not stamp a restored Pull requests payload as a fresh Overview', async () => {
    stored.set('codeburn.navState.v1', JSON.stringify({ section: 'pullRequests', period: '30days', provider: 'all', range: null, sessionId: null, sort: 'cost', visibleCount: 50, filters: {} }))
    saveReport(pullRequestsMemoKey(thirtyDays()), payload(800), SAVED)
    render(<App />)
    await settle()
    const onPullRequests = footerLabel()
    fireEvent.click(screen.getAllByText('Overview')[0])
    await settle()
    expect(footerLabel()).not.toMatch(/^refreshed/)
    expect(onPullRequests).toBe('as of 10:00 AM')
  })

  it('dates a restored report reached by a period switch, not by the last fetch', async () => {
    const week = overviewMemoKey('all', 'week', null, null)
    saveReport(week, payload(700), SAVED)
    writeOverviewHeadline(week, payload(700), SAVED.getTime())
    bridge.getOverview.mockImplementation((period: string) =>
      period === 'week' ? new Promise(() => {}) : Promise.resolve(payload(30)))
    render(<App />)
    await waitFor(() => expect(footerLabel()).toBe('refreshed just now'))
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await settle()
    expect(screen.getAllByText('$700.00').length).toBeGreaterThan(0)
    expect(readOverviewHeadline(week)?.capturedAt).toBe(SAVED.getTime())
    expect(footerLabel()).toBe('as of 10:00 AM')
  })

  it('makes no claim for a saved figure without a time', async () => {
    const legacy = { ...writeOverviewHeadline(thirtyDays(), payload(800), SAVED.getTime())!, capturedAt: undefined }
    stored.set('codeburn.overview-headlines.v2', JSON.stringify({ [thirtyDays()]: legacy }))
    stored.set(`codeburn.reportSnapshot.v1.${thirtyDays()}`, JSON.stringify({ generation: 0, value: payload(800) }))
    render(<App />)
    await settle()
    expect(screen.queryByText('$800.00')).toBeNull()
    expect(footerLabel()).toBe('refreshing…')
  })

  it('ignores a figure saved for another period or tool', async () => {
    saveReport(overviewMemoKey('all', 'week', null, null), payload(700), SAVED)
    writeOverviewHeadline(overviewMemoKey('claude', '30days', null, null), payload(600), SAVED.getTime())
    render(<App />)
    await settle()
    expect(screen.queryByText('$700.00')).toBeNull()
    expect(screen.queryByText('$600.00')).toBeNull()
    expect(footerLabel()).toBe('refreshing…')
  })

  it('keeps the saved time when the fresh answer fails', async () => {
    saveReport(thirtyDays(), payload(800), SAVED)
    bridge.getOverview.mockRejectedValue({ kind: 'nonzero', message: 'permission denied' })
    render(<App />)
    await waitFor(() => expect(screen.getByText(/Refresh failed/)).toBeInTheDocument())
    expect(screen.getAllByText('$800.00').length).toBeGreaterThan(0)
    expect(footerLabel()).toBe('as of 10:00 AM')
  })

  it('switches to "refreshed" once the fresh answer lands', async () => {
    saveReport(thirtyDays(), payload(800), SAVED)
    let resolve: (value: MenubarPayload) => void = () => {}
    bridge.getOverview.mockReturnValue(new Promise<MenubarPayload>(done => { resolve = done }))
    render(<App />)
    await settle()
    expect(footerLabel()).toBe('as of 10:00 AM')
    await act(async () => { resolve(payload(1015)) })
    await settle()
    expect(screen.getAllByText('$1,015.00').length).toBeGreaterThan(0)
    expect(footerLabel()).toBe('refreshed just now')
  })

  it('makes no claim for a saved report dated ahead of the clock', async () => {
    saveReport(thirtyDays(), payload(800), new Date(2026, 11, 13, 18, 0))
    render(<App />)
    await settle()
    expect(footerLabel()).toBe('refreshing…')
  })
})

describe('requests around a figure restored from storage', () => {
  function setVisibility(state: DocumentVisibilityState): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  }

  async function advance(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1000) {
      await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 1000)) })
    }
  }

  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  })

  it('keeps the revalidation of a saved period when the window is hidden and shown', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    saveReport(overviewMemoKey('all', 'week', null, null), payload(700), SAVED)
    bridge.getOverview.mockImplementation((period: string) => new Promise(resolve =>
      setTimeout(() => resolve(payload(period === 'week' ? 701 : 30)), period === 'week' ? 5000 : 300)))
    render(<App />)
    await advance(1000)
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await advance(1000)
    expect(footerLabel()).toBe('as of 10:00 AM')
    setVisibility('hidden')
    await advance(1000)
    setVisibility('visible')
    await advance(6000)
    expect(bridge.getOverview.mock.calls.filter(call => call[0] === 'week' && call[4] !== true)).toHaveLength(1)
    expect(screen.getAllByText('$701.00').length).toBeGreaterThan(0)
  })

  it('never shows an older Pull requests copy as the fresh Overview', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    let calls = 0
    let listPending = false
    bridge.getOverview.mockImplementation((...args: unknown[]) => {
      calls++
      if (args[6] === true) return listPending ? new Promise(() => {}) : Promise.resolve(payload(500 + calls))
      return Promise.resolve(payload(100 + calls))
    })
    const lean = () => bridge.getOverview.mock.calls.filter(call => call[6] !== true && call[4] !== true).length
    render(<App />)
    await advance(1000)
    fireEvent.click(screen.getAllByText('Pull requests')[0])
    await advance(1000)
    fireEvent.click(screen.getAllByText('Overview')[0])
    await advance(10 * 60_000)
    const beforePoll = lean()
    while (lean() === beforePoll) await advance(1000)
    await advance(40_000)

    listPending = true
    fireEvent.click(screen.getAllByText('Pull requests')[0])
    await advance(1000)
    const onReturn = lean()
    fireEvent.click(screen.getAllByText('Overview')[0])
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })

    expect(lean() - onReturn).toBe(1)
    expect(screen.queryByText('$502.00')).toBeNull()
    expect(footerLabel()).toBe('refreshed just now')
    expect(readOverviewHeadline(thirtyDays())?.cost).not.toBe(502)
    await advance(58_000)
    expect(lean() - onReturn).toBe(1)
    await advance(3000)
    expect(lean() - onReturn).toBe(2)
  })
})
