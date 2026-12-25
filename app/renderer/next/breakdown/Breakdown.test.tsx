// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { branchFilters, categoryFilters, modelFilters, projectFilters, sessionFilters, unionFilters } from '../../lib/investigation'
import type { MenubarPayload } from '../../lib/types'
import { SpendContent } from '../../sections/Spend'
import { lettersOf } from '../charts/Columns'
import { sampleBlock, samplePayload, totals } from '../overview/sample'
import { BreakdownPage, type BreakdownProps } from './Breakdown'
import { fullAnswer, sampleBreakdown, sampleModel, shortAnswer } from './sample'

const mocks = vi.hoisted(() => ({ getBreakdown: vi.fn(), getSpendFlow: vi.fn(), getBranchSpend: vi.fn(), getOverview: vi.fn(), getTimeline: vi.fn(() => new Promise(() => {})), getSessions: vi.fn(async () => []) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 })

const ways = { sessions: vi.fn(), day: vi.fn(), tool: vi.fn(), project: vi.fn(), account: vi.fn(), go: vi.fn() }
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const OLD = { kind: 'nonzero', message: "error: unknown option '--breakdown'" }

async function show(answer: MenubarPayload | object | null = fullAnswer(), over: Partial<BreakdownProps> = {}) {
  if (answer === null) mocks.getBreakdown.mockReturnValue(new Promise(() => {}))
  else if ('current' in answer) mocks.getBreakdown.mockResolvedValue(answer)
  else mocks.getBreakdown.mockRejectedValue(answer)
  const props: BreakdownProps = { view: 'spend', period: 'week', provider: 'all', range: null, overview: polled(shortAnswer()), configSource: null, project: false, covers: null, ready: true, refreshToken: 0, ways, ...over }
  const view = render(<BreakdownPage {...props} />)
  await act(async () => { await Promise.resolve() })
  return { ...view, again: async (next: Partial<BreakdownProps>) => { view.rerender(<BreakdownPage {...props} {...next} />); await act(async () => { await Promise.resolve() }) } }
}
const by = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: 'Split by' })).getByRole('button', { name }))
const splits = () => within(screen.getByRole('group', { name: 'Split by' })).getAllByRole('button').map(button => button.textContent)
const chosenSplit = () => document.querySelector('.cb-breakdown-by [aria-pressed=true]')!.textContent
const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => part.textContent))
const main = () => document.querySelector<HTMLElement>('.cb-breakdown')!
const title = () => main().querySelector('h2')!.textContent
const areas = () => [...main().querySelectorAll<HTMLElement>('.cb-breakdown-areas button')]
const rows = (table = '.cb-breakdown-table') => [...document.querySelectorAll(`${table} tbody tr`)].map(row => [...row.children].map(cell => cell.textContent))
const one = () => document.querySelector<HTMLElement>('.cb-breakdown-one')!
const card = (name: RegExp) => screen.getByText(name, { selector: 'h2' }).closest<HTMLElement>('.cb-tile')!
const tip = () => document.querySelector('.cb-tip')!.textContent

beforeEach(() => {
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 22, 12))
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks() })

describe('the first lines', () => {
  it('say what was used and what most of it went to', async () => {
    await show()
    expect(figures()).toEqual([['Cost at API prices', '$100.00', '25% more than the 7 days before ($80.00)'], ['Costliest project', 'api', '70% of the cost'], ['Costliest model', 'Opus 5.5', '60% of the cost'], ['Costliest work', 'Coding', '80% of the cost'], ['Costliest branch', 'main', 'In api, 70% of the cost']])
  })
  it('leave out the project the page is filtered by', async () => {
    await show(fullAnswer(), { project: true })
    expect(figures().map(([name]) => name)).not.toContain('Costliest project')
    expect(splits()).not.toContain('Project')
  })
  it('give tokens when nothing has a price', async () => {
    const block = sampleBlock({ total: totals({ cost: 0 }), before: null })
    for (const split of Object.values(block.splits)) split.rows.forEach(row => { row.cost = 0 })
    await show(fullAnswer(sampleBreakdown(), { cost: 0, unpricedModels: [{ model: 'Opus 5.5', calls: 3, tokens: 1_000_000 }] } as never, block))
    expect(figures()).toEqual([['Tokens', '1M', 'None of the tokens has a known price']])
  })
  it('come with the same amounts as the old page on the same data', async () => {
    mocks.getSpendFlow.mockReturnValue(new Promise(() => {})); mocks.getBranchSpend.mockReturnValue(new Promise(() => {}))
    const project = (name: string, cost: number) => ({ name, path: `/w/${name}`, cost, sessions: 3, savingsUSD: 0, avgCostPerSession: 1, sessionDetails: [] })
    const data = fullAnswer(sampleBreakdown(), { topProjects: [project('api', 70), project('site', 25), project('none', 5)] } as never)
    data.history.daily = []
    const old = render(<SpendContent period="week" provider="all" range={null} overview={polled(data)} onInvestigate={vi.fn()} refreshToken={0} ready />)
    const amounts = old.container.textContent!.match(/\$\d+\.00/g), calls = old.container.textContent!.match(/\d+ calls/g)
    old.unmount()
    await show(data)
    expect(amounts!.slice(0, 3)).toEqual(rows().map(row => row.at(-1)))
    by('Command')
    expect(calls!.slice(0, 2)).toEqual(rows().map(row => `${row.at(-1)} calls`))
  })
})

