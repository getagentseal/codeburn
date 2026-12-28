// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { EMPTY_FILTERS } from '../../lib/investigation'
import { localDateKey } from '../../lib/period'
import type { MenubarPayload } from '../../lib/types'
import { Findings } from '../optimize/Findings'
import { findingOf, reportSample } from '../optimize/sample'
import { Place } from '../place'
import { readChoice } from '../compare/days'
import { keepPair, readPair } from '../compare/pair'
import { OverviewPage, type OverviewProps } from './Overview'
import { sampleBlock, samplePayload, totals } from './sample'

const mocks = vi.hoisted(() => ({ getQuota: vi.fn(), getOptimizeSnapshot: vi.fn(), getActReport: vi.fn(), getPlans: vi.fn(), getYield: vi.fn(), getSavedYield: vi.fn(async (): Promise<unknown> => null), stopYield: vi.fn(async () => true) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const NOW = new Date(2026, 11, 22, 12)
const ways = { sessions: vi.fn(), day: vi.fn(), tool: vi.fn(), project: vi.fn(), go: vi.fn() }
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const quota = [{ provider: 'claude', connection: 'connected', planLabel: 'Max', footerLines: [], primary: null, details: [{ label: 'Weekly', percent: 0.9, resetsAt: new Date(2026, 11, 25, 12).toISOString(), windowSeconds: 604_800 }] }]

async function show(overview: MenubarPayload | null, over: Partial<OverviewProps> = {}) {
  const props: OverviewProps = { period: 'week', provider: 'all', range: null, overview: polled(overview), headline: null, scope: 'local', configSource: null, project: false, ready: true, refreshToken: 0, ways, arranging: false, onArranging: vi.fn(), ...over }
  const view = render(<OverviewPage {...props} />)
  await act(async () => { await Promise.resolve() })
  return { ...view, again: (next: Partial<OverviewProps>) => view.rerender(<OverviewPage {...props} {...next} />) }
}
const lead = () => document.querySelector('.cb-lead')!.textContent
const card = (title: RegExp) => screen.getByText(title, { selector: 'h2, h3' }).closest<HTMLElement>('.cb-tile')!

beforeEach(() => {
  stored.clear()
  // Every card, also those that wait below the others at first.
  stored.set('codeburn.overviewCards', '{"order":[],"hidden":[]}')
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getQuota.mockResolvedValue(quota)
  mocks.getOptimizeSnapshot.mockResolvedValue({ scope: 'week', computedAt: NOW.toISOString(), appVersion: 'x', optimize: { findingCount: 4, savingsUSD: 12, topFindings: [{ title: 'Small one', impact: 'low', savingsUSD: 1 }, { title: 'Large one', impact: 'high', savingsUSD: 8, explanation: `Because. ${'Long '.repeat(40)}end. Short.` }, { title: 'Free one', impact: 'low', savingsUSD: 0 }, { title: 'Middle one', impact: 'low', savingsUSD: 3 }] } })
  mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 2.5 } })
  mocks.getPlans.mockResolvedValue({ currency: 'USD', month: { cost: 0, savings: 0, calls: 0 } })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks() })

const combo = (over: object = {}, away: object = { error: 'timeout' }) => ({ perDevice: [{ id: 'a', name: 'Desk', local: true, cost: 100, sessions: 6 }, { id: 'b', name: 'Away', cost: 0, sessions: 0, ...away }], combined: { cost: 180, calls: 300, sessions: 9, inputTokens: 1, outputTokens: 1, cacheCreateTokens: 1, cacheReadTokens: 1, totalTokens: 4000, deviceCount: 2, reachableCount: 1, ...over } })
const joint = (over?: object, away?: object, block = sampleBlock(), current = {}) => ({ ...samplePayload(block, current), combined: combo(over, away) }) as unknown as MenubarPayload
const none = totals({ cost: 0, calls: 0, tokens: 0, sessions: 0 })
const figures = () => document.querySelector('.cb-figures')!.textContent
/** Name, value and note of the figures, from the first on. */
const first = (n = 1) => [...document.querySelectorAll('.cb-figures > div')].slice(0, n).map(figure => [...figure.children].map(part => part.textContent))
const tip = () => document.querySelector('.cb-tip')!.textContent

describe('numbers of the day before', () => {
  it('count the day that was not read yet neither as nothing used nor towards the end of the month', async () => {
    const seen = () => [card(/^On course for/).textContent, document.querySelectorAll('.cb-strip [data-mark], .cb-strip i').length]
    await show(samplePayload(sampleBlock()))
    const before = seen()
    cleanup(); clearPolledMemo()
    vi.setSystemTime(new Date(2026, 11, 23, 8))
    await show(samplePayload(sampleBlock()))
    expect(seen()).toEqual(before)
    cleanup(); clearPolledMemo()
    vi.setSystemTime(new Date(2027, 0, 2, 8))
    await show(samplePayload(sampleBlock()))
    expect(seen()).toEqual([expect.stringContaining('On course for $124 in December'), before[1]])
  })
})

describe('work without a price', () => {
  const daily = (over: object) => Array.from({ length: 5 }, (_, i) => ({ date: `2026-12-${18 + i}`, cost: 0, savingsUSD: 0, calls: 3, ...over })) as MenubarPayload['history']['daily']
  const shown = async (over: object) => {
    const data = samplePayload(sampleBlock())
    await show({ ...data, history: { ...data.history, daily: daily(over) } })
    return [...document.querySelectorAll('.cb-tile h2, .cb-tile h3')].map(title => title.textContent).find(title => title?.includes('December'))
  }
  it('is not called nothing, and free work is not called unknown', async () => {
    expect(await shown({})).toBe('Nothing used in December has a known price')
    cleanup(); clearPolledMemo()
    expect(await shown({ savingsUSD: 2 })).toBe('$0 in December')
    cleanup(); clearPolledMemo()
    expect(await shown({ calls: 0 })).toBe('Nothing used in December yet')
  })
})

