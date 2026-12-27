// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { JsonPlanSummary, LimitCourse, QuotaProvider, QuotaWindow, StatusJson } from '../../lib/types'
import { Plans } from '../../sections/Plans'
import { PlansPage, type PlansProps } from './Plans'

const { bridge } = vi.hoisted(() => ({ bridge: { getQuota: vi.fn(), getPlans: vi.fn(), getLimitHistory: vi.fn(), setPlan: vi.fn(), resetPlan: vi.fn(), openIdeSettings: vi.fn() } as Record<string, ReturnType<typeof vi.fn> | undefined> }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))
const host = vi.hoisted(() => ({ ide: false, mac: true }))
vi.mock('../../lib/platform', async orig => ({ ...await orig<typeof import('../../lib/platform')>(), isIdeHost: () => host.ide, isMacPlatform: () => host.mac }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const HOUR = 3_600_000, DAY = 24 * HOUR, WEEK = 7 * DAY
const NOW = new Date(2026, 11, 22, 12).getTime()
const START = new Date(2026, 11, 1).toISOString(), END = new Date(2027, 0, 1).toISOString()

const limit = (label: string, percent: number, left: number | null, length?: number): QuotaWindow => ({ label, percent, resetsAt: left === null ? null : new Date(NOW + left).toISOString(), ...(length ? { windowSeconds: length / 1000 } : {}) })
const plan = (provider: QuotaProvider['provider'], planLabel: string | null, details: QuotaWindow[], over: Partial<QuotaProvider> = {}): QuotaProvider => ({ provider, connection: 'connected', primary: details[0] ?? null, details, planLabel, footerLines: [], readAt: NOW - 4 * 60_000, ...over })
const none = (provider: QuotaProvider['provider'], connection: QuotaProvider['connection'] = 'disconnected', over: Partial<QuotaProvider> = {}): QuotaProvider => ({ provider, connection, primary: null, details: [], planLabel: null, footerLines: [], ...over })
const summary = (id: JsonPlanSummary['id'], provider: JsonPlanSummary['provider'], budget: number, spent: number, over: Partial<JsonPlanSummary> = {}): JsonPlanSummary => ({ id, provider, budget, spent, percentUsed: spent / budget * 100, status: 'under', projectedMonthEnd: spent, daysUntilReset: 10, periodStart: START, periodEnd: END, ...over })
const status = (over: Partial<StatusJson> = {}, tools: StatusJson['month']['tools'] | null = { claude: { cost: 364.7, calls: 90 }, codex: { cost: 124.69, calls: 20 } }): StatusJson => ({ currency: 'USD', today: { cost: 1, savings: 0, calls: 1 }, month: { cost: 489.39, savings: 0, calls: 110, ...(tools ? { tools } : {}) }, ...over })
/** One reading every half hour since the limit started. */
const filled = (provider: LimitCourse['provider'], window: QuotaWindow, account = 0, before: LimitCourse['readings'] = []): LimitCourse => {
  const reset = Date.parse(window.resetsAt!), start = reset - window.windowSeconds! * 1000, last = NOW - 4 * 60_000
  return { provider, account, window: window.label, readings: [...before, ...Array.from({ length: Math.floor((last - start) / HOUR * 2) }, (_, i) => ({ at: start + (i + 1) * HOUR / 2, until: start + (i + 1) * HOUR / 2, usedFraction: Math.round(window.percent * (start + (i + 1) * HOUR / 2 - start) / (last - start) * 100) / 100, resetsAt: reset }))] }
}

const opus = limit('Weekly · Opus', 0.8, 0.5 * WEEK, WEEK), weekly = limit('Weekly', 0.3, 0.5 * WEEK, WEEK), hours = limit('5-hour', 0.2, 2 * HOUR, 5 * HOUR), codexWeek = limit('Weekly', 0.2, 0.25 * WEEK, WEEK)
const claude = plan('claude', 'Max 5x', [hours, weekly, opus]), codex = plan('codex', 'Plus', [codexWeek])
const kept = [filled('claude', hours), filled('claude', weekly), filled('claude', opus), filled('codex', codexWeek)]

async function show(props: Partial<PlansProps> = {}) {
  const all: PlansProps = { period: 'week', ready: true, onConfigMutated: vi.fn(), ...props }
  const view = render(<PlansPage {...all} />)
  await settle()
  return { ...all, ...view, again: async (next: Partial<PlansProps>) => { view.rerender(<PlansPage {...all} {...next} />); await settle() } }
}
const settle = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const click = async (element: HTMLElement) => { fireEvent.click(element); await settle() }
const card = (title: RegExp) => screen.getByText(title, { selector: 'h2' }).closest<HTMLElement>('.cb-tile')!
const titles = () => [...document.querySelectorAll('h2')].map(title => title.textContent)
const figures = () => Object.fromEntries([...document.querySelectorAll('.cb-figures > div')].map(figure => { const [name, value, note] = [...figure.children].map(part => part.textContent); return [name, [value, note]] }))
const lanes = () => [...document.querySelectorAll<HTMLElement>('.cb-plans-lane')]
const lane = (name: RegExp) => lanes().find(row => name.test(row.getAttribute('aria-label') ?? row.textContent!))!
const tool = (name: string) => screen.getAllByText(name, { selector: '.cb-item b' })[0].closest<HTMLElement>('.cb-item')!
const tip = () => document.querySelector('.cb-tip')!.textContent!

beforeEach(() => {
  stored.clear()
  clearPolledMemo()
  Object.assign(host, { ide: false, mac: true })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  bridge.getLimitHistory = vi.fn().mockResolvedValue(kept)
  bridge.getQuota!.mockResolvedValue([claude, codex, none('gemini')])
  bridge.getPlans!.mockResolvedValue(status())
  bridge.setPlan!.mockResolvedValue({ ok: true, stdout: 'Plan set', stderr: '' })
  bridge.resetPlan!.mockResolvedValue({ ok: true, stdout: 'Plan reset', stderr: '' })
})
afterEach(() => { cleanup(); setCurrentLocale('en'); vi.useRealTimers(); vi.clearAllMocks() })

describe('the figures', () => {
  it('answer what runs short, when, what comes back first, what is paid and what was done', async () => {
    await show()
    expect(figures()).toEqual({
      'Running short': ['1 of 2', 'Claude Max 5x'],
      'Runs out first': ['Wed 09:00', 'Claude Max 5x, Weekly · Opus, 3 days before it resets'],
      'Next reset': ['14:00', 'Claude Max 5x, 5-hour'],
      'You pay': ['$100.00', 'Per month, for one plan. At US list prices. 1 without a price'],
      'Work at API prices': ['$489.39', 'Only tools with a plan, December so far'],
    })
  })

  it('say how much is used when there is one plan, and what is not known', async () => {
    bridge.getQuota!.mockResolvedValue([plan('codex', 'Plus', [limit('Weekly', 0.2, null)])])
    await show()
    expect(figures()).toEqual({ Used: ['20%', 'Codex Plus, Weekly'], 'Next reset': ['Not recorded', 'No plan says when'], 'You pay': ['Price not set', 'Set a price below'], 'Work at API prices': ['$124.69', 'Only tools with a plan, December so far'] })
  })

  it('never call an unknown plan fine', async () => {
    bridge.getQuota!.mockResolvedValue([plan('claude', 'Pro', [weekly], { connection: 'transientFailure', readAt: NOW - 5 * HOUR }), none('codex', 'terminalFailure')])
    bridge.getLimitHistory = vi.fn().mockResolvedValue([])
    await show()
    expect(figures()['Running short']).toEqual(['Not known', '2 can\'t be told'])
  })

  it('count the work of a tool with two plans once', async () => {
    bridge.getQuota!.mockResolvedValue([claude, plan('claude', 'Pro', [limit('Weekly', 0.1, DAY, WEEK)])])
    await show()
    expect(figures()['Work at API prices'][0]).toBe('$364.70')
    expect(screen.getByText(/the work can't be split/).textContent).toBe('Signed in more than once, so the work can\'t be split: Claude Max 5x, Claude Pro')
    expect(document.querySelectorAll('.cb-plans-worth > li')).toHaveLength(0)
  })

  it('count a subscription that opens two tools once', async () => {
    bridge.getQuota!.mockResolvedValue([plan('gemini', 'Google AI Pro', [weekly]), plan('antigravity', 'Google AI Pro', [weekly])])
    bridge.getPlans!.mockResolvedValue(status({}, { gemini: { cost: 12, calls: 1 }, antigravity: { cost: 9, calls: 1 } }))
    await show()
    expect(figures()['You pay']).toEqual(['$19.99', 'Per month, for one plan. At US list prices'])
    expect(figures()['Work at API prices'][0]).toBe('$21.00')
    expect(titles()).toContain('Gemini Google AI Pro, Antigravity Google AI Pro did 1.1 times its price in work')
    expect(within(tool('Antigravity Google AI Pro')).getByText('$20 list price')).toBeTruthy()
  })

  it('leave the work out when an older command line tool knows only a part of it', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { cursor: summary('cursor-pro', 'cursor', 20, 14.58) } }, null))
    await show()
    expect(Object.keys(figures())).toEqual(['Running short', 'Runs out first', 'Next reset', 'You pay'])
    expect(screen.getByText('Not recorded by this version of the command line tool: Claude Max 5x, Codex Plus')).toBeTruthy()
  })

  it('mark an estimate', async () => {
    bridge.getPlans!.mockResolvedValue(status({}, { claude: { cost: 1234567, calls: 1, estimated: 1234567 } }))
    await show()
    expect(figures()['Work at API prices'][0]).toBe('~$1,234,567')
  })
})

