// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App, overviewMemoKey } from './App'
import { __resetPolledMemo } from './hooks/usePolled'
import { __resetGeneration } from './lib/generation'
import { payloadOf } from './lib/ipc'
import type { AuditRow, MenubarPayload, ModelReportRow, ModelStats, StatusJson } from './lib/types'

// The small line at the foot says where the figures on screen came from and how
// old they are, when the server says so.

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
  getOverview: vi.fn(), getTimeline: vi.fn(), getActReport: vi.fn(), getYield: vi.fn(), getModels: vi.fn(), getAudit: vi.fn(),
  getSessions: vi.fn(), getSpendFlow: vi.fn(), getBranchSpend: vi.fn(), getOptimizeReport: vi.fn(),
  getPeriodCompare: vi.fn(), getPeriodCompareSessions: vi.fn(),
  getCompareModels: vi.fn(), getCompare: vi.fn(), getCompareCohortModels: vi.fn(), getCompareCohort: vi.fn(),
  getPlans: vi.fn(), getQuota: vi.fn(),
  setSelection: vi.fn(), getProjectFilter: vi.fn(), telemetryTrack: vi.fn(),
}))

vi.mock('./lib/ipc', async orig => {
  const actual = await orig<typeof import('./lib/ipc')>()
  return { ...actual, codeburn: bridge }
})

const NOW = new Date(2026, 11, 23, 15, 0)
const at = (hour: number, minute = 0) => new Date(2026, 11, 23, hour, minute).toISOString()
type From = { source: 'database' | 'logs'; reason?: string; asOf: string; held?: true } | null

/** A reply as the preload hands it over: framed when the server names a source. */
const reply = <T,>(value: T, from: From): Promise<T> => Promise.resolve(payloadOf((from ? { answer: value, ...from } : value) as T))

const overview: MenubarPayload = {
  generated: NOW.toISOString(),
  current: {
    label: 'Last 30 Days', cost: 12, calls: 12, sessions: 2, oneShotRate: null,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitPercent: 0, codexCredits: 0,
    topActivities: [], topModels: [], localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] },
    providers: { claude: 12 }, topProjects: [], modelEfficiency: [], topSessions: [],
    retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] },
    routingWaste: { totalSavingsUSD: 0, baselineModel: '', baselineCostPerEdit: 0, byModel: [] },
    tools: [], skills: [], subagents: [], mcpServers: [],
  },
  optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] },
  history: { daily: [] },
}
const modelRow = (byTask: boolean): ModelReportRow => ({
  provider: 'anthropic', providerDisplayName: 'Anthropic', model: 'opus', modelDisplayName: 'Opus', rawModels: ['opus'],
  category: byTask ? 'coding' : null, inputTokens: 1, outputTokens: 1, cacheWriteTokens: 1, cacheReadTokens: 1, totalTokens: 4,
  calls: 7, costUSD: 3.5, savingsUSD: 0, savingsBaselineModel: '', credits: null,
})
const auditRow: AuditRow = {
  provider: 'anthropic', providerDisplayName: 'Anthropic', model: 'opus', modelDisplayName: 'Opus', calls: 7,
  raw: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheCreationInputTokens: 1, cacheReadInputTokens: 1, cachedInputTokens: 0, webSearchRequests: 0 },
  displayed: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 1, cacheReadTokens: 1 },
  rates: null, cost: { input: 1, output: 1, cacheWrite: 1, cacheRead: 0.5, webSearch: 0, recomputedTotalUSD: 3.5 }, attributedCostUSD: 3.5,
}
const stats = (model: string): ModelStats => ({
  model, calls: 5, cost: 1, outputTokens: 1, inputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, totalTurns: 5, editTurns: 4,
  oneShotTurns: 3, retries: 0, selfCorrections: 0, editCost: 0.1, firstSeen: at(1), lastSeen: at(2),
})
const compare = { period: { label: 'x', provider: 'all' }, modelA: stats('opus'), modelB: stats('sonnet'), metrics: [], categories: [], workingStyle: [] }
const span = { start: at(0), end: at(15), label: 'x' }
const flow = { period: span, models: [], projects: [], links: [] }
const branches = { period: span, projects: [], totals: { branchKnownCost: 0, branchUnknownCost: 0, noBranchDataCost: 0, noBranchDataSessions: 0, noBranchDataProviders: [], distinctSessions: 0 } }
const sums = { cost: 1, calls: 1, sessions: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, savingsUSD: 0, estimatedCostUSD: 0 }
const per = { a: 1, b: 1, diff: 0, pct: 0 }
const periods = {
  schema: 1, provider: 'all', rangeA: { from: '2026-12-09', to: '2026-12-15', days: 7 }, rangeB: { from: '2026-12-16', to: '2026-12-22', days: 7 }, overlapDays: 0, durationDeltaDays: 0,
  totals: { A: sums, B: sums, diff: sums, pct: sums }, projects: [], models: [], normalized: { perDay: per, per100Calls: per, denominators: { perDay: '', per100Calls: '' } },
  daily: { A: [], B: [] }, coverage: { unpricedModelsA: [], unpricedModelsB: [], pricingCoverageA: null, pricingCoverageB: null },
}
const plans: StatusJson = { currency: 'USD', today: { cost: 1, savings: 0, calls: 1 }, month: { cost: 1, savings: 0, calls: 1 } }

