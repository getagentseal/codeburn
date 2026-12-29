// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetPolledMemo, clearPolledMemo } from '../../hooks/usePolled'
import { setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { CohortComparisonReport, CohortObservation, CompareJsonReport, ModelStats, PeriodDiffReport } from '../../lib/types'
import { Compare as OldModels } from '../../sections/Compare'
import { PeriodCompare as OldPeriods } from '../../sections/PeriodCompare'
import { ComparePage, type CompareProps } from './Compare'
import { compareSample, costsOf, editsOf, kindOf, modelOf, partOf, periodSample } from './sample'

const mocks = vi.hoisted(() => ({ getCompareModels: vi.fn(), getCompare: vi.fn(), getCompareCohortModels: vi.fn(), getCompareCohort: vi.fn(), getPeriodCompare: vi.fn(), getPeriodCompareSessions: vi.fn(), telemetryTrack: vi.fn() }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const TOOLS: Record<string, string> = { claude: 'Claude', codex: 'Codex' }, WORK: Record<string, string> = { coding: 'Coding', testing: 'Testing', docs: 'Docs' }
const go = vi.fn(), sessions = vi.fn(), onInspect = vi.fn()
const props = (over: Partial<CompareProps> = {}): CompareProps => ({ view: 'compare', period: 'month', provider: 'all', account: null, covers: null, nothing: 'Nothing here.', filtered: false, range: null, refreshToken: 0, ready: true, daily: [], toolName: id => TOOLS[id] ?? id, workName: key => WORK[key] ?? key, onInspect, ways: { go, sessions, day: vi.fn() }, ...over })
const tidy = (text: string | null | undefined) => (text ?? '').replaceAll('\u2011', '-').replaceAll('\u00a0', ' ')
const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => tidy(part.textContent)))
const figure = (name: string) => figures().find(([own]) => own === name)?.slice(1)
const titles = () => [...document.querySelectorAll('.cb-tile h2')].map(title => tidy(title.textContent))
const card = (title: string) => { const found = [...document.querySelectorAll<HTMLElement>('.cb-tile')].find(tile => tidy(tile.querySelector('h2')?.textContent) === title); if (!found) throw new Error(`no card "${title}" in ${titles().join(' | ')}`); return found }
const rows = (within: Element) => [...within.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent))
const notes = () => document.querySelector('.cb-compare-notes')?.textContent ?? ''
const press = (name: string | RegExp, within_: HTMLElement = document.body) => fireEvent.click(within(within_).getByRole('button', { name }))

async function models(report: CompareJsonReport | null = compareSample(), over: Partial<CompareProps> = {}, list: ModelStats[] = [modelOf('Opus'), modelOf('Sonnet', { calls: 400, cost: 50 }), modelOf('Haiku', { calls: 9 })]) {
  mocks.getCompareModels.mockResolvedValue(list)
  if (report) mocks.getCompare.mockResolvedValue(report)
  const view = render(<ComparePage {...props(over)} />)
  await waitFor(() => expect(document.querySelector('.cb-ghost')).toBeNull())
  return view
}
async function periods(report: PeriodDiffReport | null = periodSample(), over: Partial<CompareProps> = {}, saved?: Record<string, unknown>) {
  if (report) {
    mocks.getPeriodCompare.mockResolvedValue(report)
    const range = (side: 'A' | 'B') => ({ from: report[`range${side}`].from, to: report[`range${side}`].to })
    localStorage.setItem('codeburn.periodCompare.v1', JSON.stringify({ preset: 'custom', rangeA: range('A'), rangeB: range('B'), lens: 'projects', view: 'raw', ...saved }))
  }
  const view = render(<ComparePage {...props({ view: 'periods', ...over })} />)
  await waitFor(() => expect(document.querySelector('.cb-ghost')).toBeNull())
  return view
}

beforeEach(() => {
  localStorage.clear()
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 22, 17, 40))
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.telemetryTrack.mockResolvedValue(true)
  mocks.getPeriodCompareSessions.mockResolvedValue({ sessions: [] })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks() })

describe('the switch', () => {
  it('goes to the other question, which has its own place in the history', async () => {
    await models()
    expect(screen.getByRole('button', { name: 'Two models' }).getAttribute('aria-pressed')).toBe('true')
    press('Two models')
    expect(go).not.toHaveBeenCalled()
    press('Two periods')
    expect(go.mock.calls).toEqual([['periods']])
    cleanup()
    await periods()
    press('Two models')
    expect(go).toHaveBeenLastCalledWith('compare')
  })
})