describe('the time ahead', () => {
  it('shows every limit, the worst first, with the words for what is known', async () => {
    await show()
    expect(titles()[0]).toBe('1 of 2 plans runs out early')
    expect(lanes().map(row => row.getAttribute('aria-label'))).toEqual([
      'Claude Max 5x, Weekly · Opus, 80% used, Runs out Wed 09:00, Resets Sat 00:00',
      'Claude Max 5x, Weekly, 30% used, Resets Sat 00:00, About 60% used by then',
      'Claude Max 5x, 5-hour, 20% used, Resets 14:00, About 33% used by then',
      'Codex Plus, Weekly, 20% used, Resets Thu 06:00, About 27% used by then',
    ])
  })

  it('opens the limit somebody chooses, and keeps one Tab stop', async () => {
    await show()
    expect(titles()[1]).toBe('Claude Max 5x, Weekly · Opus: runs out Wed 09:00 at this pace')
    const stops = () => lanes().filter(row => row.tabIndex === 0).map(row => row.getAttribute('aria-pressed'))
    expect(stops()).toEqual(['true'])
    await click(lane(/^Codex/))
    expect(titles()[1]).toBe('Codex Plus, Weekly: about 27% used when it resets')
    expect(lane(/^Codex/).getAttribute('aria-pressed')).toBe('true')
    expect(stops()).toEqual(['true'])
    lane(/^Codex/).focus()
    fireEvent.keyDown(lane(/^Codex/), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(lanes()[2])
    expect(stops()).toEqual(['false'])
  })

  it('shows a day or a week', async () => {
    await show()
    const axis = () => [...document.querySelectorAll('.cb-plans-axis span')].map(mark => mark.textContent)
    expect(axis()).toEqual(['Now', 'Wed 23', 'Thu 24', 'Fri 25', 'Sat 26', 'Sun 27', 'Mon 28', 'Tue 29'].slice(0, axis().length))
    const reset = () => lane(/5-hour/).querySelector<HTMLElement>('.reset')!.style.getPropertyValue('--x')
    const week = parseFloat(reset())
    await click(screen.getByText('Next 24 hours'))
    expect(parseFloat(reset()) / week).toBeCloseTo(7)
    expect(lane(/^Codex/).querySelector('.reset')).toBeNull()
  })

  it('folds what goes beyond four limits, but never the chosen one', async () => {
    bridge.getQuota!.mockResolvedValue([plan('gemini', 'Google AI Pro', ['a', 'b', 'c', 'd', 'e', 'f'].map((name, i) => limit(name, 0.6 - i / 10, 12 * HOUR, DAY)))])
    bridge.getLimitHistory = undefined
    await show()
    expect(lanes()).toHaveLength(3)
    await click(screen.getByText('Show all 6'))
    expect(lanes()).toHaveLength(6)
    await click(lane(/, f,/))
    await click(screen.getByText('Show fewer'))
    expect(lanes().map(row => row.getAttribute('aria-label')!.split(', ')[1])).toEqual(['a', 'b', 'c', 'f'])
    expect(screen.getByText('Show all 6')).toBeTruthy()
  })

  it('has words for a plan without limits, one that was not checked and one that failed', async () => {
    bridge.getQuota!.mockResolvedValue([plan('codex', 'Team', []), none('claude', 'keychainUnchecked'), none('gemini', 'accessDenied'), none('kimi', 'transientFailure'), none('zcode', 'loading')])
    await show()
    expect(lanes().map(row => row.textContent)).toEqual(['Codex TeamIt gives no limits', 'ClaudeNot checked yet, see below', expect.stringMatching(/^Gemini.*may not read/), expect.stringMatching(/^Kimi.*could not be read/), expect.stringMatching(/^ZCodeChecking/)])
    expect(document.querySelector('.cb-plans-axis')).toBeNull()
    expect(document.body.textContent).not.toMatch(/\b0%/)
  })

  it('draws how much is used beside when it resets', async () => {
    await show()
    const row = lane(/Opus/)
    expect(row.querySelector<HTMLElement>('.used .cb-meter i')!.style.getPropertyValue('--v')).toBe('80%')
    expect(row.querySelector('.used b')!.textContent).toBe('80%')
  })

  it('says how old an old reading is, and does not show the percent of a limit that started again', async () => {
    bridge.getQuota!.mockResolvedValue([plan('claude', 'Pro', [weekly, limit('5-hour', 0.6, -HOUR, 5 * HOUR)], { readAt: NOW - 3 * HOUR })])
    bridge.getLimitHistory = vi.fn().mockResolvedValue([])
    await show()
    expect(lane(/Weekly/).getAttribute('aria-label')).toBe('Claude Pro, Weekly, 30% used, Not read since 09:00, Resets Sat 00:00')
    expect(lane(/5-hour/).getAttribute('aria-label')).toMatch(/^Claude Pro, 5-hour, Started again, not read since$/)
    expect(lane(/5-hour/).textContent).not.toContain('60')
  })

  it('makes no forecast from a single reading', async () => {
    bridge.getLimitHistory = vi.fn().mockResolvedValue([])
    await show()
    expect(titles()[0]).toBe('Too early to tell how long your limits last')
    expect(lane(/Opus/).getAttribute('aria-label')).toBe('Claude Max 5x, Weekly · Opus, 80% used, Resets Sat 00:00, Too early to tell its pace')
    expect(document.querySelector('.cb-plans-course .ahead')).toBeNull()
  })

  it('names the plans no limits are read for', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { cursor: summary('cursor-pro', 'cursor', 20, 14.58) } }))
    await show()
    expect(screen.getByText('No limits are read for Cursor Pro')).toBeTruthy()
  })
})

