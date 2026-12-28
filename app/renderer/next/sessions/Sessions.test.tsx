// @vitest-environment jsdom
import { RemoteData } from '../sync/native'
import { numbers, type Report } from '../../../../src/sharing/sync-types'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useMemo, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo } from '../../hooks/usePolled'
import { setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { EMPTY_FILTERS, type InvestigationFilters } from '../../lib/investigation'
import type { SessionDrillRow, YieldJsonReport } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { Place } from '../place'
import { rowSample, whySample } from './sample'
import { SessionsPage, type SessionsProps } from './Sessions'

const mocks = vi.hoisted(() => ({ getSessions: vi.fn(), getSessionsContributions: vi.fn(), getSessionWhy: vi.fn(), getSessionParts: vi.fn(), getYield: vi.fn(), getSavedYield: vi.fn(async (): Promise<unknown> => null), stopYield: vi.fn(async () => true), openExternal: vi.fn() }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const NOW = new Date(2026, 11, 22, 12)
const at = (day: number, hour = 9) => new Date(2026, 11, day, hour).toISOString()
let id = 0
const row = (over: Partial<SessionDrillRow> = {}): SessionDrillRow => {
  id += 1
  return { ...rowSample(), contributions: undefined, sessionId: `0000000${id % 10}-0000-4000-8000-${String(id).padStart(12, '0')}`, title: `Session ${id}`, cost: 1, startedAt: at(21), endedAt: at(21, 10), subagents: undefined, ...over }
}
const TOOLS = [{ id: 'claude', label: 'Claude' }, { id: 'codex', label: 'Codex' }]

const gone = vi.fn()
function Host({ start = {}, seen }: { start?: Partial<SessionsProps>; seen?: (open: string | null) => void }) {
  const [filters, setFilters] = useState<InvestigationFilters>(start.filters ?? EMPTY_FILTERS), [query, setQuery] = useState(start.query ?? ''), [open, setOpen] = useState<string | null>(start.open ?? null), [sort, setSort] = useState(start.sort ?? 'cost'), [visible, setVisible] = useState(start.visible ?? 120)
  const last = useRef<string | null>(null)
  if (open) last.current = open
  const props: SessionsProps = { period: 'week', provider: 'all', account: null, covers: null, range: null, refreshToken: 0, ready: true, tools: TOOLS, workName: key => key === 'debugging' ? 'Debugging' : key, unpriced: [], total: null, nothing: 'Nothing here.', ...start, filters, onFilters: setFilters, query, onQuery: setQuery, open, onOpen: key => { seen?.(key); setOpen(key) }, onGone: () => { gone(); setOpen(null) }, sort, onSort: setSort, visible, onVisible: setVisible }
  const nav = useMemo(() => ({ section: 'sessions' as const, period: 'week' as const, provider: 'all', range: null, filters, sessionId: open, sort, visibleCount: visible }), [filters, open, sort, visible])
  return <Place on nav={nav} filter=""><div className="ct"><input aria-label="bar" onChange={event => { setQuery(event.target.value); setOpen(null) }} /><button type="button" onClick={() => setOpen(last.current)}>forward</button><div className="body"><SessionsPage {...props} /></div></div></Place>
}
async function show(rows: SessionDrillRow[] | null, start: Partial<SessionsProps> = {}, seen?: (open: string | null) => void) {
  if (rows) { mocks.getSessions.mockResolvedValue(rows); mocks.getSessionsContributions.mockResolvedValue(rows) }
  const view = render(<Host start={start} seen={seen} />)
  if (rows) await waitFor(() => expect(document.querySelector('.cb-ghost')).toBeNull())
  return view
}
const title = () => document.querySelector('.cb-tile h2')!.textContent
const names = () => [...document.querySelectorAll('[data-session]')].map(name => name.textContent)
const line = (name: string) => screen.getByRole('button', { name }).closest('tr')!
const cells = (name: string) => [...line(name).cells].map(cell => cell.textContent)
const report = (details: Array<[string, YieldJsonReport['details'][number]['category']]>) => ({ period: { end: '2026-12-22T12:00:00' }, details: details.map(([sessionId, category]) => ({ sessionId, project: '-Users-alex-code-api', category, commitCount: 2, cost: 1 })) }) as unknown as YieldJsonReport

beforeEach(() => {
  id = 0
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getSessionWhy.mockResolvedValue(whySample())
  mocks.getSessionParts.mockResolvedValue([])
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks() })

describe('the list', () => {
  it('adds up what it shows, under the days, costliest first', async () => {
    await show([row({ cost: 2 }), row({ cost: 5 }), row({ cost: 3, startedAt: at(22), endedAt: at(22, 10) }), row({ cost: 0.5, startedAt: at(18) })])
    expect(title()).toBe('4 sessions in the last 7 days, $10.50 at API prices')
    expect([...document.querySelectorAll('.cb-over')].map(head => head.textContent)).toEqual(['Today1 session, $3.00', 'Yesterday2 sessions, $7.00', 'Friday, December 181 session, $0.50'])
    expect(names()).toEqual(['Session 3', 'Session 2', 'Session 1', 'Session 4'])
  })
  it('says that a day holds all a session cost since, when one ran on', async () => {
    const said = 'A session that ran over several days is under the first one, with all of its cost.'
    await show([row({ cost: 3, startedAt: at(22), endedAt: at(22, 10) }), row({ cost: 5, startedAt: at(21), endedAt: at(22, 9) })])
    expect(document.body.textContent).toContain(said)
    fireEvent.click(screen.getByRole('button', { name: 'By tool' }))
    expect(document.body.textContent).not.toContain(said)
    cleanup(); clearPolledMemo()
    await show([row({ startedAt: at(22), endedAt: at(22, 10) }), row({ startedAt: at(21), endedAt: at(21, 10) })])
    expect(document.body.textContent).not.toContain(said)
  })
  it('groups by tool and project, or not at all', async () => {
    await show([row({ provider: 'codex' }), row({ cost: 4, place: { key: 'web', name: 'web' } }), row({ cost: 2 })])
    const heads = () => [...document.querySelectorAll('.cb-over b')].map(head => head.textContent)
    fireEvent.click(screen.getByRole('button', { name: 'By tool' }))
    expect(heads()).toEqual(['Claude', 'Codex'])
    fireEvent.click(screen.getByRole('button', { name: 'By project' }))
    expect(heads()).toEqual(['web', 'api'])
    expect(line('Session 2').textContent).not.toContain('web')
    fireEvent.click(screen.getByRole('button', { name: 'No groups' }))
    expect(heads()).toEqual([])
    expect(names()).toEqual(['Session 2', 'Session 3', 'Session 1'])
  })
  it('sorts by a click on a column and says so', async () => {
    await show([row({ cost: 1, turns: 9 }), row({ cost: 2, turns: 3 })])
    const head = screen.getByRole('columnheader', { name: 'Prompts' })
    fireEvent.click(within(head).getByRole('button'))
    expect([names(), head.getAttribute('aria-sort')]).toEqual([['Session 1', 'Session 2'], 'descending'])
    fireEvent.click(within(head).getByRole('button'))
    expect([names(), head.getAttribute('aria-sort')]).toEqual([['Session 2', 'Session 1'], 'ascending'])
  })
  it('says what is estimated, free, without a price and not recorded', async () => {
    const free = { cost: 0, estimatedCost: undefined }
    await show([row({ estimatedCost: 1 } as Partial<SessionDrillRow>), row({ ...free, savingsUSD: 3 }), row({ ...free, models: ['Odd 1'] }), row({ ...free, models: ['Known'], cacheHitPercent: null, startedAt: 'broken' })], { unpriced: ['Odd 1'] })
    expect(['Session 1', 'Session 2', 'Session 3', 'Session 4'].map(name => cells(name).at(-1))).toEqual(['~$1.00', 'Free', 'No price', '$0.00'])
    expect(cells('Session 4').slice(1, 5)).toEqual(['Not recorded', '5', expect.any(String), 'Not recorded'])
    expect(title()).toContain('~$1.00')
    expect(document.querySelectorAll('.cb-over')[1]!.textContent).toContain('Without a date')
    expect([...document.querySelectorAll('.cb-over .cb-sub')].map(sum => sum.textContent)).toEqual(['3 sessions, ~$1.00', '1 session, $0.00'])
  })
  it('names no model for what Claude Code wrote in place of an answer', async () => {
    await show([row({ models: ['Opus 5.5', '<synthetic>'] }), row({ models: ['<synthetic>'] })])
    expect(line('Session 1').textContent).toContain('Opus 5.5')
    expect(document.body.textContent).not.toContain('synthetic')
  })
  it('says when the Overview counts more than the sessions add up to', async () => {
    await show([row({ cost: 90 })], { total: 100 })
    expect(document.body.textContent).toContain('$10.00')
    cleanup(); clearPolledMemo()
    await show([row({ cost: 99.5 })], { total: 100 })
    expect(document.body.textContent).not.toContain('$0.50')
    cleanup(); clearPolledMemo()
    await show([row({ cost: 90 }), row({ title: 'Fix login', cost: 4 })], { total: 100, query: 'login' })
    expect(document.querySelector('.cb-tile .cb-hint')!.textContent).not.toContain('$96.00')
  })
  it('shows the first ones, all of them on request, and the first ones again', async () => {
    await show(Array.from({ length: 200 }, () => row()))
    expect(names()).toHaveLength(120)
    fireEvent.click(screen.getByRole('button', { name: 'Show all 200' }))
    expect(names()).toHaveLength(200)
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
    expect(names()).toHaveLength(120)
    cleanup(); clearPolledMemo()
    await show(Array.from({ length: 120 }, () => row()))
    expect(screen.queryByRole('button', { name: /^Show / })).toBeNull()
  })
  it('finds sessions and says when there are none, with a way back', async () => {
    await show([row(), row({ title: 'Fix login' })], { query: 'login' })
    expect(names()).toEqual(['Fix login'])
    expect(title()).toBe('1 session found, $1.00 at API prices')
    cleanup(); clearPolledMemo()
    setCurrentLocale('fr')
    await show([row(), row({ title: 'Fix login' })], { query: 'login' })
    expect(title()).toMatch(/^1 session trouvée, /)
    setCurrentLocale('en')
    cleanup(); clearPolledMemo()
    await show([row()], { query: 'nothing like it' })
    expect(title()).toContain('nothing like it')
    fireEvent.click(screen.getByRole('button', { name: 'Clear the search' }))
    await waitFor(() => expect(names()).toHaveLength(1))
  })
  it('counts only the chosen part of a session and says so', async () => {
    const own = rowSample()
    await show([own], { filters: { ...EMPTY_FILTERS, categories: ['debugging'] } })
    expect(mocks.getSessions).not.toHaveBeenCalled()
    expect(cells('Handle every webhook once').at(-1)).toBe(`$${(own.cost * 0.6).toFixed(2)}of $${own.cost.toFixed(2)}`)
    expect(document.querySelector('.cb-tile .cb-hint')!.textContent).toContain('In full these sessions cost $1.40.')
    cleanup(); clearPolledMemo()
    await show([own], { filters: { ...EMPTY_FILTERS, categories: ['debugging', 'coding'] } })
    expect(cells('Handle every webhook once').at(-1)).toBe('$1.40')
    expect(document.querySelector('.cb-tile')!.textContent).not.toContain('In full')
    expect(document.querySelector('.cb-tile')!.textContent).toContain(`$${own.cost.toFixed(2)}`)
  })
  it('asks for a chosen day that lies outside the days of the page', async () => {
    await show([rowSample()], { filters: { ...EMPTY_FILTERS, days: ['2026-11-02'] }, range: { from: '2026-12-01', to: '2026-12-05' } })
    expect(mocks.getSessionsContributions).toHaveBeenCalledWith('week', 'all', { from: '2026-11-02', to: '2026-12-05' }, false, null)
  })
  it('lets someone choose one of their accounts', async () => {
    const identity = (hash: string) => ({ hash, label: `${hash}@example.com` }) as SessionDrillRow['identity']
    await show([row({ identity: identity('a') }), row({ identity: identity('b'), cost: 4 }), row()])
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: 'b' } })
    expect(names()).toEqual(['Session 2'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: '' } })
    expect(names()).toHaveLength(3)
  })
  it('compares with the Overview only what counts the same, and tells accounts of one name apart', async () => {
    const identity = (hash: string) => ({ hash, label: 'alex@example.com' }) as SessionDrillRow['identity'], hint = () => document.querySelector('.cb-tile .cb-hint')!.textContent
    await show([row({ identity: identity('abcd99') }), row({ identity: identity('ef0199'), cost: 4 })], { total: 20 })
    expect(hint()).toContain('$15.00 more')
    expect([...document.querySelectorAll('option')].map(option => option.textContent)).toEqual(['All accounts', 'alex@example.com (abcd)', 'alex@example.com (ef01)'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: 'ef0199' } })
    expect(hint()).not.toContain('more')
  })
  it('orders by the numbers it shows, with the unknown ones last', async () => {
    const child = row({ turns: 5 })
    await show([row({ title: 'A', turns: 6, cacheHitPercent: null, subagents: [child] as SessionDrillRow['subagents'] }), row({ title: 'B', turns: 5, cacheHitPercent: 40 }), row({ title: 'C', turns: 3, cacheHitPercent: 90, retained: { since: '2026-12-01' } as SessionDrillRow['retained'] })], { sort: 'turns' })
    fireEvent.click(screen.getByRole('button', { name: 'No groups' }))
    expect(names()).toEqual(['B', 'C', 'A'])
    fireEvent.click(screen.getByRole('button', { name: 'From cache' }))
    expect(names()).toEqual(['C', 'B', 'A'])
    expect([line('C').textContent!.includes('own file is gone'), line('B').textContent!.includes('own file is gone')]).toEqual([true, false])
  })
  it('keeps the list when a refresh fails, and shows the error when there is none', async () => {
    mocks.getSessions.mockRejectedValue({ kind: 'nonzero', message: 'broken pipe' })
    await show(null)
    await waitFor(() => expect(document.body.textContent).toContain('broken pipe'))
    expect(names()).toEqual([])
  })
  it('has no price for sessions whose price is unknown, not zero', async () => {
    const odd = () => row({ cost: 0, models: ['mystery-coder-9'], savingsUSD: 0 })
    const sums = () => [title(), document.querySelector('.cb-over .cb-sub')!.textContent]
    await show([odd(), odd()], { unpriced: ['mystery-coder-9'] })
    expect(sums()).toEqual(['2 sessions in the last 7 days, without a known price', '2 sessions, No price'])
    cleanup(); clearPolledMemo()
    await show([odd()], { unpriced: ['mystery-coder-9'], query: 'session' })
    expect(title()).toBe('1 session found, without a known price')
    cleanup(); clearPolledMemo()
    await show([odd(), row()], { unpriced: ['mystery-coder-9'] })
    expect(sums()).toEqual(['2 sessions in the last 7 days, $1.00 at API prices', '2 sessions, $1.00'])
    cleanup(); clearPolledMemo()
    await show([odd()], {})
    expect(sums()[0]).toBe('1 session in the last 7 days, $0.00 at API prices')
  })
  it('says why there is nothing, in the words of the other pages', async () => {
    await show([])
    expect([document.querySelector('header .cb-lead')!.textContent, document.querySelector('.cb-tile')]).toEqual(['Nothing here.', null])
  })
})

