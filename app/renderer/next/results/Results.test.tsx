// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { EMPTY_FILTERS } from '../../lib/investigation'
import type { NavState } from '../../lib/navHistory'
import type { LinesReport, QuotaProvider, ResultsJson, StatusJson } from '../../lib/types'
import { Place } from '../place'
import { PlansPage } from '../plans/Plans'
import type { Pull, Pulls } from '../pulls/rules'
import { ResultsPage, type ResultsProps } from './Results'
import { evidenceOf, mergedOn, reportOf, sampleReport } from './sample'

type Heard = (event: { kind: string; provider?: string; done?: number; total?: number }) => void
const { bridge, heard } = vi.hoisted(() => ({
  heard: new Set<unknown>(),
  bridge: Object.fromEntries(['getResults', 'getSavedLines', 'getLines', 'stopLines', 'onProgress', 'getPlans', 'getQuota', 'getLimitHistory'].map(name => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>,
}))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const NOW = new Date(2026, 11, 22, 12).getTime(), AT = new Date(2026, 11, 22, 9, 5).toISOString()
const pullsOf = (rows: Pull[], over: Partial<Pulls> = {}): Pulls => ({ rows, distinctCost: 0, distinctSessions: rows.length, subagentSessions: 0, attributedCost: rows.reduce((sum, row) => sum + row.cost, 0), unattributedCost: 0, ...over })
const PULLS = [mergedOn(10, 5, 9, 1), mergedOn(12, 2, 4, 2), mergedOn(12, 9, 6, 3)]
const WORK: NonNullable<ResultsJson['months']> = [['2026-11', 'claude', 200, 0], ['2026-11', 'codex', 50, 0], ['2026-12', 'claude', 364.7, 0], ['2026-12', 'codex', 124.69, 0]]
const answer = (over: Partial<ResultsJson> = {}): ResultsJson => ({ pullRequests: pullsOf(PULLS), used: true, firstDay: '2026-10-01', months: WORK, ...over })
const plan = (provider: QuotaProvider['provider'], planLabel: string): QuotaProvider => ({ provider, connection: 'connected', primary: null, details: [], planLabel, footerLines: [], readAt: NOW })
const status = (tools: StatusJson['month']['tools'] = { claude: { cost: 364.7, calls: 90 }, codex: { cost: 124.69, calls: 20 } }, over: Partial<StatusJson> = {}): StatusJson => ({ currency: 'USD', today: { cost: 1, savings: 0, calls: 1 }, month: { cost: 489.39, savings: 0, calls: 110, tools }, ...over })

const go = vi.fn()
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })
async function show(over: Partial<ResultsProps> = {}) {
  const all: ResultsProps = { period: 'week', onNavigate: go, ...over }
  const view = render(<ResultsPage {...all} />)
  await settle()
  return { ...view, again: async (next: Partial<ResultsProps>) => { view.rerender(<ResultsPage {...all} {...next} />); await settle() } }
}
const click = async (name: RegExp | string) => { fireEvent.click(screen.getByRole('button', { name })); await settle() }
const text = () => document.body.textContent!
const titles = () => [...document.querySelectorAll('h2')].map(title => title.textContent)
const card = (title: RegExp) => screen.getByText(title, { selector: 'h2' }).closest<HTMLElement>('.cb-tile')!
const lines = () => document.querySelector('.cb-results-strata')!.closest<HTMLElement>('.cb-tile')!
const checkedAt = () => screen.getByText(/^as of/).textContent
const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => part.textContent))
const marks = (root: Element) => [...root.querySelectorAll('[data-mark]')].map(mark => mark.getAttribute('aria-label'))
const terms = () => Object.fromEntries([...document.querySelectorAll('.cb-terms > div')].map(term => [...term.children].map(part => part.textContent)))
const tip = () => document.querySelector('.cb-tip')!.textContent!
const checked = (report: LinesReport) => bridge.getSavedLines!.mockResolvedValue({ at: AT, report })
let width = 0