describe('one limit', () => {
  const past = Array.from({ length: 3 }, (_, i) => ({ at: NOW + 0.5 * WEEK - (3 - i) * WEEK - HOUR, until: NOW + 0.5 * WEEK - (3 - i) * WEEK - (i === 1 ? 10 * HOUR : HOUR / 4), usedFraction: [1, 0.5, 0.7][i], resetsAt: NOW + 0.5 * WEEK - (3 - i) * WEEK, plan: 'Max 5x' }))
  const earlier = () => [...card(/^Claude Max 5x, /).querySelectorAll('.cb-plans-before [data-mark]')].map(mark => mark.getAttribute('aria-label'))

  it('shows where it stood before each reset, and says what is only a lower bound', async () => {
    bridge.getLimitHistory = vi.fn().mockResolvedValue([filled('claude', opus, 0, past)])
    await show()
    expect(earlier()).toEqual(['Until Dec 5, 00:00: 100%', 'Until Dec 12, 00:00: At least 50%', 'Until Dec 19, 00:00: 70%'])
    expect(screen.getByText('Used up at one of 2 resets')).toBeTruthy()
    expect(screen.getByText('Recorded since December 4')).toBeTruthy()
  })

  it('tells each day in words, with what came on top', async () => {
    await show()
    const slots = [...document.querySelectorAll<HTMLElement>('.cb-plans-course [data-mark]')]
    expect(slots).toHaveLength(7)
    expect(slots.filter(slot => slot.tabIndex === 0)).toHaveLength(1)
    expect(slots[1].getAttribute('aria-label')).toMatch(/December 20, 45% used, Even pace 29%, Up by 23%$/)
    expect(slots[6].getAttribute('aria-label')).toMatch(/December 25, At this pace 100%, Even pace 100%, Still to come$/)
    act(() => slots[1].focus())
    expect(tip()).toContain('45% used')
  })

  it('says when no earlier readings are kept, or the record has just begun', async () => {
    bridge.getLimitHistory = undefined
    const view = await show()
    expect(screen.getByText('Earlier readings are not kept here')).toBeTruthy()
    expect(document.querySelector('.cb-plans-before')).toBeNull()
    view.unmount()
    clearPolledMemo()
    bridge.getLimitHistory = vi.fn().mockResolvedValue([])
    await show()
    expect(screen.getByText(/The record has just begun/)).toBeTruthy()
  })

  it('says that a part of the last answer is missing', async () => {
    bridge.getQuota!.mockResolvedValue([plan('antigravity', null, [limit('gemini', 0.3, 12 * HOUR, DAY)], { partial: true })])
    await show()
    expect(card(/^Antigravity, gemini/).textContent).toContain('A part of the last answer is missing')
    expect(tool('Antigravity').textContent).toContain('A part of the last answer is missing')
    expect(titles().at(-1)).toBe('Your plan needs a look')
  })
})

