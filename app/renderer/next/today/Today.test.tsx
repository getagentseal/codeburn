// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { RefreshCadenceContext } from '../../lib/refreshCadence'
import { setActiveCurrency } from '../../lib/format'
import type { DateRange, MenubarPayload, OverviewBlock } from '../../lib/types'
import { OverviewPage } from '../overview/Overview'
import { totals } from '../overview/sample'
import { closed, open, pullOf, runOf } from '../pulls/sample'
import { OUTCOME_COLORS } from '../overview/cards'
import { at, dayBlock, dayPayload, liveOne, NOW, pastBlock, TODAY, YESTERDAY } from './sample'
import { TodayPage } from './Today'

const mocks = vi.hoisted(() => ({ getOverview: vi.fn(), getQuota: vi.fn(), getYield: vi.fn(), getSavedYield: vi.fn(async (_period: string, _provider: string, _range?: unknown): Promise<unknown> => null), stopYield: vi.fn(async () => true), openExternal: vi.fn(async () => undefined), getOptimizeSnapshot: vi.fn(async () => null), getActReport: vi.fn(async () => null), getPlans: vi.fn(async () => ({})) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

type Props = Parameters<typeof TodayPage>[0]
const ways = { sessions: vi.fn(), day: vi.fn(), tool: vi.fn(), project: vi.fn(), go: vi.fn() }
const onSession = vi.fn(), onPulls = vi.fn()
const polled = (data: MenubarPayload | null, over: Partial<Polled<MenubarPayload>> = {}) => ({ data, dataKey: 'today', error: null, loading: false, switching: false, refresh: vi.fn(), ...over }) as unknown as Polled<MenubarPayload>
const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', kimicode: 'Kimi Code' }

const pastPayload = (block = pastBlock()) => dayPayload(block, { liveSessions: undefined })
const pullsPayload = (rows = [open, closed]) => { const data = dayPayload(); return { ...data, current: { ...data.current, pullRequests: { rows } } } as unknown as MenubarPayload }
/** What the command line tool answers: yesterday, and the last 30 days with their pull requests. */
const answer = (past: unknown = pastPayload(), pulls: unknown = pullsPayload()) => mocks.getOverview.mockImplementation(async (period: string) => {
  const said = period === '30days' ? pulls : past
  if (said instanceof Error) throw said
  return said
})
const never = () => new Promise(() => {})

/** The app keeps the chosen day, so it is still there after a look at a session. */
function Kept(props: Omit<Props, 'picked' | 'onPicked'>) {
  const [picked, onPicked] = useState<Props['picked']>(null)
  return <TodayPage {...props} picked={picked} onPicked={onPicked} />
}

async function show(data: MenubarPayload | null = dayPayload(), over: Partial<Omit<Props, 'picked' | 'onPicked'>> = {}, intervalMs: number | null = 60_000) {
  const props = {
    provider: 'all', overview: polled(data), configSource: null, project: false, computers: false, ready: true, refreshToken: 0, memoKey: (...parts: unknown[]) => JSON.stringify(parts), toolName: (id: string) => NAMES[id] ?? id, onSession, onPulls, ways, ...over,
  }
  const page = (next: Partial<typeof props> = {}) => <RefreshCadenceContext.Provider value={{ value: '1m', setValue: () => {}, intervalMs }}><Kept {...props} {...next} /></RefreshCadenceContext.Provider>
  const view = render(page())
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
  await settle()
  return { ...view, again: async (next: Partial<Props>) => { view.rerender(page(next)); await settle() } }
}

const figures = () => [...document.querySelectorAll('.cb-figures > div')].map(figure => [...figure.children].map(part => part.textContent))
const titles = () => [...document.querySelectorAll('.cb-tile h2')].map(title => title.textContent)
const card = (title: string | RegExp) => screen.getByRole('heading', { level: 2, name: title }).closest<HTMLElement>('.cb-tile')!
const blocks = () => [...document.querySelectorAll<HTMLElement>('[data-mark]')]
const legend = () => [...document.querySelector('.cb-today-day')!.parentElement!.querySelectorAll('.cb-legend li')].map(item => item.textContent)
const press = async (name: string, within_: HTMLElement = document.body) => { await act(async () => { fireEvent.click(within(within_).getByRole('button', { name })); for (let i = 0; i < 20; i++) await Promise.resolve() }) }
const kindOf = (name: RegExp) => screen.getByRole('button', { name }).className.replace('cb-today-block', '').trim()

const DETAIL = { costUSD: 1, commitCount: 0 }
const report = (details: object[], costUSD = 44) => ({ period: {}, summary: { productive: {}, reverted: {}, abandoned: {}, total: { costUSD, sessions: 3 } }, details: details.map(detail => ({ ...DETAIL, ...detail })) })

beforeEach(() => {
  stored.clear()
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getQuota.mockResolvedValue([])
  answer()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks() })

describe('the figures', () => {
  it('hold the cost against yesterday by the same time', async () => {
    await show()
    expect(figures().slice(0, 1)).toEqual([['Cost at API prices', '$44.00', '100% more than yesterday by 12:00 ($22.00)']])
    expect(figures().map(([name]) => name)).toEqual(['Cost at API prices', 'Sessions', 'Top model by cost', 'Tokens'])
    expect(document.querySelector('.cb-lead')).toBeNull()
  })

  it('compare with nothing on the first day', async () => {
    await show(dayPayload(dayBlock({ firstDay: TODAY, before: null })))
    expect(figures()[0]).toEqual(['Cost at API prices', '$44.00', ''])
    expect(mocks.getOverview.mock.calls.map(([period]) => period)).toEqual(['30days'])
    expect(screen.queryByRole('button', { name: 'Yesterday' })).toBeNull()
    expect(titles().filter(title => title!.includes('Yesterday'))).toEqual([])
  })

  it('are those of the Overview for today', async () => {
    const data = dayPayload()
    await show(data)
    const ours = figures()
    cleanup()
    render(<OverviewPage period="today" provider="all" range={null} overview={polled(data)} headline={null} scope="local" configSource={null} project={false} ready arranging={false} onArranging={() => {}} refreshToken={0} ways={ways} />)
    await act(async () => { await Promise.resolve() })
    const theirs = figures()
    // There the tokens are in the tip of the cost.
    expect(ours.filter(([name]) => name !== 'Tokens')).toEqual(theirs.slice(0, 3))
    expect(theirs.map(([name]) => name)).toContain('Edits without rework')
  })

  it('say that other computers are left out', async () => {
    await show(dayPayload(), { computers: true })
    expect(screen.getByText(/this computer/i)).toBeInTheDocument()
  })
})

describe('the day hour by hour', () => {
  it('has a row for each project and a block for each session, with a gap for each pause', async () => {
    await show()
    expect(titles()[0]).toBe("api took 82% of today's cost")
    expect([...document.querySelectorAll('.cb-today-project > :first-child')].map(row => row.textContent)).toEqual(['api$36.00', 'site~$8.00'])
    expect(blocks().map(block => block.getAttribute('aria-label'))).toEqual([
      'api, Fix the login, $30.00, 09:00 to 11:00, 1 pause, Opus 5.5, 12 prompts, Not checked',
      'api, Write the tests, $6.00, 11:30 to 11:55, Opus 5.5, 4 prompts, Active in the last 10 minutes',
      'site, Codex in site, ~$8.00, 10:00 to 10:20, Sonnet 5, 1 prompt, Not checked',
    ])
    expect(blocks().map(block => block.querySelectorAll('i').length)).toEqual([2, 1, 1])
    // Ten hours from eight to six: nine o'clock is a tenth, and the block lasts two of them.
    expect([blocks()[0]!.style.getPropertyValue('--x'), blocks()[0]!.style.getPropertyValue('--w')]).toEqual(['10%', '20%'])
    expect(document.querySelector<HTMLElement>('.cb-today-lines .now')!.style.getPropertyValue('--x')).toBe('40%')
    expect(legend()).toEqual(['Active in the last 10 minutes', 'Not checked', '12:00'])
  })

  it('opens the session of a block on its day', async () => {
    await show()
    fireEvent.click(blocks()[2]!)
    expect(onSession).toHaveBeenCalledWith(TODAY, expect.objectContaining({ sessions: [{ provider: 'codex', sessionId: 's2' }] }), 'codex\0-w-site\0s2')
  })

  it('turns to yesterday, without a time the numbers are from', async () => {
    await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe("api took 75% of yesterday's cost")
    expect(blocks()).toHaveLength(2)
    expect(document.querySelector('.cb-today-lines .now')).toBeNull()
    // Two cards about one day ask once.
    expect(screen.getAllByRole('button', { name: 'Look for commits' })).toHaveLength(1)
    fireEvent.click(blocks()[0]!)
    expect(onSession).toHaveBeenCalledWith(YESTERDAY, expect.anything(), 'claude\0-w-api\0y1')
  })

  it('shows what came of the sessions only after the check, and never of one that still runs', async () => {
    mocks.getYield.mockResolvedValue(report([{ project: '-w-api', sessionId: 's1', category: 'productive', commitCount: 3 }, { project: '-w-api', sessionId: 's3', category: 'reverted' }, { project: '-w-site', sessionId: 's2', category: 'reverted' }]))
    await show()
    expect([kindOf(/Fix the login/), kindOf(/^api, Write/), kindOf(/Codex in site/)]).toEqual(['unchecked', 'running', 'unchecked'])
    expect(figures().map(([name]) => name)).not.toContain('Commits')
    await press('Look for commits', card(/took/))
    expect(mocks.getYield).toHaveBeenCalledWith('today', 'all')
    expect([kindOf(/Fix the login/), kindOf(/^api, Write/), kindOf(/Codex in site/)]).toEqual(['committed', 'running', 'reverted'])
    expect(blocks()[0]!.getAttribute('aria-label')).toContain('Shipped, Commits: 3')
    // The same color as everywhere else, in the chart and below it.
    const undone = [...document.querySelectorAll('.cb-legend li')].find(item => item.textContent === 'Reverted')!.querySelector<HTMLElement>('.cb-dot')!
    expect([blocks().at(-1)!, undone].map(mark => mark.style.getPropertyValue('--c'))).toEqual([OUTCOME_COLORS.reverted, OUTCOME_COLORS.reverted])
    expect(legend()).toEqual(['Shipped', 'Active in the last 10 minutes', 'Reverted', '12:00', 'as of 12:00', 'Check again'])
    expect(figures().at(-1)!.slice(0, 2)).toEqual(['Commits', '3'])
    // Yesterday is asked for on its own.
    expect(within(card(/^Yesterday/)).getByRole('button', { name: 'Look for commits' })).toBeInTheDocument()
  })

  it('has no commits among the figures with an account chosen: the check counts those of all', async () => {
    mocks.getYield.mockResolvedValue(report([{ project: '-w-api', sessionId: 's1', category: 'productive', commitCount: 3 }]))
    const view = await show()
    await press('Look for commits', card(/took/))
    expect(figures().at(-1)![0]).toBe('Commits')
    await view.again({ configSource: 'one' })
    expect(figures().map(([name]) => name)).not.toContain('Commits')
  })

  it('writes a name behind its block up to the time the numbers are from', async () => {
    // Seventy pixels an hour: the block ends at 93, noon is at 280.
    await show(dayPayload(dayBlock({}, { list: [['s1', 0, 0, 0, at(22, 9), 44, 1, 0, 0, 'Fix the login']], count: 1, course: [{ at: [at(22, 9), at(22, 9, 20)] }] })))
    const name = document.querySelector<HTMLElement>('.cb-today-block .after')!
    expect(name.textContent).toBe('Fix the login')
    expect(Math.round(parseFloat(name.style.maxWidth))).toBe(181)
  })

  it('writes it before the block where nothing fits behind it, and never over the name of the one before', async () => {
    const names = async (first: [number, number]) => {
      const view = await show(dayPayload(dayBlock({}, { list: [['s1', 0, 0, 0, at(22, first[0]), 44, 1, 0, 0, 'Fix the login'], ['s2', 0, 0, 0, at(22, 11, 30), 20, 1, 0, 0, 'Undo it']], count: 2, course: [{ at: [at(22, first[0]), at(22, first[0], first[1])] }, { at: [at(22, 11, 30), at(22, 11, 50)] }] })))
      const shown = [...document.querySelectorAll<HTMLElement>('.cb-today-block > span')].map(name => [name.className.replace('cb-cut', '').trim(), name.textContent, Math.round(parseFloat(name.style.maxWidth))])
      view.unmount(); clearPolledMemo()
      return shown
    }
    expect(await names([9, 20])).toEqual([['after', 'Fix the login', expect.any(Number)]])
    // The first holds its own name, so all up to it is free.
    expect(await names([8, 80])).toEqual([['', 'Fix the login', NaN], ['before', 'Undo it', expect.any(Number)]])
  })

  it('stops a check, and says when one failed', async () => {
    mocks.getYield.mockImplementation(never)
    await show()
    await press('Look for commits', card(/took/))
    await press('Stop', card(/took/))
    expect(mocks.stopYield).toHaveBeenCalledOnce()
    mocks.getYield.mockRejectedValue(new Error('no git'))
    await press('Look for commits', card(/took/))
    expect(card(/took/).querySelector('.cb-ask')!.textContent).toMatch(/couldn't|could not|failed/i)
  })

  it('draws six projects until all are asked for', async () => {
    const list = Array.from({ length: 9 }, (_, i) => [`p${i}`, 0, i, 0, at(22, 9), 9 - i, 1, 0, 0] as never)
    await show(dayPayload(dayBlock({ total: totals({ from: TODAY, cost: 45, sessions: 9 }) }, { list, count: 9, cost: 45, projects: list.map((_, i) => `project-${i}`), course: undefined })))
    expect(blocks()).toHaveLength(6)
    // One in five is no news.
    expect(titles()[0]).toBe('Today, hour by hour')
    fireEvent.click(screen.getByRole('button', { name: 'Show all 9' }))
    expect(blocks()).toHaveLength(9)
  })

  it('keeps apart what has no time, and what is not in the list', async () => {
    await show(dayPayload(dayBlock({}, { count: 40, course: [{ at: [at(22, 9), at(22, 10)] }, { at: [] }, { at: [at(22, 11), at(22, 12)] }] })))
    expect(blocks()).toHaveLength(2)
    expect(card(/took/).textContent).toContain('1 session has no time recorded and is not drawn (~$8.00).')
    expect(card(/took/).textContent).toMatch(/3 costliest|costliest 3/)
  })

  it('says all only of one project that is the whole day', async () => {
    const list = dayBlock().sessions.list.map(row => [row[0], row[1], 0, ...row.slice(3)] as never)
    await show(dayPayload(dayBlock({}, { list })))
    expect(titles()[0]).toBe("All of today's cost was in api")
    cleanup()
    // A tenth of the cost and more is in none of the sessions.
    await show(dayPayload(dayBlock({ total: totals({ from: TODAY, cost: 60 }) }, { list })))
    expect(titles()[0]).toBe('Today, hour by hour')
  })

  it('says what each project cost as the Breakdown does, also where sessions of one worked in others', async () => {
    const list = dayBlock().sessions.list.map(row => [row[0], row[1], 0, ...row.slice(3)] as never), { splits } = dayBlock()
    const day = (others: Array<[string, number]>, more?: OverviewBlock['splits']['project']['others']) => {
      cleanup()
      return show(dayPayload(dayBlock({ splits: { ...splits, project: { rows: [['api', 40] as const, ...others].map(([name, cost]) => ({ name, cost })), ...(more ? { others: more } : {}), cells: [] } } }, { list })))
    }
    await day([['docs', 4]])
    expect(titles()[0]).toBe("api took 91% of today's cost")
    expect(document.querySelector('.cb-today-project > :first-child')!.textContent).toBe('api$40.00')
    expect(card(/took/).textContent).toContain('These sessions also worked in docs, for $4.00.')
    await day([['docs', 2.5], ['site', 1]], { count: 2, cost: 0.5 })
    expect(card(/took/).textContent).toContain('These sessions also worked in 4 other projects, for $4.00.')
  })

  it('leaves out shares when the files of its sessions are gone, and says how much is missing', async () => {
    const past = (over: Parameters<typeof pastBlock>[1], cost = 20) => { cleanup(); clearPolledMemo(); answer(pastPayload(pastBlock({ total: totals({ from: YESTERDAY, to: YESTERDAY, cost, sessions: 9, calls: 30 }) }, over))) }
    const chart = () => document.querySelector<HTMLElement>('.cb-tile')!
    const said = () => [...card(/^Yesterday: /).querySelectorAll('li')].map(row => row.textContent)
    past({}, 200)
    await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe('Yesterday, hour by hour')
    expect(chart().textContent).toContain('$180.00 of the cost comes from sessions whose files are gone, so it is left out here.')
    expect(said()).toEqual(['$15.00Move the queueapi', '$5.00Fix the footersite'])
    // All of them gone is not a day without work.
    past({ list: [], count: 0, cost: 0, course: [] })
    await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe('Yesterday, hour by hour')
    expect(chart().textContent).toContain('$20.00 of the cost comes from sessions whose files are gone')
    expect(document.body.textContent).not.toContain('Nothing used yesterday')
    // Prices went up since the day was kept.
    past({}, 10)
    await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe('Yesterday, hour by hour')
    expect(chart().textContent).toContain('Counted again now, these sessions add up to $20.00.')
    expect(document.body.textContent).not.toMatch(/150%|costliest/)
    // With a little missing the shares hold, but the missing one could be the costliest.
    past({ list: [['y1', 0, 0, 0, at(21, 14), 1, 9, 0, 0, 'Move the queue']], cost: 18.5, course: undefined })
    await show()
    expect(said()).toEqual(['$1.00Move the queue5% of the day'])
  })

  it('says all only when nothing of the day is missing', async () => {
    const one = { list: [dayBlock().sessions.list[0]!], count: 1, course: undefined }
    await show(dayPayload(dayBlock({ total: totals({ from: TODAY, to: TODAY, cost: 33, calls: 60, sessions: 2 }) }, { ...one, cost: 30 })))
    expect(titles()[0]).toBe("api took 91% of today's cost")
    cleanup()
    await show(dayPayload(dayBlock({ total: totals({ from: TODAY, to: TODAY, cost: 30, calls: 60, sessions: 1 }) }, { ...one, cost: 30 })))
    expect(titles()[0]).toBe("All of today's cost was in api")
  })

  it('marks only where a session began with an older command line tool', async () => {
    await show(dayPayload(dayBlock({}, { course: undefined })))
    expect(card(/took/).textContent).toContain('Each mark is where a session began.')
    expect(blocks()[0]!.getAttribute('aria-label')).toContain('$30.00, 09:00, Opus')
  })

  it('draws a session of a minute at the end of the day inside it', async () => {
    vi.setSystemTime(new Date(2026, 11, 22, 23, 59, 30))
    await show(dayPayload(dayBlock({}, { list: [['z', 0, 0, 0, at(22, 23, 59), 3, 1, 0, 0]], course: [{ at: [at(22, 23, 59), at(22, 23, 59)] }] }), { generated: new Date(2026, 11, 22, 23, 59, 30).toISOString() }))
    const { style } = blocks()[0]!, [x, w] = ['--x', '--w'].map(name => parseFloat(style.getPropertyValue(name)))
    expect(x! + w!).toBeLessThanOrEqual(100.01)
    expect(w!).toBeGreaterThan(1)
  })
})

describe('what is running now', () => {
  it('says how full the context is, since when, and what can be seen', async () => {
    await show()
    const live = card('1 session active in the last 10 minutes')
    expect(live.textContent).toContain('Only sessions of Claude Code and Kimi Code can be seen here while they run')
    expect(within(live).getByRole('button').textContent).toBe('Write the testsapi, last step at 11:55Context 39% full$6.00since 11:30')
    fireEvent.click(within(live).getByRole('button'))
    expect(onSession).toHaveBeenCalledWith(TODAY, expect.anything(), 'claude\0-w-api\0s3')
  })

  it('advises a new session only when a call has become dearer', async () => {
    await show(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions: [liveOne(), liveOne({ id: 's1', startedAt: new Date(2026, 11, 22, 11).toISOString() })] } }))
    const rows = within(card(/^2 sessions active/)).getAllByRole('button')
    expect(rows[0]!.textContent).not.toContain('new session')
    expect(rows[1]!.textContent).toContain('Reading this conversation now costs about $0.20 a model call, at the start it was $0.10. For a new task, a new session is cheaper.')
    // Its file is from eleven, its first step from nine.
    expect(rows[1]!.textContent).toContain('since 09:00')
  })

  it('says of a session of the day before that the cost is today\'s', async () => {
    await show(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions: [liveOne({ startedAt: new Date(2026, 11, 21, 22).toISOString() })] } }))
    expect(within(card(/^1 session active/)).getByRole('button').textContent).toMatch(/api, began .*22:00.*, last step at 11:55.*\$6\.00today$/)
  })

  it('shows a session the day knows nothing of, without a cost and without a way to it', async () => {
    await show(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions: [liveOne({ id: 'new', project: 'shop', contextWindow: null })] } }))
    const live = card(/^1 session active/)
    expect(within(live).queryByRole('button')).toBeNull()
    expect(live.querySelector('.cb-row')!.textContent).toBe('Claude in shoplast step at 11:55since 11:30')
  })

  it('never says that nothing runs where it can\'t be seen', async () => {
    const quiet = { windowSeconds: 600, tools: ['claude'], sessions: [] }
    const view = await show(dayPayload(dayBlock(), { liveSessions: quiet }))
    expect(titles()).toContain('No session active in the last 10 minutes')
    await view.again({ overview: polled(dayPayload(dayBlock(), { liveSessions: quiet })), provider: 'codex' })
    expect(titles()).toContain("Sessions of Codex can't be seen here while they run")
    await view.again({ overview: polled(dayPayload(dayBlock(), { liveSessions: undefined })) })
    expect(titles()).toContain("What is running now can't be told")
    await view.again({ overview: polled(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, sessions: [] } })) })
    expect(document.body.textContent).toContain('Not every tool can be seen here while it runs')
  })

  it('shows five, and all of them on a click', async () => {
    const sessions = Array.from({ length: 7 }, (_, i) => liveOne({ id: `n${i}` }))
    await show(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions } }))
    const live = card(/^7 sessions active/)
    expect(live.querySelectorAll('.cb-row')).toHaveLength(5)
    fireEvent.click(within(live).getByRole('button', { name: 'Show all 7' }))
    expect(live.querySelectorAll('.cb-row')).toHaveLength(7)
  })
})