describe('amounts that hold estimates', () => {
  const SHARE = { providerDetails: [{ id: 'claude', label: 'Claude', cost: 100, estimatedCostUSD: 30 }] }
  /** Sonnet 5 is estimated, 10 on Wednesday and 20 on Sunday, and so is most of site. */
  const guessed = (over: object = {}) => {
    const block = sampleBlock()
    block.splits.model.rows[1]!.estimated = 30
    block.splits.project.rows[1]!.estimated = 20
    return { ...block, estimated: [[1, 10], [5, 20]] as Array<[number, number]>, hours: { ...block.hours, cells: [[1, 9, 30], [1, 10, 20, 10], [3, 10, 20], [5, 15, 20, 20], [7, 11, 10]] as Array<[number, number, number, number?]> }, ...over }
  }
  it('are marked wherever they stand, by what is known of the part and else by the whole', async () => {
    await show(samplePayload(guessed(), SHARE))
    const chart = card(/^Wednesday cost the most/), columns = [...chart.querySelectorAll('.cb-columns [data-mark]')].map(mark => mark.getAttribute('aria-label')!.split(', ').at(-1))
    expect(chart.textContent).toContain('Wednesday cost the most, ~$50.00')
    expect(columns.filter(text => text !== '$0.00')).toEqual(['~$50.00', '$20.00', '~$20.00', '$10.00'])
    expect(chart.textContent).toContain('Average, ~$12.50 a day')
    const hours = card(/of the cost falls between/)
    expect([...hours.querySelectorAll('.cb-hours b')].map(sum => sum.textContent).filter(Boolean)).toEqual(['~$50.00', '$20.00', '~$20.00', '$10.00'])
    expect(hours.querySelector('.cb-shades')!.textContent).toContain('$30.00 an hour')
    expect(hours.querySelector('[aria-label$=", 10:00, ~$20.00"]')).not.toBeNull()
    expect(card(/^On course for ~\$/).textContent).toContain('~$88.00 so far')
    expect(card(/^api is up \$30.00 while site is down ~\$12.00$/)).toBeTruthy()
    expect([...document.querySelectorAll('.cb-stop')].map(stop => stop.textContent)).toEqual(expect.arrayContaining(['Opus 5.5$60.00', 'Sonnet 5~$30.00', 'Haiku 4.5$10.00', 'api$70.00', 'site~$25.00', 'Other~$5.00']))
  })
  it('are all marked where an older command line tool only knows it of the whole', async () => {
    await show(samplePayload({ ...guessed(), estimated: undefined }, SHARE))
    expect(card(/^Wednesday cost the most, ~\$50.00$/).querySelectorAll('[aria-label$="~$20.00"]')).toHaveLength(2)
  })
  it('are not marked where nothing is estimated', async () => {
    await show(samplePayload(sampleBlock()))
    const page = document.querySelector('.cb-content')!.cloneNode(true) as Element
    // What could be saved is always a guess.
    page.querySelector('.cb-saving')!.closest('.cb-tile')!.remove()
    expect(page.textContent).not.toContain('~$')
  })
  it('say it of the month by what its tools cost, and of each computer by its own', async () => {
    mocks.getPlans.mockResolvedValue({ month: { cost: 88, savings: 0, calls: 9, tools: { claude: { cost: 60, calls: 8 }, cursor: { cost: 28, calls: 1, estimated: 28 } } } })
    await show(samplePayload(sampleBlock()))
    expect(await screen.findByText(/^On course for ~\$/)).toBeTruthy()
    cleanup(); clearPolledMemo()
    await show(joint({}, { error: undefined, cost: 80, sessions: 3, estimatedCostUSD: 8 }), { scope: 'combined' })
    expect(card(/computer/i).textContent).toContain('~$80.00')
    expect(first()[0][1]).toBe('~$180.00')
  })
})

describe('the ways to Compare', () => {
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  it('lead to the two periods the card is about', async () => {
    await show(samplePayload(sampleBlock()))
    press('Compare periods')
    expect(ways.go).toHaveBeenCalledWith('periods')
    expect(readChoice()).toMatchObject({ last7: false, before: { from: '2026-12-07', to: '2026-12-14' }, now: { from: '2026-12-15', to: '2026-12-22' } })
    cleanup(); clearPolledMemo()
    const block = sampleBlock()
    await show(samplePayload({ ...block, recent: totals({ from: '2026-12-19', to: '2026-12-22' }), before: { ...block.before!, from: '2026-12-15', to: '2026-12-18' } }))
    press('Compare periods')
    expect(readChoice()).toMatchObject({ before: { from: '2026-12-15', to: '2026-12-18' }, now: { from: '2026-12-19', to: '2026-12-22' } })
  })
  it('lead to the two models the card names, else to those looked at last', async () => {
    const block = sampleBlock()
    keepPair({ a: 'x', b: 'y' })
    await show(samplePayload(block))
    press('Compare two')
    expect(ways.go).toHaveBeenCalledWith('compare')
    expect(readPair()).toEqual({ a: 'Opus 5.5', b: 'Sonnet 5' })
    cleanup(); clearPolledMemo()
    keepPair({ a: 'x', b: 'y' })
    await show(samplePayload({ ...block, models: [] }))
    press('Compare two')
    expect(readPair()).toEqual({ a: 'x', b: 'y' })
  })
})