const logs: From = { source: 'logs', asOf: at(14, 59) }
const database: From = { source: 'database', asOf: at(14, 3) }

function answers(from: { screens: From; rest: From }): void {
  for (const name of ['getActReport', 'getYield', 'getOptimizeReport', 'getCompareCohort'] as const) {
    bridge[name].mockRejectedValue({ kind: 'nonzero', message: 'not here' })
  }
  bridge.getOverview.mockImplementation(() => reply({ ...overview }, from.rest))
  bridge.getTimeline.mockImplementation(() => reply({ ...overview }, from.rest))
  bridge.getModels.mockImplementation((_p, _v, byTask: boolean) => reply([modelRow(byTask)], from.screens))
  bridge.getAudit.mockImplementation(() => reply([{ ...auditRow }], from.screens))
  bridge.getCompareModels.mockImplementation(() => reply([stats('opus'), stats('sonnet')], from.screens))
  bridge.getCompare.mockImplementation(() => reply({ ...compare }, from.screens))
  bridge.getPlans.mockImplementation(() => reply({ ...plans }, from.screens))
  bridge.getSessions.mockImplementation(() => reply([], from.rest))
  bridge.getCompareCohortModels.mockImplementation(() => reply({ kind: 'cohort-facets', models: [], projects: [], categories: [] }, from.screens))
  bridge.getSpendFlow.mockImplementation(() => reply({ ...flow }, from.screens))
  bridge.getBranchSpend.mockImplementation(() => reply({ ...branches }, from.screens))
  bridge.getPeriodCompare.mockImplementation(() => reply({ ...periods }, from.screens))
}

const mark = () => document.querySelector('.refresh-mark')!
const line = () => mark().previousElementSibling as HTMLElement
const requests = () => Object.entries(bridge).filter(([name]) => name.startsWith('get')).reduce((sum, [, fn]) => sum + fn.mock.calls.length, 0)
const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const go = async (name: string) => { fireEvent.click(within(document.querySelector('nav, aside') as HTMLElement).getAllByText(name)[0]!); await settle() }
const tab = async (name: string) => { fireEvent.click(screen.getByRole('tab', { name })); await settle() }
const refresh = async () => { fireEvent.keyDown(document, { key: 'r', ctrlKey: true }); await settle() }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  stored.clear()
  __resetPolledMemo()
  __resetGeneration()
  stored.set('codeburn.defaultPeriod', '30days')
  for (const fn of Object.values(bridge)) fn.mockReset().mockReturnValue(new Promise(() => {}))
  bridge.getQuota.mockResolvedValue([])
  bridge.setSelection.mockResolvedValue(undefined)
  bridge.getProjectFilter.mockResolvedValue({ project: [], exclude: [] })
  bridge.telemetryTrack.mockResolvedValue(true)
})
afterEach(() => { vi.useRealTimers() })