describe('which plan has room', () => {
  const plan = (provider: string, percent: number, planLabel: string) => ({ provider, connection: 'connected', planLabel, footerLines: [], primary: null, details: [{ label: 'Weekly', percent, resetsAt: new Date(2026, 11, 26).toISOString(), windowSeconds: 604_800 }] })

  it('leads with the one that runs out, then what is left on the others', async () => {
    // Half of the week has passed.
    mocks.getQuota.mockResolvedValue([plan('codex', 0.2, 'Plus'), plan('claude', 0.9, 'Max')])
    await show()
    const room = card(/^Claude Max runs out (\D* )?\d\d:\d\d$/)
    expect([...room.querySelectorAll('li')].map(row => row.textContent)).toEqual([expect.stringMatching(/^Claude MaxRuns out.*90% usedWeekly$/), expect.stringMatching(/^Codex PlusResets.*60% to spareWeekly$/)])
    expect(room.querySelectorAll('.alert')).toHaveLength(1)
    fireEvent.click(within(room).getByRole('button', { name: 'See all' }))
    expect(ways.go).toHaveBeenCalledWith('plans')
  })

  it('names the first of several, how many are used up, and the most room only where none is short', async () => {
    const titleOf = async (...plans: unknown[]) => { clearPolledMemo(); mocks.getQuota.mockResolvedValue(plans); const view = await show(); const title = [...document.querySelectorAll('.cb-plan')][0]!.closest('.cb-tile')!.querySelector('h2')!.textContent; view.unmount(); return title }
    expect(await titleOf(plan('codex', 0.8, 'Plus'), plan('claude', 0.9, 'Max'), plan('kimi', 0.1, 'Allegretto'))).toMatch(/^Claude Max runs out first, /)
    expect(await titleOf(plan('codex', 0.2, 'Plus'), plan('claude', 1, 'Max'))).toBe('1 of 2 plans is used up')
    expect(await titleOf(plan('codex', 0.2, 'Plus'), plan('claude', 0.4, 'Max'))).toBe('Codex Plus has the most room')
  })

  it('shows the limit that keeps a plan from being told', async () => {
    const early = plan('claude', 0.2, 'Max')
    // Five hours that began an hour ago, more than half used.
    early.details.push({ label: '5-hour', percent: 0.6, resetsAt: new Date(2026, 11, 22, 16).toISOString(), windowSeconds: 18_000 })
    mocks.getQuota.mockResolvedValue([early, plan('codex', 0.2, 'Plus')])
    await show()
    const rows = [...card(/room/).querySelectorAll('li')].map(row => row.textContent)
    expect(rows[1]).toMatch(/^Claude Max.*60% used5-hour$/)
  })

  it('is no card without a plan, and says when the plans could not be read', async () => {
    await show()
    expect(titles().filter(title => /plan|room/i.test(title!))).toEqual([])
    cleanup(); clearPolledMemo()
    mocks.getQuota.mockRejectedValue(new Error('no'))
    await show()
    expect(card('The limits could not be read').textContent).toContain('The next refresh tries again')
  })
})