describe('the split', () => {
  it('is the one of the old page behind the shortcut, and follows it while the page is open', async () => {
    const view = await show()
    expect(chosenSplit()).toBe('Project')
    by('Tool')
    expect(chosenSplit()).toBe('Tool')
    await view.again({ view: 'models' })
    expect(chosenSplit()).toBe('Model')
    by('Branch')
    await view.again({ view: 'models', refreshToken: 1 })
    expect(chosenSplit()).toBe('Branch')
    await view.again({ view: 'spend' })
    expect(chosenSplit()).toBe('Project')
  })
  it('is offered only where there is something to say', async () => {
    await show()
    expect(splits()).toEqual(['Project', 'Work folder', 'Branch', 'Model', 'Kind of work', 'Account', 'Tool', 'Command', 'Skill', 'Helper'])
  })
  it('is not by account while one is chosen', async () => {
    await show(fullAnswer(), { configSource: 'claude-config:1' })
    expect(splits()).not.toContain('Account')
  })
  it('shows every name with its share, change and sessions, and adds up', async () => {
    await show()
    expect([...document.querySelectorAll('.cb-breakdown-table th')].map(head => head.textContent)).toEqual(['Project', 'Over time', 'Sessions', 'Change', 'Share', 'Cost'])
    expect(rows()).toEqual([['api', '', '12', '+75%', '70%', '$70.00'], ['site', '', '3', '−32%', '25%', '$25.00'], ['Not recorded', '', '3', '+67%', '5%', '$5.00']])
    expect(title()).toBe('api is more than half of the cost')
    expect(areas().map(area => area.getAttribute('aria-label'))).toEqual(['api, $70.00, 70% of the cost, +75%', 'site, $25.00, 25% of the cost, −32%', 'Not recorded, $5.00, 5% of the cost, +67%'])
    expect(areas()[2]!.className).toContain('cb-hatch')
  })
  it('names kinds of work in the language of the app', async () => {
    setCurrentLocale('fr')
    await show()
    fireEvent.click(within(screen.getByRole('group', { name: 'Répartir par' })).getByRole('button', { name: 'Type de travail' }))
    expect(rows().map(row => row[0])).toEqual(['Code', 'Débogage'])
    expect(document.body.textContent).not.toMatch(/Coding|Debugging/)
  })
  it('names the tool of a command as the app does, also in the title', async () => {
    const answer = fullAnswer(), { rows: commands } = answer.overview!.breakdown!.uses.command
    commands.unshift({ ...commands[0]!, name: 'cursor:edit', uses: 90 })
    await show(answer)
    by('Command')
    expect(title()).toBe('edit (Grok Build) was called the most, 90 times')
    expect(main().textContent).not.toContain('cursor')
  })
  it('counts commands, skills and helpers, and never gives them a share of the cost', async () => {
    await show()
    by('Command')
    expect(title()).toBe('Read was called the most, 40 times')
    expect(main().textContent).toContain('Commands have no cost of their own.')
    expect(rows()).toEqual([['Read', '', '3', '80%', '40'], ['Bash', '', '3', '20%', '10']])
    expect(one().textContent).toContain('40 calls 80% of all')
    expect(one().textContent).not.toContain('$')
    by('Skill')
    expect(title()).toBe('Only review was used')
    expect(one().textContent).toContain('4 times')
    expect(one().textContent).toContain('The prompts it was used in cost $12.50.')
    by('Helper')
    expect(title()).toBe('Runs by helper')
    expect(rows().map(row => row[3])).toEqual(['$2.00', ''])
    expect(one().textContent).not.toContain('No start of it')
  })
  it('has a helper that only worked in these days, and says that it was not started in them', async () => {
    const some = sampleBreakdown()
    some.uses.helper.rows[1] = { name: 'Plan', uses: 0, cost: 7.5, sessions: 1, calls: 0, known: 0, over: [], in: {}, top: [] }
    await show(fullAnswer(some))
    by('Helper')
    expect(rows()[1]).toEqual(['Plan', '', '1', '$7.50', '', '0'])
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    expect(one().textContent).toContain('0 runs')
    expect(one().textContent).toContain('Its own work cost $7.50. No start of it is recorded here, only its cost.')
  })
  it('gives no change where there is nothing to compare with', async () => {
    await show(fullAnswer(sampleBreakdown(), {}, sampleBlock({ before: null })))
    expect([...document.querySelectorAll('.cb-breakdown-table th')].map(head => head.textContent)).not.toContain('Change')
    expect(main().querySelector('.cb-legend')!.textContent).toBe('The larger the area, the larger the part')
  })
  it('shows twelve names, the others on request, and says how many were not sent', async () => {
    const some = sampleBreakdown(), like = some.splits.project!.rows[1]!
    some.splits.project = { rows: Array.from({ length: 60 }, (_, i) => ({ ...like, name: `p${i}`, key: `/w/p${i}`, cost: 60 - i })), others: { count: 117, cost: 20, tokens: 0 } }
    await show(fullAnswer(some))
    expect(rows()).toHaveLength(12)
    expect(title()).toMatch(/^The \d+ largest of 177 make up 5\d% of the cost$/)
    expect(areas()).toHaveLength(13)
    const rest = areas()[12]!
    expect(rest.getAttribute('aria-label')).toContain('165 others')
    fireEvent.click(rest)
    expect(rows()).toHaveLength(60)
    expect(main().textContent).toContain('117 more are not listed, $20.00 in all.')
    expect(areas()[12]!.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(document.querySelectorAll('.cb-breakdown-table tbody tr')[40]!)
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
    expect(rows()).toHaveLength(12)
    expect(one().querySelector('h3')!.textContent).toBe('p0')
  })
  it('opens the details of a name under its row where there is no room beside the table', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    await show()
    expect(one()).toBeNull()
    const row = () => screen.getByRole('button', { name: 'site' }).closest('tr')!
    fireEvent.click(row())
    expect(row().nextElementSibling!.contains(one())).toBe(true)
    expect([one().querySelector('h3'), row().querySelector('button')!.getAttribute('aria-expanded')]).toEqual([null, 'true'])
    fireEvent.click(areas()[0]!)
    expect(one().getAttribute('aria-label')).toBe('api')
    fireEvent.click(screen.getByRole('button', { name: 'api' }).closest('tr')!)
    expect(one()).toBeNull()
    vi.restoreAllMocks()
  })
  it('shows a thirteenth name instead of a button for it', async () => {
    const some = sampleBreakdown(), like = some.splits.project!.rows[1]!
    some.splits.project = { rows: Array.from({ length: 13 }, (_, i) => ({ ...like, name: `p${i}`, key: `/w/p${i}`, cost: 60 - i })) }
    await show(fullAnswer(some))
    expect(rows()).toHaveLength(13)
  })
  it('gives one name alone the whole card, without a table of one row', async () => {
    const some = sampleBreakdown()
    some.splits.project!.rows = some.splits.project!.rows.slice(0, 1)
    await show(fullAnswer(some))
    expect(title()).toBe('Everything went to api')
    expect(main().className).toContain('single')
    expect(document.querySelector('.cb-breakdown-table')).toBeNull()
    expect(main().textContent).not.toContain('Click one')
    some.splits.project!.others = { count: 4, cost: 8, tokens: 0 }
    cleanup(); clearPolledMemo()
    await show(fullAnswer(some))
    expect(rows()).toHaveLength(1)
  })
  it('turns the table around by a column', async () => {
    await show()
    const head = (name: string) => within(document.querySelector<HTMLElement>('.cb-breakdown-table thead')!).getByRole('button', { name })
    fireEvent.click(head('Change'))
    expect(rows().map(row => row[0])).toEqual(['api', 'Not recorded', 'site'])
    fireEvent.click(head('Change'))
    expect(rows().map(row => row[0])).toEqual(['site', 'Not recorded', 'api'])
    expect(head('Change').closest('th')!.getAttribute('aria-sort')).toBe('ascending')
  })
})

