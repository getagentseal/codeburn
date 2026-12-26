// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo, type Polled } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { MenubarPayload, OverviewBlock } from '../../lib/types'
import { Optimize as OldPage } from '../../sections/Optimize'
import { sampleBlock, samplePayload } from '../overview/sample'
import { readPair } from '../compare/pair'
import { OptimizePage, type OptimizeProps } from './Optimize'
import { actSample, currentSample, findingOf, reportSample, sessionsSample, yieldSample } from './sample'

const mocks = vi.hoisted(() => ({ getOverview: vi.fn(), getOptimizeReport: vi.fn(), getOptimizeSnapshot: vi.fn(), getSessions: vi.fn(), getActReport: vi.fn(), getYield: vi.fn(), getSavedYield: vi.fn(), stopYield: vi.fn(async () => true), telemetryTrack: vi.fn(async () => true) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const NOW = new Date(2026, 11, 22, 12)
const ways = { sessions: vi.fn(), day: vi.fn(), go: vi.fn() }
const writeText = vi.fn<(text: string) => Promise<void>>()
const payload = (current: Partial<MenubarPayload['current']> = {}, block: OverviewBlock | null = sampleBlock()) => samplePayload(block ?? undefined, currentSample(current))
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const settle = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })

async function show(overview: MenubarPayload | null = payload(), over: Partial<OptimizeProps> = {}) {
  const props: OptimizeProps = { period: 'week', provider: 'all', range: null, overview: polled(overview), refreshToken: 0, ready: true, account: null, covers: null, nothing: 'Nothing here.', ways, ...over }
  const view = render(<OptimizePage {...props} />)
  await settle()
  return { ...view, again: async (next: Partial<OptimizeProps>) => { view.rerender(<OptimizePage {...props} {...next} />); await settle() } }
}
const press = async (name: string | RegExp, within_: HTMLElement = document.body) => { fireEvent.click(within(within_).getByRole('button', { name })); await settle() }
const card = (title: string | RegExp) => screen.getByText(title, { selector: 'h2, h3' }).closest<HTMLElement>('.cb-tile')!
const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => part.textContent))
const rows = (of: HTMLElement) => [...of.querySelectorAll<HTMLElement>('.cb-row')].map(row => [...row.querySelectorAll('b, small, .r, .cb-link')].filter(part => !part.querySelector('b, small')).map(part => part.textContent))
const table = (of: HTMLElement) => [...of.querySelectorAll('tr')].map(row => [...row.children].map(cell => cell.textContent))
const behind = () => document.querySelector<HTMLElement>('.cb-halves > :last-child > .cb-tile')!
const detail = () => document.querySelector<HTMLElement>('.cb-optimize-detail')!

beforeEach(() => {
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getOptimizeReport.mockResolvedValue(reportSample())
  mocks.getSessions.mockResolvedValue(sessionsSample())
  mocks.getActReport.mockResolvedValue(actSample())
  mocks.getYield.mockResolvedValue(yieldSample())
  mocks.getSavedYield.mockResolvedValue(null)
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks() })

describe('the figures', () => {
  it('say what could be saved, what redoing cost and what the fixes saved', async () => {
    await show()
    expect(figures()).toEqual([
      ['Largest possible saving', '~$10.00', 'Prompts above the long context price line'], ['Spent on rework', '$12.00', '12% of the cost'], ['Prompts correcting it', '6%', 'of your prompts'],
      ['Time to the first edit', '1m 43s', 'from its prompt, in a typical session'], ['Saved by your fixes', '~$1.73', 'estimated, last 30 days at most'],
    ])
  })

  it('leave out what is not known, and never call an unread share zero', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [], appliedFixes: undefined }))
    // An older command line tool only knows how long after the start of the session it was.
    await show(payload({ workflow: { corrections: 0, correctionRate: null, medianTimeToFirstEditMs: 13_000_000 } }))
    expect(figures().map(figure => figure[0])).toEqual(['Spent on rework'])
  })

  it('keep the largest saving short when it is below a cent', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('unused-skills', { estimatedSavingsUSD: 0.002 })] }))
    await show()
    expect(figures()[0]).toEqual(['Largest possible saving', '<$0.01', 'Skills never used'])
  })

  it('name no largest saving when no finding has an estimate', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('idle-compaction-blocked', { estimatedSavingsUSD: 0, tokensSaved: 0 })] }))
    await show()
    expect(figures()[0][0]).toBe('Spent on rework')
    expect(document.querySelector('.cb-beside')!.textContent).toContain('No estimate')
    expect(document.querySelector('.cb-amount')).toBeNull()
  })

  it('leave out rework when nothing has a price, and say what is missing when some has none', async () => {
    const none = { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] }, unpricedModels = [{ model: 'house', calls: 1, tokens: 1 }]
    const view = await show(payload({ retryTax: none, unpricedModels }))
    expect(figures()[1]).toEqual(['Spent on rework', '$0.00', "Models without a price aren't in it."])
    await view.again({ overview: polled(payload({ retryTax: none, unpricedModels, cost: 0 })) })
    expect(figures().map(figure => figure[0])).not.toContain('Spent on rework')
  })

  it('give a saving without a price in tokens', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('unused-skills', { estimatedSavingsUSD: 0, tokensSaved: 5_000_000 })] }))
    await show()
    expect(figures()[0][0]).toBe('Spent on rework')
    expect(detail().textContent).toContain('~5M tokens possible saving in days like these')
  })

  it('say that no edits were recorded rather than that nothing was redone', async () => {
    const block = sampleBlock(), tax = { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] }
    await show(payload({ retryTax: tax }, { ...block, total: { ...block.total, editTurns: 0 } }))
    expect(figures()[1]).toEqual(['Spent on rework', '$0.00', 'No edits recorded'])
  })

  it('say which corrections are recognised', async () => {
    await show(payload({ workflow: { corrections: 0, correctionRate: 0, medianTimeToFirstEditMs: null } }))
    expect(figures()[2]).toEqual(['Prompts correcting it', '0', 'None recognised'])
    expect(document.querySelectorAll('.cb-figures > div')[2].querySelector('dd')!.getAttribute('aria-description')).toMatch(/written in English/)
  })
})