beforeEach(() => {
  stored.clear()
  clearPolledMemo()
  heard.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  width = 0
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  bridge.getResults!.mockResolvedValue(answer())
  checked(sampleReport())
  bridge.getLines!.mockResolvedValue(sampleReport())
  bridge.stopLines!.mockResolvedValue(undefined)
  bridge.onProgress!.mockImplementation((listener: Heard) => { heard.add(listener); return () => { heard.delete(listener) } })
  bridge.getPlans!.mockResolvedValue(status())
  bridge.getQuota!.mockResolvedValue([plan('claude', 'Max 5x'), plan('codex', 'Plus')])
  bridge.getLimitHistory!.mockResolvedValue([])
})
afterEach(() => { cleanup(); setCurrentLocale('en'); vi.useRealTimers(); vi.clearAllMocks(); vi.restoreAllMocks() })

describe('the figures', () => {
  it('say what came back, and what each number covers', async () => {
    await show()
    expect(figures()).toEqual([
      ['Lines still in your code', '83%', '330 of 400 lines, as of 09:05'],
      ['A merged pull request', '$5.00', 'On average in December'],
      ['Merged pull requests', '2', 'December so far, 0 in November'],
      ['Work your plans did', '$364.70', 'At API prices, December so far'],
      ['What those plans cost', '$100.00', 'Per month, for 1 of 2 plans'],
    ])
    expect(text()).toContain('All tools and projects on this computer')
  })

  it('leave out what nobody knows', async () => {
    bridge.getSavedLines!.mockResolvedValue(null)
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: null }))
    bridge.getQuota!.mockResolvedValue([])
    await show()
    expect(figures()).toEqual([])
    expect(document.querySelector('header .cb-figures')).toBeNull()
  })

  it('never call lines all there, or none of them, that are not', async () => {
    checked(reportOf({ '2026-12': { added: 10_000, left: [9_999] } }))
    const view = await show()
    expect(figures()[0]![1]).toBe('99%')
    view.unmount(); clearPolledMemo()
    checked(reportOf({ '2026-12': { added: 10_000, left: [1] } }))
    await show()
    expect(figures()[0]![1]).toBe('under 1%')
  })

  it('name the month of the last price, and a first month alone', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(11, 5, 9, 1), mergedOn(12, 5, 0, 2)]) }))
    const view = await show()
    expect(figures().slice(1, 3)).toEqual([['A merged pull request', '$9.00', 'On average in November'], ['Merged pull requests', '1', 'December so far, 1 in November']])
    view.unmount(); clearPolledMemo()
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(12, 5, 7, 2)]) }))
    await show()
    expect(figures()[2]).toEqual(['Merged pull requests', '1', 'December so far'])
  })
})