describe('one name', () => {
  it('is the largest until another is chosen, by area or by row', async () => {
    await show()
    expect(one().getAttribute('aria-label')).toBe('api')
    fireEvent.click(areas()[1]!)
    expect(one().getAttribute('aria-label')).toBe('site')
    fireEvent.click(screen.getByRole('button', { name: 'api' }))
    expect(one().getAttribute('aria-label')).toBe('api')
    expect(document.querySelector('.cb-breakdown-table tr.on')!.textContent).toContain('api')
  })
  it('says its share, its change and what is in it', async () => {
    await show()
    expect(one().textContent).toContain('$70.00 70% of the cost, +75% from $40.00')
    expect(one().textContent).toContain('12 sessions, 300 calls')
    const parts = [...one().querySelectorAll('.cb-breakdown-parts > div')].map(part => [...part.children].map(line => [...line.children].map(cell => cell.textContent).join(' ') || line.textContent))
    expect(parts).toEqual([['Model', 'Opus 5.5 90%', 'Sonnet 5 10%'], ['Kind of work', 'Coding 50%', '3 others 50%'], ['Branch', 'main 90%', 'Not recorded 10%'], ['Work folder', 'api 86%', 'api-2 14%']])
    expect(one().querySelector('[title="~/api-2"]')).not.toBeNull()
    expect([...one().querySelectorAll('.cb-row')].map(row => row.textContent)).toEqual(['Fix the loginOpus 5.5, Dec 16$30.00', 'Codex in apiSonnet 5$20.00', 'ClaudeOpus 5.5$5.00'])
  })
  it('names a work folder in full when two of them end alike', async () => {
    const breakdown = sampleBreakdown()
    breakdown.names = breakdown.names.map(name => name === '/Users/alex/api-2' ? '/Users/alex/old/api' : name)
    await show(fullAnswer(breakdown))
    expect(one().querySelector('.cb-breakdown-parts')!.textContent).toContain('~/api86%~/old/api14%')
  })
  it('says how many times as much it became', async () => {
    const breakdown = sampleBreakdown()
    breakdown.splits.project!.rows[0]!.before = { cost: 3.5 }
    await show(fullAnswer(breakdown))
    expect(one().textContent).toContain('$70.00 70% of the cost, 20× from $3.50')
  })
  it('says in the middle of a line that there was none before', async () => {
    const breakdown = sampleBreakdown()
    breakdown.splits.project!.rows[0]!.before = { cost: 0 }
    await show(fullAnswer(breakdown))
    expect(one().textContent).toContain('$70.00 70% of the cost, none before')
  })
  it('has a column for every day, also for those without use', async () => {
    await show()
    const marks = [...one().querySelectorAll('[data-mark]')]
    expect(marks.map(mark => mark.getAttribute('aria-label'))).toHaveLength(8)
    expect(marks[1]!.getAttribute('aria-label')).toBe('Wednesday, December 16, $50.00')
    expect([...one().querySelectorAll('.cb-column > span')].at(-1)!.textContent).toBe('Today')
    fireEvent.pointerEnter(marks[0]!)
    expect(tip()).toBe('Tuesday, December 15Nothing used')
  })
  it('counts in whole numbers beside the chart', async () => {
    const some = sampleBreakdown()
    some.uses.helper.rows[0]!.over = [[1, 2], [3, 1]]
    await show(fullAnswer(some))
    by('Helper')
    expect([...one().querySelectorAll('.cb-grid span')].map(tick => tick.textContent)).toEqual(['0', '1', '2'])
  })
  it('says how much of it nobody can look into any more', async () => {
    const some = sampleBreakdown(), row = some.splits.project!.rows[0]!
    row.known = 28
    await show(fullAnswer(some))
    expect(one().textContent).toContain('$42.00 of it comes from sessions whose files are gone')
    expect(one().textContent).toContain('≥ 12 sessions')
    expect(rows()[0]![2]).toBe('≥ 12')
    expect(one().textContent).not.toContain('300 calls')
    cleanup(); clearPolledMemo()
    Object.assign(row, { known: 0, sessions: 0, calls: 0, in: {}, top: [] })
    await show(fullAnswer(some))
    expect(one().textContent).toContain('Its session files are gone, so nobody knows what was in it.')
    expect(rows()[0]![2]).toBe('Not recorded')
  })
  it('tells no price from free', async () => {
    const some = sampleBreakdown()
    some.splits.model!.rows.push({ ...some.splits.model!.rows[2]!, name: 'Gateway', cost: 0, before: undefined, tokens: 900, known: 900 }, { ...some.splits.model!.rows[2]!, name: 'Llama', cost: 0, before: undefined, tokens: 800, known: 800 })
    await show(fullAnswer(some, { unpricedModels: [{ model: 'Gateway', calls: 1, tokens: 900 }], localModelSavings: { totalUSD: 2, calls: 1, byModel: [{ name: 'Llama', savingsUSD: 2 }], byProvider: [] } } as never), { view: 'models' })
    expect(rows().slice(3).map(row => [row[0], row.at(-2), row.at(-1)])).toEqual([['Gateway', '', 'No price'], ['Llama', '', 'Free']])
    expect(areas()).toHaveLength(3)
    fireEvent.click(screen.getAllByRole('button', { name: 'Gateway' })[0]!)
    expect(one().textContent).toContain('No price')
    expect(one().textContent).not.toContain('of the cost')
  })
  it('marks an estimate', async () => {
    const some = sampleBreakdown()
    some.splits.project!.rows[1]!.estimated = 20
    await show(fullAnswer(some))
    expect(rows().map(row => row.at(-1))).toEqual(['$70.00', '~$25.00', '$5.00'])
    expect(one().textContent).not.toContain('~$')
    cleanup(); clearPolledMemo()
    some.splits.project!.rows[0]!.estimated = 60
    await show(fullAnswer(some, {}, { ...sampleBlock(), estimated: [[1, 50]] }))
    expect(one().textContent).toContain('~$70.00 70% of the cost, +75% from ~$40.00')
    // The list of sessions knows the first and the last to be none.
    expect([...one().querySelectorAll('.cb-list .r')].map(cell => cell.textContent)).toEqual(['Cost', '$30.00', '~$20.00', '$5.00'])
    expect([...one().querySelectorAll('.cb-columns [data-mark]')].map(mark => mark.getAttribute('aria-label')!.split(', ').at(-1)).filter(text => text?.includes('$'))).toEqual(['~$50.00', '$20.00'])
  })
})