describe('the findings', () => {
  it('stand by what is to be done, the largest first, and are never added up', async () => {
    await show()
    const list = card('4 ways to use less')
    expect(list.textContent).toContain("Some cover the same cost, so the amounts don't add up to a total.")
    expect([...list.querySelectorAll('.cb-optimize-group')].map(group => group.getAttribute('aria-label'))).toEqual(['May be needed', 'Habits', 'Fix once'])
    expect(rows(list.querySelector<HTMLElement>('.cb-list')!)).toEqual([
      ['Prompts above the long context price line', '10% of the cost', '~$10.00'], ['Sessions that reused little context', '5% of the cost, improving', '~$5.00'],
      ['Connected servers never used', '1% of the cost', '~$1.00'], ['Skills never used', 'under $0.01'],
    ])
    expect(document.body.textContent).not.toContain('$16.00')
  })

  it('keep what saves next to nothing behind a button', async () => {
    const report = reportSample(), tiny = report.findings.find(one => one.estimatedSavingsUSD < 0.005)!
    mocks.getOptimizeReport.mockResolvedValue({ ...report, findings: [...report.findings, { ...tiny, id: 'unused-commands' }] })
    await show()
    const names = () => rows(card('5 ways to use less').querySelector<HTMLElement>('.cb-list')!).map(([name]) => name)
    expect(names()).toEqual(['Prompts above the long context price line', 'Sessions that reused little context', 'Connected servers never used'])
    await press('Show all 5')
    expect(names().slice(3)).toEqual(['Skills never used', 'Slash commands never used'])
    await press(/^Skills never used/)
    await press('Show fewer')
    expect(names()).toHaveLength(3)
    expect(within(detail()).getByRole('heading').textContent).toBe('Prompts above the long context price line')
  })

  it('show the largest first and the one that is chosen', async () => {
    await show()
    expect(within(detail()).getByRole('heading').textContent).toBe('Prompts above the long context price line')
    await press(/Sessions that reused little context/)
    expect(detail().textContent).toContain('~$5.00 possible saving in days like these, 1K tokens')
    expect(detail().textContent).toContain('An estimate from typical sizes and prices, not a measurement.')
    expect(screen.getByRole('button', { name: /Sessions that reused little context/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('open under their row where there is no room beside the list', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    await show()
    expect(detail()).toBeNull()
    const row = () => screen.getByRole('button', { name: /^Sessions that reused little context/ })
    await press(/^Sessions that reused little context/)
    expect(row().getAttribute('aria-expanded')).toBe('true')
    expect(row().nextElementSibling!.contains(detail())).toBe(true)
    expect(detail().querySelector('h3')).toBeNull()
    await press(/^Sessions that reused little context/)
    expect(detail()).toBeNull()
    vi.restoreAllMocks()
  })

  it('say when the amount comes from real cost', async () => {
    await show()
    expect(detail().textContent).toContain('Worked out from what these sessions really used. Some of it may have been needed.')
  })

  it('keep the words of the command line tool for a finding the app does not know', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('something-new', { title: 'A new kind of finding', explanation: 'It was seen twice.' })] }))
    await show()
    expect(within(detail()).getByRole('heading').textContent).toBe('A new kind of finding')
    expect(detail().textContent).toContain('It was seen twice.')
    expect(document.body.textContent).not.toContain('next.optimize')
  })

  it('copy the step, say so, and report the kind of finding without its text', async () => {
    await show()
    await press(/Connected servers never used/)
    expect(detail().textContent).toContain('Run this in a terminal')
    expect(detail().textContent).toContain('Copying changes nothing. The command acts when you run it.')
    expect(detail().textContent).toContain('Or run codeburn optimize --apply')
    await press('Copy')
    expect(writeText).toHaveBeenCalledWith('claude mcp remove linear')
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(mocks.telemetryTrack).toHaveBeenCalledWith('optimize_apply', { kind: 'unused-mcp', fixType: 'command' })
  })

  it('say why a step was not copied, and count it as not taken', async () => {
    writeText.mockRejectedValue(new Error('Clipboard is locked'))
    await show()
    await press('Copy')
    expect(screen.getByRole('alert').textContent).toBe('Not copied: Clipboard is locked')
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
    expect(mocks.telemetryTrack).not.toHaveBeenCalled()
  })

  it('name the file a text belongs in, and offer the command only for what can be applied', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('claude-md-too-long', { fix: { type: 'file-content', label: 'New file:', path: '~/.claude/docs.md', content: 'Read it later' } })] }))
    await show()
    expect(detail().textContent).toContain('~/.claude/docs.md')
    expect(detail().textContent).toContain("CodeBurn doesn't change the file. You add the text yourself.")
    expect(detail().textContent).not.toContain('codeburn optimize --apply')
    await press('Copy')
    expect(writeText).toHaveBeenCalledWith('Read it later')
  })

  it('open the sessions they were found in, and count those that are not sent', async () => {
    await show()
    await press(/Sessions that reused little context/)
    expect(rows(detail())).toEqual([['Session s1', 'api, Dec 16', '~$2.50'], ['Session s2', 'api, Dec 18', '~$2.00']])
    expect(detail().textContent).toContain('And 2 more, ~$0.50 together')
    await press(/Session s2/)
    expect(ways.sessions).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('s2'))
  })

  it('do not open a session that is in no list', async () => {
    mocks.getSessions.mockResolvedValue([])
    await show()
    expect(rows(detail())).toEqual([['Not in the session list', '-w-api/s1', '~$10.00']])
    expect(detail().querySelector('.cb-row')!.tagName).toBe('DIV')
  })

  it('show more sessions when asked', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ project: '-w', sessionId: `m${i}`, savingsUSD: 9 - i }))
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [findingOf('cost-outliers', { sessions: many, sessionCount: 9 })] }))
    await show()
    expect(rows(detail())).toHaveLength(6)
    await press('Show all 9')
    expect(rows(detail())).toHaveLength(9)
  })

  it('say when there is nothing to change', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ findings: [] }))
    await show()
    expect(card('Nothing to change right now').textContent).toContain('The check went through 6 sessions.')
  })
})