describe('the lines', () => {
  it('stand by the month they were written, each with what is left', async () => {
    await show()
    const own = lines()
    expect(titles()[0]).toBe('Lines from October changed the most, 60% are left')
    expect(marks(own)).toEqual(['October, 60%, 60 of 100 lines still there', 'December, 90%, 270 of 300 lines still there'])
    expect(own.querySelectorAll('svg path')).toHaveLength(2)
    expect(own.textContent).toContain('Lines still in your code, by the month they were written. A layer gets thinner when its lines are changed or removed')
    expect(checkedAt()).toBe('as of 09:05')
    expect(terms()).toEqual({ Counted: '3 commits in 2 repositories, from the last 12 months', 'How commits were found': '100% matched to a commit' })
    expect(within(own).queryByText('What is left out')).toBeNull()
    fireEvent.pointerEnter(own.querySelectorAll('path')[1]!)
    expect(tip()).toContain('December90%')
    expect(tip()).toContain('Still there270')
    expect(tip()).toContain('Changed or removed30')
    expect(tip()).toContain('300 lines written in 1 commit')
    expect(own.querySelectorAll('path')[0]).toHaveClass('dim')
    expect(own.querySelectorAll('path')[1]).not.toHaveClass('dim')
    fireEvent.pointerLeave(own.querySelectorAll('path')[1]!)
    expect(own.querySelector('.dim')).toBeNull()
  })

  it.each([[60, false], [1, true], [0, false]])('leave room for a share in words (%i of 1,000 lines left)', async (left, words) => {
    checked(reportOf({ '2026-10': { added: 1000, left: [900, 700, left] }, '2026-12': { added: 300, left: [270] } }))
    await show()
    expect(document.querySelector('.cb-results-strata')!.classList.contains('words')).toBe(words)
    expect(marks(lines())[0]).toBe(`October, ${words ? 'under 1' : left / 10}%, ${left} of 1,000 lines still there`)
  })

  it('draw each layer from the start of its month to the day of the check', async () => {
    await show()
    const [october, december] = [...document.querySelectorAll('.cb-results-strata path')].map(path => path.getAttribute('d')!)
    const right = (path: string) => [...path.matchAll(/([\d.]+),([\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)])
    expect(right(october!)[0]).toEqual([0, 260])
    expect(right(october!).map(([x]) => x)).toEqual([0, 373.5, 734.9, 1000, 1000, 734.9, 373.5, 0])
    expect(right(december!)[0]![0]).toBe(734.9)
    expect(right(december!)[1]![1]).toBeCloseTo(260 * (1 - 330 / 400), 0)
  })

  it('go by the arrow keys, with one stop of the Tab key', async () => {
    await show()
    const [first, second] = [...lines().querySelectorAll<HTMLElement>('[data-mark]')]
    expect([first!.tabIndex, second!.tabIndex]).toEqual([0, -1])
    act(() => first!.focus())
    fireEvent.keyDown(first!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    expect(tip()).toContain('December')
  })

  it('name no month when none stands out', async () => {
    checked(reportOf({ '2026-10': { added: 100, left: [90, 89, 88] }, '2026-12': { added: 300, left: [270] } }))
    await show()
    expect(titles()[0]).toBe('Lines still in your code, by the month they were written')
    expect(lines().querySelector('.cb-hint')!.textContent).toBe('A layer gets thinner when its lines are changed or removed')
  })

  it('are one bar in the first month', async () => {
    checked(reportOf({ '2026-12': { added: 300, left: [270] } }))
    await show()
    const own = card(/^What is left of the lines written in December$/)
    expect(own.querySelector('svg path')).toBeNull()
    expect(own.querySelector('.cb-legend')!.textContent).toMatch(/^Still there270, 90%Changed or removed30, 10%as of 09:05/)
    expect(own.textContent).toContain('Once the lines of two months are here')
  })

  it('say where they rest on time, once that is most of them', async () => {
    checked(sampleReport({ byEvidence: evidenceOf({ 'commit-call': { commits: 1, added: 160 }, 'time-window': { commits: 2, added: 240 } }) }))
    const view = await show()
    expect(terms()['How commits were found']).toBe('40% matched to a commit, 60% judged by time or related sessions. Most rest on the time alone, so lines a person wrote can be among them')
    view.unmount(); clearPolledMemo()
    checked(sampleReport({ byEvidence: evidenceOf({ 'commit-call': { commits: 1, added: 200 }, 'time-window': { commits: 2, added: 200 } }) }))
    await show()
    expect(terms()['How commits were found']).not.toContain('Most')
  })

  it('name what is not on main and what is left out', async () => {
    checked(sampleReport({ notOnMain: { commits: 1, added: 1_200 }, leftOut: { lines: 1, sessions: 2, commits: { others: 2, 'no-session': 3, mixed: 1, 'no-lines': 1, dropped: 0, 'no-main': 0, 'partial-clone': 0, gone: 1, unreadable: 0, unclear: 0, time: 4 } } }))
    await show()
    expect(terms()['Not on the main branch']).toBe('1,200 lines in 1 commit, not counted until they are merged')
    const left = screen.getByText('What is left out').closest('details')!
    expect(left.textContent).toContain('What can\'t be known never counts as removed.')
    expect([...left.querySelectorAll('li')].map(line => line.textContent)).toEqual([
      '1 line in lock files, copied-in packages, generated files or very large files, or that can\'t be told from what somebody else wrote',
      '2 commits that aren\'t known to be yours, made while a session ran or taken into a commit of yours', '3 commits that aren\'t known to be from a session, taken into a commit of yours',
      '1 commit with other work in it, as its message or an earlier check says, and git doesn\'t show whose line is whose',
      '1 commit that added no lines that count', '1 commit that is no longer there, or whose repository isn\'t',
      '4 commits in projects that are too large or were not reached in the time limit', '2 sessions that changed files, but don\'t say what they committed',
    ])
  })

  it.each([
    ['No session committed anything in the last 12 months', {}],
    ['Your sessions don\'t say what they committed', { leftOut: { sessions: 4 } }],
    ['The lines of your sessions can\'t be counted', { leftOut: { sessions: 4, commits: { gone: 2 } } }],
    ['The lines of your sessions can\'t be counted', { leftOut: { lines: 3 } }],
    ['The commits of your sessions added no lines that count', { leftOut: { lines: 9, sessions: 1, commits: { 'no-lines': 1, others: 4 } } }],
    ['The commits of your sessions added no lines that count', { leftOut: { lines: 2, commits: { 'no-session': 3, others: 1 } } }],
    ['No line committed while a session ran is known to be yours', { leftOut: { sessions: 1, commits: { others: 4 } } }],
    ['The commits of your sessions are not on the main branch yet', { notOnMain: { commits: 2, added: 9 }, leftOut: { commits: { gone: 2 } } }],
  ])('say so without a line: %s', async (title, over: { notOnMain?: LinesReport['notOnMain']; leftOut?: { lines?: number; sessions?: number; commits?: object } }) => {
    const none = reportOf({})
    checked({ ...none, ...over, leftOut: { ...none.leftOut, ...over.leftOut, commits: { ...none.leftOut.commits, ...over.leftOut?.commits } } })
    await show()
    expect(card(new RegExp(`^${title}$`)).textContent).toMatch(/The last 12 monthsas of 09:05/)
    expect(figures().map(([name]) => name)).not.toContain('Lines still in your code')
    expect(text()).not.toContain('0%')
  })
})

describe('the check', () => {
  const never = () => new Promise(() => {})
  const tick = (done: number, total: number, provider = 'lines') => act(() => { for (const listener of heard) (listener as Heard)({ kind: 'tick', provider, done, total }) })
  beforeEach(() => { bridge.getSavedLines!.mockResolvedValue(null) })

  it('runs only on a click, and the rest of the page is there before', async () => {
    await show()
    expect(bridge.getLines).not.toHaveBeenCalled()
    expect(card(/^How many of the lines/).textContent).toMatch(/changes nothing, and nothing leaves this computer/)
    expect(titles()).toHaveLength(3)
    await click('Count the lines')
    expect(bridge.getLines).toHaveBeenCalledTimes(1)
    expect(figures()[0]).toEqual(['Lines still in your code', '83%', '330 of 400 lines, as of 12:00'])
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
    expect(heard.size).toBe(0)
  })

  it('shows how far it is, and takes no steps of another reading for its own', async () => {
    bridge.getLines!.mockImplementation(never)
    await show()
    await click('Count the lines')
    expect(screen.getByText('Looking for the commits of your sessions')).toBeInTheDocument()
    tick(3, 4, 'claude')
    tick(0, 0)
    expect(document.querySelector('.cb-meter')).toBeNull()
    tick(6, 24)
    expect(screen.getByText('Reading the git history, 25% done')).toBeInTheDocument()
    expect(document.querySelector<HTMLElement>('.cb-meter i')!.style.getPropertyValue('--v')).toBe('25%')
  })

  it('goes on while another page is open, and once only', async () => {
    let done = (_: LinesReport) => {}
    bridge.getLines!.mockImplementation(() => new Promise(resolve => { done = resolve }))
    const view = await show()
    await click('Count the lines')
    view.unmount()
    await show()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    expect(bridge.stopLines).not.toHaveBeenCalled()
    await act(async () => { done(sampleReport()) })
    expect(figures()[0]![1]).toBe('83%')
    expect(bridge.getLines).toHaveBeenCalledTimes(1)
  })

  it('show again what is left out when one comes back to the page', async () => {
    const report = sampleReport()
    checked({ ...report, leftOut: { ...report.leftOut, lines: 5 } })
    const nav = (section: NavState['section']): NavState => ({ section, period: 'week', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: 60 })
    const [results, plans] = [nav('results'), nav('plans')]
    const at = (place: NavState) => <Place on nav={place} filter=""><div className="ct">{place === results && <ResultsPage period="week" onNavigate={go} />}</div></Place>
    const view = render(at(results)), details = () => document.querySelector('details')!
    await settle()
    expect(details().open).toBe(false)
    details().open = true
    fireEvent(details(), new Event('toggle'))
    view.rerender(at(plans))
    view.rerender(at(results))
    await settle()
    expect(details().open).toBe(true)
  })

  it('can be stopped, and keeps the answer before', async () => {
    let fail = (_: unknown) => {}
    checked(sampleReport())
    bridge.getLines!.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    await show()
    await click('Check again')
    expect(figures()[0]![1]).toBe('83%')
    await click('Stop')
    expect(bridge.stopLines).toHaveBeenCalledTimes(1)
    await act(async () => { fail({ kind: 'nonzero', message: 'stopped' }) })
    expect(text()).not.toContain('could not be read')
    expect(checkedAt()).toBe('as of 09:05')
  })

  it('says of an earlier check that it misses what changed since, until it runs again', async () => {
    checked(sampleReport())
    await show()
    expect(checkedAt()).toBe('as of 09:05')
    expect(lines().textContent).toContain("What changed since then isn't in it")
    await click('Check again')
    expect(checkedAt()).toBe('as of 12:00')
    expect(text()).not.toContain('What changed since')
  })

  it('takes no answer that comes after it was stopped', async () => {
    let answerNow = (_: LinesReport) => {}
    checked(sampleReport())
    bridge.getLines!.mockImplementation(() => new Promise(resolve => { answerNow = resolve }))
    await show()
    await click('Check again')
    await click('Stop')
    await act(async () => { answerNow(sampleReport({ added: 10, present: 1 })) })
    expect(figures()[0]![1]).toBe('83%')
  })

  it('says why it failed, and what an older command line tool lacks', async () => {
    bridge.getLines!.mockRejectedValue({ kind: 'nonzero', message: 'out of memory' })
    await show()
    await click('Count the lines')
    expect(card(/^How many of the lines/).textContent).toMatch(/could not be read: .*out of memory/)
    bridge.getLines!.mockRejectedValue({ kind: 'nonzero', message: 'error: unknown command \'lines\'' })
    await click('Check again')
    expect(card(/^How many of the lines/).textContent).toContain('The version on this computer can\'t send what the charts need')
    expect(text()).not.toContain('unknown command')
  })

  it('is asked anew under another project filter', async () => {
    bridge.getLines!.mockImplementation(never)
    await show()
    await click('Count the lines')
    checked(sampleReport())
    act(() => clearPolledMemo())
    await settle()
    expect(bridge.stopLines).toHaveBeenCalledTimes(1)
    expect(figures()[0]![1]).toBe('83%')
  })

  it('promises nothing while the last answer is looked up', async () => {
    bridge.getSavedLines!.mockImplementation(never)
    await show()
    expect(screen.queryByRole('button', { name: 'Count the lines' })).toBeNull()
    expect(titles()).toHaveLength(2)
  })

  it('stands without a kept answer when that can\'t be read', async () => {
    bridge.getSavedLines!.mockRejectedValue(new Error('no'))
    await show()
    expect(screen.getByRole('button', { name: 'Count the lines' })).toBeInTheDocument()
  })
})

describe('the merged pull requests', () => {
  it('show what one cost by month, and how many there were', async () => {
    await show()
    const own = card(/^A merged pull request cost \$5\.00 in December$/)
    expect(own.textContent).toContain('On average, each with all its work. $9.00 in October')
    expect(marks(own)).toEqual(['October, $9.00, 1 merged', 'November, 0 merged', 'December, $5.00, 2 merged'])
    expect([...own.querySelectorAll('small')].map(count => count.textContent)).toEqual(['1', '0', '2'])
    expect(own.textContent).toContain('Only merges your sessions on this computer saw are known, because GitHub is not asked')
    fireEvent.click(within(own).getByRole('button', { name: 'See all' }))
    expect(go).toHaveBeenCalledWith('pullRequests')
  })

  it('draw no line across a month without a merge', async () => {
    await show()
    const line = card(/^A merged/).querySelector('path')!.getAttribute('d')!
    expect(line.match(/M/g)).toHaveLength(2)
    expect(line).not.toContain('L')
    expect(card(/^A merged/).querySelectorAll('s')).toHaveLength(2)
  })

  it('write the amounts only where they fit, and under the dot where the line rises', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(10, 5, 9, 1), mergedOn(11, 2, 4, 2), mergedOn(12, 9, 6, 3)]) }))
    const view = await show()
    expect(card(/^A merged/).querySelector('em')).toBeNull()
    width = 400
    view.unmount()
    await show()
    expect([...card(/^A merged/).querySelectorAll('em')].map(amount => [amount.textContent, amount.className])).toEqual([['$9.00', ''], ['$4.00', 'under'], ['$6.00', '']])
  })

  it('go back to the last month that had one', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(10, 5, 9, 1), mergedOn(11, 5, 7, 2)]) }))
    await show()
    expect(card(/^A merged pull request cost \$7\.00 in November$/).textContent).toContain('$9.00 in October. None merged in December yet')
  })

  it('say a first month in words', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(12, 5, 7, 2)]) }))
    await show()
    const own = card(/^A merged pull request cost \$7\.00 in December$/)
    expect(own.querySelector('.cb-chart')).toBeNull()
    expect(own.textContent).toContain('1 merged in December. From the second month on, a chart shows how this changes')
  })

  it('count them without a price, and never as $0', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(11, 5, 0, 1), mergedOn(12, 5, 0, 2)]) }))
    await show()
    const own = card(/^Merged pull requests by month$/)
    expect(own.textContent).toContain('None of them has a known price')
    expect(marks(own)).toEqual(['November, 1 merged', 'December, 1 merged'])
    expect(own.textContent).not.toMatch(/\$|Under each month/)
    expect(figures().map(([name]) => name)).not.toContain('A merged pull request')
  })

  it('say how many are not in the average, or have no day', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([...PULLS, mergedOn(12, 5, 0, 7), mergedOn(12, 5, 3, 8, { mergedAt: null })]) }))
    await show()
    expect(card(/^A merged/).textContent).toContain('1 without a known price is not in the average. 1 was merged on a day that isn\'t known')
  })

  it('mark an estimate', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf([mergedOn(11, 5, 9, 1), mergedOn(12, 5, 7, 2, { approx: true })]) }))
    await show()
    expect(marks(card(/^A merged pull request cost ~\$7\.00 in December$/))).toEqual(['November, $9.00, 1 merged', 'December, ~$7.00, 1 merged'])
  })

  it('without one, and from an older command line tool', async () => {
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: null }))
    const view = await show()
    expect(card(/^No merged pull request in the last 12 months$/).textContent).toContain('GitHub is not asked')
    view.unmount(); clearPolledMemo()
    bridge.getResults!.mockResolvedValue(answer({ pullRequests: pullsOf(PULLS, { attributedCost: undefined }), months: null }))
    await show()
    expect(titles().filter(title => title === 'Update the command line tool to see charts here')).toHaveLength(1)
    expect(figures().map(([name]) => name)).toEqual(['Lines still in your code', 'Work your plans did', 'What those plans cost'])
  })
})

