// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { MenubarPayload } from '../../lib/types'
import { OverviewPage, type OverviewProps } from './Overview'
import { sampleBlock, samplePayload, totals } from './sample'

const mocks = vi.hoisted(() => ({ getQuota: vi.fn(), getOptimizeSnapshot: vi.fn(), getActReport: vi.fn(), getPlans: vi.fn(), getYield: vi.fn(), stopYield: vi.fn(async () => true) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const NOW = new Date(2026, 11, 22, 12)
const ways = { sessions: vi.fn(), day: vi.fn(), tool: vi.fn(), project: vi.fn(), go: vi.fn() }
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const quota = [{ provider: 'claude', connection: 'connected', planLabel: 'Max', footerLines: [], primary: null, details: [{ label: 'Weekly', percent: 0.9, resetsAt: new Date(2026, 11, 25, 12).toISOString(), windowSeconds: 604_800 }] }]

async function show(overview: MenubarPayload | null, over: Partial<OverviewProps> = {}) {
  const props: OverviewProps = { period: 'week', provider: 'all', range: null, overview: polled(overview), headline: null, scope: 'local', configSource: null, project: false, ready: true, refreshToken: 0, ways, ...over }
  const view = render(<OverviewPage {...props} />)
  await act(async () => { await Promise.resolve() })
  return { ...view, again: (next: Partial<OverviewProps>) => view.rerender(<OverviewPage {...props} {...next} />) }
}
const lead = () => document.querySelector('.cb-lead')!.textContent
const card = (title: RegExp) => screen.getByText(title, { selector: 'h2, h3' }).closest<HTMLElement>('.cb-tile')!

beforeEach(() => {
  stored.clear()
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getQuota.mockResolvedValue(quota)
  mocks.getOptimizeSnapshot.mockResolvedValue({ scope: 'week', computedAt: NOW.toISOString(), appVersion: 'x', optimize: { findingCount: 4, savingsUSD: 12, topFindings: [{ title: 'Small one', impact: 'low', savingsUSD: 1 }, { title: 'Large one', impact: 'high', savingsUSD: 8, explanation: 'Because.' }, { title: 'Free one', impact: 'low', savingsUSD: 0 }, { title: 'Middle one', impact: 'low', savingsUSD: 3 }] } })
  mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 2.5 } })
  mocks.getPlans.mockResolvedValue({})
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks() })

describe('the first lines', () => {
  it('say what was used, against what, and where the change came from', async () => {
    await show(samplePayload(sampleBlock()))
    expect(lead()).toBe('You used $100.00 at API prices in the last 7 days, 25% more than the 7 days before ($80.00).')
    expect(document.body.textContent).toContain('Most of the rise came from api. Opus 5.5 did 60% of the work by cost.')
    expect(document.querySelector('.cb-figures')!.textContent).toContain('Edits without rework75%$4.00 spent on rework')
  })

  it('make no comparison when there is nothing to compare with', async () => {
    await show(samplePayload(sampleBlock({ before: null })))
    expect(lead()).toBe('You used $100.00 at API prices in the last 7 days.')
    expect(screen.queryByText(/is up/)).toBeNull()
  })

  it('stop yesterday at the same time of day', async () => {
    await show(samplePayload(sampleBlock({ total: totals({ from: '2026-12-22', cost: 10 }), before: totals({ from: '2026-12-21', to: '2026-12-21', until: '12:00', cost: 20 }) })), { period: 'today' })
    expect(lead()).toBe('You used $10.00 at API prices today, 50% less than yesterday by 12:00 ($20.00).')
  })

  it('tell an empty computer from an empty period and an empty filter', async () => {
    const none = totals({ cost: 0, calls: 0, tokens: 0, sessions: 0 })
    const view = await show(samplePayload(sampleBlock({ total: none, firstDay: null }), { cost: 0, calls: 0 }))
    expect(lead()).toContain('Nothing used yet')
    const overview = polled(samplePayload(sampleBlock({ total: none }), { cost: 0, calls: 0 }))
    view.again({ overview }); const period = lead()
    view.again({ overview, provider: 'codex' }); const filtered = lead()
    view.again({ overview, range: { from: '2026-01-01', to: '2026-01-05' } }); const before = lead()
    expect(new Set([period, filtered, before]).size).toBe(3)
    expect(before).toContain('June 1')
    expect(document.querySelector('.cb-figures')).toBeNull()
  })

  it('do not call an unpriced model free', async () => {
    await show(samplePayload(sampleBlock({ total: totals({ cost: 0 }), before: null }), { cost: 0 }))
    expect(lead()).toContain('1M tokens')
    expect(lead()).not.toContain('$0')
  })

  it('call a count that misses old sessions at least that many', async () => {
    await show(samplePayload(sampleBlock(), { sessionCountBasis: 'partial' }))
    expect(document.querySelector('.cb-figures')!.textContent).toContain('≥ 6at most $16.67 a session')
  })
})