describe('what shipped', () => {
  const check = async (rows: SessionDrillRow[], result: YieldJsonReport, range = { from: `2026-12-0${++id % 9 + 1}`, to: '2026-12-22' }) => {
    mocks.getYield.mockResolvedValue(result)
    await show(rows, { range })
    expect(mocks.getYield).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Look for commits' }))
    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Result' })).toBeInTheDocument())
  }
  it('is looked up only on request, and then filters the list', async () => {
    const rows = [row(), row({ cost: 3 }), row({ cost: 2 }), row({ cost: 0.5 })]
    await check(rows, report([[rows[0]!.sessionId, 'productive'], [rows[1]!.sessionId, 'abandoned'], [rows[3]!.sessionId, 'ambiguous']]))
    expect(['Session 1', 'Session 2', 'Session 3', 'Session 4'].map(name => cells(name).at(-2))).toEqual(['Shipped', 'Not shipped', 'Not checked', 'Can\'t tell'])
    expect(screen.queryByRole('button', { name: /^Reverted/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not shipped 1' }))
    expect([names(), title()]).toEqual([['Session 2'], '1 session found, $3.00 at API prices'])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(names()).toHaveLength(4)
  })
  it('stands on the page of the session as well', async () => {
    const rows = [row()]
    await check(rows, report([[rows[0]!.sessionId, 'productive']]))
    fireEvent.click(screen.getByRole('button', { name: 'Session 1' }))
    await waitFor(() => expect(document.querySelector('.cb-figures')!.textContent).toContain('ResultShipped2 commits'))
  })
  it('is known from an earlier run of the app, with its date', async () => {
    const rows = [row(), row({ cost: 2 })]
    mocks.getSavedYield.mockResolvedValueOnce({ at: '2026-12-20T10:12:00', report: { ...report([[rows[0]!.sessionId, 'productive']]), period: { end: '2026-12-20T10:12:00' } } })
    await show(rows)
    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Result' })).toBeInTheDocument())
    expect(document.querySelector('.cb-tools')!.textContent).toContain('as of Dec 20, 10:12')
    expect(['Session 1', 'Session 2'].map(name => cells(name).at(-2))).toEqual(['Shipped', 'Not checked'])
    fireEvent.click(screen.getByRole('button', { name: 'Session 1' }))
    await waitFor(() => expect(document.querySelector('.cb-figures')!.textContent).toContain('ResultShipped2 commitsas of Dec 20, 10:12'))
    expect(mocks.getYield).not.toHaveBeenCalled()
  })
})

describe('opening', () => {
  it('goes to a session and back to the row it came from', async () => {
    const seen = vi.fn()
    await show([row(), row({ cost: 2 })], {}, seen)
    const scroller = document.querySelector('.body')!
    scroller.scrollTop = 340
    fireEvent.scroll(scroller)
    fireEvent.click(line('Session 1'))
    expect(seen).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { level: 2, name: 'Session 1' })).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(0)
    expect(document.activeElement?.textContent).toBe('All sessions')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(scroller.scrollTop).toBe(340)
    expect(document.activeElement?.textContent).toBe('Session 1')
    fireEvent.click(screen.getByRole('button', { name: 'forward' }))
    await screen.findByRole('heading', { level: 2, name: 'Session 1' })
    scroller.scrollTop = 900
    fireEvent.scroll(scroller)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(scroller.scrollTop).toBe(340)
  })
  it('lets someone go on typing a search that closed the session, from the first hit', async () => {
    await show([row(), row()])
    const scroller = document.querySelector('.body')!, field = screen.getByRole('textbox', { name: 'bar' })
    scroller.scrollTop = 340
    fireEvent.scroll(scroller)
    fireEvent.click(line('Session 1'))
    await screen.findByRole('heading', { level: 2, name: 'Session 1' })
    field.focus()
    fireEvent.change(field, { target: { value: 's' } })
    await waitFor(() => expect(names()).toHaveLength(2))
    expect([document.activeElement, scroller.scrollTop]).toEqual([field, 0])
  })
  it('keeps rows of one id apart, in the list and when one is opened', async () => {
    const twins = [1, 2, 3].map(cost => row({ sessionId: 'import', title: `Day ${cost}`, cost, startedAt: at(21, cost) }))
    const wrong = vi.spyOn(console, 'error').mockImplementation(() => {})
    await show([...twins, row({ sessionId: 'import', title: 'Day 4', cost: 4, startedAt: at(21, 3) })], {})
    expect(names()).toEqual(['Day 4', 'Day 3', 'Day 2', 'Day 1'])
    expect(new Set([...document.querySelectorAll<HTMLElement>('[data-session]')].map(name => name.dataset.session)).size).toBe(4)
    expect(wrong).not.toHaveBeenCalled()
    wrong.mockRestore()
    fireEvent.click(line('Day 1'))
    expect(await screen.findByRole('heading', { level: 2, name: 'Day 1' })).toBeInTheDocument()
    cleanup(); clearPolledMemo()
    // The same row when a newer one came before it.
    await show(twins, { open: `${sessionRowKey(twins[0]!)}\0${twins[2]!.startedAt}` })
    expect(await screen.findByRole('heading', { level: 2, name: 'Day 3' })).toBeInTheDocument()
    cleanup(); clearPolledMemo()
    // A link from another page knows only what they share.
    await show(twins, { open: sessionRowKey(twins[0]!) })
    expect(await screen.findByRole('heading', { level: 2, name: 'Day 1' })).toBeInTheDocument()
  })
  it('calls a helper whose session is not there a helper', async () => {
    await show([row({ sessionId: 'agent-a1', title: '', place: { key: 'k', name: 'shop' } }), row({ title: '', cost: 0.5, place: { key: 'k', name: 'shop' } })])
    expect(names()).toEqual(['Helper in shop', 'Claude in shop'])
  })
  it('opens the session of a helper by the key of the helper, and leaves a key that is gone', async () => {
    const child = row({ title: 'Child' }), parent = row({ title: 'Parent', subagents: [child] as SessionDrillRow['subagents'] })
    await show([parent], { open: `claude\0${child.project}\0${child.sessionId}` })
    expect(await screen.findByRole('heading', { level: 2, name: 'Parent' })).toBeInTheDocument()
    cleanup(); clearPolledMemo()
    await show([parent], { open: 'claude\0x\0gone' })
    await waitFor(() => expect(gone).toHaveBeenCalledTimes(1))
    expect(names()).toEqual(['Parent'])
  })
})


it('opens an imported session from the native list even without local activity', async () => {
  mocks.getSessions.mockResolvedValue([])
  const peer: Report = { id: 'm1', name: 'Desk', categories: ['sessions'], saved: 1, local: false,
    days: [{ date: '2026-12-21', rows: [{ kind: 'sessions', name: 'a'.repeat(64), start: at(21), end: at(21,10), ...numbers({calls:17,cost:9}) }] }] }
  render(<RemoteData.Provider value={[peer]}><Host /></RemoteData.Provider>)
  const link = await screen.findByText('Desk · Session · aaaaaaaa')
  fireEvent.click(link)
  await screen.findByText('Message sharing is off.')
  expect(mocks.getSessionWhy).not.toHaveBeenCalled()
})