describe('the plans', () => {
  const own = () => [...document.querySelectorAll<HTMLElement>('.cb-tile')].at(-1)!

  it('compare this month alone, and name what is not compared', async () => {
    await show()
    expect(titles().at(-1)).toBe('Claude Max 5x did $264.70 more work than it costs')
    expect(own().textContent).toContain('$364.70 of work at API prices in December so far, against $100.00 for a whole month')
    expect(marks(own())).toEqual(['November, $200.00', 'December, $364.70, Price of a month $100.00'])
    expect(own().textContent).toContain('Earlier months show the work alone, because what you paid then isn\'t known here')
    expect(own().textContent).toContain('Counted here: all work of Claude Max 5x')
    expect(own().textContent).toContain('Without a price, so not compared: Codex Plus')
    fireEvent.click(within(own()).getByRole('button', { name: 'See plans' }))
    expect(go).toHaveBeenCalledWith('plans')
  })

  it('say how many of them did it when not all did', async () => {
    stored.set('codeburn.planPrices', JSON.stringify({ 'codex|plus': { amount: 200, currency: 'USD' } }))
    await show()
    expect(titles().at(-1)).toMatch(/^Together, your plans did .* more work than they cost$/)
    expect(own().textContent).toContain('One of 2 plans did at least its price in work so far')
  })

  it('say the same as the Plans page', async () => {
    stored.set('codeburn.planPrices', JSON.stringify({ 'codex|plus': { amount: 20, currency: 'USD' } }))
    await show()
    const work = figures().find(([name]) => name === 'Work your plans did')!, cost = figures().find(([name]) => name === 'What those plans cost')!
    expect([titles().at(-1), work[1], cost]).toEqual(['Together, your plans did $369.39 more work than they cost', '$489.39', ['What those plans cost', '$120.00', 'Per month, for 2 plans']])
    expect(own().textContent).not.toContain('did at least')
    cleanup()
    const asked = bridge.getPlans!.mock.calls[0]
    bridge.getPlans!.mockClear()
    clearPolledMemo()
    render(<PlansPage period="week" ready onConfigMutated={vi.fn()} />)
    await settle()
    expect(bridge.getPlans!.mock.calls[0]).toEqual(asked)
    expect(text()).toContain(work[1]!)
    expect(text()).toContain(cost[1]!)
  })

  it('are not praised for less, or for the same', async () => {
    bridge.getPlans!.mockResolvedValue(status({ claude: { cost: 40, calls: 9 } }))
    const view = await show()
    expect(titles().at(-1)).toBe('Claude Max 5x did $60.00 less work than it costs so far')
    view.unmount(); clearPolledMemo()
    bridge.getPlans!.mockResolvedValue(status({ claude: { cost: 100.4, calls: 9 } }))
    await show()
    expect(titles().at(-1)).toBe('Claude Max 5x did about as much work as it costs')
  })

  it('show the two side by side without earlier months', async () => {
    bridge.getResults!.mockResolvedValue(answer({ months: null }))
    await show()
    expect([...own().querySelectorAll('.cb-results-pair > div')].map(row => row.textContent)).toEqual(['Work at API prices$364.70', 'Price of a month$100.00'])
    expect(own().textContent).not.toContain('Earlier months')
  })

  it('draw no price beside work of other days', async () => {
    const start = new Date(2026, 11, 9).toISOString(), end = new Date(2027, 0, 9).toISOString()
    bridge.getPlans!.mockResolvedValue(status(undefined, { plans: { claude: { id: 'claude-max-5x', provider: 'claude', budget: 100, spent: 150, percentUsed: 150, status: 'over', projectedMonthEnd: 200, daysUntilReset: 10, periodStart: start, periodEnd: end } } }))
    await show()
    expect(own().textContent).toContain('$150.00 of work at API prices since each last renewed, against $100.00 for a whole month')
    expect(marks(own())).toEqual(['November, $200.00', 'December, $364.70'])
    expect(own().querySelector('.cb-results-work > i, .cb-stroke')).toBeNull()
  })

  it.each([
    ['No plan is known here to compare it with', [], undefined],
    ['Set the price of your plans on the Plans page to compare the two', [plan('codex', 'Plus')], undefined],
    ['None of your plans has work recorded here this month to compare', [plan('claude', 'Max 5x')], { codex: { cost: 5, calls: 1 } }],
  ])('leave the work of all tools when nothing can be compared: %s', async (why, quota, tools) => {
    bridge.getQuota!.mockResolvedValue(quota)
    if (tools) bridge.getPlans!.mockResolvedValue(status(tools))
    await show()
    expect(titles().at(-1)).toBe('Your work in December comes to $489.39 at API prices')
    expect(own().textContent).toContain(why)
    expect(marks(own())).toEqual(['November, $250.00', 'December, $489.39'])
    expect(figures().map(([name]) => name)).not.toContain('Work your plans did')
  })

  it('say when the plans or the work could not be read', async () => {
    bridge.getQuota!.mockRejectedValue({ kind: 'nonzero', message: 'no keychain' })
    const view = await show()
    expect(own().textContent).toContain('Your plans could not be read')
    view.unmount(); clearPolledMemo()
    bridge.getQuota!.mockResolvedValue([plan('claude', 'Max 5x')])
    bridge.getPlans!.mockRejectedValue({ kind: 'nonzero', message: 'ended with 1' })
    await show()
    expect(titles().at(-1)).toBe('Your work in December comes to $489.39 at API prices')
    expect(text()).not.toContain('No plan is known')
  })

  it('speak in the chosen currency, bars and price alike', async () => {
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    bridge.getPlans!.mockResolvedValue(status({ claude: { cost: 182.35, calls: 90 } }, { currency: 'EUR' }))
    await show()
    expect(titles().at(-1)).toBe('Claude Max 5x did €132.35 more work than it costs')
    expect(marks(own()).at(-1)).toBe('December, €182.35, Price of a month €50.00')
  })

  it('count hidden projects, and say so', async () => {
    await show({ filtered: true })
    expect(own().textContent).toContain('Hidden projects count here too, because a plan is paid for all of them')
    expect(text()).toContain('All tools on this computer, without the hidden projects')
  })
})