describe('the input from the cache', () => {
  it('is not recorded, not zero, where the tool says nothing about a cache', async () => {
    const block = sampleBlock(), bare = { inputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const value = () => document.querySelector('.cb-figures dd')!.getAttribute('aria-description')!.match(/Input from cache (.+)$/)![1]
    await show(samplePayload({ ...block, total: { ...block.total, ...bare }, before: { ...block.before!, ...bare } }))
    expect(value()).toBe('Not recorded')
    cleanup(); clearPolledMemo()
    await show(samplePayload({ ...block, total: { ...block.total, ...bare, cacheWriteTokens: 100 } }))
    expect(value()).toBe('0%')
  })
})

describe('the first lines', () => {
  it('say what was used, against what, and what came of it', async () => {
    await show(samplePayload(sampleBlock()))
    expect(first(3)).toEqual([['Cost at API prices', '$100.00', '25% more than the 7 days before ($80.00)'], ['Sessions', '6', '+20% from 5'], ['Top model by cost', 'Opus 5.5', '60% of the cost']])
    expect(document.querySelector('.cb-lead')).toBeNull()
    expect(document.querySelector('.cb-figures')!.textContent).toContain('Edits without rework75%$4.00 spent on rework')
  })

  it('make no comparison when there is nothing to compare with', async () => {
    await show(samplePayload(sampleBlock({ before: null })))
    expect(first(3)).toEqual([['Cost at API prices', '$100.00', 'in the last 7 days'], ['Sessions', '6', '$16.67 a session'], ['Top model by cost', 'Opus 5.5', '60% of the cost']])
    expect(screen.queryByText(/is up/)).toBeNull()
  })

  it('say so when the cost fell, stayed the same or grew many times', async () => {
    const against = (cost: number) => samplePayload(sampleBlock({ before: totals({ cost, from: '2026-12-07', to: '2026-12-14' }) }))
    const view = await show(against(200))
    expect(first()[0][2]).toBe('50% less than the 7 days before ($200.00)')
    view.again({ overview: polled(against(100)) })
    expect(first()[0][2]).toBe('About the same as the 7 days before ($100.00)')
    view.again({ overview: polled(against(4)) })
    expect(first()[0][2]).toBe('25 times as much as the 7 days before ($4.00)')
  })

  it('name no top model when there is only one', async () => {
    const block = sampleBlock()
    await show(samplePayload({ ...block, splits: { ...block.splits, model: { rows: [{ name: 'Opus 5.5', cost: 100, before: { cost: 80 } }], cells: [] } } }))
    expect(figures()).not.toContain('Top model')
  })

  it('name no winner among equals', async () => {
    const block = sampleBlock({ before: null }), { model } = block.splits
    model.rows = [{ ...model.rows[0]!, name: 'Opus 5.5', cost: 50 }, { ...model.rows[0]!, name: 'Sonnet 5', cost: 50 }]
    model.cells = [[0, 0, 50, 10], [1, 1, 50, 10]]
    await show(samplePayload(block))
    expect(figures()).not.toContain('Top model')
    expect(screen.queryByText(/cost the most/, { selector: 'h2' })).toBeNull()
    expect(card(/^Cost per day/)).toBeTruthy()
  })

  it('hold a long period against its own halves', async () => {
    const block = sampleBlock({ recent: totals({ cost: 100 }) })
    await show(samplePayload(block), { period: 'all' })
    expect(first()[0][2]).toBe('25% more in the last 3 months than in the 3 before')
    expect(first(2)[1]).toEqual(['Sessions', '6', '$16.67 a session'])
  })

  it('say how much of the cost is an estimate', async () => {
    await show(samplePayload(sampleBlock(), { topModels: [{ name: 'Sonnet 5', cost: 30, estimatedCostUSD: 30 }] as never }))
    expect(first()[0][1]).toBe('~$100.00')
    const value = document.querySelector<HTMLElement>('.cb-figures dd')!
    act(() => value.focus())
    expect(tip()).toContain('$30.00 of the total is an estimate.')
    expect(value.getAttribute('aria-description')).toMatch(/, \$30\.00 of the total is an estimate\.$/)
  })

  it('fill every row, and cut only names', async () => {
    const spans = () => ['--n', '--first', '--first-3', '--first-2'].map(name => document.querySelector<HTMLElement>('.cb-figures')!.style.getPropertyValue(name))
    const view = await show(samplePayload(sampleBlock()))
    // The cost takes two places, and what is left over where the figures need more rows.
    expect(document.querySelectorAll('.cb-figures > div')).toHaveLength(4)
    expect(spans()).toEqual(['5', '2', '3', '1'])
    expect([...document.querySelectorAll('.cb-figures .cb-cut')].map(name => name.textContent)).toEqual(['Opus 5.5'])
    view.again({ scope: 'combined', overview: polled(joint()) })
    expect([document.querySelectorAll('.cb-figures > div').length, spans()]).toEqual([4, ['5', '2', '3', '1']])
    const block = sampleBlock({ total: totals({ cost: 0 }), before: null })
    view.again({ scope: 'local', overview: polled(samplePayload(block, { cost: 0, unpricedModels: [{ model: 'mystery-1', calls: 9, tokens: 1_000_000 }] })) })
    expect([document.querySelectorAll('.cb-figures > div').length, spans(), document.querySelector('.cb-figures.lead')]).toEqual([6, ['6', '1', '1', '1'], null])
  })

  it('are few: calls, tokens and the cache wait in the tip of the cost', async () => {
    await show(samplePayload(sampleBlock()))
    expect([...document.querySelectorAll('.cb-figures.lead dt')].map(name => name.textContent)).toEqual(['Cost at API prices', 'Sessions', 'Top model by cost', 'Edits without rework'])
    const value = document.querySelector<HTMLElement>('.cb-figures dd')!
    act(() => value.focus())
    expect(tip()).toMatch(/Model calls200Tokens1MInput from cache\d+%/)
    expect(value.getAttribute('aria-description')).toMatch(/^Model calls 200, Tokens 1M, Input from cache \d+%$/)
  })

  it('stop yesterday at the same time of day', async () => {
    await show(samplePayload(sampleBlock({ total: totals({ from: '2026-12-22', cost: 10 }), before: totals({ from: '2026-12-21', to: '2026-12-21', until: '12:00', cost: 20 }) })), { period: 'today' })
    expect(first()).toEqual([['Cost at API prices', '$10.00', '50% less than yesterday by 12:00 ($20.00)']])
  })

  it('tell an empty computer from an empty period and an empty filter', async () => {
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

  it('do not call an unpriced model free, nor a free one unpriced', async () => {
    const block = sampleBlock({ total: totals({ cost: 0 }), before: null }), unpricedModels = [{ model: 'mystery-1', calls: 9, tokens: 1_000_000 }]
    const view = await show(samplePayload(block, { cost: 0, unpricedModels }))
    expect(first()).toEqual([['Cost at API prices', 'No price', 'None of the tokens has a known price']])
    expect(figures()).toContain('Tokens1M')
    expect(document.body.textContent).not.toContain('$0')
    view.again({ overview: polled(samplePayload(block, { cost: 0, unpricedModels, localModelSavings: { totalUSD: 3, calls: 5, byModel: [], byProvider: [] } })) })
    expect(figures()).not.toMatch(/Cost|price/)
    expect(figures()).toContain('Tokens1M')
  })

  it('say in the chart that there was use without a price', async () => {
    const block = sampleBlock({ total: totals({ cost: 0 }), before: null })
    for (const split of Object.values(block.splits)) split.cells = split.cells.map(([bucket, row, , tokens]) => [bucket, row, 0, tokens])
    await show(samplePayload(block, { cost: 0 }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(card(/Nothing here has a known price/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
  })

  it('wait for the first reading instead of calling the computer empty', async () => {
    await show({ ...samplePayload(sampleBlock({ total: none, firstDay: null, before: null }), { cost: 0, calls: 0 }), hydration: { complete: false, indexedFiles: 3, totalFiles: 900 } } as unknown as MenubarPayload)
    expect(lead()).toBe('Reading your sessions')
    expect(document.querySelectorAll('.cb-ghost').length).toBeGreaterThan(0)
  })

  it('never round a change to nothing left or to no change', async () => {
    await show(samplePayload(sampleBlock({ total: totals({ sessions: 1008, calls: 3 }), before: totals({ sessions: 1000, calls: 1000, cost: 80 }) }), { sessions: 1008 }))
    expect(figures()).toContain('Sessions1,008About the same as before')
    expect(figures()).not.toContain('100%')
  })

  it('call a count that misses old sessions at least that many', async () => {
    await show(samplePayload(sampleBlock({ total: totals({ everySession: undefined }) }), { sessionCountBasis: 'partial' }))
    expect(document.querySelector('.cb-figures')!.textContent).toContain('≥ 6at most $16.67 a session')
  })

  it('say the exact count when the sessions there are hold everything, whatever older days recorded', async () => {
    await show(samplePayload(sampleBlock(), { sessionCountBasis: 'partial' }))
    expect(figures()).toContain('Sessions6+20% from 5')
    cleanup(); clearPolledMemo()
    await show(samplePayload(sampleBlock({ before: totals({ sessions: 5, everySession: undefined }) }), { sessionCountBasis: 'partial' }))
    expect(figures()).toContain('Sessions6$16.67 a session')
  })

  it('count the sessions the way the sessions list does, and name the helpers beside them', async () => {
    const block = sampleBlock({ total: totals({ sessions: 46, listedSessions: 4 }), before: totals({ cost: 80, sessions: 5, listedSessions: 5 }) }), sessions = { ...block.sessions, helpers: 42 }
    await show(samplePayload({ ...block, sessions }))
    expect(figures()).toContain('Sessions4−20% from 542 helpers')
    expect(screen.getByText('Sessions', { selector: 'dt' }).nextElementSibling!.getAttribute('aria-description')).toBeNull()
    cleanup(); clearPolledMemo()
    await show(samplePayload({ ...block, before: null, sessions: { ...sessions, helpers: 1 } }))
    expect(figures()).toContain('Sessions4$25.00 a session1 helper')
    expect(figures()).toContain('$25.00 a session')
    cleanup(); clearPolledMemo()
    // Without a cost and a day to compare with, the helpers are all there is to say.
    await show(samplePayload({ ...block, total: totals({ cost: 0, sessions: 46, listedSessions: 4 }), before: null, sessions }, { cost: 0 }))
    expect(screen.getByText('42 helpers').querySelector('br')).toBeNull()
    cleanup(); clearPolledMemo()
    // The files of all of them are gone.
    await show(samplePayload({ ...block, total: totals({ sessions: 46, listedSessions: 0, everySession: undefined }) }, { sessionCountBasis: 'partial' }))
    expect(figures()).toContain('SessionsNot recordedTop model')
  })

  it('explain that subagents count as sessions of their own with an older command line tool', async () => {
    const block = sampleBlock()
    await show(samplePayload({ ...block, sessions: { ...block.sessions, helpers: 2 } }))
    const figure = screen.getByText('Sessions', { selector: 'dt' }).nextElementSibling as HTMLElement
    act(() => figure.focus())
    expect(document.querySelector('.cb-tip')!.textContent).toContain('Includes 2 sessions run by subagents.')
    expect(figure.getAttribute('aria-description')).toBe('Includes 2 sessions run by subagents.')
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
    act(() => { document.dispatchEvent(new Event('scroll')) })
    expect(document.querySelector('.cb-tip')!.textContent).toBe('')
    const seen = vi.spyOn(marks.at(-1)!, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 20, 200))
    fireEvent.keyDown(marks.at(-1)!, { key: 'Home' })
    fireEvent.keyDown(marks[0], { key: 'End' })
    act(() => { document.dispatchEvent(new Event('scroll')) })
    expect(document.querySelector('.cb-tip')!.textContent).toContain('$10.00')
    seen.mockRestore()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.querySelector('.cb-tip')!.textContent).toBe('')
  })
})

describe('the chart of all computers', () => {
  const chart = {
    bucket: 'day', buckets: sampleBlock().buckets, firstDay: '2026-04-02', total: { cost: 180, tokens: 1_800_000 },
    split: { rows: [{ name: 'Desk', key: 'local', cost: 100, tokens: 1_000_000 }, { name: 'MacBook', key: 'b', cost: 80, tokens: 800_000 }], cells: [[1, 0, 50, 500_000], [3, 0, 50, 500_000], [3, 1, 20, 200_000], [6, 1, 60, 600_000]] },
    daily: [{ date: '2026-04-02', cost: 9, calls: 1 }, { date: '2026-12-16', cost: 50, calls: 4 }, { date: '2026-12-18', cost: 70, calls: 7 }, { date: '2026-12-21', cost: 60, calls: 3 }],
  }
  const all = (over: object = {}) => { const data = joint({}, { error: undefined, cost: 80, sessions: 3 }); return { ...data, combined: { ...data.combined!, chart: { ...chart, ...over } } } as MenubarPayload }
  const marks = (of: HTMLElement, where: string) => [...of.querySelectorAll(`${where} [data-mark]`)].map(mark => mark.getAttribute('aria-label')!)

  it('shows what every computer used on a day, also on a day without this one', async () => {
    await show(all(), { scope: 'combined' })
    const shown = card(/^Friday cost the most, \$70\.00/)
    expect([...shown.querySelectorAll('.cb-legend .cb-cut')].map(name => name.textContent)).toEqual(['Desk', 'MacBook'])
    expect(marks(shown, '.cb-columns')).toContain('Monday, December 21, $60.00')
    // The strip begins with the oldest day of any computer, not of this one.
    expect(marks(shown, '.cb-strip')[0]).toBe('Thursday, April 2, $9.00')
    expect(card(/^By computer/).textContent).toContain('The chart over time and the month count all of them')
  })

  it('counts every computer in the month too', async () => {
    await show(all(), { scope: 'combined' })
    expect(card(/December$/).textContent).toContain('$180.00 so far')
  })

  it('says of every other split that it is about this computer', async () => {
    await show(all(), { scope: 'combined' })
    const shown = card(/^Friday cost the most/)
    fireEvent.click(within(shown).getByRole('button', { name: 'Tool' }))
    expect(card(/^Wednesday cost the most, \$50\.00/).textContent).toContain('This computer')
    fireEvent.click(within(shown).getByRole('button', { name: 'Computer' }))
    expect(card(/^Friday cost the most/).textContent).not.toContain('This computer')
  })

  it('names what another computer did not send', async () => {
    await show(all({ unplaced: { cost: 12, tokens: 0 } }), { scope: 'combined' })
    expect(card(/cost the most|Cost/).textContent).toContain("$12.00 is from days another computer didn't send")
  })

  it('does not call a day unused that another computer used for free', async () => {
    const day = sampleBlock().total.to, hours = { bucket: 'hour', buckets: Array.from({ length: 24 }, (_, hour) => hour), split: { rows: [], cells: [] }, total: { cost: 0 } }
    await show(all({ ...hours, daily: [{ date: day, cost: 0, calls: 10 }] }), { scope: 'combined' })
    expect(card(/^Nothing here has a known price/)).not.toBeNull()
  })

  it('stays about this computer with an older command line tool, and says so', async () => {
    await show(joint({}, { error: undefined, cost: 80, sessions: 3 }), { scope: 'combined' })
    const shown = card(/^Wednesday cost the most, \$50\.00/)
    expect(within(shown).queryByRole('button', { name: 'Computer' })).toBeNull()
    expect(card(/^By computer/).textContent).not.toContain('daily chart')
  })
})

describe('the sessions', () => {
  it('have the names they have everywhere', async () => {
    await show(samplePayload(sampleBlock()))
    expect([...document.querySelectorAll('.cb-plane .cb-spot')].map(dot => dot.getAttribute('aria-label')!.split(',')[0])).toEqual(['Fix the login', 'Claude in api', 'Claude in api', 'Claude in site', 'Codex in site', 'Codex'])
  })
})

describe('a chart that gets other numbers', () => {
  const stops = (chart: string) => [...document.querySelectorAll<HTMLElement>(`${chart} [data-mark]`)].filter(mark => mark.tabIndex === 0).length
  const CHARTS = ['.cb-stream', '.cb-hours', '.cb-plane', '.cb-columns', '.cb-strip']

  it('stays one stop for Tab, also when the mark with the focus is gone', async () => {
    const view = await show(samplePayload(sampleBlock()))
    for (const chart of CHARTS) {
      const mark = document.querySelector<HTMLElement>(`${chart} [data-mark]`)!
      act(() => mark.focus())
      fireEvent.keyDown(mark, { key: 'End' })
    }
    expect(CHARTS.map(stops)).toEqual([1, 1, 1, 1, 1])
    const block = sampleBlock(), data = samplePayload(block)
    block.flow = { ...block.flow, cells: [[0, 0, 0, 60]] }
    block.hours = { ...block.hours, from: '2026-12-22', days: ['2026-12-22'], cells: [[0, 11, 10]] }
    block.sessions = { ...block.sessions, list: block.sessions.list.slice(0, 4), count: 4 }
    block.buckets = block.buckets.slice(0, 5)
    data.history.daily = data.history.daily.slice(0, 40)
    view.again({ overview: polled(data) })
    expect(CHARTS.map(stops)).toEqual([1, 1, 1, 1, 1])
  })

  it('closes the tip of a mark that is gone', async () => {
    const view = await show(samplePayload(sampleBlock()))
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'Wednesday, December 16, $50.00' }))
    expect(tip()).toContain('$50.00')
    view.again({ overview: polled(null, { loading: true }) })
    expect(tip()).toBe('')
  })

  it('opens only days something was used on, priced or not', async () => {
    const block = sampleBlock(), data = samplePayload(block)
    block.splits.model.cells.push([2, 0, 0, 5000])
    data.history.daily = data.history.daily.map((day, i) => i === 49 ? { ...day, cost: 0, calls: 40 } : i === 48 ? { ...day, cost: 0, calls: 0 } : day)
    await show(data)
    const press = (name: string) => { const mark = [...document.querySelectorAll<HTMLElement>('[data-mark]')].find(found => found.getAttribute('aria-label') === name)!; fireEvent.pointerEnter(mark); fireEvent.click(mark); return tip() }
    expect(press('Tuesday, December 15, $0.00')).toContain('Nothing used')
    expect(ways.day).not.toHaveBeenCalled()
    expect(press('Thursday, December 17, $0.00')).toContain('Nothing here has a known price')
    expect(ways.day).toHaveBeenLastCalledWith('2026-12-17')
    const strip = (day: RegExp) => { const mark = [...document.querySelectorAll<HTMLElement>('.cb-strip button')].find(found => day.test(found.getAttribute('aria-label')!))!; fireEvent.pointerEnter(mark); fireEvent.click(mark); return tip() }
    expect(strip(/December 20/)).toContain('Nothing here has a known price')
    expect(ways.day).toHaveBeenLastCalledWith('2026-12-20')
    ways.day.mockClear()
    const quiet = [...document.querySelectorAll<HTMLElement>('.cb-hours [data-mark]')].find(mark => mark.getAttribute('aria-label')!.includes('December 17'))!
    fireEvent.click(quiet)
    fireEvent.keyDown(quiet, { key: 'Enter' })
    expect(strip(/December 19/)).toContain('Nothing used')
    expect(ways.day).not.toHaveBeenCalled()
  })

  it('keeps the strip for someone who works every day', async () => {
    const data = samplePayload(sampleBlock())
    data.history.daily = Array.from({ length: 365 }, (_, i) => ({ ...data.history.daily[0], date: localDateKey(new Date(2026, 11, 22 - 364 + i, 12)) }))
    await show(data)
    expect(document.querySelectorAll('.cb-strip button')).toHaveLength(365)
  })

  it('names no peak when most of the money has no day', async () => {
    const block = sampleBlock({ total: totals({ cost: 300 }), unplaced: { cost: 200, tokens: 0 } })
    await show(samplePayload(block, { cost: 300 }))
    expect(screen.queryByText(/cost the most/, { selector: 'h2' })).toBeNull()
    expect(screen.getAllByText('Cost per day')).toHaveLength(1)
  })
})

describe('what is said about the whole', () => {
  it('names no reason for a change when what moved is not known', async () => {
    const block = sampleBlock()
    block.splits.project.rows = [{ name: 'api', key: '/w/api', cost: 100, before: { cost: 0 } }, { name: null, cost: 0, before: { cost: 80 } }]
    await show(samplePayload(block))
    expect(card(/What changed/).textContent).toContain('Not recorded')
    expect(first()[0][2]).toContain('25% more')
    expect(figures()).not.toContain('up the most')
  })

  it('draws no forecast on the first day', async () => {
    const data = samplePayload(sampleBlock({ firstDay: '2026-12-22', before: null })), lines = () => document.querySelector('.cb-course')!.closest('.cb-tile')!
    data.history.daily = data.history.daily.slice(-1)
    const view = await show(data)
    expect(lines().textContent).not.toMatch(/course|average/i)
    view.again({ overview: polled(samplePayload(sampleBlock())) })
    expect(lines().textContent).toMatch(/On course for.*At the average of the last 7 days/)
  })

  it('says that it cannot tell where the month ends when one day outweighs the others', async () => {
    const data = samplePayload(sampleBlock())
    data.history.daily.at(-1)!.cost = 400
    await show(data)
    const lines = document.querySelector('.cb-course')!.closest('.cb-tile')!
    expect(lines.querySelector('h2, h3')!.textContent).toBe('$484 in December')
    expect(lines.textContent).toContain('The last days differ too much to tell where it ends')
    expect(lines.querySelector('.ahead')).toBeNull()
  })

  it('counts what nobody recorded, and says nothing when that is much', async () => {
    const block = sampleBlock({ total: totals({ cost: 1000 }) })
    block.sessions = { ...block.sessions, count: 4, cost: 40, half: 1, list: block.sessions.list.slice(0, 4).map((session, i) => Object.assign([...session], { 5: i ? 5 : 25 }) as typeof session) }
    block.hours = { ...block.hours, cells: [[1, 9, 40]], missing: 960 }
    block.flow = { ...block.flow, cells: [[0, 0, 0, 40]], missing: 960 }
    await show(samplePayload(block, { cost: 1000 }))
    expect(card(/What each session cost/).textContent).toContain('$960.00')
    // Two sessions have a higher price by now than on the day they were made. The page still names one amount.
    cleanup()
    await show(samplePayload({ ...block, sessions: { ...block.sessions, cost: 70 } }, { cost: 1000 }))
    expect(document.body.textContent!.match(/\$\d+\.00(?= (is not shown here|has no known hour))/g)).toEqual(['$960.00', '$960.00', '$960.00'])
    expect(card(/Cost by time of day/)).toBeTruthy()
    fireEvent.pointerEnter(document.querySelector('.cb-stop')!)
    expect(tip()).toContain('4%')
    expect(tip()).not.toContain('100%')
  })

  it('says half only when it is about half', async () => {
    const block = sampleBlock()
    const cost = (...costs: number[]) => { block.sessions = { ...block.sessions, half: 1, count: 4, list: block.sessions.list.slice(0, 4).map((session, i) => Object.assign([...session], { 5: costs[i] }) as typeof session) }; return samplePayload({ ...block }) }
    const view = await show(cost(97, 1, 1, 1))
    expect(card(/One session made up 97% of the cost/).textContent).toContain('The others, 3 sessions')
    view.again({ overview: polled(cost(50, 20, 20, 10)) })
    expect(card(/half of the cost/i).textContent).toContain('3 sessions')
  })

  it('puts a session where the clock on the wall stood', async () => {
    const zone = process.env.TZ
    process.env.TZ = 'America/New_York' // Its clocks went back at 2:00 on November 1, 2026.
    try {
      const block = sampleBlock({ total: totals({ from: '2026-11-01', to: '2026-11-01' }) })
      block.sessions = { ...block.sessions, count: 4, list: block.sessions.list.slice(0, 4).map(session => Object.assign([...session], { 4: new Date(2026, 10, 1, 14).getTime() / 60_000 }) as typeof session) }
      await show(samplePayload(block), { range: { from: '2026-11-01', to: '2026-11-01' } })
      expect(document.querySelector<HTMLElement>('.cb-spot')!.style.getPropertyValue('--x')).toBe('50%')
    } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone }
  })

  it('marks estimates by the rule of the rest of the app, also in the price of a prompt', async () => {
    const block = sampleBlock()
    block.splits.model.rows[0].estimated = 0.5; block.splits.model.rows[1].estimated = 3
    await show(samplePayload(block))
    const rows = [...document.querySelectorAll('.cb-models tbody tr')].map(row => row.textContent!)
    expect(rows[0]).not.toContain('~')
    expect(rows[1].match(/~/g)).toHaveLength(2)
  })
})

describe('the cards', () => {
  it('put the largest savings first', async () => {
    await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(card(/^Largest possible saving: ~\$8\.00$/)).toBeTruthy())
    expect([...document.querySelectorAll('.cb-saving li')].map(li => li.textContent)).toEqual(['~$8.00Large oneBecause.', '~$3.00Middle one', '~$1.00Small one'])
    expect(document.body.textContent).toContain('3 of 4 ways to spend less, as of 12:00')
  })

  it('name a saving in the words and the currency of Optimize, and lead to it there', async () => {
    setCurrentLocale('fr')
    setActiveCurrency({ code: 'JPY', symbol: '¥', rate: 150 })
    const findings = [findingOf('unused-mcp', { title: '2 MCP servers never used', estimatedSavingsUSD: 1 }), findingOf('cost-outliers', { title: '3 sessions cost over 2x', estimatedSavingsUSD: 8 })]
    mocks.getOptimizeSnapshot.mockResolvedValue({ scope: 'week', computedAt: NOW.toISOString(), appVersion: 'x', optimize: { findingCount: 2, savingsUSD: 9, topFindings: findings.map(({ id, title, estimatedSavingsUSD }) => ({ id, title, impact: 'low', savingsUSD: estimatedSavingsUSD, explanation: 'They cost $4.00 each.' })) } })
    const view = await show(samplePayload(sampleBlock()))
    const saving = await waitFor(() => card(/^Plus grande économie possible/)), row = saving.querySelector('li')!
    expect(saving.textContent).not.toMatch(/\$|MCP servers|sessions cost/)
    fireEvent.click(within(saving).getByRole('button', { name: 'Voir comment' }))
    expect(ways.go).toHaveBeenCalledWith('optimize')
    const name = row.querySelector('p')!.textContent!, amount = row.querySelector('b')!.textContent!
    view.unmount()
    // Not the first one there, so it is opened by what was pressed.
    const report = reportSample({ findings: [findingOf('unused-skills', { estimatedSavingsUSD: 20 }), ...findings] })
    render(<Place on nav={{ section: 'optimize', period: 'week', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: '', visibleCount: 0 }} filter=""><Findings report={report} sessions={{ listed: () => undefined, nameOf: () => '', open: () => {}, reading: false, unnamed: '' }} /></Place>)
    expect(document.querySelector('[aria-pressed="true"]')!.textContent).toContain(name)
    expect(document.querySelector('[aria-pressed="true"] > .r')!.textContent).toBe(amount)
  })

  it('open a tool and a project as a filter and everything else as its sessions', async () => {
    await show(samplePayload(sampleBlock()))
    fireEvent.click(screen.getByRole('button', { name: 'Project: api, $70.00' }))
    expect(ways.project).toHaveBeenCalledWith({ name: 'api', path: '/w/api', label: 'api' })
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

  it('say how old limits are, and that they could not be read', async () => {
    const reset = (day: number) => ({ label: 'Weekly', percent: 0.4, resetsAt: new Date(2026, 11, day, 11).toISOString(), windowSeconds: 604_800 })
    for (const [answer, text] of [[{ details: [reset(22)] }, 'Started again, not read since'], [{ details: [reset(25)], connection: 'transientFailure' }, 'Old numbers, the last reading failed']] as const) {
      clearPolledMemo()
      mocks.getQuota.mockResolvedValue([{ ...quota[0], ...answer }])
      const view = await show(samplePayload(sampleBlock()))
      await waitFor(() => expect(document.querySelector('.cb-tile.behind')!.textContent).toContain(text))
      expect(document.querySelector('.cb-tile.behind h2')!.textContent).not.toMatch(/last/i)
      view.unmount()
    }
    clearPolledMemo()
    mocks.getQuota.mockRejectedValue(new Error('x'))
    await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(card(/could not be read/)).toBeTruthy())
  })

  it('look at the readings that are kept before they say when a plan runs out', async () => {
    let answer: (readings: unknown[]) => void = () => {}
    const kept = Object.assign(mocks, { getLimitHistory: vi.fn(() => new Promise<unknown[]>(resolve => { answer = resolve })) })
    await show(samplePayload(sampleBlock()))
    expect(document.querySelector('.cb-plan')).toBeNull()
    await act(async () => { answer([]); await Promise.resolve() })
    await waitFor(() => expect(document.querySelector('.cb-plan')!.textContent).toMatch(/Resets/))
    expect(document.querySelector('.cb-plan .alert')).toBeNull()
    delete (kept as Partial<typeof kept>).getLimitHistory
  })

  it('say what the plans did in the words of the Plans page, and nothing where a price or the work is missing', async () => {
    const month = { cost: 210, savings: 0, calls: 9, tools: { claude: { cost: 210, calls: 9 } } }
    const foot = async (planLabel: string, answer: object) => {
      cleanup()
      clearPolledMemo()
      mocks.getPlans.mockClear()
      mocks.getQuota.mockResolvedValue([{ ...quota[0], planLabel }])
      mocks.getPlans.mockResolvedValue(answer)
      await show(samplePayload(sampleBlock()))
      await waitFor(() => { expect(mocks.getPlans).toHaveBeenCalled(); expect(document.querySelector('.cb-plan')).not.toBeNull() })
      await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
      return document.querySelector('.cb-course')!.closest('.cb-tile')!.querySelector('.cb-foot')?.textContent
    }
    expect(await foot('Max 5x', { currency: 'USD', month })).toBe('Claude Max 5x did 2.1 times its price in work')
    // "Max" could be either of two plans, and a cap somebody set is no price.
    expect(await foot('Max', { currency: 'USD', month })).toBeUndefined()
    expect(await foot('Max', { currency: 'USD', month, plans: { claude: { id: 'custom', provider: 'claude', budget: 50, spent: 80, periodStart: '2026-12-01T00:00:00Z', periodEnd: '2027-01-10T00:00:00Z' } } })).toBeUndefined()
    expect(await foot('Max 5x', { currency: 'USD', month: { ...month, tools: undefined } })).toBeUndefined()
    stored.set('codeburn.planPrices', JSON.stringify({ 'claude|max': { amount: 70, currency: 'USD' } }))
    expect(await foot('Max', { currency: 'USD', month })).toBe('Claude Max did 3.0 times its price in work')
  })

  it('list findings nobody can put a price on', async () => {
    mocks.getOptimizeSnapshot.mockResolvedValue({ scope: 'week', computedAt: NOW.toISOString(), appVersion: 'x', optimize: { findingCount: 2, savingsUSD: 0, topFindings: [{ title: 'Trim the file', impact: 'high', savingsUSD: 0 }, { title: 'Drop a server', impact: 'low', savingsUSD: 0 }] } })
    await show(samplePayload(sampleBlock()))
    await waitFor(() => expect(card(/Ways to spend less/).textContent).toContain('Trim the file'))
    expect(document.body.textContent).not.toContain('Nothing to save')
  })

  it('open nothing for a name that is gone', async () => {
    const block = sampleBlock({ before: totals({ cost: 200 }) })
    block.splits.project.rows.splice(2, 0, { name: 'gone', key: '/w/gone', cost: 0, before: { cost: 60 } })
    await show(samplePayload(block))
    const row = [...document.querySelectorAll<HTMLElement>('.cb-moves .cb-row')].find(found => found.textContent!.includes('gone'))!
    expect(row.tagName).not.toBe('BUTTON')
    fireEvent.click(row)
    expect(ways.project).not.toHaveBeenCalled()
  })

  it('look into git only after a click', async () => {
    mocks.getYield.mockResolvedValue({ period: { end: '2026-12-22T12:00:00' }, summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] })
    await show(samplePayload(sampleBlock()))
    expect(mocks.getYield).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Look for commits' }))
    await waitFor(() => expect(card(/80% of the cost went into work that shipped/)).toBeTruthy())
    expect(document.querySelector('.cb-figures')!.textContent).toContain('Commits4$25.00 each')
  })

  it('ask for the commits among the figures when the card that asks is not shown', async () => {
    stored.clear()
    const report = { period: { end: '2026-12-22T12:00:00' }, summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] }
    const commits = () => screen.getByText('Commits', { selector: 'dt' }).parentElement!.textContent
    let fail = (_: Error) => {}
    mocks.getYield.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    const view = await show(samplePayload(sampleBlock()))
    expect(commits()).toBe('CommitsNot checked Look for commits')
    expect(screen.getAllByRole('button', { name: 'Look for commits' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Look for commits' }))
    expect(commits()).toBe('CommitsNot checkedLooking through your git history Stop')
    await act(async () => { fail(new Error('no git')); await Promise.resolve() })
    await waitFor(() => expect(commits()).toBe('CommitsNot checkedThe git history could not be read. Check again'))
    mocks.getYield.mockResolvedValueOnce({ ...report, summary: { ...report.summary, productive: { costUSD: 0 }, reverted: { costUSD: 0 }, abandoned: { costUSD: 0 }, untracked: { costUSD: 100 } }, details: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(commits()).toContain('No session here could be matched to a git repository. Check again'))
    mocks.getYield.mockResolvedValueOnce(report)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(commits()).toBe('Commits4$25.00 each'))
    // The card that shows it asks for it as well: one of them is enough.
    fireEvent.click(screen.getByRole('button', { name: 'Show Where the cost went' }))
    expect(screen.getAllByRole('button', { name: 'Check again' })).toHaveLength(1)
    view.again({ configSource: 'one' })
    expect(screen.queryByText('Commits', { selector: 'dt' })).toBeNull()
  })

  it('offer a new check beside an old answer', async () => {
    stored.clear()
    mocks.getSavedYield.mockResolvedValueOnce({ at: new Date(2026, 11, 20, 10, 12).toISOString(), report: { period: { end: '2026-12-20T10:12:00' }, summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] } })
    await show(samplePayload(sampleBlock()))
    expect(figures()).toContain('Commits4$25.00 each, as of Dec 20, 10:12Check again')
  })

  it('show what an earlier run of the app kept, with its date, and claim nothing about these days', async () => {
    mocks.getSavedYield.mockResolvedValueOnce({ at: new Date(2026, 11, 20, 10, 12).toISOString(), report: { period: { end: '2026-12-20T10:12:00' }, summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] } })
    await show(samplePayload(sampleBlock()))
    expect(document.querySelector('.cb-figures')!.textContent).toContain('Commits4$25.00 each, as of Dec 20, 10:12')
    const result = document.querySelector<HTMLElement>('.cb-result')!
    expect(result.textContent).toContain('Shipped$80.00, 80%')
    expect(result.textContent).toContain('as of Dec 20, 10:12')
    expect(document.body.textContent).not.toContain('of the cost went into work that shipped')
    mocks.getYield.mockRejectedValue(new Error('no git'))
    fireEvent.click(within(result).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(result.textContent).toContain('The git history could not be read.'))
    expect(result.textContent).toContain('as of Dec 20, 10:12')
  })

  it('says nothing of the saved check where one account or all computers are chosen, for it knows neither', async () => {
    mocks.getSavedYield.mockResolvedValue({ at: NOW.toISOString(), report: { period: { end: '2026-12-22T12:00:00' }, summary: { productive: { costUSD: 80 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 10 }, untracked: { costUSD: 5 }, total: { costUSD: 100, sessions: 6 } }, details: [{ commitCount: 4 }] } })
    const said = () => [figures()!.includes('Commits'), document.querySelector('.cb-result, .cb-ask') !== null]
    const view = await show(samplePayload(sampleBlock()))
    expect(said()).toEqual([true, true])
    view.again({ configSource: 'one' })
    expect(said()).toEqual([false, false])
    view.again({ scope: 'combined', overview: polled(joint()) })
    expect(said()).toEqual([false, false])
    mocks.getSavedYield.mockResolvedValue(null)
  })
})

