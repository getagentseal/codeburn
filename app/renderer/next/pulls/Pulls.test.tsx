// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { prFilters } from '../../lib/investigation'
import type { MenubarPayload } from '../../lib/types'
import { PullRequestsContent } from '../../sections/PullRequests'
import { sampleBlock, samplePayload } from '../overview/sample'
import { PullsPage, type PullsProps } from './Pulls'
import type { Pull, Pulls } from './rules'
import { closed, merged, mergedAfter, open, pullOf, runOf, samplePulls } from './sample'

const mocks = vi.hoisted(() => ({ getOverview: vi.fn(), openExternal: vi.fn(async () => {}) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const ways = { sessions: vi.fn(), day: vi.fn(), tool: vi.fn(), project: vi.fn(), go: vi.fn() }
const onAccount = vi.fn()
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const payload = (pullRequests: Pulls | undefined = samplePulls(), current: object = {}, block = sampleBlock()) => samplePayload(block, { ...(pullRequests ? { pullRequests } : {}), ...current })
const many = (rows: Pull[]) => samplePulls({ rows, attributedCost: rows.reduce((sum, row) => sum + row.cost, 0), unattributedCost: 0 })

let width = 0
function show(data: MenubarPayload | null = payload(), over: Partial<PullsProps> = {}) {
  const props: PullsProps = { overview: polled(data), period: 'week', provider: 'all', range: null, account: null, onAccount, covers: null, nothing: 'Nothing here.', ways, ...over }
  const view = render(<PullsPage {...props} />)
  return { ...view, again: (next: Partial<PullsProps>) => view.rerender(<PullsPage {...props} {...next} />) }
}
const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => part.textContent))
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-pull]')]
const cells = () => rows().map(row => [...row.children].slice(1).map(cell => cell.textContent))
const one = () => document.querySelector<HTMLElement>('.cb-pulls-one')!
const sums = (root: Element) => [...root.querySelectorAll('.cb-sums > div')].map(line => [...line.children].map(part => part.textContent))
const terms = () => Object.fromEntries([...one().querySelectorAll('.cb-terms > div')].map(term => [...term.children].map(part => part.textContent)))
const card = (title: RegExp) => screen.getByText(title, { selector: 'h2, h3' }).closest<HTMLElement>('.cb-tile')!
const text = () => document.body.textContent!

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 22, 12))
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  width = 0
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.restoreAllMocks() })