describe('the ways on', () => {
  const only = () => screen.queryByRole('button', { name: 'Show only this everywhere' })
  const sessions = () => screen.queryByRole('button', { name: 'See its sessions' })
  it('filter the app by a project, a tool or an account', async () => {
    await show()
    fireEvent.click(only()!)
    expect(ways.project).toHaveBeenCalledWith({ name: 'api', path: '/w/api', label: 'api' })
    fireEvent.click(sessions()!)
    expect(ways.sessions).toHaveBeenLastCalledWith(projectFilters('/w/api'))
    by('Tool')
    fireEvent.click(only()!)
    expect(ways.tool).toHaveBeenCalledWith('claude')
    expect(sessions()).toBeNull()
  })
  it('choose an account only when it is one of those on offer', async () => {
    const data = fullAnswer()
    data.claudeConfigs = { selectedId: null, options: [{ id: 'claude-config:1', label: 'Work' }] } as never
    await show(data)
    by('Account')
    fireEvent.click(only()!)
    expect(ways.account).toHaveBeenCalledWith('claude-config:1')
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(only()).toBeNull()
  })
  it('open the sessions of a model, a kind of work, a branch and a folder', async () => {
    await show()
    const opened = (name: string) => { by(name); expect(only()).toBeNull(); fireEvent.click(sessions()!); return ways.sessions.mock.lastCall![0] }
    expect(opened('Model')).toEqual(modelFilters(['Opus 5.5']))
    expect(opened('Kind of work')).toEqual(categoryFilters('coding'))
    expect(opened('Branch')).toEqual(unionFilters(branchFilters('/w/api', 'main'), branchFilters('/w/api-2', 'main')))
    expect(opened('Work folder')).toEqual(projectFilters('/Users/alex/api'))
  })
  it('lead from what nobody recorded and from a command to no list', async () => {
    await show()
    fireEvent.click(areas()[2]!)
    expect([only(), sessions()]).toEqual([null, null])
    by('Command')
    expect([only(), sessions()]).toEqual([null, null])
  })
  it('open one session under the key the list knows it by', async () => {
    await show()
    fireEvent.click(screen.getByText('Fix the login'))
    expect(ways.sessions).toHaveBeenCalledWith(sessionFilters({ provider: 'claude', sessionId: 's1' }), 'claude\u0000-w-api\u0000s1')
  })
  it('open the session of the account it is of, where two have one with the same id', async () => {
    const some = sampleBreakdown()
    some.sessions[1] = ['s1', 'claude', '-w-api', 5, 1, 0, 20, '', 'claude-config:2']
    await show(fullAnswer(some))
    fireEvent.click(screen.getByText('Claude in api'))
    expect(ways.sessions).toHaveBeenCalledWith(sessionFilters({ provider: 'claude', sessionId: 's1' }), 'claude\u0000-w-api\u0000s1\u0000claude-config:2')
  })
  it('compare models, set a price, and open a part of the grid', async () => {
    const some = sampleBreakdown()
    some.models.push(sampleModel('Gateway', 0, { unpriced: true }))
    await show(fullAnswer(some, { unpricedModels: [{ model: 'Gateway', calls: 1, tokens: 900 }] } as never))
    fireEvent.click(screen.getByRole('button', { name: 'Compare two' }))
    expect(ways.go).toHaveBeenLastCalledWith('compare')
    for (const button of screen.getAllByRole('button', { name: 'Set a price' })) { fireEvent.click(button); expect(ways.go).toHaveBeenLastCalledWith('settings', 'aliases') }
    expect(screen.getAllByRole('button', { name: 'Set a price' })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Opus 5.5, Debugging, $5.00' }))
    expect(ways.sessions).toHaveBeenLastCalledWith(unionFilters(modelFilters(['Opus 5.5']), categoryFilters('debugging')))
    expect(screen.getByRole('button', { name: 'Haiku 4.5, Coding, Nothing used' }).getAttribute('aria-disabled')).toBe('true')
  })
})

describe('the models', () => {
  it('say what they read and wrote and what it cost', async () => {
    await show()
    expect(card(/^40% of the cost is writing to the cache$/).querySelector('.cb-legend')!.textContent).toBe('New input~$20.00, 20%Written to cache~$40.00, 40%Read from cache~$10.00, 10%Output~$30.00, 30%')
    expect(rows('.cb-breakdown-tokens')).toEqual([
      ['Opus 5.5Claude', '100', '100K', '40K', '900K', '50K12K thinking', '', '$60.00'], ['Sonnet 5Claude, Codex', '200', '200K', '80K', '1.8M', '100K', '', '~$30.00'], ['Haiku 4.5Claude', '100', '100K', '40K', '900K', '50K', '', '$10.00'],
    ])
    expect(card(/^Opus 5.5 on Coding is the largest part, \$55.00$/)).toBeTruthy()
  })
  it('tell a free model from one without a price', async () => {
    await show(fullAnswer(sampleBreakdown({ models: [sampleModel('Opus 5.5', 60), sampleModel('Llama', 0, { saved: 2 }), sampleModel('Gateway', 0, { unpriced: true }), sampleModel('Flat', 0)] })))
    expect(rows('.cb-breakdown-tokens').map(row => row.at(-1))).toEqual(['$60.00', 'Free', 'Set a price', '$0.00'])
  })
  it('say what they leave out because its session files are gone, and only then', async () => {
    const left = '$40.00 of the cost comes from sessions whose files are gone, so it is left out here.', said = () => [...document.querySelectorAll('.cb-tile')].filter(tile => tile.textContent!.includes(left)).map(tile => tile.querySelector('table, .cb-breakdown-grid')!.className)
    await show()
    expect(document.body.textContent).not.toContain('left out here')
    cleanup(); clearPolledMemo()
    const { models, work } = sampleBreakdown()
    await show(fullAnswer(sampleBreakdown({ models: models.filter(row => row.name === 'Opus 5.5'), work: work.filter(row => row.name === 'Opus 5.5') })))
    expect(said()).toEqual(['cb-table cb-breakdown-tokens', 'cb-breakdown-grid'])
    // The amount the Overview names, where the others cost more by now than on their day.
    cleanup(); clearPolledMemo()
    const answer = fullAnswer(sampleBreakdown({ models: models.filter(row => row.name === 'Opus 5.5'), work: work.filter(row => row.name === 'Opus 5.5') }))
    answer.overview!.flow = { ...answer.overview!.flow, missing: 43 }
    await show(answer)
    expect(document.body.textContent!.match(/\$43\.00 of the cost comes from sessions whose files are gone/g)).toHaveLength(2)
  })
  it('say that a part can not be split', async () => {
    await show(fullAnswer(sampleBreakdown({ models: [sampleModel('Opus 5.5', 95), sampleModel('Haiku 4.5', 5, { parts: undefined })] })))
    expect(document.querySelector('.cb-breakdown-kinds .cb-legend')!.textContent).toContain('$5.00')
    expect(document.querySelectorAll('.cb-breakdown-kinds .cb-hatch').length).toBeGreaterThan(0)
  })
})

describe('what the numbers leave out', () => {
  it('is said with the names it is about', async () => {
    await show(fullAnswer(sampleBreakdown(), {
      unpricedModels: [{ model: 'Gateway', calls: 2, tokens: 900 }, { model: 'Other', calls: 1, tokens: 100 }], localModelSavings: { totalUSD: 2, calls: 1, byModel: [{ name: 'Llama', savingsUSD: 2 }], byProvider: [] },
      providerDetails: [{ id: 'gate', label: 'Team gateway', cost: 41.2, excludedFromTotal: true }, { id: 'claude', label: 'Claude', cost: 90 }],
    } as never))
    const notes = card(/^2 models are missing from the total$/).textContent!
    expect(notes).toContain('Gateway, OtherNo price is known. 3 calls and 1K tokens count as nothing.')
    expect(notes).toContain('$5.00 of the total is an estimate5% of the cost. Exact numbers are missing here: Codex')
    expect(notes).toContain('Free on this computer: LlamaA paid model would have cost about $2.00')
    expect(notes).toContain('Not in the total: Team gatewayIt counted $41.20')
    expect(notes).toContain('Claude Code bills some calls it doesn\'t write down')
  })
  it('is nothing when nothing is left out', async () => {
    await show(fullAnswer(sampleBreakdown({ models: [sampleModel('GPT-5.5', 100, { tool: 'codex', toolName: 'Codex' })] })))
    expect(screen.queryByText('Good to know about these numbers')).toBeNull()
  })
})

describe('until and unless the full answer is here', () => {
  it('asks once, for what the page shows', async () => {
    await show(fullAnswer(), { period: 'month', provider: 'claude', range: { from: '2026-12-01', to: '2026-12-05' }, configSource: 'claude-config:1' })
    expect(mocks.getBreakdown.mock.calls).toEqual([['month', 'claude', { from: '2026-12-01', to: '2026-12-05' }, 'claude-config:1']])
  })
  it('stands on what the frame knows, and says that more is coming', async () => {
    await show(null)
    expect(figures()[0]![1]).toBe('$100.00')
    expect(rows().map(row => row.at(-1))).toEqual(['$70.00', '$25.00', '$5.00'])
    expect(splits()).toContain('Work folder')
    expect(within(one()).getByRole('status')).toBeTruthy()
    by('Work folder')
    expect(document.querySelector('.cb-breakdown')).toBeNull()
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0)
  })
  it('does without it on an older command line tool, and says so', async () => {
    await show(OLD)
    expect(rows().map(row => row.at(-1))).toEqual(['$70.00', '$25.00', '$5.00'])
    expect(one().textContent).toContain('Update the command line tool to see what is in each name.')
    expect(splits()).toEqual(['Project', 'Branch', 'Model', 'Kind of work', 'Tool', 'Command', 'Skill', 'Helper'])
    expect(document.querySelector('.cb-breakdown-tokens')).toBeNull()
  })
  it('says how many commands an older tool lists', async () => {
    await show(OLD, { overview: polled(shortAnswer({ tools: Array.from({ length: 10 }, (_, i) => ({ name: `T${i}`, calls: 20 - i })) } as never)) })
    by('Command')
    expect(main().textContent).toContain('Only the 10 most used are listed.')
    expect(title()).not.toContain('largest')
  })
  it('says why it failed, and keeps saying so while it tries again', async () => {
    const view = await show({ kind: 'nonzero', message: 'The tool stopped' })
    expect(one().textContent).toContain('What is in each name could not be read: The tool stopped')
    mocks.getBreakdown.mockReturnValue(new Promise(() => {}))
    await view.again({ refreshToken: 1 })
    expect(one().textContent).toContain('What is in each name could not be read: The tool stopped')
  })
  it('keeps the last full answer when a refresh fails', async () => {
    const view = await show()
    mocks.getBreakdown.mockRejectedValue({ kind: 'nonzero', message: 'The tool stopped' })
    await view.again({ refreshToken: 1 })
    await waitFor(() => expect(document.querySelector('header')!.textContent).toContain('The tool stopped'))
    expect(document.querySelector('.cb-breakdown-tokens')).not.toBeNull()
  })
  it('never shows numbers of another account or period while those of this one load', async () => {
    const view = await show(fullAnswer(), { overview: polled(shortAnswer()) })
    mocks.getBreakdown.mockReturnValue(new Promise(() => {}))
    await view.again({ configSource: 'claude-config:1', overview: polled(null, { switching: true }) })
    expect(document.querySelector('.cb-breakdown')).toBeNull()
    expect(document.querySelector('.cb-figures')).toBeNull()
  })
  it('says so when the frame has nothing but an error, or a tool too old for charts', async () => {
    const view = await show(OLD, { overview: polled(null, { error: { kind: 'nonzero', message: 'No tool' } as never }) })
    expect(view.container.textContent).toContain('No tool')
    cleanup(); clearPolledMemo()
    await show(OLD, { overview: polled(samplePayload(undefined)) })
    expect(screen.getByText('Update the command line tool to see charts here')).toBeTruthy()
  })
  it('asks for nothing after a timeout or before the app is ready', async () => {
    await show(fullAnswer(), { overview: polled(shortAnswer(), { error: { kind: 'timeout', message: 'slow' } as never }) })
    cleanup()
    await show(fullAnswer(), { ready: false })
    expect(mocks.getBreakdown).not.toHaveBeenCalled()
  })
  it('says in words when nothing was used', async () => {
    const none = sampleBlock({ total: totals({ cost: 0, calls: 0, tokens: 0, sessions: 0 }) }), lead = () => document.querySelector('.cb-lead')!.textContent
    await show(fullAnswer(sampleBreakdown(), {}, none))
    expect(lead()).toBe('Nothing used in these days.')
    expect(document.querySelector('.cb-tile')).toBeNull()
    cleanup(); clearPolledMemo()
    await show(fullAnswer(sampleBreakdown(), {}, none), { provider: 'codex' })
    expect(lead()).not.toBe('Nothing used in these days.')
  })
})