describe('two models', () => {
  it('has the answer on shared work first', async () => {
    await models()
    // 200 prompts of coding and 100 of testing on both: (2 × 0.4 + 0.6) / 3 and (2 × 0.8 + 0.3) / 3.
    expect(figures()).toEqual([
      ['Cheaper for the same work', 'Opus', 'A typical prompt costs 26% less'],
      ['Same work on Opus', '$0.47', 'What a typical prompt costs'],
      ['Same work on Sonnet', '$0.63', 'What a typical prompt costs'],
      ['Work they share', '97%', 'of their prompts, in 2 of 3 kinds of work'],
      ['Less rework', 'Sonnet', 'On shared work, 77% against 91% of edits needed none'],
    ])
  })
  it('names no winner on thin, close or mixed work', async () => {
    const only = (...kinds: NonNullable<CompareJsonReport['prompts']>['kinds']) => compareSample({ categories: [], prompts: { ...compareSample().prompts!, kinds } })
    const first = async (report: CompareJsonReport) => { clearPolledMemo(); await models(report); const [figure] = figures(), title = titles()[0]; cleanup(); return [...figure!.slice(1), title] }
    expect(await first(only(kindOf('coding', costsOf(1, { sessions: 4 }), costsOf(2))))).toEqual(['Too few to compare', 'No kind of work has 5 sessions on both', 'Too little of the same work to compare what a prompt costs'])
    expect(await first(only(kindOf('coding', costsOf(1), costsOf(1.05))))).toEqual(['Neither', 'Less than 10% apart', 'Both cost about as much in the work they share'])
    expect(await first(only(kindOf('coding', costsOf(1), costsOf(2)), kindOf('docs', costsOf(4), costsOf(2, { prompts: 90 }))))).toEqual(['It varies', 'Each is cheaper for some of it', 'Each is cheaper in some of the work they share'])
    expect(await first(only(kindOf('coding', costsOf(1), costsOf(2)), kindOf('docs', costsOf(4), costsOf(4))))).toEqual(['Neither', 'About the same in most of the work', 'Opus is clearly cheaper in 1 of the 2 kinds of work they share'])
    expect(await first(only(kindOf('coding', costsOf(2), costsOf(1))))).toEqual(['Sonnet', 'A typical prompt costs 50% less', 'Sonnet is cheaper in the one kind of work they share'])
    expect(await first(only(...['coding', 'docs', 'testing'].map(kind => kindOf(kind, costsOf(1), costsOf(2)))))).toEqual(['Opus', 'A typical prompt costs 50% less', 'Opus is cheaper in all 3 kinds of work they share'])
  })
  it('does not say how many edits needed none where that would contradict it', async () => {
    await models(compareSample({ categories: [editsOf('coding', [50, 60], [50, 90]), editsOf('docs', [60, 80], [60, 80])] }))
    expect(figure('Less rework')).toEqual(['Neither', 'About the same in most of the work'])
  })
  it('has one row for each kind of work, the better one bold, and opens its sessions', async () => {
    await models()
    const kinds = card('Each is cheaper in some of the work they share')
    expect([...kinds.querySelectorAll('.cb-row')].map(row => tidy(row.textContent))).toEqual(['Coding100 and 100 prompts$0.40$0.80', 'Testing50 and 50 prompts$0.30$0.60'])
    expect([...kinds.querySelectorAll('.best')].map(best => best.textContent)).toEqual(['$0.40', '$0.30'])
    expect(kinds.textContent).toContain('Under 5 sessions on one of them: Docs.')
    press(/^Coding, Opus/, kinds)
    // By the names the sessions carry, which the comparison itself doesn't send.
    expect(sessions.mock.calls[0]![0]).toMatchObject({ models: ['Opus', 'Sonnet'], categories: ['coding'] })
  })
  it('says that a prompt costs what its helpers cost as well, and how much of theirs is left out', async () => {
    await models()
    const name = 'Each is cheaper in some of the work they share', left = 'are not counted: no record says which prompt started them.'
    expect(card(name).textContent).toContain('What a typical prompt costs, helpers it started included')
    expect(card(name).textContent).not.toContain(left)
    cleanup()
    clearPolledMemo()
    await models(compareSample({ prompts: { ...compareSample().prompts!, unplaced: 2.25 } }))
    expect(card(name).textContent).toContain(`Helpers that cost $2.25 ${left}`)
    press('Edits without rework')
    expect(card('Sonnet needs less rework in both kinds of work they share').textContent).not.toContain(left)
  })
  it('compares rework in points, from 20 edits on both', async () => {
    await models()
    press('Edits without rework')
    const kinds = card('Sonnet needs less rework in both kinds of work they share')
    expect([...kinds.querySelectorAll('.cb-row')].map(row => tidy(row.textContent))).toEqual(['Coding60 and 50 edits80%92%', 'Testing30 and 25 edits70%90%'])
    expect(kinds.textContent).toContain('Under 20 edits on one of them: Docs.')
  })
  it('shows how much there is where nothing can be compared', async () => {
    await models(compareSample({ categories: [], prompts: { ...compareSample().prompts!, kinds: [kindOf('docs', costsOf(1, { sessions: 1 }), costsOf(1, { sessions: 9 })), kindOf('coding', costsOf(1, { sessions: 3 }), costsOf(1, { sessions: 4 }))] } }))
    expect(rows(card('Too little of the same work to compare what a prompt costs'))).toEqual([['Coding', '3 sessions', '4 sessions'], ['Docs', '1 session', '9 sessions']])
    expect(figure('Work they share')).toEqual(['0%', 'of their prompts, in 0 of 2 kinds of work'])
  })
  it('never compares the cost of a model without a price', async () => {
    const sample = compareSample(), none = costsOf(null, { prompts: 0, sessions: 0, unpriced: 40 })
    await models({ ...sample, modelB: { ...sample.modelB, cost: 0 }, prompts: { ...sample.prompts!, kinds: sample.prompts!.kinds.map(kind => ({ ...kind, b: none })), sessions: { ...sample.prompts!.sessions, b: { count: 0, list: [] } } } })
    expect(figures()).toEqual([['Cheaper for the same work', 'No price', 'CodeBurn knows no price for Sonnet'], ['Less rework', 'Sonnet', expect.any(String)]])
    expect(titles().slice(0, 3)).toEqual(['Sonnet needs less rework in both kinds of work they share', 'All they did, whatever the work', 'What a prompt cost in each session'])
    expect((screen.getByRole('button', { name: 'Cost per prompt' }) as HTMLButtonElement).disabled).toBe(true)
    expect(card('All they did, whatever the work').textContent).not.toContain('Cost')
    expect(card('What a prompt cost in each session').textContent).toContain('Sonnet No price')
    press('More detail', card('All the numbers'))
    expect(rows(card('All the numbers'))[0]).toEqual(['Cost at API prices', '$100.00', 'No price'])
  })
  it('puts all they did side by side without calling one better', async () => {
    await models()
    const all = card('100 calls cost $10.00 on Opus and $12.50 on Sonnet')
    expect([...all.querySelectorAll('.cb-row')].map(row => tidy(row.textContent!.replace(row.querySelector('small')?.textContent ?? '', '')))).toEqual(['Cost of 100 calls$10.00$12.50', 'Cost of an edit$0.30$0.60', 'Edits without rework80%90%', 'Retries for 100 edits1020', 'Input from cache60%80%', 'Tokens written per call1K2K', 'Tools used per prompt34'])
    expect(all.querySelector('.best')).toBeNull()
    expect([...all.querySelectorAll('.cb-row small')].map(hint => hint.textContent)).toEqual(['What a prompt with an edit cost on average', 'Edits that weren\'t done again. It doesn\'t prove that they were right', 'How often work on an edit started over', 'The part of the input that was read from the cache, at a lower price'])
  })
  it('shows what the old page shows', async () => {
    const report = compareSample()
    await models(report)
    press('More detail', card('All the numbers'))
    const own = rows(card('All the numbers')), all = card('100 calls cost $10.00 on Opus and $12.50 on Sonnet').textContent!
    cleanup()
    render(<OldModels period="month" provider="all" />)
    await screen.findByText('Performance')
    const old = tidy(document.body.textContent)
    // Both write the same numbers; only the cost of one call became the cost of 100.
    for (const [text, shown] of [['80%', all], ['90%', all], ['$0.60', all], ['$0.30', all], ['60%', all], ['1,000', own.flat().join(' ')], ['400', own.flat().join(' ')], ['5%', own.flat().join(' ')]] as const) { expect(shown).toContain(text); expect(old, text).toContain(text) }
    expect(old).toContain('$0.10')
    expect(own[0]).toEqual(['Cost at API prices', '$100.00', '$50.00'])
  })
  it('has a dot for every session that opens it, and names the average', async () => {
    await models()
    const lanes = card('On average, a prompt costs $0.71 on Opus, $0.83 on Sonnet'), dots = within(lanes).getAllByRole('button')
    expect(dots).toHaveLength(12)
    expect(dots.filter(dot => dot.tabIndex === 0)).toHaveLength(1)
    fireEvent.click(within(lanes).getByRole('button', { name: 'Session b5, Sonnet, Dec 15, $1.20 per prompt' }))
    expect(sessions.mock.calls[0]![1]).toBe('claude\0/work/api\0b5')
  })
  it('says when not every session is drawn', async () => {
    const sample = compareSample()
    sample.prompts!.sessions.a.count = 700
    await models(sample)
    expect(document.body.textContent).toContain('The newest 12 of 706 are drawn.')
  })
  it('says whether they were used for the same work', async () => {
    await models()
    expect(card('They were used for much the same work')).toBeTruthy()
    cleanup(); clearPolledMemo()
    await models(compareSample({ prompts: { ...compareSample().prompts!, kinds: [kindOf('coding', costsOf(1, { prompts: 90 }), costsOf(1, { prompts: 10 })), kindOf('docs', costsOf(1, { prompts: 10 }), costsOf(1, { prompts: 90 }))] } }))
    expect(within(card('They were used for different work')).getByRole('img', { name: 'Coding, Opus 90%, Sonnet 10%' })).toBeTruthy()
  })
  it('asks for the chosen days, remembers the two and tells of a pair once', async () => {
    const range = { from: '2026-12-01', to: '2026-12-05' }
    const { rerender } = await models(compareSample(), { range })
    expect(mocks.getCompare.mock.calls).toEqual([['month', 'all', 'claude-opus', 'claude-sonnet', range, null]])
    press('Swap the models')
    await waitFor(() => expect(mocks.getCompare).toHaveBeenLastCalledWith('month', 'all', 'claude-sonnet', 'claude-opus', range, null))
    fireEvent.change(screen.getByLabelText('Second model'), { target: { value: 'claude-haiku' } })
    await waitFor(() => expect(mocks.getCompare).toHaveBeenLastCalledWith('month', 'all', 'claude-sonnet', 'claude-haiku', range, null))
    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledTimes(3))
    mocks.getCompare.mockResolvedValue(compareSample({ modelA: modelOf('Sonnet', { totalTurns: 777 }) }))
    rerender(<ComparePage {...props({ range, refreshToken: 1 })} />)
    press('More detail', card('All the numbers'))
    await screen.findByText('777')
    expect(mocks.telemetryTrack.mock.calls.at(-1)).toEqual(['compare_view', { modelA: 'claude-sonnet', modelB: 'claude-haiku' }])
    expect(mocks.telemetryTrack).toHaveBeenCalledTimes(3)
    cleanup(); clearPolledMemo()
    await models()
    expect((screen.getByLabelText('First model') as HTMLSelectElement).value).toBe('claude-sonnet')
    expect((screen.getByLabelText('Second model') as HTMLSelectElement).value).toBe('claude-haiku')
    expect(within(screen.getByLabelText('Second model')).getByRole('option', { name: 'Sonnet, 400 calls' })).toHaveProperty('disabled', true)
  })
  it('says when there are not two', async () => {
    await models(null, {}, [modelOf('Opus')])
    expect(document.body.textContent).toContain('Only Opus was used in these days')
    cleanup(); clearPolledMemo()
    await models(null, { filtered: true }, [modelOf('Opus')])
    expect(document.body.textContent).toContain('Only Opus matches in these days, so there is nothing to compare it with. Choose more days or remove a filter.')
    cleanup(); clearPolledMemo()
    await models(null, {}, [])
    expect(document.body.textContent).toContain('Nothing here.')
    expect(mocks.getCompare).not.toHaveBeenCalled()
  })
  it('works with an older command line tool, which sends no prompts', async () => {
    await models(compareSample({ prompts: undefined }), {}, [modelOf('', { model: 'opus-id', name: undefined }), modelOf('', { model: 'sonnet-id', name: undefined })])
    expect(document.body.textContent).toContain('Update the command line tool to see what a prompt costs here.')
    expect(figures().map(([name]) => name)).toEqual(['Less rework'])
    expect(titles()).toEqual(['sonnet-id needs less rework in both kinds of work they share', '100 calls cost $10.00 on opus-id and $12.50 on sonnet-id', 'Compare only edits that are alike', 'All the numbers'])
  })
  it('says what went wrong, and keeps what it had', async () => {
    const { rerender } = await models()
    mocks.getCompare.mockRejectedValue(new Error('gone'))
    rerender(<ComparePage {...props({ refreshToken: 1 })} />)
    await screen.findByText(/^The last update didn't work/)
    expect(figure('Work they share')![0]).toBe('97%')
    cleanup(); clearPolledMemo()
    mocks.getCompareModels.mockRejectedValue(new Error('gone'))
    render(<ComparePage {...props()} />)
    await waitFor(() => expect(document.querySelector('.cb-ghost')).toBeNull())
    expect(figures()).toEqual([])
    expect(screen.getByRole('button', { name: 'Two periods' })).toBeTruthy()
  })
  it.each([['while the app stayed open', () => {}], ['before the app was started again', __resetPolledMemo]])('shows what it had from another day %s, but asks only about models these days have', async (_, between) => {
    await models(compareSample(), { period: 'week' })
    cleanup()
    between()
    vi.setSystemTime(new Date(2026, 11, 26, 9, 0))
    let answer = (_list: ModelStats[]) => {}
    mocks.getCompareModels.mockReturnValue(new Promise<ModelStats[]>(done => { answer = done }))
    mocks.getCompare.mockClear()
    render(<ComparePage {...props({ period: 'week' })} />)
    expect(figure('Work they share')![0]).toBe('97%')
    expect(mocks.getCompare).not.toHaveBeenCalled()
    answer([modelOf('Opus'), modelOf('Haiku')])
    await waitFor(() => expect(mocks.getCompare.mock.calls).toEqual([['week', 'all', 'claude-opus', 'claude-haiku', undefined, null]]))
  })
  it('waits until the app can ask', () => {
    render(<ComparePage {...props({ ready: false })} />)
    expect(document.querySelectorAll('.cb-ghost').length).toBe(3)
    expect(mocks.getCompareModels).not.toHaveBeenCalled()
  })
})