describe('numbers that are missing', () => {
  it('waits for the charts of kept numbers, asks for them once, and for an update when they never come', async () => {
    const old = samplePayload(undefined), refresh = vi.fn()
    const view = await show(old, { overview: polled(old, { loading: true, refresh }) })
    const ghosts = () => document.querySelectorAll('.cb-ghost').length
    expect(ghosts()).toBeGreaterThan(0)
    expect(first()).toEqual([['Cost at API prices', '$100.00', 'in the last 7 days']])
    expect(refresh).not.toHaveBeenCalled()
    view.again({ overview: polled(old, { refresh }) })
    view.again({ overview: polled(old, { refresh }) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(ghosts()).toBeGreaterThan(0)
    view.again({ overview: polled(old, { refresh, error: { kind: 'nonzero', message: 'boom' } }) })
    expect(screen.queryByText(/Update the command line tool/)).toBeNull()
    view.again({ overview: polled({ ...old }, { refresh }) })
    expect(card(/Update the command line tool/)).toBeTruthy()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(figures()).toContain('75%')
  })

  it('says when a kept total was read, and keeps the numbers when a refresh failed', async () => {
    const headline = { capturedAt: new Date(2026, 11, 17, 9).getTime(), cost: 41 } as OverviewProps['headline']
    const view = await show(null, { overview: polled(null, { loading: true }), headline })
    expect(first(9)).toEqual([['Cost at API prices', '$41.00', expect.stringMatching(/17.*09:00/)]])
    view.again({ overview: polled(samplePayload(sampleBlock()), { error: { kind: 'nonzero', message: 'boom' } }) })
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(first()[0][1]).toBe('$100.00')
  })

  it('starts no more work after a timeout until numbers arrive', async () => {
    const view = await show(null, { overview: polled(null, { error: { kind: 'timeout', message: 'x' } }) })
    expect(mocks.getOptimizeSnapshot).not.toHaveBeenCalled()
    view.again({ overview: polled(samplePayload(sampleBlock())) })
    await waitFor(() => expect(mocks.getOptimizeSnapshot).toHaveBeenCalled())
  })

  it('starts none either while the next try runs over the old numbers', async () => {
    const data = samplePayload(sampleBlock())
    const view = await show(data, { ready: false })
    view.again({ ready: true, overview: polled(data, { error: { kind: 'timeout', message: 'x' } }) })
    view.again({ ready: true, overview: polled(data, { loading: true }) })
    await act(async () => { await Promise.resolve() })
    expect(mocks.getOptimizeSnapshot).not.toHaveBeenCalled()
    view.again({ ready: true, overview: polled({ ...data }) })
    await waitFor(() => expect(mocks.getOptimizeSnapshot).toHaveBeenCalled())
  })

  it('shows the sum of several computers without a comparison', async () => {
    const view = await show(joint(), { scope: 'combined' })
    expect(first(2)).toEqual([['Cost at API prices', '$180.00', 'On the computers that answered'], ['Model calls', '300', '']])
    expect(figures()).not.toContain('Sessions')
    expect(card(/By computer/).textContent).toContain('Away')
    expect(screen.queryByRole('button', { name: 'Look for commits' })).toBeNull()
    view.again({ scope: 'combined', overview: polled(joint({}, {}, sampleBlock(), { topModels: [{ name: 'Opus 5.5', cost: 170, estimatedCostUSD: 170 }] })) })
    expect(first()).toEqual([['Cost at API prices', '~$180.00', 'On all your computers']])
    view.again({ scope: 'combined', overview: polled(joint({ cost: 0 }, {}, sampleBlock({ total: none, before: null }), { cost: 0, calls: 0 })) })
    expect(figures()).not.toContain('Cost')
    expect(figures()).toContain('Tokens4K')
  })
})

describe('the layout somebody made', () => {
  const shown = () => [...document.querySelectorAll('[data-card]')].map(slot => slot.getAttribute('data-card'))

  it('is at first six cards, with the others one click below them', async () => {
    stored.clear()
    await show(samplePayload(sampleBlock()))
    expect(shown()).toEqual(['chart', 'plans', 'savings', 'month', 'changes', 'sessions'])
    fireEvent.click(screen.getByRole('button', { name: 'Show Cost by time of day' }))
    expect(shown().at(-1)).toBe('hours')
  })

  it('is used, and what is hidden is not asked for', async () => {
    stored.set('codeburn.overviewCards', JSON.stringify({ order: ['hours', 'chart'], hidden: ['plans', 'savings'] }))
    await show(samplePayload(sampleBlock()))
    expect(shown().slice(0, 2)).toEqual(['hours', 'chart'])
    expect(shown()).not.toContain('plans')
    expect(mocks.getQuota).not.toHaveBeenCalled()
    expect(mocks.getOptimizeSnapshot).not.toHaveBeenCalled()
  })

  it('is kept at once, and a card that comes back reads its numbers', async () => {
    stored.clear()
    const view = await show(samplePayload(sampleBlock()), { arranging: true })
    fireEvent.click(screen.getByRole('button', { name: 'Hide Plans and limits' }))
    expect(shown()).not.toContain('plans')
    view.unmount()
    clearPolledMemo()
    mocks.getQuota.mockClear()
    await show(samplePayload(sampleBlock()), { arranging: true })
    expect(shown()).not.toContain('plans')
    fireEvent.click(screen.getByRole('button', { name: 'Show Plans and limits' }))
    await act(async () => { await Promise.resolve() })
    expect(mocks.getQuota).toHaveBeenCalledTimes(1)
    expect(shown()[1]).toBe('plans')
    expect(stored.has('codeburn.overviewCards')).toBe(false)
  })
})

describe('the languages', () => {
  it.each(LOCALES)('leave no key and no gap on the page in %s', async locale => {
    setCurrentLocale(locale)
    mocks.getYield.mockReturnValue(new Promise(() => {}))
    const day = sampleBlock({ total: totals({ from: '2026-12-22' }), before: totals({ from: '2026-12-21', to: '2026-12-21', until: '12:00' }) })
    for (const block of [sampleBlock(), sampleBlock({ recent: totals({ cost: 70 }) }), day, sampleBlock({ before: null, unplaced: { cost: 2 }, flow: { ...sampleBlock().flow, missing: 3 } })]) {
      const view = await show(samplePayload(block, { sessionCountBasis: 'partial' }), block === day ? { period: 'today' } : {})
      view.again({ arranging: true })
      expect(document.body.textContent).not.toMatch(/next\.over|common\.|\{\w+\}|undefined|NaN|\[object/)
      for (const element of document.querySelectorAll('[aria-label], [title]')) expect(`${element.getAttribute('aria-label')}${element.getAttribute('title')}`).not.toMatch(/next\.over|\{\w+\}|undefined|NaN/)
      view.unmount()
    }
  })
})