describe('what the plans did', () => {
  it('puts the work next to the price, and says where the price is from', async () => {
    await show()
    const rows = [...document.querySelectorAll('.cb-plans-worth > li')].map(row => row.textContent)
    expect(rows).toEqual(['Claude Max 5x$100 a month, US list price from Apr 2026$364.703.6×', 'Codex PlusPrice not set$124.69'])
    expect(titles()).toContain('Claude Max 5x did 3.6 times its price in work')
    expect(card(/did 3.6 times/).textContent).toContain('What each tool did here since December 1, at API prices, next to the price of a whole month')
    expect(screen.getByText('Set a price below to compare Codex Plus')).toBeTruthy()
  })

  it('never shames for little or much', async () => {
    bridge.getPlans!.mockResolvedValue(status({}, { claude: { cost: 40, calls: 1 } }))
    await show()
    expect(titles()).toContain('Claude Max 5x did 40% of its price in work so far')
    expect(card(/did 40%/).querySelector('.cb-alert')).toBeNull()
    expect(screen.getByText('No work recorded on this computer in these days: Codex Plus')).toBeTruthy()
  })

  it('never calls a little work none', async () => {
    bridge.getPlans!.mockResolvedValue(status({}, { claude: { cost: 0.8, calls: 1 } }))
    await show()
    expect(document.querySelector('.cb-plans-worth')!.textContent).toMatch(/\$0\.80under 0\.1×$/)
    expect(titles()).toContain('Claude Max 5x did under 1% of its price in work so far')
  })

  it('has the amounts of the old page', async () => {
    const plans = { cursor: summary('cursor-pro', 'cursor', 20, 14.58), grok: summary('supergrok', 'grok', 30, 408), antigravity: summary('custom', 'antigravity', 40, 51.02, { projectedMonthEnd: 71.9 }) }
    bridge.getPlans!.mockResolvedValue(status({ plans }))
    const old = render(<Plans period="week" />)
    await settle()
    expect(old.container.textContent).toContain('$14.58 · 72.9%')
    expect(old.container.textContent).toContain('$20.00 / month')
    expect(old.container.textContent).toContain('$408.00 · 13.6x')
    expect(old.container.textContent).toContain('$51.02 · 127.6% · $11.02 over')
    old.unmount()
    await show()
    const row = (name: string) => screen.getByText(name, { selector: '.cb-plans-worth b' }).closest('li')!.textContent
    expect(row('Cursor Pro')).toBe('Cursor Pro$20 a month, US list price from Apr 2026$14.580.7×')
    expect(row('SuperGrok')).toBe('SuperGrok$30 a month, US list price from Jun 2026$408.0013.6×')
    expect(document.querySelector('.cb-plans-budget')!.textContent).toBe('Antigravity$51.02 of $40.00, 128%Remove$11.02 over. About $72 by December 31')
  })

  it('shows amounts that come in another currency as they are', async () => {
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    bridge.getPlans!.mockResolvedValue(status({ currency: 'EUR', plans: { antigravity: summary('custom', 'antigravity', 40, 11.02) } }, { claude: { cost: 182.35, calls: 9 } }))
    await show()
    expect(document.querySelector('.cb-plans-worth')!.textContent).toBe('Claude Max 5x€50 a month, US list price from Apr 2026€182.353.6×')
    expect(document.querySelector('.cb-plans-budget')!.textContent).toContain('€11.02 of €40.00, 28%')
  })

  it('asks for an update of an older command line tool instead of claiming there was no work', async () => {
    bridge.getPlans!.mockResolvedValue(status({}, null))
    await show()
    expect(titles()).toContain('Update the command line tool to see what your plans did')
    expect(document.body.textContent).not.toContain('No work recorded')
  })
})