describe('the chart', () => {
  it('names its highest day, opens a day, and keeps the chosen split for the next page', async () => {
    const view = await show(samplePayload(sampleBlock()))
    const chart = card(/Wednesday cost the most, \$50\.00/)
    fireEvent.click(within(chart).getByRole('button', { name: 'Wednesday, December 16, $50.00', hidden: false }))
    expect(ways.day).toHaveBeenCalledWith('2026-12-16')
    fireEvent.click(within(chart).getByRole('button', { name: 'Branch' }))
    expect(chart.textContent).toContain('api/main')
    fireEvent.click(within(chart).getByRole('button', { name: 'api/main' }))
    expect(ways.sessions).toHaveBeenCalledWith(expect.objectContaining({ branches: [{ project: '/w/api', branch: 'main' }, { project: '/w/api-2', branch: 'main' }] }))
    view.unmount()
    await show(samplePayload(sampleBlock()))
    expect(document.body.textContent).toContain('site/main')
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
  })

  it('offers tokens only where they are known', async () => {
    await show(samplePayload(sampleBlock()))
    const tokens = () => screen.getByRole('button', { name: 'Tokens' })
    fireEvent.click(tokens())
    expect(document.body.textContent).toContain('Tokens per day')
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(tokens()).toHaveProperty('disabled', true)
    expect(document.body.textContent).toContain('Cost per day')
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cost' }))
  })

  it('walks its columns with the arrows as one stop for Tab', async () => {
    await show(samplePayload(sampleBlock()))
    const marks = [...document.querySelectorAll<HTMLElement>('.cb-columns [data-mark]')]
    expect(marks.filter(mark => mark.tabIndex === 0)).toHaveLength(1)
    marks[0].focus()
    fireEvent.keyDown(marks[0], { key: 'End' })
    expect(document.activeElement).toBe(marks.at(-1))
    expect(document.querySelector('.cb-tip')!.textContent).toContain('$10.00')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.querySelector('.cb-tip')!.textContent).toBe('')
  })
})

describe('the cards', () => {
  it('put the largest savings first', async () => {
    await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(card(/Up to \$12\.00 could be saved/)).toBeTruthy())
    expect([...document.querySelectorAll('.cb-saving li')].map(li => li.textContent)).toEqual(['$8.00Large oneBecause.', '$3.00Middle one', '$1.00Small one'])
    expect(document.body.textContent).toContain('3 of 4 ways to spend less, as of 12:00')
  })

  it('open a tool and a project as a filter and everything else as its sessions', async () => {
    await show(samplePayload(sampleBlock()))
    fireEvent.click(screen.getByRole('button', { name: 'Project: api, $70.00' }))
    expect(ways.project).toHaveBeenCalledWith({ name: 'api', path: '/w/api' })
    fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet 5, $30.00' }))
    expect(ways.sessions).toHaveBeenLastCalledWith(expect.objectContaining({ models: ['Sonnet 5'] }))
    fireEvent.click(screen.getByRole('button', { name: /^Fix the login/ }))
    expect(ways.sessions).toHaveBeenLastCalledWith(expect.anything(), 'claude\u0000-w-api\u0000s1')
  })

  it('warn about a plan that runs out, and leave out the card without a plan', async () => {
    const view = await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(document.querySelector('.cb-plan .alert')!.textContent).toMatch(/^Runs out/))
    view.unmount()
    clearPolledMemo()
    mocks.getQuota.mockResolvedValue([{ ...quota[0], connection: 'disconnected' }])
    await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(document.querySelector('.cb-plan')).toBeNull())
  })

  it('look into git only after a click', async () => {
    mocks.getYield.mockResolvedValue({ summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] })
    await show(samplePayload(sampleBlock()))
    expect(mocks.getYield).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Look for commits' }))
    await waitFor(() => expect(card(/80% of the cost went into work that shipped/)).toBeTruthy())
    expect(document.querySelector('.cb-figures')!.textContent).toContain('Commits4$25.00 each')
  })
})