describe('the figures', () => {
  it('say what they cost, how much of everything that is, and what came after a review', () => {
    show()
    expect(figures()).toEqual([
      ['In pull requests', '$68.00', '68% of the cost in the last 7 days'],
      ['Pull requests', '3', '1 last seen open, 1 merged, 1 closed'],
      ['After the first review', '$10.00', '15% of the pull request cost'],
      ['Review runs', '$8.00', '4 runs in 2 pull requests'],
      ['A typical one costs', '$18.00', 'The middle one of 3'],
    ])
    expect(document.querySelector('[aria-description]')!.getAttribute('aria-description')).toBe('3 sessions worked on them. Includes 1 helper.')
  })

  it('are the same as on the page before', () => {
    const pulls = many([...Array(7)].map((_, i) => mergedAfter(1 + i, 1.004 + i * 3.337, 20 + i)))
    show(payload(pulls))
    const now = figures(), listed = cells().map(cell => cell.at(-1))
    cleanup()
    render(<PullRequestsContent overview={polled(payload(pulls))} period="week" provider="all" />)
    const before = [...document.querySelectorAll('.pr-summary-item strong')].map(value => value.textContent)
    expect([now[0]![1], now[1]![1]]).toEqual(before.slice(0, 2))
    expect(pulls.rows.every((row, i) => text().includes(listed[i]!))).toBe(true)
  })

  it('do not turn a review nobody saw into zero', () => {
    show(payload(many([open, pullOf()])))
    expect(figures()).toContainEqual(['After the first review', "Can't tell", 'No review was seen here'])
    expect(figures().map(figure => figure[0])).not.toContain('Review runs')
    expect(text()).not.toContain('$0.00')
  })

  it('tell how long the middle one of the merges took, from three on', () => {
    show(payload(many([mergedAfter(2, 5, 1), mergedAfter(5, 4, 2), mergedAfter(60, 3, 3)])))
    expect(figures()).toContainEqual(['Opened to merged', '5 hours', 'The middle one of 3'])
  })

  it('call no price by its name', () => {
    const view = show(payload(many([open, { ...merged, cost: 0 }])))
    expect(figures().slice(2, 4)).toEqual([['After the first review', 'No price', '1 pull request'], ['Review runs', 'No price', '3 runs in 1 pull request']])
    view.again({ overview: polled(payload(many([{ ...open, cost: 0 }, { ...merged, cost: 0 }]))) })
    expect(figures()[0]).toEqual(['In pull requests', 'No price', 'in the last 7 days'])
    view.again({ overview: polled(payload(many([{ ...open, cost: 0, savingsUSD: 1 }, { ...merged, cost: 0, savingsUSD: 1 }]))) })
    expect(figures()[0]![1]).toBe('Free')
    expect(text()).not.toContain('$0.00')
  })

  it('say when nothing came after a review', () => {
    show(payload(many([closed, open])))
    expect(figures()[2]).toEqual(['After the first review', 'Nothing', '0% of the pull request cost'])
  })

  it('say when the usual cost is not known', () => {
    show(payload(many([open])))
    expect(figures().map(figure => figure[1])).toContain("Can't tell")
  })

  it('mark an estimate', () => {
    show(payload(samplePulls({ rows: [{ ...merged, runList: [runOf('s5', 40, { estimated: true })] }, open] })))
    expect(figures()[0]![1]).toBe('~$50.00')
  })

  it('never add up what an older command line tool counts twice', () => {
    show(payload(samplePulls({ attributedCost: undefined, unattributedCost: undefined })))
    expect(figures()).toEqual([['Sessions with a pull request', '$70.00', '3 sessions'], ['Pull requests', '3', '1 last seen open, 1 merged, 1 closed']])
    expect(text()).toContain("so these don't add up")
    expect(screen.queryByText(/isn't in a pull request/)).toBeNull()
  })

  it('say that only this computer is counted when several are shown', () => {
    show({ ...payload(), combined: { perDevice: [], combined: {} } } as unknown as MenubarPayload, { covers: <p>One computer</p> })
    expect(document.querySelector('header .cb-pulls-roomy + p, header .cb-figures + p, header div + p')!.textContent).toBe('One computer')
    expect(text()).toContain('Cost on this computer$100.00')
    expect(text()).not.toContain('Cost on the Overview')
  })
})

describe('the list', () => {
  it('counts the work around the first one with it only where that is said', () => {
    show(payload(many([{ ...merged, carriedUSD: 30 }, open])))
    expect(screen.getByRole('heading', { level: 2, name: 'api #12 and the work around it cost the most, $40.00' })).toBeTruthy()
    expect(text()).toContain('$30.00 is from work in the same sessions that never named it')
  })

  it('says what each one is, what came after its review, and what it cost', () => {
    show()
    expect(screen.getByRole('heading', { level: 2, name: 'api #12 cost the most, $40.00' })).toBeTruthy()
    expect(cells()).toEqual([
      ['api#12Merged Dec 17, 2 follow-up rounds', '$10.00', '$40.00'],
      ['site#3Closed Dec 19, no follow-ups', 'Nothing', '$18.00'],
      ['api#9Last seen open, no follow-ups', 'No review seen', '$10.00'],
    ])
  })

  it('calls none by the name of a session, which stands only at its work', () => {
    show()
    const name = 'Fix the login'
    expect(document.querySelector('.cb-pulls-list')!.textContent).not.toContain(name)
    expect([...one().querySelectorAll('*')].filter(part => part.children.length === 0 && part.textContent === name).map(part => part.closest('li')?.className)).toEqual(['work'])
  })

  it('keeps what is not known apart from nothing', () => {
    show(payload(many([merged, pullOf({ label: 'acme/api#1', url: 'u1', state: 'draft' }), pullOf({ label: 'acme/api#2', url: 'u2', linkEvidence: null, approx: true }), pullOf({ label: 'acme/api#3', url: 'u3', cost: 0 }), pullOf({ label: 'acme/api#4', url: 'u4', cost: 0, savingsUSD: 1, state: 'merged' })])))
    expect(cells().slice(1)).toEqual([
      ['api#1Last seen as a draft', 'No review seen', '$10.00'],
      ['api#2State not known', "Can't tell", '~$10.00'],
      ['api#3State not known', 'No price', 'No price'],
      ['api#4Merged', 'Free', 'Free'],
    ])
    expect(text()).not.toContain('$0.00')
  })

  it('names no costliest one when two cost the same, or its name is a line of its own', () => {
    const view = show(payload(many([open, pullOf({ url: 'u', label: 'acme/api#10' })])))
    expect(screen.getByRole('heading', { level: 2, name: 'What each one cost' })).toBeTruthy()
    view.again({ overview: polled(payload(many([{ ...merged, label: `acme/${'long'.repeat(12)}#12` }, open]))) })
    expect(screen.getByRole('heading', { level: 2, name: 'What each one cost' })).toBeTruthy()
  })

  it('names no costliest one that only a link of the tool ties to its work', () => {
    const view = show(payload(many([merged, open])))
    expect(screen.getByRole('heading', { level: 2, name: 'api #12 cost the most, $40.00' })).toBeTruthy()
    view.again({ overview: polled(payload(many([{ ...merged, linkEvidence: 'pr-link-only' }, open]))) })
    expect(screen.getByRole('heading', { level: 2, name: 'What each one cost' })).toBeTruthy()
  })

  it('marks what an even part makes a guess', () => {
    show(payload(many([{ ...merged, approx: true }, { ...closed, approx: true }])))
    expect(cells().map(cell => cell.slice(1))).toEqual([['~$10.00', '~$40.00'], ["Can't tell", '~$18.00']])
    expect(sums(one())).toEqual([['Building', '~$25.00'], ['Review runs', '~$5.00'], ['After the first review', '~$10.00'], ['In all, 2 sessions', '~$40.00']])
    fireEvent.click(rows()[1]!)
    expect(sums(one())[2]).toEqual(['After the first review', "Can't tell"])
  })

  it('has no column for what an older command line tool never sent', () => {
    show(payload(many([merged, open].map(row => ({ ...row, costSplit: undefined, reviewRuns: undefined })))))
    expect(cells().map(cell => cell.length)).toEqual([2, 2])
    expect(text()).toContain("This version of the command line tool doesn't say what came after a review.")
  })

  it('shows one state at a time, and offers only those there are', () => {
    const view = show()
    const pick = within(screen.getByRole('group', { name: 'Show' }))
    expect(pick.getAllByRole('button').map(button => button.textContent)).toEqual(['All', 'Last seen open', 'Merged', 'Closed'])
    fireEvent.click(pick.getByText('Closed'))
    expect(cells()).toHaveLength(1)
    expect(screen.queryByText(/cost the most/)).toBeNull()
    expect(one().getAttribute('aria-label')).toBe('site #3')
    // That state is gone with the next numbers.
    view.again({ overview: polled(payload(many([merged, open]))) })
    expect(cells()).toHaveLength(2)
  })

  it('shows more on demand', () => {
    show(payload(many([...Array(20)].map((_, i) => mergedAfter(2, 20 - i, i + 1)))))
    expect(rows()).toHaveLength(14)
    fireEvent.click(screen.getByText('Show all 20'))
    expect(rows()).toHaveLength(20)
    fireEvent.click(rows()[17]!)
    fireEvent.click(screen.getByText('Show fewer'))
    expect(rows()).toHaveLength(14)
    expect(one().getAttribute('aria-label')).toBe('api #1')
  })

  it('has no column for the time after a review where nothing came after one', () => {
    show(payload(many([mergedAfter(2, 4, 30), mergedAfter(3, 2, 31)])))
    expect(cells().map(row => row.length)).toEqual([2, 2])
    expect(text()).not.toContain('No review seen$')
  })

  it('calls each one by its own title, with its number below', () => {
    show(payload(many([{ ...merged, title: 'Keep people logged in' }, open, ...[...Array(8)].map((_, i) => mergedAfter(2, 1, i + 30))])))
    expect(cells().slice(0, 2).map(([first]) => first)).toEqual(['Keep people logged inapi #12Merged Dec 17, 2 follow-up rounds', 'api#9Last seen open, no follow-ups'])
    expect(one().getAttribute('aria-label')).toBe('Keep people logged in')
    expect(one().querySelector('h3')!.textContent).toBe('Keep people logged in')
    expect(one().querySelector('h3 + p')!.textContent).toMatch(/^api #12/)
    expect(screen.getByRole('button', { name: /^Keep people logged in, \$40.00, api #12, / })).toBeTruthy()
  })

  it('opens the details under a row where there is no room beside it', () => {
    width = 600
    show()
    expect(document.querySelector('.cb-pulls-one')).toBeNull()
    fireEvent.click(rows()[1]!)
    expect(rows()[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(rows()[1]!.nextElementSibling!.contains(one())).toBe(true)
    expect(one().querySelector('h3')).toBeNull()
    fireEvent.click(rows()[1]!)
    expect(document.querySelector('.cb-pulls-one')).toBeNull()
  })

  it('needs no list for a single one', () => {
    show(payload(many([merged])))
    expect(rows()).toHaveLength(0)
    expect(one().querySelector('h3')!.textContent).toBe('api #12')
  })
})

describe('the chosen one', () => {
  it('splits its cost so that the parts add up', () => {
    show()
    expect(sums(one())).toEqual([['Building', '$25.00'], ['Review runs', '$5.00'], ['After the first review', '$10.00'], ['In all, 2 sessions', '$40.00']])
    expect([...one().querySelectorAll<HTMLElement>('.cb-share i')].map(part => part.style.getPropertyValue('--v'))).toEqual(['62.5%', '12.5%', '25%'])
  })

  it('tells what happened, day by day', () => {
    show(payload(many([merged, open, ...[...Array(8)].map((_, i) => mergedAfter(2, 1, i + 30))])))
    expect([...one().querySelectorAll('.cb-pulls-story > li')].map(line => line.textContent)).toEqual([
      'Wednesday, December 16', '09:00Fix the loginOpened it, 1 helper$28.00', '12:00Opened', '14:00Review run by Opus 5.5', '15:00Follow-up round 1',
      'Thursday, December 17', '09:00Review run by Opus 5.5', '10:00You asked for changes', '10:30Session without a titleRan gh on it$12.00', '11:00Follow-up round 2', '14:00Merged',
    ])
  })

  it('shows the start of a long story first', () => {
    show()
    expect(one().querySelectorAll('.cb-pulls-story > li:not(.day)')).toHaveLength(6)
    fireEvent.click(screen.getByText('Show all 9'))
    expect(one().querySelectorAll('.cb-pulls-story > li:not(.day)')).toHaveLength(9)
  })

  it('leads to its sessions and to the pull request', () => {
    show()
    fireEvent.click(within(one()).getByText('Fix the login', { selector: 'button' }))
    expect(ways.sessions).toHaveBeenLastCalledWith(expect.objectContaining({ sessions: [{ provider: 'claude', sessionId: 's1' }] }), 'claude\0api\0s1')
    fireEvent.click(screen.getByText('See its sessions'))
    expect(ways.sessions).toHaveBeenLastCalledWith(prFilters(merged.url))
    fireEvent.click(screen.getByText('Open on GitHub'))
    expect(mocks.openExternal).toHaveBeenCalledWith(merged.url)
  })

  it('does not call another site GitHub', () => {
    show(payload(many([{ ...merged, url: 'https://git.example.com/a/b/pull/12' }])))
    expect(screen.queryByText('Open on GitHub')).toBeNull()
    fireEvent.click(screen.getByText('Open in the browser'))
    expect(mocks.openExternal).toHaveBeenCalledWith('https://git.example.com/a/b/pull/12')
  })

  it('gives the facts', () => {
    show()
    expect(terms()).toEqual({ 'Follow-ups': '2 follow-up rounds, 3 pushes', Reviews: '2 runs by Opus 5.5, 1 posted from your session', 'Worked on': expect.stringContaining('16'), Used: '1 helper, 90 calls', Models: 'Opus 5.5, Sonnet 5', 'Kinds of work': 'Coding 75%, Testing 25%' })
    fireEvent.click(rows()[2]!)
    expect(terms()['Used']).toBe('12 calls')
    expect(terms()).toMatchObject({ 'Follow-ups': 'None after it was opened', Reviews: 'No review seen', 'Other work': '$8.00 is from work in the same sessions that never named it' })
  })

  it('says of its rounds only what was seen', () => {
    const view = show(payload(many([{ ...merged, oneShot: null }])))
    expect(terms()['Follow-ups']).toBe('2 rounds seen, there may be more')
    view.again({ overview: polled(payload(many([pullOf()]))) })
    expect(terms()['Follow-ups']).toBe('Not tracked for this one')
  })

  it('says how sure its link and its price are', () => {
    show(payload(many([{ ...merged, linkEvidence: 'pr-link-only' }]), { unpricedModels: [{ model: 'Sonnet 5', calls: 1, tokens: 1 }] }))
    expect(terms()).toMatchObject({ 'Tied by': 'Only a link the tool left. No command or prompt names it', Price: 'Not known for Sonnet 5, so it cost more than this' })
  })

  it.each<[string, Partial<Pull>, string]>([
    ['merged', merged, 'Merged Dec 17, 14:00, 26 hours after it was opened.'],
    ['merged, its open not seen', { ...merged, openedAt: null }, "Merged Dec 17, 14:00. When it was opened wasn't seen."],
    ['merged, no time', { state: 'merged' }, 'Merged.'],
    ['closed', closed, 'Closed Dec 19, 13:00 without a merge.'],
    ['closed, by an older command line tool', { ...closed, closedAt: undefined }, 'Closed without a merge.'],
    ['open', open, 'Opened Dec 18, 12:00. Nothing after that says it was merged or closed.'],
    ['open, no time', { state: 'open' }, 'Last seen open.'],
    ['opened again after it was closed', { ...open, state: 'open' }, 'Opened Dec 18, 12:00. Last seen open.'],
    ['a draft', { ...open, state: 'draft' }, 'Opened Dec 18, 12:00. Last seen as a draft.'],
    ['unknown', {}, "Your sessions don't say whether it is open or merged."],
  ])('says its state in full: %s', (_, over, sentence) => {
    show(payload(many([pullOf(over)])))
    expect(one().querySelector('.cb-hint')!.textContent).toBe(sentence)
  })

  it('says why there is no split', () => {
    const split = (over: Partial<Pull>) => { cleanup(); show(payload(many([pullOf(over)]))); return [one().querySelectorAll('.cb-share').length, sums(one()).length, one().querySelectorAll('.cb-hint')[1]?.textContent.split(/[ .]/).slice(0, 3).join(' ')] }
    expect(split({})).toEqual([0, 1, 'No review was'])
    expect(split({ linkEvidence: null, approx: true })).toEqual([0, 1, 'An even part'])
    expect(split({ ...merged, approx: true })).toEqual([1, 4, 'Part of it'])
    expect(split({ costSplit: undefined })).toEqual([0, 1, 'This version of'])
    expect(split({ ...merged, cost: 0 })).toEqual([0, 1, undefined])
  })
})

describe('the charts', () => {
  const rounds = many([mergedAfter(2, 4, 1), mergedAfter(5, 6, 2), mergedAfter(60, 15, 3, 2), mergedAfter(70, 25, 4, 3), mergedAfter(9, 0, 5, null), open])

  it('hold the time to the merge against the cost, and lead to the row', () => {
    show(payload(rounds))
    const tile = card(/3 of 5 merged within a day/)
    const dots = [...tile.querySelectorAll<HTMLElement>('.cb-spot')]
    expect(dots.map(dot => dot.getAttribute('aria-label'))).toEqual(['api #1, $4.00, Merged after 2 hours, no follow-ups', 'api #2, $6.00, Merged after 5 hours, no follow-ups', 'api #3, $15.00, Merged after 3 days, 2 follow-up rounds', 'api #4, $25.00, Merged after 3 days, 3 follow-up rounds'])
    expect(dots.map(dot => dot.style.getPropertyValue('--c'))).toEqual(['var(--series-4)', 'var(--series-4)', 'var(--accent)', 'var(--accent)'])
    expect([...tile.querySelectorAll('.cb-legend li')].map(item => item.textContent)).toEqual(['With follow-up rounds', 'No follow-ups seen', "1 more isn't here: its open or merge wasn't seen", '1 more has no price'])
    fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByText('Last seen open'))
    fireEvent.click(dots[2]!)
    expect(one().getAttribute('aria-label')).toBe('api #3')
    expect(document.activeElement).toBe(one().querySelector('h3'))
    expect(rows()).toHaveLength(6)
  })

  it('find a row that was not shown yet', () => {
    width = 600
    show(payload(many([...Array(20)].map((_, i) => mergedAfter(2 + i, 20 - i, i + 1)))))
    expect(rows()).toHaveLength(9)
    const dots = document.querySelectorAll('.cb-spot')
    fireEvent.click(dots[15]!)
    expect(rows()).toHaveLength(20)
    expect(document.activeElement).toBe(rows()[15])
    expect(rows()[15]!.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByText('Show fewer'))
    expect(rows()).toHaveLength(9)
  })

  it('stay away when there is too little', () => {
    show()
    expect(document.querySelector('.cb-plane')).toBeNull()
    expect(screen.queryByText(/within a day/)).toBeNull()
  })

  it('compare the average cost by rounds', () => {
    show(payload(rounds))
    const tile = card(/two or more follow-up rounds cost 3 times as much/)
    expect([...tile.querySelectorAll('[data-mark]')].map(mark => mark.getAttribute('aria-label'))).toEqual(['None, 3 pull requests, $6.67', 'Two or more, 2 pull requests, $20.00'])
  })

  it('make no claim from a single one', () => {
    show()
    expect(card(/Average cost by follow-up rounds/)).toBeTruthy()
    expect(text()).not.toContain('times as much')
  })
})

describe('what is in no pull request', () => {
  it('adds up with the rest to the cost of the Overview', () => {
    show()
    expect(sums(card(/^\$32\.00 isn't in a pull request/))).toEqual([['In pull requests', '$68.00 68%'], ['Their sessions, before one was named', '$2.00 2%'], ['Sessions without one, 3 sessions', '$30.00 30%'], ['Cost on the Overview', '$100.00']])
  })

  it('leads to the costliest of its sessions', () => {
    show()
    const list = within(card(/isn't in a pull request/)).getAllByRole('button')
    expect(list.map(row => row.textContent)).toEqual(['Claude in siteDec 20$20.00', 'Codex in siteDec 22~$5.00', 'Session without a titleCodex, Dec 22~$5.00'])
    fireEvent.click(list[0]!)
    expect(ways.sessions).toHaveBeenLastCalledWith(expect.objectContaining({ sessions: [{ provider: 'claude', sessionId: 's4' }] }), 'claude\0-w-site\0s4')
  })

  it('says what no one can tell any more', () => {
    const block = sampleBlock()
    block.total = { ...block.total, cost: 130 }
    show(payload(undefined, { cost: 130 }, block))
    expect(sums(card(/isn't in a pull request/))[3]).toEqual(["Can't tell, the session files are gone", '$30.00 23%'])
  })

  it('calls nothing gone while sessions are still being read', () => {
    show({ ...payload(), hydration: { complete: false } } as unknown as MenubarPayload)
    expect(rows()).toHaveLength(3)
    expect(screen.queryByText(/isn't in a pull request/)).toBeNull()
  })

  it('claims no session where there is none', () => {
    const block = sampleBlock()
    block.sessions = { ...block.sessions, count: 3, list: block.sessions.list.slice(0, 3) }
    show(payload(undefined, {}, block))
    expect(sums(card(/isn't in a pull request/))[2]![0]).toBe('Everything else')
  })

  it('says so when there is nothing else', () => {
    const block = sampleBlock()
    block.total = { ...block.total, cost: 68 }
    block.sessions = { ...block.sessions, count: 3, cost: 68, list: block.sessions.list.slice(0, 3) }
    show(payload(samplePulls({ distinctCost: 68, unattributedCost: 0 }), { cost: 68 }, block))
    expect(card(/Everything is in a pull request/)).toBeTruthy()
  })

  it('calls the rest just that without the Overview block', () => {
    show(samplePayload(undefined, { pullRequests: samplePulls() }))
    expect(sums(card(/isn't in a pull request/)).map(line => line[0])).toEqual(['In pull requests', 'Their sessions, before one was named', 'Everything else', 'Cost on the Overview'])
  })
})

describe('without anything to show', () => {
  it('says why one tool or account has no list, and clears both', () => {
    const view = show(null, { provider: 'codex' })
    expect(screen.getByRole('heading', { name: "Pull requests can't be shown for Codex alone" })).toBeTruthy()
    expect(text()).not.toMatch(/No pull request/)
    fireEvent.click(screen.getByRole('button', { name: 'Show all tools' }))
    expect(ways.tool).toHaveBeenCalledWith('all')
    expect(onAccount).not.toHaveBeenCalled()
    view.again({ provider: 'claude', account: 'work' })
    fireEvent.click(screen.getByRole('button', { name: 'Show all tools' }))
    expect(onAccount).toHaveBeenCalledWith('')
    ways.tool.mockClear()
    const button = screen.getByRole('button', { name: 'Show all tools' })
    button.focus()
    view.again({ provider: 'all' })
    expect(document.activeElement).toBe(document.querySelector('.cb-content'))
    view.again({ provider: 'all', account: 'work' })
    fireEvent.click(screen.getByRole('button', { name: 'Show all accounts' }))
    expect([ways.tool.mock.calls.length, onAccount.mock.calls.length]).toEqual([0, 2])
  })

  it('waits, and fails in words', () => {
    const view = show(null, { overview: polled(null, { loading: true }) })
    expect(screen.getAllByRole('status', { name: 'Reading your pull requests' }).length).toBeGreaterThan(0)
    view.again({ overview: polled(null, { error: { kind: 'timeout', message: 'x' } as never }) })
    expect(screen.queryByRole('status', { name: 'Reading your pull requests' })).toBeNull()
    expect(text().length).toBeGreaterThan(5)
  })

  it('keeps the older numbers when a refresh fails', () => {
    show(null, { overview: polled(payload(), { error: { kind: 'nonzero', message: 'boom' } as never }) })
    expect(rows()).toHaveLength(3)
    expect(screen.getByRole('status').textContent).toMatch(/^The last update didn't work/)
  })

  it('tells nothing used from no pull request', async () => {
    mocks.getOverview.mockResolvedValue(payload())
    const view = show(payload(undefined, { pullRequests: undefined }))
    expect(screen.getByRole('heading', { name: 'No pull request in the last 7 days' })).toBeTruthy()
    await waitFor(() => expect(text()).toContain('There are 3 over all time. Choose “All” at the top to see them.'))
    expect(mocks.getOverview.mock.calls).toEqual([['lifetime', 'all', undefined, undefined, true, undefined, true]])
    view.again({ overview: polled(payload(undefined, { pullRequests: undefined, cost: 0, calls: 0 })) })
    expect(text()).toContain('Nothing here.')
    expect(text()).not.toContain('No pull request')
    expect(text()).not.toContain('over all time')
  })

  it('asks again when its question was dropped, and not at all when all is shown', async () => {
    mocks.getOverview.mockRejectedValueOnce({ kind: 'superseded', message: '' }).mockResolvedValue(payload(many([merged])))
    const view = show(payload(undefined, { pullRequests: undefined }))
    await waitFor(() => expect(text()).toContain('There is 1 over all time.'))
    expect(mocks.getOverview).toHaveBeenCalledTimes(2)
    view.unmount()
    mocks.getOverview.mockClear()
    show(payload(undefined, { pullRequests: undefined }), { period: 'lifetime' })
    cleanup()
    show(payload(undefined, { pullRequests: undefined }), { range: { from: '2026-12-01', to: '2026-12-02' } })
    await act(async () => { await Promise.resolve() })
    expect(mocks.getOverview).not.toHaveBeenCalled()
  })

  it('does not say there is none while the sessions are still being read', () => {
    show({ ...payload(undefined, { pullRequests: undefined }), hydration: { complete: false } } as unknown as MenubarPayload)
    expect(text()).not.toContain('No pull request')
    expect(screen.getByRole('status')).toBeTruthy()
  })
})

describe('every language', () => {
  it.each(LOCALES)('has all its words: %s', locale => {
    setCurrentLocale(locale)
    const pulls = many([merged, closed, open, mergedAfter(3, 4, 40), mergedAfter(30, 9, 41, 1), pullOf({ url: 'x', approx: true, linkEvidence: null }), pullOf({ url: 'y', cost: 0, state: 'draft' })])
    for (const props of [{}, { provider: 'codex' }, { account: 'a' }] as Array<Partial<PullsProps>>) {
      show(payload(pulls), props)
      for (const row of rows()) { fireEvent.click(row); expect(text()).not.toMatch(/next\.|\{\w+\}|undefined|NaN/) }
      expect(text()).not.toMatch(/next\.|\{\w+\}|undefined|NaN/)
      cleanup()
    }
  })
})