describe('the areas', () => {
  it('take wide letters for twice as wide', () => {
    expect(['Dec 21', '12月21日', '월 21'].map(lettersOf)).toEqual([6, 8, 5])
  })
  it('are one stop for the keyboard, and the arrows walk through them', async () => {
    await show()
    expect(areas().filter(area => area.tabIndex === 0)).toHaveLength(1)
    areas()[0]!.focus()
    fireEvent.keyDown(areas()[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(areas()[1])
    expect(tip()).toContain('site')
    expect(tip()).toContain('25% of the cost, −32%')
  })
  it('are gone when nothing in the split has an amount', async () => {
    const some = sampleBreakdown()
    some.splits.project!.rows.forEach(row => { row.cost = 0; row.tokens = undefined })
    await show(fullAnswer(some))
    expect(areas()).toEqual([])
    expect(title()).toBe('Tokens by project')
  })
})

it('has every word in every language', async () => {
  for (const locale of LOCALES) {
    setCurrentLocale(locale)
    await show(fullAnswer(sampleBreakdown(), { unpricedModels: [{ model: 'Gateway', calls: 2, tokens: 900 }] } as never))
    for (const button of within(document.querySelector<HTMLElement>('.cb-breakdown-by')!).getAllByRole('button')) { fireEvent.click(button); expect(document.body.textContent).not.toMatch(/next\.|\{[a-z]+\}/) }
    cleanup(); clearPolledMemo()
  }
}, 20_000)