describe('numbers that are missing', () => {
  it('waits for the charts of kept numbers, and asks for an update when they never come', async () => {
    const old = samplePayload(undefined)
    const view = await show(old, { overview: polled(old, { loading: true }) })
    expect(document.querySelectorAll('.cb-ghost').length).toBeGreaterThan(0)
    expect(lead()).toBe('You used $100.00 at API prices in the last 7 days.')
    view.again({ overview: polled(old) })
    expect(card(/Update the command line tool/)).toBeTruthy()
    expect(document.querySelector('.cb-figures')!.textContent).toContain('75%')
  })

  it('starts no more work after a timeout until numbers arrive', async () => {
    const view = await show(null, { overview: polled(null, { error: { kind: 'timeout', message: 'x' } }) })
    expect(mocks.getOptimizeSnapshot).not.toHaveBeenCalled()
    view.again({ overview: polled(samplePayload(sampleBlock())) })
    await waitFor(() => expect(mocks.getOptimizeSnapshot).toHaveBeenCalled())
  })

  it('shows the sum of several computers without a comparison', async () => {
    const data = { ...samplePayload(sampleBlock()), combined: { perDevice: [{ id: 'a', name: 'Desk', local: true, cost: 100, sessions: 6 }, { id: 'b', name: 'Away', cost: 0, sessions: 0, error: 'timeout' }], combined: { cost: 180, calls: 300, sessions: 9, inputTokens: 1, outputTokens: 1, cacheCreateTokens: 1, cacheReadTokens: 1, totalTokens: 4, deviceCount: 2, reachableCount: 1 } } } as unknown as MenubarPayload
    await show(data, { scope: 'combined' })
    expect(lead()).toContain('$180.00')
    expect(lead()).not.toContain('more than')
    expect(card(/By computer/).textContent).toContain('Away')
    expect(screen.queryByRole('button', { name: 'Look for commits' })).toBeNull()
  })
})

describe('the languages', () => {
  it.each(LOCALES)('leave no key and no gap on the page in %s', async locale => {
    setCurrentLocale(locale)
    mocks.getYield.mockReturnValue(new Promise(() => {}))
    const day = sampleBlock({ total: totals({ from: '2026-12-22' }), before: totals({ from: '2026-12-21', to: '2026-12-21', until: '12:00' }) })
    for (const block of [sampleBlock(), sampleBlock({ recent: totals({ cost: 70 }) }), day, sampleBlock({ before: null, unplaced: { cost: 2 }, flow: { ...sampleBlock().flow, missing: 3 } })]) {
      const view = await show(samplePayload(block, { sessionCountBasis: 'partial' }), block === day ? { period: 'today' } : {})
      expect(document.body.textContent).not.toMatch(/next\.over|common\.|\{\w+\}|undefined|NaN|\[object/)
      for (const element of document.querySelectorAll('[aria-label], [title]')) expect(`${element.getAttribute('aria-label')}${element.getAttribute('title')}`).not.toMatch(/next\.over|\{\w+\}|undefined|NaN/)
      view.unmount()
    }
  })
})