describe('a price', () => {
  const field = (name: string) => within(tool(name)).getByRole<HTMLInputElement>('textbox')

  it('can be typed for a plan nobody knows the price of, and taken back', async () => {
    await show()
    fireEvent.change(field('Codex Plus'), { target: { value: '23' } })
    fireEvent.keyDown(field('Codex Plus'), { key: 'Enter' })
    expect(JSON.parse(stored.get('codeburn.planPrices')!)).toEqual({ 'codex|plus': { amount: 23, currency: 'USD' } })
    expect(figures()['You pay']).toEqual(['$123.00', 'Per month, for 2 plans. 1 at US list prices'])
    expect(titles()).toContain('Both plans did at least their price in work')
    const typed = within(tool('Codex Plus')).getByText('$23 a month')
    expect(document.activeElement).toBe(typed)
    fireEvent.click(typed)
    fireEvent.change(field('Codex Plus'), { target: { value: '' } })
    fireEvent.blur(field('Codex Plus'))
    expect(JSON.parse(stored.get('codeburn.planPrices')!)).toEqual({})
    expect(figures()['You pay'][0]).toBe('$100.00')
  })

  it('from a list stays until another one is typed', async () => {
    await show()
    fireEvent.click(within(tool('Claude Max 5x')).getByText('$100 list price'))
    expect(field('Claude Max 5x').value).toBe('')
    fireEvent.keyDown(field('Claude Max 5x'), { key: 'Escape' })
    fireEvent.click(within(tool('Claude Max 5x')).getByText('$100 list price'))
    fireEvent.blur(field('Claude Max 5x'))
    expect(stored.has('codeburn.planPrices')).toBe(false)
    expect(within(tool('Claude Max 5x')).getByText('$100 list price')).toBeTruthy()
  })

  it('that is no amount is not kept', async () => {
    await show()
    fireEvent.change(field('Codex Plus'), { target: { value: 'abc' } })
    fireEvent.blur(field('Codex Plus'))
    expect(field('Codex Plus').getAttribute('aria-invalid')).toBe('true')
    expect(field('Codex Plus').title).toBe('Enter an amount, such as 20')
    expect(stored.has('codeburn.planPrices')).toBe(false)
  })
})