describe('edits that are alike', () => {
  let n = 0
  const edit = (model: string, session: string, costUSD: number, contextProxyTokens: number, over: Partial<CohortObservation> = {}): CohortObservation => ({ sessionId: session, provider: 'claude', project: '/work/api', timestamp: `2026-12-1${n++ % 9}T09:00:00`, category: 'coding', model, costUSD, costKnown: true, retries: 0, oneShot: true, inputTokens: 10, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 0, contextProxyTokens, tokensReported: true, ...over })
  const side = (model: string, observations: CohortObservation[], median: number | null, sessionCount: number) => ({
    model, label: model, observations, exclusions: { multiModelTurnCount: 2, combinedMultiModelCostUSD: 3, noBehavioralModelTurns: 0 },
    stats: { model, label: model, observationCount: observations.length, distinctSessionCount: sessionCount, retryCount: 0, retryRate: 0.05, oneShotCount: 1, oneShotRate: 90, costKnownCount: observations.length, unknownCostCount: 0, costMedian: median, costP90: 2, costMean: 1, costHistogram: { edges: [], counts: [] }, volume: { outputMedian: 10, outputP90: 10, inputMedian: 10, inputP90: 10, contextProxyMedian: 10, contextProxyP90: 10, missingMeasureCount: 0 } },
  })
  const cohort = (): CohortComparisonReport => ({
    kind: 'cohort-comparison', period: { label: '', provider: 'all' }, selection: { projects: [], category: null, from: null, to: null }, conventions: { percentile: '', contextProxy: '', attribution: '' },
    modelA: side('Opus', Array.from({ length: 6 }, (_, i) => edit('Opus', `a${i}`, 1 + i, (i + 1) * 1000)), 1, 6), modelB: side('Sonnet', Array.from({ length: 6 }, (_, i) => edit('Sonnet', `b${i}`, 2 + i, (i + 1) * 1000)), 2, 6),
  })
  const open = async (report = cohort()) => {
    mocks.getCompareCohortModels.mockResolvedValue({ kind: 'cohort-facets', models: [], projects: [{ id: '/work/api', project: 'api', projectPath: '/work/api', sessions: 3, costUSD: 1 }], categories: [{ id: 'coding', label: 'Coding' }] })
    mocks.getCompareCohort.mockResolvedValue(report)
    await models()
    const own = card('Compare only edits that are alike')
    expect(mocks.getCompareCohort).not.toHaveBeenCalled()
    press('More detail', own)
    await waitFor(() => expect(own.querySelector('table, .cb-empty')).not.toBeNull())
    return own
  }
  it('is read only when it is opened, for the chosen project and kind of work', async () => {
    const own = await open()
    expect(mocks.getCompareCohort).toHaveBeenLastCalledWith('month', 'all', 'claude-opus', 'claude-sonnet', undefined, undefined, undefined, false, null)
    expect(own.querySelector('h3')!.textContent).toBe('On these edits Opus costs less, $1.00 against $2.00')
    expect(own.textContent).toContain('Left out because several models worked on them: 2 edits ($3.00).')
    fireEvent.change(within(own).getByLabelText('Project'), { target: { value: '/work/api' } })
    fireEvent.change(within(own).getByLabelText('Kind of work'), { target: { value: 'coding' } })
    await waitFor(() => expect(mocks.getCompareCohort).toHaveBeenLastCalledWith('month', 'all', 'claude-opus', 'claude-sonnet', undefined, ['/work/api'], 'coding', false, null))
  })
  it('counts one size anew and says too little is too little', async () => {
    const own = await open()
    fireEvent.change(within(own).getByLabelText('Size'), { target: { value: 'small' } })
    expect(rows(own)[0]).toEqual(['Edits compared', '2', '2'])
    expect(own.querySelector('h3')!.textContent).toBe('Too few sessions to say which costs less: 2 sessions and 2 sessions')
    expect(own.textContent).toContain('Of another size: 8 edits.')
    expect(own.querySelectorAll('[data-mark]')).toHaveLength(0)
  })
  it('lists the sessions behind it, the costliest first, and opens one', async () => {
    const own = await open(), list = () => [...own.querySelectorAll('.cb-list .cb-row')]
    expect(list()).toHaveLength(8)
    expect(list()[0]!.textContent).toMatch(/^Session b5api, Dec 1\d, 1 editSonnet\$7\.00$/)
    fireEvent.click(list()[0]!)
    expect(sessions.mock.calls[0]![1]).toBe('claude\0/work/api\0b5')
    press('Show all 12', own)
    expect(list()).toHaveLength(12)
  })
  it('counts what helpers edited in the session that started them, and opens that one', async () => {
    const report = cohort()
    report.modelA.observations.slice(1, 4).forEach(edit => { edit.listed = { project: '/work/app', sessionId: 'a0' } })
    Object.assign(report.modelA.observations[0]!, { project: '/work/app' })
    const own = await open(report)
    expect(rows(own)[1]).toEqual(['Sessions they are from', '3', '6'])
    expect(own.querySelector('h3')!.textContent).toBe('Too few sessions to say which costs less: 3 sessions and 6 sessions')
    fireEvent.click(own.querySelector('.cb-list .cb-row')!)
    expect(sessions.mock.calls[0]![1]).toBe('claude\0/work/app\0a0')
  })
  it('is read once the list from another day is replaced', async () => {
    await models()
    cleanup()
    vi.setSystemTime(new Date(2026, 11, 23, 9, 0))
    let answer = (_list: ModelStats[]) => {}
    mocks.getCompareModels.mockReturnValue(new Promise<ModelStats[]>(done => { answer = done }))
    mocks.getCompareCohortModels.mockResolvedValue({ kind: 'cohort-facets', models: [], projects: [], categories: [] })
    mocks.getCompareCohort.mockResolvedValue(cohort())
    render(<ComparePage {...props()} />)
    press('More detail', card('Compare only edits that are alike'))
    await waitFor(() => expect(mocks.getCompareCohortModels).toHaveBeenCalled())
    expect(mocks.getCompareCohort).not.toHaveBeenCalled()
    answer([modelOf('Opus'), modelOf('Sonnet', { calls: 400, cost: 50 })])
    await waitFor(() => expect(mocks.getCompareCohort).toHaveBeenCalledTimes(1))
  })
  it('says when no edit matches', async () => { expect((await open({ ...cohort(), modelA: side('Opus', [], null, 0), modelB: side('Sonnet', [], null, 0) })).textContent).toContain('No edits match.') })
})