describe('where the figures on screen came from', () => {
  it('says Database on Models, by task, Audit, Compare, Compare periods and Plans, and Logs where a figure of the screen came from them', async () => {
    answers({ screens: database, rest: logs })
    render(<App />)
    await settle()
    const said: Record<string, string> = { Overview: line().textContent! }
    await go('Models'); said.Models = line().textContent!
    await tab('By task'); said['By task'] = line().textContent!
    await tab('Audit'); said.Audit = line().textContent!
    await go('Compare'); said.Compare = line().textContent!
    await tab('Cohorts'); said.Cohorts = line().textContent!
    await go('Compare periods'); said.Periods = line().textContent!
    await go('Spend'); said.Spend = line().textContent!
    await go('Plans'); said.Plans = line().textContent!
    await go('Sessions'); said.Sessions = line().textContent!
    const db = 'Database · as of 2:03 PM'
    const log = 'Logs · as of 2:59 PM'
    expect(said).toEqual({ Overview: log, Models: db, 'By task': db, Audit: db, Compare: db, Cohorts: db, Periods: db, Spend: 'Logs · as of 2:03 PM', Plans: db, Sessions: log })
  })

  it.each([
    ['Models', null],
    ['Models', 'By task'],
    ['Models', 'Audit'],
    ['Compare', null],
    ['Plans', null],
  ] as const)('%s (lens %s) goes from Logs to Database while it is open, on the same line', async (section, lens) => {
    answers({ screens: { source: 'logs', reason: 'filling', asOf: at(14, 58) }, rest: logs })
    render(<App />)
    await settle()
    await go(section)
    if (lens) await tab(lens)
    const element = line()
    const icon = mark()
    expect(element.textContent).toBe('Logs · as of 2:58 PM')
    expect(element.title).toBe('Read from the logs: the database is still being filled.')
    const around = element.parentElement!.outerHTML.replace(element.outerHTML, '')

    answers({ screens: { source: 'database', asOf: at(15) }, rest: logs })
    await refresh()
    expect(line().textContent).toBe('Database · as of 3:00 PM')
    expect(line().hasAttribute('title')).toBe(false)
    // The same two nodes, nothing beside them.
    expect(line()).toBe(element)
    expect(mark()).toBe(icon)
    expect(element.parentElement!.outerHTML.replace(element.outerHTML, '')).toBe(around)
    expect(element.attributes).toHaveLength(0)
  })

  it('names the logs when one of two reports on screen came from them', async () => {
    answers({ screens: database, rest: logs })
    bridge.getCompare.mockImplementation(() => reply({ ...compare }, { source: 'logs', reason: 'session', asOf: at(14, 30) }))
    render(<App />)
    await settle()
    await go('Compare')
    expect(line().textContent).toBe('Logs · as of 2:03 PM')
    expect(line().title).toContain('a session could not be taken into the database')
  })

  it.each([['Database', database], ['Logs', { source: 'logs', reason: 'question', asOf: at(14, 30) }]] as const)('says %s on Spend when the branches came from there', async (said, from) => {
    answers({ screens: database, rest: database })
    bridge.getBranchSpend.mockImplementation(() => reply({ ...branches }, from))
    render(<App />)
    await settle()
    await go('Spend')
    expect(line().textContent).toBe(`${said} · as of 2:03 PM`)
  })

  it('shows today’s line for a server that names no source', async () => {
    answers({ screens: null, rest: null })
    render(<App />)
    await settle()
    for (const section of ['Overview', 'Models', 'Compare', 'Plans', 'Sessions']) {
      await go(section)
      expect(line().textContent, section).toMatch(/^refreshed (just now|\d+s ago)$/)
      expect(line().attributes).toHaveLength(0)
    }
    expect([...stored.values()].join('')).not.toMatch(/"source"/)
  })

  it('shows a saved figure with the label it was saved with, before the first reply', async () => {
    answers({ screens: database, rest: logs })
    const first = render(<App />)
    await settle()
    await go('Models')
    first.unmount()
    __resetPolledMemo()
    vi.setSystemTime(new Date(2026, 11, 24, 9, 0))
    for (const name of ['getOverview', 'getModels'] as const) bridge[name].mockReset().mockReturnValue(new Promise(() => {}))
    render(<App />)
    await settle()
    expect(line().textContent).toMatch(/^(Logs|Database) · as of Dec 23, /)
    await go('Models')
    expect(line().textContent).toBe('Database · as of Dec 23, 2:03 PM')
  })

  it('gives a figure saved without a label none', async () => {
    answers({ screens: null, rest: null })
    const first = render(<App />)
    await settle()
    first.unmount()
    __resetPolledMemo()
    bridge.getOverview.mockReset().mockReturnValue(new Promise(() => {}))
    expect(stored.has(`codeburn.reportSnapshot.v1.${overviewMemoKey('all', '30days', null, null)}`)).toBe(true)
    render(<App />)
    await settle()
    expect(line().textContent).toBe('as of 3:00 PM')
  })

  it('saves the same figures again when only their source changed', async () => {
    answers({ screens: { source: 'logs', reason: 'filling', asOf: at(14) }, rest: logs })
    render(<App />)
    await settle()
    await go('Models')
    const key = [...stored.keys()].find(name => name.includes('.models|'))!
    expect(stored.get(key)).toContain('"source":"logs","reason":"filling"')
    answers({ screens: database, rest: logs })
    await refresh()
    expect(stored.get(key)).toContain('"source":"database"')
    const saved = stored.get(key)
    answers({ screens: { source: 'database', asOf: at(15) }, rest: logs })
    await refresh()
    expect(line().textContent).toBe('Database · as of 3:00 PM')
    expect(stored.get(key)).toBe(saved)
  })

  it('says that macOS waits for an answer until it has one, and saves nothing of it for the next start', async () => {
    answers({ screens: { ...database!, held: true }, rest: logs })
    render(<App />)
    await settle()
    await go('Models')
    expect(line().textContent).toBe('Database · as of 2:03 PM · macOS is waiting for your answer')
    const key = [...stored.keys()].find(name => name.includes('.models|'))!
    expect(stored.get(key)).toContain('"source":"database"')
    expect(stored.get(key)).not.toContain('held')
    answers({ screens: database, rest: logs })
    await refresh()
    expect(line().textContent).toBe('Database · as of 2:03 PM')
  })

  it('asks for nothing more and draws nothing more than without a label', async () => {
    const measure = async (from: { screens: From; rest: From }) => {
      stored.clear()
      __resetPolledMemo()
      for (const fn of Object.values(bridge)) fn.mockClear()
      answers(from)
      let commits = 0
      const view = render(<Profiler id="app" onRender={() => { commits++ }}><App /></Profiler>)
      await settle()
      await go('Models'); await tab('By task'); await tab('Audit'); await go('Compare'); await go('Plans'); await go('Overview')
      const seen = { requests: requests(), commits }
      view.unmount()
      return seen
    }
    const without = await measure({ screens: null, rest: null })
    const labelled = await measure({ screens: database, rest: logs })
    expect(labelled.requests).toBe(without.requests)
    expect(labelled.commits).toBeLessThanOrEqual(without.commits + 2)
  })

  it('does not tick while the line shows the time of the data', async () => {
    const seconds = new Set<unknown>()
    const { setInterval: start, clearInterval: stop } = window
    vi.spyOn(window, 'setInterval').mockImplementation(((run: () => void, ms: number) => {
      const id = start(run, ms)
      if (ms === 1000) seconds.add(id)
      return id
    }) as never)
    vi.spyOn(window, 'clearInterval').mockImplementation(id => { seconds.delete(id); stop(id as number) })
    answers({ screens: null, rest: null })
    render(<App />)
    await settle()
    expect(seconds.size).toBe(1)
    answers({ screens: database, rest: logs })
    await refresh()
    expect(line().textContent).toBe('Logs · as of 2:59 PM')
    expect(seconds.size).toBe(0)
    vi.restoreAllMocks()
  })
})