describe('the budgets', () => {
  const budgets = () => [...document.querySelectorAll('.cb-tile')].find(tile => /budget/i.test(tile.querySelector('h2')!.textContent!)) as HTMLElement

  it('say in words what goes over', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { codex: summary('custom', 'codex', 160, 124.69, { projectedMonthEnd: 176.2 }), antigravity: summary('custom', 'antigravity', 40, 11.02, { projectedMonthEnd: 15.6 }) } }))
    await show()
    expect(titles()).toContain('One of 2 budgets goes over at this pace')
    expect([...budgets().querySelectorAll('small')].map(line => [line.className, line.textContent])).toEqual([['cb-alert', 'Goes over at this pace, about $176 by December 31'], ['cb-sub', 'On track, about $16 by December 31']])
  })

  it('are set in dollars, whatever currency is shown', async () => {
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    bridge.getPlans!.mockResolvedValue(status({ currency: 'EUR' }))
    const { onConfigMutated } = await show()
    await click(within(budgets()).getByText('Add a budget'))
    fireEvent.change(within(budgets()).getByLabelText('Tool'), { target: { value: 'codex' } })
    fireEvent.change(within(budgets()).getByLabelText('Monthly cap in EUR'), { target: { value: '60' } })
    const asked = bridge.getPlans!.mock.calls.length
    await click(within(budgets()).getByText('Save'))
    expect(bridge.setPlan).toHaveBeenCalledWith('custom', 'codex', 120)
    expect(onConfigMutated).toHaveBeenCalledTimes(1)
    expect(bridge.getPlans!.mock.calls.length).toBe(asked + 1)
    expect(budgets().querySelector('form')).toBeNull()
  })

  it('refuse zero, and stay open when they could not be kept', async () => {
    bridge.setPlan!.mockResolvedValue({ ok: false, stdout: '', stderr: 'no' })
    const { onConfigMutated } = await show()
    await click(within(budgets()).getByText('Add a budget'))
    fireEvent.change(within(budgets()).getByLabelText('Monthly cap in USD'), { target: { value: '0' } })
    await click(within(budgets()).getByText('Save'))
    expect(within(budgets()).getByRole('alert').textContent).toBe('Enter an amount above zero, such as 60')
    expect(bridge.setPlan).not.toHaveBeenCalled()
    fireEvent.change(within(budgets()).getByLabelText('Monthly cap in USD'), { target: { value: '60' } })
    await click(within(budgets()).getByText('Save'))
    expect(budgets().querySelector('form')).not.toBeNull()
    expect(within(budgets()).getByRole('alert').textContent).toBe('The change could not be saved.no')
    expect(onConfigMutated).not.toHaveBeenCalled()
    expect([...budgets().querySelectorAll('form button')].map(button => button.textContent)).toEqual(['Cancel', 'Save'])
    await click(within(budgets()).getByText('Cancel'))
    await waitFor(() => expect(within(budgets()).getByText('Add a budget')).toHaveFocus())
  })

  it('are removed after one more question', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { codex: summary('custom', 'codex', 160, 124.69) } }))
    await show()
    await click(within(budgets()).getByText('Remove'))
    expect(bridge.resetPlan).not.toHaveBeenCalled()
    fireEvent.blur(within(budgets()).getByText('Remove?'))
    await click(within(budgets()).getByText('Remove'))
    bridge.resetPlan!.mockRejectedValueOnce({ kind: 'nonzero', message: 'locked' })
    await click(within(budgets()).getByText('Remove?'))
    expect(bridge.resetPlan).toHaveBeenCalledWith('codex')
    expect(within(budgets()).getByRole('alert').textContent).toContain('locked')
  })

  it('stay with the keyboard on them while everything is read again', async () => {
    const two = { codex: summary('custom', 'codex', 160, 124.69), antigravity: summary('custom', 'antigravity', 90, 12) }
    bridge.getPlans!.mockResolvedValue(status({ plans: two }))
    let view: Awaited<ReturnType<typeof show>>
    view = await show({ onConfigMutated: () => { clearPolledMemo(); view.rerender(<PlansPage period="week" ready refreshToken={1} />) } })
    let read = (_: StatusJson) => {}, limits = (_: QuotaProvider[]) => {}
    bridge.getLimitHistory!.mockImplementation(() => new Promise(() => {}))
    bridge.getPlans!.mockImplementation(() => new Promise(done => { read = done }))
    bridge.getQuota!.mockImplementation(() => new Promise(done => { limits = done }))
    const [first] = within(budgets()).getAllByText('Remove')
    first.focus()
    await click(first)
    await click(within(budgets()).getByText('Remove?'))
    expect(titles()).toContain('Reading prices, work and budgets')
    const card = document.querySelector('.cb-plans-budget')!.closest<HTMLElement>('.cb-tile')!, left = within(card).getAllByText('Remove')
    expect(left[1]).toHaveFocus()
    expect(left.map(button => button.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    expect(titles()).toContain('Both plans are connected')
    await act(async () => { read(status({ plans: { antigravity: two.antigravity } })); limits([claude, codex]) })
    await settle()
    expect(budgets().querySelectorAll('.cb-plans-budget')).toHaveLength(1)
    expect(within(budgets()).getByText('Remove')).toHaveFocus()
    expect(within(budgets()).getByText('Remove')).not.toHaveAttribute('aria-disabled')
  })

  it('offer no single tool next to one for all tools', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { all: summary('custom', 'all', 100, 20) } }))
    await show()
    expect(budgets().textContent).toContain('Remove this one to set budgets for single tools')
    expect(within(budgets()).queryByText('Add a budget')).toBeNull()
  })
})