describe('yesterday in short', () => {
  it('has the cost, the sessions and the costliest of them', async () => {
    await show()
    expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all', { from: YESTERDAY, to: YESTERDAY }, undefined, undefined, undefined, false, true)
    const past = card('Yesterday: $20.00 in 2 sessions')
    expect(past.querySelector('.cb-hint')!.textContent).toBe('100% more than the day before ($10.00)')
    expect([...past.querySelectorAll('li')].map(row => row.textContent)).toEqual(['$15.00Move the queueThe costliest session, 75% of the day', '$5.00Fix the footer25% of the day'])
    expect(past.textContent).toContain('Did the work ship?')
    fireEvent.click(within(past).getByRole('button', { name: 'Move the queue' }))
    expect(onSession).toHaveBeenCalledWith(YESTERDAY, expect.anything(), 'claude\0-w-api\0y1')
  })

  it('counts its sessions as the sessions list does', async () => {
    const past = (listedSessions: number, helpers: number) => pastPayload(pastBlock({ total: totals({ from: YESTERDAY, to: YESTERDAY, cost: 20, sessions: 9, listedSessions, calls: 30, tokens: 300_000 }) }, { helpers }))
    answer(past(2, 7))
    await show()
    const hint = card('Yesterday: $20.00 in 2 sessions').querySelector('.cb-hint')!
    expect([...hint.childNodes].map(part => part.textContent)).toEqual(['100% more than the day before ($10.00)', '', '7 helpers'])
    cleanup(); clearPolledMemo()
    answer(past(0, 0))
    await show()
    expect(card('Yesterday: $20.00')).toBeTruthy()
  })

  it('marks an estimate, and holds no unknown price against the day before', async () => {
    const block = pastBlock(), data = pastPayload(block)
    answer({ ...data, current: { ...data.current, providerDetails: [{ id: 'claude', label: 'Claude', cost: 20, estimatedCostUSD: 5 }] } })
    await show()
    expect(card('Yesterday: ~$20.00 in 2 sessions')).toBeTruthy()
    cleanup(); clearPolledMemo()
    answer(pastPayload(pastBlock({ total: totals({ from: YESTERDAY, to: YESTERDAY, cost: 0, sessions: 2, calls: 30, tokens: 300_000 }) }, { cost: 0, list: pastBlock().sessions.list.map(([a, b, c, d, e, , ...rest]) => [a, b, c, d, e, 0, ...rest] as never) })))
    await show()
    expect(card('Yesterday: 2 sessions').textContent).not.toContain('less than')
  })

  it('counts commits only after the check, and not with an account chosen', async () => {
    mocks.getYield.mockResolvedValue(report([{ project: '-w-api', sessionId: 'y1', category: 'productive', commitCount: 4 }, { project: '-w-site', sessionId: 'y2', category: 'reverted' }], 20))
    await show()
    await press('Look for commits', card(/^Yesterday/))
    expect(mocks.getYield).toHaveBeenCalledWith('today', 'all', { from: YESTERDAY, to: YESTERDAY })
    expect([...card(/^Yesterday/).querySelectorAll('li')].map(row => row.textContent)).toEqual(['$15.00Move the queueThe costliest session, 75% of the day, Shipped', '$5.00Fix the footer25% of the day, Reverted', expect.stringMatching(/^4Commits\$[\d.]+ each$/), 'as of 12:00', 'Check again'])
    // The numbers of today are another check.
    expect(figures().map(([name]) => name)).not.toContain('Commits')
    cleanup()
    await show(dayPayload(), { configSource: 'one' })
    expect(card(/^Yesterday/).textContent).not.toContain('Commits')
  })

  it('knows what an earlier run of the app looked up, and from when it is', async () => {
    mocks.getSavedYield.mockImplementation(async (_period, _provider, range) => range
      ? { at: new Date(2026, 11, 22, 9).toISOString(), report: report([{ project: '-w-api', sessionId: 'y1', category: 'productive', commitCount: 4 }], 20) }
      : { at: new Date(2026, 11, 22, 10, 30).toISOString(), report: report([{ project: '-w-api', sessionId: 's1', category: 'productive', commitCount: 3 }]) })
    await show()
    mocks.getSavedYield.mockResolvedValue(null)
    expect(kindOf(/Fix the login/)).toBe('committed')
    expect(legend()).toContain('as of 10:30')
    expect(figures().at(-1)).toEqual(['Commits', '3', expect.stringMatching(/ each, as of 10:30$/)])
    expect([...card(/^Yesterday/).querySelectorAll('li')].slice(-3).map(row => row.textContent)).toEqual([expect.stringMatching(/^4Commits\$[\d.]+ each$/), 'as of 09:00', 'Check again'])
    expect(mocks.getYield).not.toHaveBeenCalled()
  })

  it('names a session whose work was taken back, also when it was a small one', async () => {
    mocks.getYield.mockResolvedValue(report([{ project: '-w-site', sessionId: 'y5', category: 'reverted' }], 20))
    const list = [9, 5, 3, 2, 1].map((cost, i) => [`y${i + 1}`, 0, 0, 0, at(21, 9 + i), cost, 1, 0, 1, `Job ${i + 1}`] as never)
    answer(pastPayload(pastBlock({}, { list, count: 5, course: undefined })))
    await show()
    const names = () => [...card(/^Yesterday/).querySelectorAll('.cb-named')].map(name => name.textContent)
    expect(names()).toEqual(['Job 1', 'Job 2', 'Job 3'])
    await press('Look for commits', card(/^Yesterday/))
    expect(names()).toEqual(['Job 1', 'Job 2', 'Job 3', 'Job 5'])
  })

  it('says when nothing was used, while it is read, and when it could not be', async () => {
    answer(pastPayload(pastBlock({ total: totals({ cost: 0, calls: 0, sessions: 0 }) }, { list: [], count: 0, cost: 0, course: [] })))
    await show()
    expect(card('Nothing used yesterday').textContent).toContain('Monday, December 21')
    cleanup(); clearPolledMemo()
    answer(new Error('gone'))
    await show()
    expect(card("Yesterday couldn't be read").textContent).toContain('The next refresh tries again')
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe("Yesterday couldn't be read")
    cleanup(); clearPolledMemo()
    mocks.getOverview.mockImplementation(never)
    await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe('Yesterday, hour by hour')
    expect(screen.getAllByRole('status', { name: 'Reading your sessions' }).length).toBeGreaterThan(0)
  })
})