describe('whether the work shipped', () => {
  const ask = () => press('Look for commits')

  it('is looked up only when asked, and can be stopped', async () => {
    mocks.getYield.mockReturnValue(new Promise(() => {}))
    await show()
    expect(mocks.getYield).not.toHaveBeenCalled()
    await ask()
    expect(card('Did the work ship?').textContent).toContain('Looking through your git history.')
    await press('Stop')
    expect(mocks.stopYield).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Look for commits' })).toBeTruthy()
  })

  it('says what went into work that did not ship, and how sure that is', async () => {
    await show()
    await ask()
    const result = card("$40.00 went into work that didn't ship")
    expect([...result.querySelectorAll('.cb-legend li')].map(item => item.textContent)).toEqual(['Shipped $40.00, 44%', 'Not shipped $30.00, 33%', 'Reverted $10.00, 11%', "Can't tell $10.00, 11%", 'as of 12:00', 'Check again'])
    expect([...result.querySelectorAll('dl > div')].map(line => [...line.children].map(part => part.textContent))).toEqual([['All cost per commit', '$15.00, 6 commits'], ['Session that shipped', '$40.00 on average, 1 session'], ['How commits were found', '50% recorded by the tool, 38% matched to a commit, 13% judged by time or related sessions']])
    expect(result.textContent).toContain('What came of the cost, by the day a session began')
    expect(result.textContent).toContain('$2.00 is not in the chart')
    expect(result.querySelectorAll('.cb-share.big')).toHaveLength(0)
  })

  it('marks what holds estimates: a session by itself, sums by what is in them', async () => {
    const list = await mocks.getSessions()
    mocks.getSessions.mockResolvedValue(list.map((row: { sessionId: string; cost: number }) => row.sessionId === 's2' ? { ...row, estimatedCost: row.cost } : row))
    await show(payload({ providerDetails: [{ id: 'claude', label: 'Claude', cost: 90, estimatedCostUSD: 30 }] } as never))
    await ask()
    expect(card("~$40.00 went into work that didn't ship").textContent).toContain('~$15.00, 6 commits')
    expect(behind().textContent).toContain('~$50.00 together')
    expect(rows(behind()).map(row => row[3])).toEqual(['~$30.00', '$10.00', '$8.00', '~$2.00'])
    await press('Reverted')
    expect(behind().textContent).not.toContain('~')
  })

  it('lists the sessions behind it with the reason, by result', async () => {
    await show()
    await ask()
    const list = behind
    expect(list().textContent).toContain('4 sessions not known to have shipped$50.00 together, the costliest first')
    expect(rows(list())).toEqual([
      ['Session s2', '2 commits, not merged yet', 'api, Dec 18', '$30.00', 'Not shipped'], ['Look into the queue', '1 commit, reverted later', 'api, Dec 14', '$10.00', 'Reverted'],
      ['Claude in api', 'It edited no files', 'api, Dec 22', '$8.00', "Can't tell"], ['Not in the session list', 'Several sessions fit the same commit', '-w-api/gone', '$2.00', "Can't tell"],
    ])
    await press('Reverted')
    expect(list().textContent).toContain('1 session was reverted')
    expect(rows(list())).toHaveLength(1)
    await press(/Look into the queue/)
    expect(ways.sessions).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('s3'))
  })

  it('says so when everything shipped, and when nothing can be told', async () => {
    const zero = { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 }
    const base = yieldSample()
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...base.summary, abandoned: zero, reverted: zero, untracked: undefined, ambiguous: undefined, total: { costUSD: 40, sessions: 1 } }, details: [base.details[1]] }))
    await show()
    await ask()
    expect(screen.getByText('All the work that could be checked shipped')).toBeTruthy()
    expect(screen.getByText('Every session shipped')).toBeTruthy()
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...base.summary, productive: zero, abandoned: zero, reverted: zero, total: { costUSD: 10, sessions: 2 } }, details: [base.details[0], base.details[4]] }))
    await press('Check again')
    expect(screen.getByText('There is no telling whether this work shipped')).toBeTruthy()
  })

  it('gives the reason when git could not be read', async () => {
    mocks.getYield.mockRejectedValue(new Error('git: command not found'))
    await show()
    await ask()
    expect(card('Did the work ship?').textContent).toContain('The git history could not be read: git: command not found')
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy()
  })

  it('shows a kept result as an earlier one, with its date, its days and an offer to run it again', async () => {
    mocks.getSavedYield.mockResolvedValue({ at: new Date(2026, 11, 20, 10, 12).toISOString(), report: yieldSample({ period: { label: '', start: '2026-12-13T00:00:00', end: '2026-12-20T12:00:00' } }) })
    await show()
    const result = card("$40.00 had gone into work that didn't ship")
    expect(result.textContent).toContain('An earlier check. It covers Dec 13 to Dec 20.')
    expect(result.textContent).toContain("What changed since then isn't in it. Check again for these days.")
    expect(result.textContent).toContain('as of Dec 20, 10:12')
    expect(result.querySelector('.cb-share.big')).toBeTruthy()
    expect(behind().textContent).toContain('$50.00 together, the costliest first, from the check of Dec 20, 10:12')
    await press('Reverted')
    expect(behind().textContent).toContain('1 session was revertedFrom the check of Dec 20, 10:12')
    expect(mocks.getYield).not.toHaveBeenCalled()
    await press('Check again')
    expect(screen.getByText("$40.00 went into work that didn't ship")).toBeTruthy()
    expect(document.body.textContent).not.toContain('An earlier check')
  })

  it('never shows the kept result of another view', async () => {
    let first: (value: unknown) => void = () => {}
    mocks.getSavedYield.mockImplementation((period: string) => period === 'week' ? new Promise(done => { first = done }) : Promise.resolve(null))
    const view = await show()
    await view.again({ period: 'month' })
    first({ at: NOW.toISOString(), report: yieldSample() })
    await settle()
    expect(screen.getByText('Did the work ship?')).toBeTruthy()
    await view.again({ period: 'week' })
    first({ at: NOW.toISOString(), report: yieldSample() })
    await settle()
    expect(screen.queryByText('Did the work ship?')).toBeNull()
    mocks.getSavedYield.mockReturnValue(new Promise(() => {}))
    await view.again({ period: 'month' })
    expect(screen.getByText('Did the work ship?')).toBeTruthy()
  })

  it('calls an answer from yesterday an earlier one, also when the days are over', async () => {
    const view = await show()
    await ask()
    vi.setSystemTime(new Date(2026, 11, 23, 9))
    await view.again({ refreshToken: 1 })
    expect(document.body.textContent).toContain('An earlier check. It covers')
    expect(document.body.textContent).toContain('as of Dec 22, 12:00')
    vi.setSystemTime(NOW)
    await view.again({ range: { from: '2026-12-01', to: '2026-12-05' } })
    await ask()
    vi.setSystemTime(new Date(2026, 11, 23, 9))
    await view.again({ range: { from: '2026-12-01', to: '2026-12-05' }, refreshToken: 1 })
    expect(document.body.textContent).toContain('An earlier check. It covers')
    expect(document.body.textContent).toContain('as of Dec 22, 12:00')
  })

  it('takes days that are over for what they are on the day they were checked', async () => {
    mocks.getYield.mockResolvedValue(yieldSample({ period: { label: '', start: '2026-12-01T00:00:00', end: '2026-12-05T23:59:59' } }))
    await show(payload(), { range: { from: '2026-12-01', to: '2026-12-05' } })
    await ask()
    expect(document.body.textContent).not.toContain('An earlier check')
  })

  it('calls an answer that came after midnight an earlier one', async () => {
    let done: (value: unknown) => void = () => {}
    mocks.getYield.mockReturnValue(new Promise(resolve => { done = resolve }))
    await show()
    await ask()
    vi.setSystemTime(new Date(2026, 11, 23, 0, 3))
    done(yieldSample())
    await settle()
    expect(document.body.textContent).toContain('An earlier check. It covers Dec 15 to Dec 22.')
  })

  it('counts a helper with its session, and claims no commits for it', async () => {
    const base = yieldSample(), helper = { ...base.details[3], sessionId: 'helper', costUSD: 5, commitCount: 0 }
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...base.summary, productive: { ...base.summary.productive, sessions: 2 } }, details: [...base.details, helper, { ...base.details[1], sessionId: 'helper', costUSD: 0 }] }))
    await show()
    await ask()
    expect(rows(behind())).toContainEqual(['Session s1', 'Not merged yet', 'api, Dec 16', '$5.00', 'Not shipped'])
    expect(document.body.textContent).toContain('$40.00 on average, 1 session')
  })

  it('does not call work shipped when what did not ship has no cost', async () => {
    const base = yieldSample(), free = { costUSD: 0, sessions: 1, costPercent: 0, sessionPercent: 0 }
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...base.summary, abandoned: free, reverted: { ...free, sessions: 0 } }, details: [base.details[1], { ...base.details[3], costUSD: 0 }] }))
    await show()
    await ask()
    expect(screen.getByText("Some work didn't ship, at hardly any known cost")).toBeTruthy()
    await press('Reverted')
    expect(screen.getByText('No session is known to be reverted')).toBeTruthy()
  })

  it('lists the results when no session has a price', async () => {
    const base = yieldSample()
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...base.summary, total: { costUSD: 0, sessions: 5 } }, details: base.details.map(detail => ({ ...detail, costUSD: 0 })) }))
    await show()
    await ask()
    expect(card('Did the work ship?').textContent).toContain('These sessions have no known cost, so only their results are listed.')
    expect(rows(behind())).toHaveLength(4)
  })

  it('says when no session has a repository', async () => {
    mocks.getYield.mockResolvedValue(yieldSample({ summary: { ...yieldSample().summary, total: { costUSD: 0, sessions: 0 } }, details: [] }))
    mocks.getSavedYield.mockResolvedValue({ at: NOW.toISOString(), report: yieldSample({ summary: { ...yieldSample().summary, total: { costUSD: 0, sessions: 0 } }, details: [] }) })
    await show()
    expect(document.body.textContent).not.toContain('No session here could be matched')
    await press('Check again')
    expect(card('Did the work ship?').textContent).toContain('No session here could be matched to a git repository.')
  })

  it('says in the first column what is from sessions begun before it', async () => {
    await show()
    await ask()
    const marks = document.querySelectorAll<HTMLElement>('.cb-columns [data-mark]')
    act(() => marks[0].focus())
    expect(document.querySelector('.cb-tip')!.textContent).toContain('$10.00 of it is from sessions that began earlier.')
    act(() => marks[1].focus())
    expect(document.querySelector('.cb-tip')!.textContent).not.toContain('began earlier')
  })

  it('draws no columns for a single day or an older command line tool', async () => {
    await show(payload({}, null))
    await ask()
    expect(document.querySelector('.cb-share.big')).toBeTruthy()
    cleanup()
    await show(payload({}, sampleBlock({ bucket: 'hour', buckets: [9, 10] as never })), { period: 'today' })
    await ask()
    expect(document.querySelector('.cb-share.big')).toBeTruthy()
  })

  it('works with an app that keeps no results', async () => {
    mocks.getSavedYield.mockRejectedValue(new Error('No handler registered'))
    await show()
    expect(screen.getByText('Did the work ship?')).toBeTruthy()
  })
})