describe('the connections', () => {
  it('say what fixes each', async () => {
    bridge.getQuota!.mockResolvedValue([
      codex, none('claude', 'keychainUnchecked'), none('gemini', 'accessDenied'), plan('kimi', null, [limit('Weekly', 0.2, DAY, WEEK)], { connection: 'transientFailure', readAt: NOW - 2 * HOUR }),
      none('copilot', 'terminalFailure', { connectable: true, footerLines: ['Sign in to Copilot again.'] }), none('zcode', 'terminalFailure', { footerLines: ['No coding plan on this account.'] }), none('grokbot', 'transientFailure', { rateLimited: true }),
    ])
    await show()
    const line = (name: string) => [tool(name).querySelector('small > span')!.textContent, [...tool(name).querySelectorAll('small button')].map(button => button.textContent), !!tool(name).querySelector('small > .cb-alert')]
    expect(line('Codex Plus')).toEqual(['Connected, last read 11:56', [], false])
    expect(line('Claude')).toEqual([expect.stringMatching(/^Not checked yet\. macOS may ask/), ['Check now'], false])
    expect(line('Gemini')).toEqual([expect.stringMatching(/^CodeBurn may not read this login/), ['Try again', 'How to sign in'], true])
    expect(line('Kimi Code')).toEqual(['Could not be read since 10:00. The numbers are from then', ['Try again'], true])
    expect(line('Copilot')).toEqual(['Sign in to Copilot again.', ['Try again', 'How to sign in'], true])
    expect(line('ZCode')).toEqual(['No coding plan on this account.', ['Try again'], true])
    expect(line('Grok Bot')[1]).toEqual([])
    expect(titles().at(-1)).toBe('6 of 7 plans need a look')
  })

  it('read a login again only when somebody asks', async () => {
    bridge.getQuota!.mockResolvedValue([codex, none('claude', 'keychainUnchecked')])
    const view = await show()
    await view.again({ refreshToken: 1 })
    expect(bridge.getQuota!.mock.calls.map(([force]) => force)).toEqual([false, false])
    await click(screen.getByText('Check now'))
    expect(bridge.getQuota!.mock.calls.at(-1)).toEqual([true, []])
    await view.again({ refreshToken: 2 })
    expect(bridge.getQuota!.mock.calls.at(-1)![0]).toBe(false)
    await view.again({ refreshToken: 2, userRefreshToken: 1 })
    expect(bridge.getQuota!.mock.calls.at(-1)![0]).toBe(true)
  })

  it('fold away the tools nobody signed in to, and show how to', async () => {
    await show()
    expect(titles().at(-1)).toBe('Both plans are connected')
    expect(screen.getByText('One more tool can report limits').closest('details')!.open).toBe(false)
    await click(within(tool('Gemini')).getByText('How to sign in'))
    expect(tool('Gemini').querySelector('.cb-plans-login')!.textContent!.length).toBeGreaterThan(10)
  })

  it('turn a tool off, which is then not asked and not shown', async () => {
    await show()
    await click(within(tool('Codex Plus')).getByRole('switch'))
    expect(bridge.getQuota!.mock.calls.at(-1)).toEqual([false, ['codex']])
    expect(lanes().some(row => row.textContent!.includes('Codex'))).toBe(false)
    expect(within(tool('Codex')).getByRole('switch').getAttribute('aria-checked')).toBe('false')
    await click(within(tool('Codex')).getByRole('switch'))
    expect(lane(/^Codex/)).toBeTruthy()
    expect(within(tool('Codex Plus')).getByRole('switch').getAttribute('aria-checked')).toBe('true')
  })

  it('say that the Claude login is kept for some hours, on a Mac', async () => {
    const view = await show()
    expect(screen.getByText(/keeps the Claude login in memory only/)).toBeTruthy()
    view.unmount()
    host.mac = false
    await show()
    expect(screen.queryByText(/keeps the Claude login in memory only/)).toBeNull()
  })

  it('have no switches inside an editor, but the way to its settings', async () => {
    host.ide = true
    await show()
    expect(screen.queryAllByRole('switch')).toHaveLength(0)
    await click(screen.getByText('Open settings'))
    expect(bridge.openIdeSettings).toHaveBeenCalled()
  })

  it('offer to remove a plan set by hand, also where the limits are read', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { claude: summary('claude-max', 'claude', 200, 14.58) } }))
    await show()
    expect(screen.queryByText(/No limits are read for it/)).toBeNull()
    await click(screen.getByText('Remove'))
    await click(screen.getByText('Remove?'))
    expect(bridge.resetPlan).toHaveBeenCalledWith('claude')
  })

  it('add a plan nobody can read, and list the ones that were added', async () => {
    bridge.getPlans!.mockResolvedValue(status({ plans: { cursor: summary('cursor-pro', 'cursor', 20, 14.58) } }))
    const { onConfigMutated } = await show()
    expect(tool('Cursor Pro').textContent).toContain('Added by you. No limits are read for it')
    await click(within(tool('Cursor Pro')).getByText('Remove'))
    await click(within(tool('Cursor Pro')).getByText('Remove?'))
    expect(bridge.resetPlan).toHaveBeenCalledWith('cursor')
    await click(screen.getByText('Add a plan'))
    const which = screen.getByRole('combobox', { name: 'Plan' })
    expect(within(which).getAllByRole('option').map(option => option.textContent).join()).not.toMatch(/Claude|Codex|ChatGPT/)
    fireEvent.change(which, { target: { value: 'supergrok' } })
    bridge.setPlan!.mockResolvedValueOnce({ ok: false, stdout: '', stderr: 'no room' })
    await click(screen.getByRole('button', { name: 'Save' }))
    expect(bridge.setPlan).toHaveBeenLastCalledWith('supergrok', 'grok', undefined)
    expect(which).toBeInTheDocument()
    expect(which.closest('.cb-tile')!.querySelector('.cb-failure')!.textContent).toContain('no room')
    expect(document.querySelectorAll('.cb-failure')).toHaveLength(1)
    vi.mocked(onConfigMutated!).mockClear()
    await click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('combobox', { name: 'Plan' })).toBeNull()
    expect(onConfigMutated).toHaveBeenCalledOnce()
    await click(screen.getByText('Add a plan'))
    await click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('combobox', { name: 'Plan' })).toBeNull()
    expect(bridge.setPlan).toHaveBeenCalledTimes(2)
  })
})