describe('the pull requests', () => {
  it('are those last seen open, the oldest first, and open in the browser', async () => {
    answer(pastPayload(), pullsPayload([open, closed, pullOf({ runList: [runOf('s1', 1, { name: 'Fix the login', link: 'opened' })], url: 'https://github.com/acme/web/pull/1', label: 'acme/web#1', state: 'draft', openedAt: new Date(2026, 11, 2, 12).toISOString() })]))
    await show()
    const waiting = card('2 pull requests last seen open')
    expect([...waiting.querySelectorAll('.cb-row')].map(row => row.textContent)).toEqual([expect.stringMatching(/^web #1.*draft.*opened 20 days ago$/i), expect.stringMatching(/^api #9opened 4 days ago$/)])
    fireEvent.click(waiting.querySelector('.cb-row')!)
    expect(mocks.openExternal).toHaveBeenCalledWith('https://github.com/acme/web/pull/1')
    fireEvent.click(within(waiting).getByRole('button', { name: 'See all' }))
    expect(onPulls).toHaveBeenCalledOnce()
  })

  it('are read last, in the background', async () => {
    let tell = (_: unknown) => {}
    mocks.getOverview.mockImplementation((period: string) => period === '30days' ? Promise.resolve(pullsPayload()) : new Promise(done => { tell = done }))
    const view = await show()
    expect(mocks.getOverview.mock.calls.map(([period]) => period)).toEqual(['today'])
    tell(pastPayload())
    await view.again({})
    expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all', undefined, undefined, true, undefined, true, true)
  })

  it('are left out with a tool or an account chosen, and where there are none', async () => {
    const view = await show(dayPayload(), { provider: 'claude' })
    await view.again({ provider: 'all', configSource: 'one' })
    expect(mocks.getOverview.mock.calls.filter(([period]) => period === '30days')).toEqual([])
    expect(titles().filter(title => /pull/i.test(title!))).toEqual([])
    cleanup()
    answer(pastPayload(), pullsPayload([]))
    await show()
    expect(titles().filter(title => /pull/i.test(title!))).toEqual([])
    cleanup(); clearPolledMemo()
    answer(pastPayload(), pullsPayload([closed]))
    await show()
    expect(titles()).toContain('No pull request last seen open')
    cleanup(); clearPolledMemo()
    answer(pastPayload(), new Error('no'))
    await show()
    expect(titles()).toContain("Your pull requests couldn't be read")
  })
})

describe('the clock', () => {
  const empty = () => dayBlock({ total: totals({ from: TODAY, to: TODAY, cost: 0, calls: 0, sessions: 0, tokens: 0 }), before: null }, { list: [], count: 0, cost: 0, course: [] })
  const lead = () => document.querySelector('.cb-lead')?.textContent

  it('shows yesterday before the first session of the day', async () => {
    const view = await show(dayPayload(empty()))
    expect(lead()).toBe('Nothing yet today. Your first session shows up here by itself.')
    expect(titles()[0]).toBe("api took 75% of yesterday's cost")
    expect(titles()).toContain('Yesterday: $20.00 in 2 sessions')
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(titles()[0]).toBe('Nothing yet today. Your first session shows up here by itself.')
    // The first session turns the page to today by itself.
    cleanup()
    const other = await show(dayPayload(empty()))
    await other.again({ overview: polled(dayPayload()) })
    expect(titles()[0]).toBe("api took 82% of today's cost")
    view.unmount()
  })

  it('has neither day for somebody new, and no reproach for a filter', async () => {
    await show(dayPayload({ ...empty(), firstDay: null }))
    expect(lead()).toBe('Nothing used yet. Your first session shows up here by itself.')
    expect(document.querySelector('.cb-today-day')).toBeNull()
    cleanup()
    await show(dayPayload(empty()), { provider: 'codex' })
    expect(lead()).not.toContain('Nothing yet today')
  })

  it('asks once for the new day after midnight, and shows no numbers of the old one meanwhile', async () => {
    vi.setSystemTime(new Date(2026, 11, 23, 0, 0, 20))
    const overview = polled(dayPayload())
    const view = await show(null, { overview })
    expect(overview.refresh).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('$44.00')
    expect(mocks.getOverview).not.toHaveBeenCalled()
    // The answer still is of the old day: that is not today, and it is not asked for forever.
    const late = polled(dayPayload())
    await view.again({ overview: late })
    expect(late.refresh).not.toHaveBeenCalled()
    expect(lead()).toBe("Today's numbers couldn't be read. The last ones are from Tuesday, December 22.")
    expect(document.body.textContent).not.toContain('$44.00')
    expect(titles()).toEqual(["api took 75% of yesterday's cost", 'Yesterday: $20.00 in 2 sessions', '1 pull request last seen open'])
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull()
    const fresh = dayBlock({ total: totals({ from: '2026-12-23', to: '2026-12-23', cost: 2, sessions: 1 }), before: null })
    await view.again({ overview: polled(dayPayload(fresh, { generated: new Date().toISOString() })) })
    expect(lead()).toBeUndefined()
    expect(figures()[0]![1]).toBe('$2.00')
    expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all', undefined, undefined, true, undefined, true, true)
    expect(mocks.getOverview.mock.calls.find(([period]) => period === 'today')![2]).toEqual({ from: TODAY, to: TODAY })
  })

  it('knows the day of the numbers of an old command line tool by when they are from', async () => {
    const data = dayPayload()
    delete data.overview
    const failed = { error: { message: 'timed out' } as never }
    const view = await show(null, { overview: polled(data, failed) })
    expect(figures()[0]![1]).toBe('$44.00')
    vi.setSystemTime(new Date(2026, 11, 23, 8))
    await view.again({ overview: polled(data, failed) })
    expect(lead()).toContain('The last ones are from Tuesday, December 22.')
  })

  it('says when sessions were active once the numbers are too old to say what runs now', async () => {
    const data = dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions: [liveOne({ id: 's1', startedAt: new Date(2026, 11, 22, 9).toISOString() })] } })
    vi.setSystemTime(new Date(2026, 11, 22, 12, 9))
    const view = await show(data)
    expect(titles()).toContain('1 session active in the last 10 minutes')
    expect(document.body.textContent).toContain('a new session is cheaper')
    vi.setSystemTime(new Date(2026, 11, 22, 12, 30))
    await view.again({ overview: polled(data) })
    expect(titles()).toContain('1 session was active at 12:00')
    expect(legend()[0]).toBe('Active at 12:00')
    expect(document.body.textContent).not.toContain('a new session is cheaper')
    await view.again({ overview: polled(dayPayload(dayBlock(), { liveSessions: { windowSeconds: 600, tools: ['claude'], sessions: [] } })) })
    expect(titles()).toContain('No session was active at 12:00')
  })

  it('turns to the past by itself while no new numbers come, and to the next day at midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
    const overview = polled(dayPayload())
    await show(null, { overview }, null)
    expect(titles()).toContain('1 session active in the last 10 minutes')
    act(() => { vi.advanceTimersByTime(11 * 60_000) })
    expect(titles()).toContain('1 session was active at 12:00')
    expect(overview.refresh).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(12 * 3_600_000) })
    expect(overview.refresh).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('$44.00')
  })

  it('reads the right yesterday after the computer slept over two nights', async () => {
    const view = await show()
    vi.setSystemTime(new Date(2026, 11, 24, 7))
    const fresh = dayBlock({ total: totals({ from: '2026-12-24', to: '2026-12-24', cost: 2 }) })
    await view.again({ overview: polled(dayPayload(fresh, { generated: new Date().toISOString() })) })
    const asked = mocks.getOverview.mock.calls.filter(([period]) => period === 'today').map(call => call[2] as DateRange)
    expect(asked).toEqual([{ from: YESTERDAY, to: YESTERDAY }, { from: '2026-12-23', to: '2026-12-23' }])
  })

  it('forgets on the next day which one was chosen', async () => {
    const view = await show()
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(titles()[0]).toBe("api took 75% of yesterday's cost")
    await view.again({ overview: polled(dayPayload()) })
    expect(titles()[0]).toBe("api took 75% of yesterday's cost")
    vi.setSystemTime(new Date(2026, 11, 23, 12))
    const fresh = dayBlock({ total: totals({ from: '2026-12-23', to: '2026-12-23', cost: 44 }) })
    await view.again({ overview: polled(dayPayload(fresh, { generated: new Date().toISOString() })) })
    expect(titles()[0]).toBe("api took 82% of today's cost")
  })

  it('keeps the numbers of today when they can\'t be refreshed', async () => {
    await show(null, { overview: polled(dayPayload(), { error: { message: 'timed out' } as never }) })
    expect(figures()[0]![1]).toBe('$44.00')
    cleanup()
    await show(null, { overview: polled(null, { error: { kind: 'exit', message: 'code 1' } as never }) })
    expect(figures()).toEqual([])
    expect(document.querySelector('.cb-today-cards')).toBeNull()
  })

  it('waits while numbers are read, and goes on without a chart with an old command line tool', async () => {
    const overview = polled(dayPayload(undefined))
    delete overview.data!.overview
    const view = await show(null, { overview: polled(null, { loading: true }) })
    expect(screen.getAllByRole('status', { name: 'Reading your sessions' }).length).toBeGreaterThan(0)
    await view.again({ overview })
    expect(overview.refresh).toHaveBeenCalledOnce()
    const again = polled({ ...overview.data! })
    await view.again({ overview: again })
    expect(titles()[0]).toBe('Update the command line tool to see charts here')
    expect(figures()[0]).toEqual(['Cost at API prices', '$44.00', ''])
  })
})

describe('the two columns', () => {
  it('fill in turns, also where a card is missing', async () => {
    const live = '1 session active in the last 10 minutes', past = 'Yesterday: $20.00 in 2 sessions', waiting = '1 pull request last seen open'
    const columns = () => [...document.querySelector('.cb-today-cards')!.children].map(column => [...column.querySelectorAll('h2')].map(title => title.textContent))
    const view = await show()
    expect(columns()).toEqual([[live, waiting], [past]])
    await view.again({ provider: 'claude' })
    expect(columns()).toEqual([[live], [past]])
  })
})

describe('every language', () => {
  it('has all texts of the page', async () => {
    for (const locale of LOCALES) {
      setCurrentLocale(locale)
      await show()
      expect(document.body.textContent).not.toMatch(/next\.|\{\w+\}/)
      cleanup()
    }
  })
})