describe('rework', () => {
  it('stands by kind of work and by model, and leads to the sessions', async () => {
    await show()
    const rework = card('Redoing edits cost $12.00')
    expect(rework.querySelector('.cb-head [role=group]')).not.toBeNull()
    expect(table(rework)).toEqual([['Kind of work', 'Redone prompts', 'Cost'], ['Coding', '7 of 32', '$10.00'], ['Debugging', '2 of 8', '$2.00']])
    await press('Coding', rework)
    expect(ways.sessions).toHaveBeenLastCalledWith(expect.objectContaining({ categories: ['coding'] }))
    await press('Model', rework)
    expect(table(rework)).toEqual([['Model', 'Redone prompts', 'Cost'], ['Opus 5.5', '6 of 30', '$9.00'], ['Sonnet 5', '3 of 10', '$2.00'], ['Other', '', '$1.00']])
  })

  it('shows only the models an older command line tool knows, without counts it does not send', async () => {
    const tax = currentSample().retryTax!
    await show(payload({ retryTax: { ...tax, byWork: undefined, byModel: tax.byModel.map(({ editTurns, retriedTurns, ...row }) => row) } }))
    const rework = card('Redoing edits cost $12.00')
    expect(table(rework)[0]).toEqual(['Model', 'Cost'])
    expect(within(rework).queryByRole('group')).toBeNull()
  })

  it('says that models without a price are missing', async () => {
    await show(payload({ unpricedModels: [{ model: 'house-model', calls: 3, tokens: 10 }] } as never))
    expect(card('Redoing edits cost $12.00').textContent).toContain("Models without a price aren't in it.")
  })

  it('has no card when nothing was redone', async () => {
    await show(payload({ retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] } }))
    expect(screen.queryByText(/Redoing edits/)).toBeNull()
  })
})