describe('the page', () => {
  it('reads the months once, and only when it is open', async () => {
    const view = await show()
    expect(bridge.getResults).toHaveBeenCalledTimes(1)
    view.unmount()
    await show()
    expect(bridge.getResults).toHaveBeenCalledTimes(1)
  })

  it('waits for the app, with the place of each card', async () => {
    await show({ ready: false })
    expect(bridge.getResults).not.toHaveBeenCalled()
    expect(document.querySelectorAll('.cb-ghost').length).toBeGreaterThanOrEqual(2)
  })

  it('says why the months could not be read, and tries again', async () => {
    bridge.getResults!.mockRejectedValueOnce({ kind: 'nonzero', message: 'out of memory' })
    await show()
    expect(card(/^Pull requests and plans could not be read$/).textContent).toContain('out of memory')
    expect(titles()[0]).toContain('Lines from October')
    await click('Try again')
    expect(titles()).toHaveLength(3)
  })

  it('keeps the older numbers when a refresh fails', async () => {
    const view = await show()
    bridge.getResults!.mockRejectedValue({ kind: 'nonzero', message: 'out of memory' })
    await view.again({ refreshToken: 1 })
    expect(screen.getByText(/out of memory/)).toHaveAttribute('role', 'status')
    expect(titles()).toHaveLength(3)
  })

  it('says it when nothing was ever used, but not while the first reading goes on', async () => {
    bridge.getResults!.mockResolvedValue(answer({ used: false, pullRequests: null, months: [] }))
    const view = await show()
    expect(titles()).toEqual([])
    expect(document.querySelector('.cb-lead')).not.toBeNull()
    view.unmount(); clearPolledMemo()
    bridge.getResults!.mockResolvedValue(answer({ used: false, pullRequests: null, months: [], hydration: { complete: false } as ResultsJson['hydration'] }))
    await show()
    expect(document.querySelector('.cb-lead')).toBeNull()
    expect(text()).not.toContain('No merged pull request')
  })

  it.each(LOCALES)('is whole in %s, without a key or a hole', async locale => {
    setCurrentLocale(locale)
    checked(sampleReport({ notOnMain: { commits: 1, added: 9 }, leftOut: { lines: 1, sessions: 2, commits: { others: 1, 'no-session': 1, mixed: 1, 'no-lines': 1, dropped: 1, 'no-main': 1, 'partial-clone': 2, gone: 1, unreadable: 2, unclear: 1, time: 4 } } }))
    await show({ filtered: true })
    expect(text()).not.toMatch(/next\.|undefined|NaN|[{}]/)
    expect(text()).not.toMatch(/[\u2013\u2014]/)
  })
})