describe('two periods', () => {
  it('has the figures of the chosen one beside the other', async () => {
    await periods()
    expect(figures()).toEqual([['Cost at API prices', '$160.00', '+60% from $100.00'], ['Sessions', '20', '+100% from 10'], ['Model calls', '2,500', '+150% from 1,000'], ['Cost of 100 calls', '$6.40', '−36% from $10.00'], ['Project up the most', 'api', '+$80.00 from $40.00']])
    expect(notes()).toBe('')
    expect(titles()).toEqual(['More sessions raised the cost the most', 'Above the other period from start to end', 'Both periods in numbers', 'api is up $80.00', 'The costliest sessions behind api', 'Every call in both periods has a known price'])
  })
  it('calls a change of less than one percent about the same', async () => {
    await periods(periodSample({ calls: 1000 }, { calls: 1007 }))
    expect(figures()[2]).toEqual(['Model calls', '1,007', '1,000 in the other period'])
    expect(rows(card('Both periods in numbers')).find(row => row[0] === 'Model calls')).toEqual(['Model calls', '1,000', '1,007', 'about the same'])
  })
  it('adds up to what the old page shows', async () => {
    const report = periodSample({ estimated: 50 }, {}, { projects: [partOf('/work/api', 40, 120), partOf('/work/web', 60, 40)] })
    await periods(report)
    const numbers = rows(card('Both periods in numbers')), movers = [...card('api is up $80.00').querySelectorAll('.cb-list .r')].map(cell => cell.textContent).slice(1)
    cleanup()
    render(<OldPeriods provider="all" />)
    await screen.findByText('What changed, biggest movers')
    const totals = screen.getByLabelText('Totals difference').textContent!
    for (const text of ['$100.00', '$160.00', '1,000', '2,500']) { expect(numbers.flat().join(' ')).toContain(text); expect(totals).toContain(text) }
    expect(movers).toEqual(['+$80.00', '−$20.00'])
    for (const text of movers) expect(document.body.textContent).toContain(text)
    expect(numbers[0]).toEqual(['Cost at API prices', '~$100.00', '$160.00', '+60%'])
  })
  it('compares averages where one is longer, and never totals', async () => {
    await periods(periodSample({ range: ['2026-12-01', '2026-12-14'], cost: 140, sessions: 14, calls: 1400 }))
    expect(notes()).toBe('One has 7 days, the other 14 days, so averages for a day are compared.')
    expect(figures().map(row => row[2])).toEqual(['$22.86 a day, +129% from $10.00', '2.9 a day, +186% from 1', '357 a day, +257% from 100', '−36% from $10.00', '+$13.14 a day from $4.00'])
    const numbers = rows(card('Both periods in numbers'))
    expect(numbers.filter(row => row[3]).map(row => [row[0], row[3]])).toEqual([['Cost per day', '+129%'], ['Cost of 100 calls', '−36%'], ['Input from cache', 'about the same']])
    expect((screen.getByRole('button', { name: 'Cost' }) as HTMLButtonElement).disabled).toBe(true)
    expect(titles()).toContain('api is up $13.14 a day')
  })
  it('leaves today out of an average day and names no fall while it goes on', async () => {
    await periods(periodSample({ range: ['2026-12-09', '2026-12-15'] }, { range: ['2026-12-16', '2026-12-22'], cost: 60, calls: 400, sessions: 5, days: [9, 9, 9, 9, 9, 9, 6] }))
    expect(notes()).toBe('Today isn\'t over, so the cost per day leaves it out.')
    expect(figures().map(row => row[2])).toEqual(['$9.00 a day, −37% from $14.29', '10 in the other period', '1,000 in the other period', '+50% from $10.00', '+$5.00 from $40.00'])
    expect(titles()[0]).toBe('From one cost to the other')
    expect(titles()).toContain('What changed')
  })
  it('takes the day they were read for the one that is not over, until they are read again', async () => {
    const open = periodSample({ range: ['2026-12-09', '2026-12-15'], cost: 70 }, { range: ['2026-12-16', '2026-12-22'], cost: 66, days: [11, 11, 11, 11, 11, 11, 0] })
    const view = await periods(open)
    expect(notes()).toContain("Today isn't over")
    const before = figures()
    view.unmount()
    vi.setSystemTime(new Date(2026, 11, 23, 9))
    mocks.getPeriodCompare.mockReturnValue(new Promise(() => {}))
    render(<ComparePage {...props({ view: 'periods' })} />)
    expect([figures(), notes()]).toEqual([before, "December 22 wasn't over when this was read, so the cost per day leaves it out."])
  })
  it('holds the running totals together up to yesterday', async () => {
    await periods(periodSample({ range: ['2026-12-09', '2026-12-15'], cost: 70 }, { range: ['2026-12-16', '2026-12-22'], cost: 66, days: [11, 11, 11, 11, 11, 11, 0] }))
    expect(titles()).toContain('Above the other period from start to end')
  })
  it('names the project that went the way the cost went, and none where there is only one', async () => {
    const projects = [partOf('/work/api', 100, 10), partOf('/work/web', 10, 80), partOf('/work/docs', 5, 0)]
    await periods(periodSample({ cost: 115 }, { cost: 90 }, { projects }))
    expect(figure('Project down the most')).toEqual(['api', '−$90.00 from $100.00'])
    cleanup(); clearPolledMemo()
    await periods(periodSample({ cost: 115 }, { cost: 190 }, { projects: [partOf('/work/api', 100, 10), partOf('/work/web', 15, 80), partOf('', 0, 100)] }))
    expect(figure('Project up the most')).toEqual(['web', '+$65.00 from $15.00'])
    cleanup(); clearPolledMemo()
    await periods(periodSample({}, {}, { projects: projects.slice(0, 1) }))
    expect(figures()).toHaveLength(4)
  })
  it('has no average for a period of today alone', async () => {
    await periods(periodSample({ range: ['2026-12-21', '2026-12-21'] }, { range: ['2026-12-22', '2026-12-22'], cost: 60 }))
    expect(figure('Cost at API prices')).toEqual(['$60.00', 'so far'])
    expect(rows(card('Both periods in numbers')).map(row => row[0])).not.toContain('Cost per day')
    expect(titles()).not.toContain('The cost as it added up')
  })
  it('holds nothing against days without a record', async () => {
    await periods(periodSample({ range: ['2026-04-01', '2026-04-07'], cost: 0, sessions: 0, calls: 0 }))
    expect(notes()).toBe('CodeBurn knows nothing from before May 18, so there is nothing to hold against in this period: Apr 1 to Apr 7.')
    expect(figures().map(row => row[2])).toEqual(['', '', '', ''])
    expect(document.body.textContent).not.toMatch(/\d%? from|\+\d|New(?! input)/)
    expect(rows(card('Both periods in numbers')).every(row => row[1] === 'Not recorded' && row[3] === '')).toBe(true)
    expect(titles()).not.toContain('From one cost to the other')
    expect([...card('Where the cost went').querySelectorAll('.cb-list .r')].map(cell => cell.textContent)).toEqual(['Cost', '$120.00', '$40.00'])
  })
  it('has no percentage against days on which nothing was used', async () => {
    await periods(periodSample({ cost: 0, sessions: 0, calls: 0 }))
    expect(notes()).toBe('')
    expect(figures().map(row => row[2])).toEqual(['$0.00 in the other period', '0 in the other period', '0 in the other period', '', '+$120.00 from $0.00'])
    expect(document.body.textContent).not.toMatch(/Infinity|NaN|[+−]\d+%/)
    expect(titles()).not.toContain('From one cost to the other')
    cleanup(); clearPolledMemo()
    await periods(periodSample({}, { cost: 0, sessions: 0, calls: 0 }))
    expect(figure('Cost at API prices')).toEqual(['$0.00', '−100% from $100.00'])
  })
  it('counts from the first day CodeBurn knows, and says so', async () => {
    await periods(periodSample({ range: ['2026-05-12', '2026-05-18'] }))
    expect(notes()).toBe('CodeBurn\'s first day is May 18, so only the days from then on count: 1 of May 12 to May 18. One has 7 days, the other 1 day, so averages for a day are compared.')
    expect(figure('Cost at API prices')![1]).toBe('$22.86 a day, −77% from $100.00')
  })
  it('says which days are in both', async () => {
    await periods(periodSample({ range: ['2026-12-09', '2026-12-15'] }))
    expect(notes()).toBe('December 15 is in both periods and counts in each.')
    cleanup(); clearPolledMemo()
    await periods(periodSample({ range: ['2026-12-11', '2026-12-17'] }))
    expect(notes()).toBe('These days are in both periods and count in each: Dec 15 to Dec 17.')
  })
  it('names no difference when sessions or prices are missing, and says how much', async () => {
    const day = { date: '2026-12-08', historyCost: 50, detailCost: 0, aggregateOnly: 50 }
    await periods(periodSample({}, {}, { history: { historyCost: { A: 150, B: 0 }, detailCost: { A: 100, B: 0 }, days: { A: [day], B: [] }, aggregateOnly: { A: 50, B: 0 }, basis: '' } }))
    expect(notes()).toBe('$50.00 is known only as the total of its days, because the session files are gone. It isn\'t in these numbers, so no difference is named.')
    expect(figures().map(row => row[2])).toEqual(['$100.00 in the other period', '10 in the other period', '1,000 in the other period', '$10.00 in the other period'])
    expect(card('Some sessions are gone, so their cost is missing here').textContent).toContain('counted here: Dec 8')
    cleanup(); clearPolledMemo()
    await periods(periodSample({}, {}, { coverage: { unpricedModelsA: [], unpricedModelsB: [{ model: 'odd-1', calls: 900 }], pricingCoverageA: 1, pricingCoverageB: 0.6 } }))
    expect(notes()).toBe('Too many calls have no known price to name a difference.')
    expect(card('1 model without a known price is not in the costs').textContent).toContain('odd-1: 900 calls, 0 calls in the other period. Its cost is unknown, not zero')
    expect(titles()).toContain('From one cost to the other')
  })
  it('says nothing was used, and what went wrong', async () => {
    const none = { cost: 0, sessions: 0, calls: 0 }
    await periods(periodSample(none, none))
    expect(document.querySelector('.cb-lead')!.textContent).toBe('Nothing used in either period.')
    cleanup(); clearPolledMemo()
    await periods(periodSample(none, none), { filtered: true })
    expect(document.querySelector('.cb-lead')!.textContent).toBe('Nothing matches in either period. Remove a filter to see more.')
    cleanup(); clearPolledMemo()
    mocks.getPeriodCompare.mockRejectedValue(new Error('gone'))
    await periods(null)
    expect(titles()).toEqual(["Your usage couldn't be read"])
    expect(screen.getByRole('button', { name: /^Period to look at/ })).toBeTruthy()
  })
  it('keeps the older numbers when a refresh fails', async () => {
    const { rerender } = await periods()
    mocks.getPeriodCompare.mockRejectedValue(new Error('gone'))
    rerender(<ComparePage {...props({ view: 'periods', refreshToken: 1 })} />)
    await screen.findByText(/^The last update didn't work/)
    expect(figure('Cost at API prices')![0]).toBe('$160.00')
  })
  it('has the days and lenses an older command line tool sends', async () => {
    await periods(periodSample({}, {}, { tools: undefined, branches: undefined, work: undefined, firstDay: undefined }), {}, { lens: 'branches' })
    expect(within(screen.getByRole('group', { name: 'Split by' })).getAllByRole('button').map(button => button.textContent)).toEqual(['Project', 'Model'])
    expect(titles()).toContain('api is up $80.00')
  })
  it('leaves the lens for tools out where one is chosen', async () => {
    await periods(periodSample(), { provider: 'claude' })
    expect(within(screen.getByRole('group', { name: 'Split by' })).getAllByRole('button').map(button => button.textContent)).toEqual(['Project', 'Model', 'Branch', 'Kind of work'])
  })
  it('lets every lens add up to the total, with what nobody knows last and hatched', async () => {
    await periods(periodSample(), {}, { lens: 'branches' })
    const own = card('feat is up $72.00'), lines = [...own.querySelectorAll<HTMLElement>('.cb-row')]
    expect(lines.map(line => line.textContent)).toEqual(['featapiNew+$72.00', 'mainapi−$15.00', 'Not recorded+$3.00'])
    expect(lines.map(line => line.tagName)).toEqual(['BUTTON', 'BUTTON', 'DIV'])
    expect(lines[2]!.querySelector('.way')!.className).toContain('cb-hatch')
  })
  it('names nobody when too much of it is not recorded', async () => {
    await periods(periodSample({}, {}, { branches: [partOf('/work/api main', 20, 90, { name: 'main', project: '/work/api' }), partOf('', 80, 70)] }), {}, { lens: 'branches' })
    expect(titles()).toContain('What changed')
  })
  it('puts the small ones together until all are asked for', async () => {
    const projects = [partOf('', 1, 2), ...Array.from({ length: 9 }, (_, i) => partOf(`/work/p${i}`, 10, 20 + (9 - i)))]
    await periods(periodSample({}, {}, { projects }))
    const own = card('p0 is up $19.00'), lines = () => [...own.querySelectorAll('.cb-row')].map(line => line.textContent)
    expect(lines()).toEqual(['p0+$19.00', 'p1+$18.00', 'p2+$17.00', 'p3+$16.00', 'p4+$15.00', 'p5+$14.00', '3 others+$36.00', 'Not recorded+$1.00'])
    press('Show all 9', own)
    expect([lines().length, lines().at(-1)]).toEqual([10, 'Not recorded+$1.00'])
    press('Show fewer', own)
    expect(lines()).toHaveLength(8)
  })
  it('counts and lists the sessions as the sessions list does', async () => {
    const session = { identity: 'x', provider: 'claude', sessionId: 's1', project: '/work/api', name: 'Fix login', place: 'api', startedAt: '2026-12-09T10:00:00', costA: 5, costB: 9, diff: 4, callsA: 3, callsB: 3 }
    mocks.getPeriodCompareSessions.mockResolvedValue({ sessions: [session, { ...session, identity: 'y', name: 'Helper' }], listed: [session] })
    await periods(periodSample({ sessions: 30 }, { sessions: 90 }, { listedSessions: { A: 10, B: 8 } }))
    expect(figures()[1]).toEqual(['Sessions', '8', '−20% from 10'])
    expect(titles()[0]).toBe('Longer sessions raised the cost the most')
    expect(rows(card('Both periods in numbers')).find(([name]) => name === 'Sessions')).toEqual(['Sessions', '10', '8', '−20%'])
    await waitFor(() => expect([...card('The costliest sessions behind api').querySelectorAll('.cb-row')]).toHaveLength(1))
  })
  it('asks for the sessions behind the one that is chosen, and opens them for their period', async () => {
    const session = { identity: 'claude\0/work/web\0s1', provider: 'claude', sessionId: 's1', project: '/work/web', name: 'Fix login', place: 'web', startedAt: '2026-12-09T10:00:00', costA: 5, costB: 0, diff: -5, callsA: 3, callsB: 0 }
    mocks.getPeriodCompareSessions.mockResolvedValue({ sessions: [{ ...session, identity: 'x', sessionId: 's2', name: undefined, title: 'Old title', costA: 0, costB: 2, callsA: 0, callsB: 1, estimatedB: 2 }, session, { ...session, identity: 'y', sessionId: 's3', name: undefined, costA: 0, costB: 0, callsA: 0, callsB: 4 }] })
    await periods()
    press(/^web/, card('api is up $80.00'))
    const A = { from: '2026-12-08', to: '2026-12-14' }, B = { from: '2026-12-15', to: '2026-12-21' }
    await waitFor(() => expect(mocks.getPeriodCompareSessions).toHaveBeenLastCalledWith(A, B, 'all', 'project', '/work/web', null))
    const own = card('The costliest sessions behind web')
    await waitFor(() => expect([...own.querySelectorAll('.cb-row')].map(line => line.textContent)).toEqual(['Fix loginweb, Claude, Dec 9$5.00', 'Old titleweb, Claude, Dec 9~$2.00', 'Claude in webweb, Claude, Dec 9$0.00']))
    expect(own.querySelector('.cb-hint')!.textContent).toBe('2 sessions from Dec 15 to Dec 21, 1 session from Dec 8 to Dec 14')
    press(/^Fix login/, own)
    expect(onInspect.mock.calls[0]!.filter((_, i) => i !== 1)).toEqual([A, 'claude\0/work/web\0s1'])
    press(/^Old title/, own)
    expect(onInspect.mock.calls[1]![0]).toEqual(B)
    press('All from Dec 8 to Dec 14', own)
    expect(onInspect.mock.calls[2]![0]).toEqual(A)
    expect(JSON.stringify(onInspect.mock.calls[2]![1])).toContain('/work/web')
    press('All from Dec 15 to Dec 21', own)
    expect(onInspect.mock.calls[3]![0]).toEqual(B)
  })
  it.each([['models', 'model', 'Opus', /model/], ['tools', 'tool', 'claude', /provider/], ['work', 'work', 'coding', /categor/], ['branches', 'branch', '/work/api feat', /branch.*feat/]])('asks by %s', async (lens, by, key, chip) => {
    await periods(periodSample(), {}, { lens })
    await waitFor(() => expect(mocks.getPeriodCompareSessions).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'all', by, key, null))
    press('All from Dec 15 to Dec 21')
    expect(JSON.stringify(onInspect.mock.calls[0]![1])).toMatch(chip)
  })
  it('swaps, moves and remembers the days', async () => {
    await periods()
    const asked = () => mocks.getPeriodCompare.mock.calls.at(-1)!.slice(0, 2).map((range: { from: string; to: string }) => `${range.from} ${range.to}`)
    expect(asked()).toEqual(['2026-12-08 2026-12-14', '2026-12-15 2026-12-21'])
    press('A month earlier')
    await waitFor(() => expect(asked()).toEqual(['2026-11-15 2026-11-21', '2026-12-15 2026-12-21']))
    press('Swap the periods')
    await waitFor(() => expect(asked()).toEqual(['2026-12-15 2026-12-21', '2026-11-15 2026-11-21']))
    expect(JSON.parse(localStorage.getItem('codeburn.periodCompare.v1')!)).toMatchObject({ preset: 'custom', rangeA: { from: '2026-12-15' }, rangeB: { from: '2026-11-15' } })
    press(/^Period to look at/)
    press('Yesterday')
    await waitFor(() => expect(asked()[1]).toBe('2026-12-21 2026-12-21'))
    press(/^Period to look at/)
    press('Last 7 days')
    const shown = (name: RegExp) => screen.getByRole('button', { name }).textContent
    expect([shown(/^Period to look at/), shown(/^Period to compare it with/)]).toEqual(['Dec 15 to Dec 21', 'Dec 8 to Dec 14'])
    expect(JSON.parse(localStorage.getItem('codeburn.periodCompare.v1')!).preset).toBe('last7')
  })
  it('keeps the other period as far away when the days change', async () => {
    await periods()
    press(/^Period to look at/)
    press('Yesterday')
    await waitFor(() => expect(mocks.getPeriodCompare.mock.calls.at(-1)!.slice(0, 2)).toEqual([{ from: '2026-12-20', to: '2026-12-20' }, { from: '2026-12-21', to: '2026-12-21' }]))
  })
  it('shows each day of both, with today marked as not over', async () => {
    await periods(periodSample({ range: ['2026-12-09', '2026-12-15'] }, { range: ['2026-12-16', '2026-12-22'], days: [10, 20, 30, 20, 30, 40, 10] }))
    const days = () => within(screen.getByRole('group', { name: /other period|added up|cost the most|Most/i })).getAllByRole('img').map(day => day.getAttribute('aria-label'))
    expect(days()[0]).toBe('Day 1, Wednesday, December 16 $10.00, Wednesday, December 9 $14.29')
    expect(days()[6]).toBe('Day 7, Tuesday, December 22 $160.00, Tuesday, December 15 $100.00')
    press('Day by day')
    expect(document.querySelectorAll('.cb-compare-courses .day')[1]!.getAttribute('aria-label')).toBe('Day 2, Thursday, December 17 $20.00, Thursday, December 10 $14.29')
  })
})

describe('six languages', () => {
  it.each(['fr', 'ja', 'ko', 'zh-CN', 'zh-TW'] as const)('leaves nothing without words in %s', async locale => {
    setCurrentLocale(locale)
    await models()
    expect(document.body.textContent).not.toMatch(/next\.|\{\w+\}|Coding|Debugging/)
    cleanup()
    await periods()
    expect(document.body.textContent).not.toMatch(/next\.|\{\w+\}|Coding|Debugging/)
  })
})