describe('the fixes', () => {
  it('say what was expected, what it saved since, and copy the way back', async () => {
    await show()
    const fixes = card('Your fixes saved about $1.73 so far')
    expect(fixes.textContent).toContain('30 days at most')
    expect(rows(fixes)).toEqual([['Archived unused skills', 'Dec 21, too early to tell', 'Results start three days after a fix.', 'Copy undo'], ['Removed unused servers', 'Dec 10, worked', 'Removed unused MCP server puppeteer', '540K of 540K', 'Copy undo']])
    fireEvent.click(within(fixes).getAllByRole('button', { name: 'Copy undo' })[1])
    await settle()
    expect(writeText).toHaveBeenCalledWith('codeburn act undo aaa')
    expect(mocks.telemetryTrack).not.toHaveBeenCalled()
  })

  it('call the saving rough when it rests on little use, and show what was compared', async () => {
    const fix = reportSample().appliedFixes![1]
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: [reportSample().appliedFixes![0], { ...fix, id: 'm', kind: 'model-default' }, { ...fix, id: 'n', kind: 'guard-install' }] }))
    mocks.getActReport.mockResolvedValue(actSample({ actions: [{ ...actSample().actions![0], confidence: 'low' }, { id: 'm', status: 'measured', confidence: null, date: '', kind: '', description: '', note: 'quality regression, consider undo: one-shot rate 92.0% -> 71.0%' }, { id: 'n', status: 'measured', confidence: null, date: '', kind: '', description: '' }] }))
    await show()
    const fixes = card('Your fixes saved about $1.73 so far')
    expect(fixes.textContent).toContain('Some are rough')
    expect(fixes.textContent).toContain('Dec 10, worked, rough so far')
    expect(fixes.textContent).toContain('compared, not in tokensEdits without rework: 92% before, 71% since.')
    expect(fixes.textContent).toContain('The command codeburn act report shows what was compared.')
    expect(figures().at(-1)).toEqual(['Saved by your fixes', '~$1.73', 'rough estimate, last 30 days at most'])
  })

  it('claim no saving that is remembered from before the last fix was undone', async () => {
    const view = await show()
    expect(figures().at(-1)![0]).toBe('Saved by your fixes')
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: [] }))
    await view.again({ refreshToken: 1 })
    expect(card('No fixes from CodeBurn in place')).toBeTruthy()
    expect(figures().at(-1)![0]).not.toBe('Saved by your fixes')
  })

  it('claim no saving and no reason when the report behind them could not be read', async () => {
    mocks.getActReport.mockRejectedValue(new Error('no'))
    await show()
    const fixes = card('What your fixes did')
    expect(fixes.textContent).toContain('Why some have no result, and what they saved in money, could not be read.')
    expect(fixes.textContent).toContain('no result yet')
    expect(figures().map(figure => figure[0])).not.toContain('Saved by your fixes')
  })

  it('say nothing about a result while it is being read', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: reportSample().appliedFixes!.map(fix => ({ ...fix, verdict: 'pending' as const })) }))
    mocks.getActReport.mockReturnValue(new Promise(() => {}))
    await show()
    expect(card('What your fixes did').textContent).not.toContain('no result yet')
  })

  it('claim nothing before there is a result', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: reportSample().appliedFixes!.slice(1) }))
    mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 0, measuredActions: 0 }, actions: [] })
    await show()
    expect(card('Your fixes have no result yet').querySelector('.cb-legend')).toBeNull()
  })

  it('say in plain words why there never will be one, and undo nothing twice', async () => {
    const fix = reportSample().appliedFixes![0]
    const action = { date: '', kind: '', description: '', confidence: null }
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: [{ ...fix, id: 'a', verdict: 'pending', appliedAt: '2026-12-10T08:00:00Z' }, { ...fix, id: 'b', verdict: 'pending', kind: 'shell-config', appliedAt: '2026-12-09T08:00:00Z' }] }))
    mocks.getActReport.mockResolvedValue(actSample({ totals: { realizedCostUSD: 0, measuredActions: 0 }, actions: [{ ...action, id: 'a', status: 'reverted', note: 'reverted by user: an archived item was moved back into place' }, { ...action, id: 'b', status: 'not-measurable', note: 'not measurable: bash result token sizes are not retained in the summary' }] }))
    await show()
    expect(rows(card('No result for your fixes'))).toEqual([
      ['Removed unused servers', 'Dec 10, undone since', 'What it had taken out is back.'],
      ['Changed the shell settings', "Dec 9, can't be measured", 'There is nothing to compare it with.', 'Copy undo'],
    ])
  })

  it('say how fixes come here when none was made, and nothing to an older command line tool', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: [] }))
    await show()
    expect(card('No fixes from CodeBurn in place').textContent).toContain('codeburn optimize --apply')
    expect(mocks.getActReport).not.toHaveBeenCalled()
    cleanup(); clearPolledMemo()
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ appliedFixes: undefined }))
    await show()
    expect(screen.queryByText(/fixes/i, { selector: 'h2, h3' })).toBeNull()
  })
})