describe('when something is missing', () => {
  it('waits for the readings before it says anything about them', async () => {
    let answer: (rows: LimitCourse[]) => void = () => {}
    bridge.getLimitHistory = vi.fn(() => new Promise<LimitCourse[]>(resolve => { answer = resolve }))
    await show()
    expect(screen.getAllByRole('status')[0].getAttribute('aria-label')).toMatch(/Reading/)
    expect(lanes()).toHaveLength(0)
    await act(async () => { answer(kept); await Promise.resolve() })
    expect(lanes()).toHaveLength(4)
  })

  it('goes on without the readings when they can not be read', async () => {
    bridge.getLimitHistory = vi.fn().mockRejectedValue(new Error('broken'))
    await show()
    expect(lanes()).toHaveLength(4)
  })

  it('shows what did not fail', async () => {
    bridge.getPlans!.mockRejectedValue({ kind: 'nonzero', message: 'broken' })
    const view = await show()
    expect(lanes()).toHaveLength(4)
    expect(card(/Prices, work and budgets could not be read/).textContent).toContain('broken')
    expect(Object.keys(figures())).toEqual(['Running short', 'Runs out first', 'Next reset'])
    expect(document.querySelector('.cb-plans-price')).toBeNull()
    view.unmount()
    clearPolledMemo()
    bridge.getPlans!.mockResolvedValue(status({ plans: { cursor: summary('cursor-pro', 'cursor', 20, 14.58) } }))
    bridge.getQuota!.mockRejectedValue({ kind: 'nonzero', message: 'broken' })
    await show()
    expect(titles()).toEqual(['The limits could not be read', 'Cursor Pro did 73% of its price in work so far', 'No budget set'])
    await click(screen.getByText('Try again'))
    expect(bridge.getQuota!.mock.calls.at(-1)![0]).toBe(true)
  })

  it('says it once when nothing at all could be read', async () => {
    bridge.getPlans!.mockRejectedValue({ kind: 'nonzero', message: 'broken' })
    bridge.getQuota!.mockRejectedValue({ kind: 'nonzero', message: 'broken' })
    await show()
    expect(titles()).toEqual(["Your usage couldn't be read"])
    expect(document.body.textContent).toContain('broken')
  })

  it('shows older amounts with a word about it when the next try fails', async () => {
    const view = await show()
    bridge.getPlans!.mockRejectedValue({ kind: 'nonzero', message: 'broken' })
    await view.again({ refreshToken: 1 })
    await waitFor(() => expect(document.querySelector('header .cb-hint')!.textContent).toContain('broken'))
    expect(figures()['Work at API prices'][0]).toBe('$489.39')
  })

  it('starts with how to sign in when no plan is there', async () => {
    bridge.getQuota!.mockResolvedValue([none('claude'), none('codex')])
    bridge.getPlans!.mockResolvedValue(status({}, {}))
    await show()
    expect(titles()).toEqual(['No budget set', 'No plan is connected yet'])
    expect(screen.getAllByText('How to sign in')).toHaveLength(2)
    expect(document.querySelector('.cb-figures')).toBeNull()
    expect(document.querySelector('details')).toBeNull()
  })
})

it('gives the limit the whole row when only a few plans did something', async () => {
  const wide = () => [...document.querySelectorAll('.cb-tile')].map(tile => tile.classList.contains('three'))
  const view = await show()
  expect(wide()).toEqual([false, false, true, true, false])
  view.unmount()
  clearPolledMemo()
  bridge.getQuota!.mockResolvedValue([claude, codex, plan('gemini', 'Google AI Pro', [])])
  bridge.getPlans!.mockResolvedValue(status({}, { claude: { cost: 1, calls: 1 }, codex: { cost: 1, calls: 1 }, gemini: { cost: 1, calls: 1 } }))
  await show()
  expect(wide()).toEqual([false, true, true, false, false])
})

it('speaks six languages, and shows no name of a text and no dash', async () => {
  bridge.getQuota!.mockResolvedValue([claude, plan('codex', 'Plus', [codexWeek], { readAt: NOW - 5 * HOUR }), none('gemini', 'accessDenied'), none('kimi', 'transientFailure'), plan('zcode', null, []), none('copilot')])
  bridge.getPlans!.mockResolvedValue(status({ plans: { codex: summary('custom', 'codex', 160, 124.69, { projectedMonthEnd: 176 }), cursor: summary('cursor-pro', 'cursor', 20, 14.58) } }))
  const seen = new Set<string>()
  for (const locale of LOCALES) {
    setCurrentLocale(locale)
    clearPolledMemo()
    const view = await show()
    const text = document.querySelector('.cb-content')!.textContent! + [...document.querySelectorAll('.cb-content [aria-label]')].map(part => part.getAttribute('aria-label')).join()
    expect(text).not.toMatch(/next\.\w|plans\.\w|[\u2013\u2014]|\{\w+\}/)
    seen.add(titles().join())
    view.unmount()
  }
  expect(seen.size).toBe(LOCALES.length)
})