describe('files and models', () => {
  it('name the file changed in the most sessions', async () => {
    await show()
    expect(table(card('retry.ts was changed in 6 sessions'))).toEqual([['File', 'Sessions', 'Edits'], ['retry.tssrc/lib', '6', '16'], ['README.md', '3', '4']])
  })

  it('tell two files with the same path apart', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const same = [{ path: 'README.md', sessions: 5, edits: 6 }, { path: 'README.md', sessions: 2, edits: 3 }]
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ topReworkedFiles: same }))
    const view = await show()
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ topReworkedFiles: [...same].reverse() }))
    await view.again({ refreshToken: 1 })
    expect(table(document.querySelectorAll<HTMLElement>('.cb-table')[1])).toHaveLength(3)
    expect(said).not.toHaveBeenCalled()
  })

  it('name the project where the files are in several', async () => {
    const twins = ['api', 'web'].map(project => ({ path: 'src/customers/service.ts', sessions: 2, edits: 3, project }))
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ topReworkedFiles: [...twins, { path: 'README.md', sessions: 2, edits: 2, project: 'web' }] }))
    await show()
    expect(table(card('Files changed again and again')).slice(1).map(row => row[0])).toEqual(['service.tsapi, src/customers', 'service.tsweb, src/customers', 'README.mdweb'])
  })

  it('say so when no file was changed in more than one session, and find those outside the project', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ topReworkedFiles: [{ path: '~/Documents/keep/site/index.html', sessions: 1, edits: 28, project: '2' }, { path: 'src/app/page.ts', sessions: 1, edits: 5, project: 'web' }] }))
    await show()
    const files = card('Files changed again and again')
    expect(files.textContent).toContain('No file was changed in more than one session')
    expect(table(files)).toEqual([['File', 'Edits'], ['index.html…/keep/site', '28'], ['page.tsweb, src/app', '5']])
    expect(files.querySelector('td')!.title).toBe('~/Documents/keep/site/index.html')
  })

  it('name no single file when two share the first place', async () => {
    mocks.getOptimizeReport.mockResolvedValue(reportSample({ topReworkedFiles: [{ path: 'a.ts', sessions: 4, edits: 5 }, { path: 'b.ts', sessions: 4, edits: 4 }] }))
    await show()
    expect(card('Files changed again and again')).toBeTruthy()
  })

  it('take the files from the overview while the findings are read', async () => {
    mocks.getOptimizeReport.mockReturnValue(new Promise(() => {}))
    await show(payload({ topReworkedFiles: [{ path: 'early.ts', sessions: 2, edits: 2 }] } as never))
    expect(screen.getByText('early.ts was changed in 2 sessions')).toBeTruthy()
    expect(screen.getByRole('status', { name: 'Looking for ways to use less' })).toBeTruthy()
  })

  it('compare prompts with edits at the average of the cheapest reliable model, as a guess', async () => {
    await show()
    const cheaper = card('A prompt with edits costs the least on Sonnet 5, $0.50')
    expect(rows(cheaper)).toEqual([['Opus 5.5', '30 prompts, $1.20 each', '$36.00', '~$15.00']])
    expect(cheaper.textContent).toContain('Only a guess: harder work may need the bigger model.')
    await press('Compare two', cheaper)
    expect(ways.go).toHaveBeenCalledWith('compare')
    expect(readPair()).toEqual({ a: 'Opus 5.5', b: 'Sonnet 5' })
  })
})

describe('the page', () => {
  it('keeps the rest when the findings fail, and offers to try again', async () => {
    mocks.getOptimizeReport.mockRejectedValue(new Error('The tool stopped'))
    await show()
    expect(card('The findings could not be read').textContent).toContain('The tool stopped')
    expect(screen.getByText('Redoing edits cost $12.00')).toBeTruthy()
    mocks.getOptimizeReport.mockResolvedValue(reportSample())
    await press('Try again')
    expect(screen.getByText('4 ways to use less')).toBeTruthy()
  })

  it('says when its numbers are older because a refresh failed', async () => {
    const view = await show()
    mocks.getOptimizeReport.mockRejectedValue(new Error('The tool stopped'))
    await view.again({ refreshToken: 1 })
    expect(document.querySelector('header')!.textContent).toContain('The tool stopped')
    expect(screen.getByText('4 ways to use less')).toBeTruthy()
  })

  it('says when the names of the sessions could not be read', async () => {
    mocks.getSessions.mockRejectedValue(new Error('no list'))
    await show()
    expect(document.querySelector('header')!.textContent).toContain('The session names could not be read: no list')
    expect(rows(detail())[0][0]).toBe('Name not read')
  })

  it('says whose numbers these are', async () => {
    await show(payload(), { covers: <p>One account</p> })
    expect(document.querySelector('header .cb-figures + p')!.textContent).toBe('One account')
  })

  it('has words for a period without usage', async () => {
    const none = { calls: 0, cost: 0 }, lead = () => document.querySelector('.cb-lead')!.textContent
    await show(payload(none))
    expect(lead()).toBe('Nothing here.')
    expect(screen.queryByText('4 ways to use less')).toBeNull()
    expect(screen.getByText('Your fixes saved about $1.73 so far')).toBeTruthy()
  })

  it('shows a failure when there is nothing at all, and a quiet page while it reads', async () => {
    const view = await show(null)
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0)
    await view.again({ overview: polled(null, { error: { message: 'Nothing there' } as never }) })
    expect(document.body.textContent).toContain('Nothing there')
  })

  it('asks nothing before the app is ready', async () => {
    await show(payload(), { ready: false })
    expect(mocks.getOptimizeReport).not.toHaveBeenCalled()
    expect(mocks.getSessions).not.toHaveBeenCalled()
  })

  it('has all its words in every language', async () => {
    for (const locale of LOCALES) {
      setCurrentLocale(locale)
      await show()
      await settle()
      expect(document.body.textContent).not.toMatch(/next\.|\{\w+\}/)
      cleanup(); clearPolledMemo()
    }
  })

  it('has the same totals as the page it replaces', async () => {
    mocks.getOverview.mockResolvedValue(payload())
    mocks.getOptimizeSnapshot.mockResolvedValue({ scope: '', computedAt: NOW.toISOString(), appVersion: '', optimize: { findingCount: 4, savingsUSD: 16, topFindings: [] } })
    render(<OldPage period="week" provider="all" />)
    await screen.findByText('Title of unused-mcp')
    const old = [...document.querySelectorAll('.opt-finding')].map(row => [row.querySelector('.opt-finding-title')!.textContent!.replace('Title of ', ''), row.querySelector('.opt-finding-savings')!.textContent])
    fireEvent.click(screen.getByRole('tab', { name: /^Reverts/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
    await waitFor(() => screen.getByRole('tab', { name: /^Reverts \$/ }))
    const tabs = screen.getAllByRole('tab').map(tab => tab.textContent!)
    cleanup()

    await show()
    const report = reportSample()
    for (const [id, amount] of old) {
      const row = [...document.querySelectorAll('.cb-optimize-group .cb-row')][[...report.findings].sort((a, b) => b.estimatedSavingsUSD - a.estimatedSavingsUSD).findIndex(one => one.id === id)]
      expect(row.querySelector('.r')!.textContent).toBe(amount === '$0.0010' || amount === '$0.00' ? 'under $0.01' : `~${amount}`)
    }
    const legend = [...document.querySelectorAll('.cb-legend li')].map(item => item.textContent!)
    expect(tabs).toEqual(expect.arrayContaining(['Reverts $10.00', 'Not shipped $30.00']))
    expect(legend).toEqual(expect.arrayContaining([expect.stringMatching(/^Reverted \$10\.00/), expect.stringMatching(/^Not shipped \$30\.00/)]))
  })
})
