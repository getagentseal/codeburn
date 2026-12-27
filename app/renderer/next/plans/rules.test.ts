// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import { setActiveCurrency } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import type { JsonPlanSummary, LimitCourse, LimitReading, QuotaProvider, QuotaWindow, StatusJson } from '../../lib/types'
import { planLooks } from '../overview/plans'
import { budgetsOf, currentCourse, drawnOf, earlierOf, freeTools, keyed, laneOf, limitsOf, marksOf, restOf, shortOf, timesOf, usedUpBefore, wonOf, worthOf, type Limit } from './rules'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY
const NOW = new Date(2026, 11, 22, 12).getTime()

const limit = (label: string, percent: number, left: number | null, length?: number): QuotaWindow => ({ label, percent, resetsAt: left === null ? null : new Date(NOW + left).toISOString(), ...(length ? { windowSeconds: length / 1000 } : {}) })
const plan = (provider: QuotaProvider['provider'], details: QuotaWindow[], over: Partial<QuotaProvider> = {}): QuotaProvider => ({ provider, connection: 'connected', primary: details[0] ?? null, details, planLabel: null, footerLines: [], readAt: NOW, ...over })
const reading = (at: number, usedFraction: number, resetsAt: number | null, until = at, plan?: string): LimitReading => ({ at, until, usedFraction, resetsAt, ...(plan ? { plan } : {}) })
const course = (window: string, readings: LimitReading[], provider: LimitCourse['provider'] = 'claude', account = 0): LimitCourse => ({ provider, account, window, readings })
const read = (rows: QuotaProvider[], history: LimitCourse[] | null = null, now = NOW) => { const plans = planLooks(rows, new Set(), now, history); return { plans, limits: limitsOf(plans, history) } }
const one = (window: QuotaWindow, readings: LimitReading[], over: Partial<QuotaProvider> = {}): Limit => read([plan('claude', [window], over)], [course(window.label, readings)]).limits[0]
const rounded = (value: unknown) => JSON.parse(JSON.stringify(value, (_, part) => typeof part === 'number' ? Math.round(part * 1000) / 1000 : part))

beforeEach(() => setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }))

describe('the list of limits', () => {
  it('keeps the order of the plans and tells apart what has the same name', () => {
    const { plans, limits } = read([plan('claude', [limit('Weekly', 0.2, 2 * DAY, WEEK)]), plan('claude', [limit('Weekly', 1, DAY, WEEK), limit('Weekly', 0.1, DAY, WEEK)])])
    expect(keyed(plans).map(({ key }) => key)).toEqual(['claude', 'claude#2'])
    expect(limits.map(({ key, first, look }) => [key, first, look.used])).toEqual([['claude|Weekly', true, 1], ['claude|Weekly#2', false, 0.1], ['claude#2|Weekly', true, 0.2]])
  })

  it('names the worst limit only when something runs short, and the next reset among those in use', () => {
    const calm = read([plan('claude', [limit('Weekly', 0.2, 2 * DAY, WEEK), limit('5-hour', 0, HOUR, 5 * HOUR)]), plan('codex', [limit('Weekly', 0.1, -HOUR, WEEK)])])
    const good = shortOf(calm.plans, calm.limits)
    expect([good.first, good.short, good.next?.look.name]).toEqual([undefined, [], 'Weekly'])
    const tight = read([plan('claude', [limit('Weekly', 0.9, 4 * DAY, WEEK), limit('5-hour', 0.1, HOUR, 5 * HOUR)])])
    const bad = shortOf(tight.plans, tight.limits)
    expect([bad.first?.look.name, bad.short.length, bad.next?.look.name]).toEqual(['Weekly', 1, '5-hour'])
  })

  it('offers the tools that report nothing yet', () => {
    const rest = restOf(read([plan('claude', [])]).plans)
    expect(rest).not.toContain('claude')
    expect(rest).toContain('codex')
  })
})

describe('the time ahead', () => {
  const lane = (window: QuotaWindow, over: Partial<QuotaProvider> = {}) => rounded(laneOf(read([plan('claude', [window], over)]).limits[0].look, NOW, WEEK))

  it('is usable until the limit runs out, then gone until it resets', () => {
    expect(lane(limit('Weekly', 0.5, 0.75 * WEEK, WEEK))).toEqual({ good: 0.25, out: 0.25, gone: [0.25, 0.75], reset: 0.75 })
    expect(lane(limit('Weekly', 0.2, 0.5 * WEEK, WEEK))).toEqual({ good: 0.5, reset: 0.5 })
    expect(lane(limit('Weekly', 1, 0.5 * WEEK, WEEK))).toEqual({ gone: [0, 0.5], reset: 0.5 })
  })

  it('makes no promise where the pace is not known', () => {
    expect(lane(limit('Weekly', 0.4, 0.5 * WEEK))).toEqual({ rest: 0.5, reset: 0.5 })
    expect(lane(limit('Weekly', 0.4, null))).toEqual({ rest: 1, open: true })
    expect(lane(limit('Weekly', 0.4, 0.5 * WEEK, WEEK), { connection: 'transientFailure' })).toEqual({ rest: 0.5, reset: 0.5 })
    expect(lane(limit('Weekly', 0.4, -HOUR, WEEK))).toEqual({})
  })

  it('shows a reset only when it is in sight', () => {
    expect(lane(limit('Monthly', 0.1, 2 * WEEK, 4 * WEEK))).toEqual({ good: 1 })
    expect(lane(limit('Monthly', 0.8, 2 * WEEK, 4 * WEEK))).toEqual({ good: 0.5, out: 0.5, gone: [0.5, 1] })
    expect(lane(limit('Monthly', 0.6, 2 * WEEK, 4 * WEEK))).toEqual({ good: 1 })
  })

  it('is marked at midnight for a week and every four hours for a day', () => {
    const at = (span: number) => marksOf(NOW + 10 * MINUTE, span).map(({ time }) => new Date(time).toLocaleString('sv').slice(5, 16))
    expect(at(WEEK)).toEqual(['12-23 00:00', '12-24 00:00', '12-25 00:00', '12-26 00:00', '12-27 00:00', '12-28 00:00', '12-29 00:00'])
    expect(at(DAY)).toEqual(['12-22 16:00', '12-22 20:00', '12-23 00:00', '12-23 04:00', '12-23 08:00', '12-23 12:00'])
  })
})

describe('how a limit filled up', () => {
  const start = NOW - 3.5 * DAY, reset = NOW + 3.5 * DAY
  const weekly = (percent: number) => limit('Weekly', percent, 3.5 * DAY, WEEK)

  it('is drawn from the readings since it started, faint where nothing was read', () => {
    const got = currentCourse(one(weekly(0.4), [reading(start - DAY, 0.9, start), reading(start + 30 * MINUTE, 0.1, reset), reading(start + HOUR, 0.2, reset, start + 2 * HOUR), reading(NOW - HOUR, 0.3, reset, NOW)]), NOW)!
    expect([got.from, got.to]).toEqual([start, reset])
    expect(rounded(got.lines)).toEqual([
      { points: [[0, 0], [0.003, 0.1], [0.003, 0.1], [0.006, 0.2], [0.012, 0.2]] },
      { points: [[0.012, 0.2], [0.494, 0.3]], faint: true },
      { points: [[0.494, 0.3], [0.5, 0.3]] },
    ])
  })

  it('ends in the last answer, also when that one is not in the record yet', () => {
    const got = currentCourse(one(weekly(0.4), [reading(NOW - 2 * HOUR, 0.3, reset, NOW - HOUR)]), NOW)!
    expect(rounded(got.now)).toEqual([0.5, 0.4])
    expect(rounded(got.lines.at(-1)!.points.at(-1))).toEqual([0.5, 0.4])
  })

  it('goes on at this pace only when there is one', () => {
    expect(rounded(currentCourse(one(weekly(0.4), [reading(start, 0, reset, NOW)]), NOW)!.ahead)).toEqual([[0.5, 0.4], [1, 0.8]])
    expect(rounded(currentCourse(one(weekly(0.8), [reading(start, 0, reset, NOW)]), NOW)!.ahead)).toEqual([[0.5, 0.8], [0.625, 1], [1, 1]])
    expect(currentCourse(one(weekly(0.8), [], { connection: 'transientFailure' }), NOW)!.ahead).toBeUndefined()
    expect(currentCourse(one(weekly(1), []), NOW)!.ahead).toBeUndefined()
  })

  it('counts a day by its last reading, and does not know a day nobody read', () => {
    const { slots } = currentCourse(one(weekly(0.6), [reading(start + HOUR, 0.1, reset), reading(NOW - 2 * DAY, 0.3, reset), reading(NOW, 0.6, reset)]), NOW)!
    expect(slots.map(({ when, used, rise }) => [when, used, rise === null ? null : Math.round(rise * 100)])).toEqual([
      ['past', 0.1, 10], ['past', 0.3, 20], ['past', null, null], ['now', 0.6, null], ['later', null, null], ['later', null, null], ['later', null, null],
    ])
    expect(slots.map(slot => slot.ahead !== undefined)).toEqual([false, false, false, true, true, true, true])
  })

  it('has no picture after the reset, and only the readings without one', () => {
    expect(currentCourse(one(limit('Weekly', 0.5, -HOUR, WEEK), [reading(NOW - DAY, 0.5, NOW - HOUR)]), NOW)).toBeNull()
    expect(currentCourse(one(limit('Weekly', 0.5, null), []), NOW)).toBeNull()
    const open = currentCourse(one(limit('Weekly', 0.5, null), [reading(NOW - 40 * DAY, 0.1, null), reading(NOW - 5 * DAY, 0.2, null), reading(NOW, 0.5, null)]), NOW)!
    expect([open.from, open.to, open.even, open.ahead]).toEqual([NOW - 5 * DAY, NOW, false, undefined])
  })
})

describe('where a limit stood before', () => {
  const weekly = limit('Weekly', 0.4, 3.5 * DAY, WEEK), reset = NOW + 3.5 * DAY
  const ends = (n: number) => reset - n * WEEK

  it('is its highest reading before each reset, and unknown for a reset nobody read before', () => {
    const got = earlierOf(one(weekly, [
      reading(ends(4) - DAY, 0.7, ends(4)), reading(ends(4) - HOUR, 1, ends(4)),
      reading(ends(2) - 2 * DAY, 0.4, ends(2)), reading(ends(1) - DAY, 0.5, ends(1), ends(1) - 5 * HOUR, 'Pro'), reading(ends(1) - HOUR / 2, 0.6, ends(1) + MINUTE, ends(1) - HOUR / 2, 'Max'), reading(NOW, 0.4, reset),
    ]), NOW)!
    expect(got.by).toBe('reset')
    expect(got.list.map(({ used, least, plan }) => [used, least, plan])).toEqual([[1, undefined, undefined], [null, undefined, undefined], [0.4, true, undefined], [0.6, undefined, 'Max']])
    expect(usedUpBefore(got.list)).toEqual({ gone: 1, all: 2 })
  })

  it('stands for the last twelve', () => {
    const got = earlierOf(one(weekly, Array.from({ length: 13 }, (_, i) => reading(ends(13 - i) - HOUR, (i + 1) / 20, ends(13 - i)))), NOW)!
    expect(got.list).toHaveLength(12)
    expect(got.list[0].used).toBe(0.1)
  })

  it('is the highest reading of each day for a limit of hours', () => {
    const at = (days: number, hour: number) => new Date(2026, 11, 22 - days, hour).getTime()
    const got = earlierOf(one(limit('5-hour', 0.1, 2 * HOUR, 5 * HOUR), [reading(at(20, 9), 1, at(20, 12)), reading(at(3, 9), 0.3, at(3, 12)), reading(at(3, 15), 0.8, at(3, 18)), reading(at(1, 9), 0.2, at(1, 12)), reading(NOW, 0.1, NOW + 2 * HOUR)]), NOW)!
    expect([got.by, got.list.map(({ from, used }) => [localDateKey(new Date(from)), used])]).toEqual(['day', [['2026-12-19', 0.8], ['2026-12-20', null], ['2026-12-21', 0.2], ['2026-12-22', 0.1]]])
  })

  it('is not told from nothing', () => {
    expect(earlierOf(one(weekly, []), NOW)).toBeNull()
    expect(earlierOf(one(weekly, [reading(NOW, 0.4, reset)]), NOW)).toBeNull()
    expect(earlierOf(one(limit('Weekly', 0.4, null), [reading(NOW - WEEK, 0.4, null)]), NOW)).toBeNull()
  })
})

const START = new Date(2026, 11, 1).toISOString(), END = new Date(2027, 0, 1).toISOString()
const summary = (id: JsonPlanSummary['id'], provider: string, budget: number, spent: number, over: Partial<JsonPlanSummary> = {}) => ({ id, provider, budget, spent, percentUsed: 0, status: 'under', projectedMonthEnd: spent, daysUntilReset: 10, periodStart: START, periodEnd: END, ...over }) as JsonPlanSummary
const status = (tools: NonNullable<StatusJson['month']['tools']> | undefined, plans: JsonPlanSummary[] = []): StatusJson => ({ currency: 'USD', today: { cost: 0, savings: 0, calls: 0 }, month: { cost: 0, savings: 0, calls: 0, tools }, plans: Object.fromEntries(plans.map(entry => [entry.provider, entry])) }) as StatusJson

describe('what the plans did for their price', () => {
  const rows = (quota: QuotaProvider[], from: StatusJson | null) => worthOf(read(quota).plans, from, {}, NOW)

  it('compares the work of this month with the price of one', () => {
    const [row] = rows([plan('claude', [], { planLabel: 'Max 5x' })], status({ claude: { cost: 364.7, calls: 9 } }))
    expect(row).toMatchObject({ name: 'Claude Max 5x', price: { amount: 100 }, work: { cost: 364.7, estimated: false, since: '2026-12-01' } })
    expect(row.missing).toBeUndefined()
  })

  it('counts a plan from Settings by its own days', () => {
    const [row] = rows([plan('claude', [], { planLabel: 'Max' })], status({ claude: { cost: 300, calls: 9 } }, [summary('claude-max', 'claude', 200, 80, { periodStart: new Date(2026, 11, 15).toISOString() })]))
    expect(row).toMatchObject({ price: { amount: 200 }, work: { cost: 80, since: '2026-12-15' } })
  })

  it('knows which part is missing', () => {
    const got = rows([plan('codex', [], { planLabel: 'Plus' }), plan('gemini', [], { planLabel: 'Google AI Pro' }), plan('kimi', [])], status({ codex: { cost: 5, calls: 1 }, gemini: { cost: 0, calls: 0 }, kimi: { cost: 1, calls: 1 }, kimicode: { cost: 2, calls: 1, estimated: 2 } }))
    expect(got.map(({ id, missing }) => [id, missing])).toEqual([['codex', 'price'], ['gemini', 'work'], ['kimi', 'price']])
    expect(got[2].work).toMatchObject({ cost: 3, estimated: true })
  })

  it('does not split the work of a tool with two plans', () => {
    const got = rows([plan('claude', [], { planLabel: 'Pro' }), plan('claude', [], { planLabel: 'Max 5x' })], status({ claude: { cost: 5, calls: 1 } }))
    expect(got.map(({ key, missing }) => [key, missing])).toEqual([['claude', 'shared'], ['claude#2', 'shared']])
    expect([drawnOf(got), wonOf(got)]).toEqual([[], { all: [], won: 0 }])
  })

  it('adds the plans that report no limits, but no caps, no credits and no empty ones', () => {
    const got = rows([], status({}, [summary('cursor-pro', 'cursor', 20, 14), summary('custom', 'codex', 50, 1), summary('copilot-pro' as JsonPlanSummary['id'], 'copilot', 15, 1), summary('none', 'claude', 0, 1)]))
    const single = { ...status({}), plans: undefined, plan: summary('copilot-pro' as JsonPlanSummary['id'], 'copilot', 15, 1) }
    expect(rows([], single)).toEqual([])
    expect(budgetsOf({ ...single, plan: { ...single.plan, id: 'custom' } })).toEqual([])
    expect(got.map(({ key, name, price }) => [key, name, price])).toEqual([['added|cursor', 'Cursor Pro', { amount: 20, from: '2026-04', plan: 'cursor-pro' }]])
  })

  it('joins the tools of one subscription, which is paid once', () => {
    const google = [plan('gemini', [], { planLabel: 'Google AI Pro' }), plan('antigravity', [], { planLabel: 'Google AI Pro' })]
    const tools = { gemini: { cost: 12, calls: 1 }, antigravity: { cost: 9, calls: 1, estimated: 9 } }
    const got = rows(google, status(tools))
    expect(got.map(({ name, also, missing, work }) => [name, also, missing, work?.cost])).toEqual([['Gemini Google AI Pro', ['Antigravity Google AI Pro'], undefined, 21], ['Antigravity Google AI Pro', undefined, 'joined', 9]])
    expect(got[0].work!.estimated).toBe(true)
    expect([drawnOf(got).length, wonOf(got).won, wonOf(got).all.length]).toEqual([1, 1, 1])
    expect(rows(google, status({ antigravity: tools.antigravity }))[0]).toMatchObject({ also: ['Antigravity Google AI Pro'], work: { cost: 9 } })
    expect(rows(google, status({ antigravity: tools.antigravity }))[0].missing).toBeUndefined()
    expect(rows(google, status({}))[0].missing).toBe('work')
  })

  it('does not join two accounts of one tool, plans with typed prices, or work of different days', () => {
    const two = [plan('claude', [], { planLabel: 'Pro' }), plan('claude', [], { planLabel: 'Pro' })]
    expect(rows(two, status({})).map(row => row.missing)).toEqual(['shared', 'shared'])
    const typed = Object.fromEntries(['gemini', 'antigravity'].map(tool => [`${tool}|google ai pro`, { amount: 5, currency: 'USD' }]))
    const google = [plan('gemini', [], { planLabel: 'Google AI Pro' }), plan('antigravity', [], { planLabel: 'Google AI Pro' })]
    expect(worthOf(read(google).plans, status({ gemini: { cost: 1, calls: 1 }, antigravity: { cost: 1, calls: 1 } }), typed, NOW).map(row => row.missing)).toEqual([undefined, undefined])
    expect(rows([google[0], google[0], google[1]], status({ gemini: { cost: 1, calls: 1 }, antigravity: { cost: 1, calls: 1 } })).map(row => row.missing)).toEqual(['shared', 'shared', undefined])
    const later = summary('google-ai-pro', 'antigravity', 19.99, 4, { periodStart: new Date(2026, 11, 15).toISOString() })
    expect(rows(google, status({ gemini: { cost: 1, calls: 1 } }, [later])).map(row => row.missing)).toEqual([undefined, undefined])
  })

  it('knows no work from an older command line tool', () => {
    expect(rows([plan('claude', [])], status(undefined))[0]).toMatchObject({ work: null, missing: 'work' })
    expect(rows([plan('claude', [])], null)[0]).toMatchObject({ work: null, price: null })
  })

  it('counts a plan as worth its price from the price on, and leaves free ones out', () => {
    const got = rows([plan('claude', [], { planLabel: 'Pro' }), plan('codex', [], { planLabel: 'Free' }), plan('gemini', [], { planLabel: 'Google AI Pro' })], status({ claude: { cost: 20, calls: 1 }, codex: { cost: 5, calls: 1 }, gemini: { cost: 19.98, calls: 1 } }))
    expect([wonOf(got).won, wonOf(got).all.map(row => row.id)]).toEqual([1, ['claude', 'gemini']])
  })

  it('never says one times the price for less than that', () => {
    expect([timesOf(19.98, 20), timesOf(20, 20), timesOf(364.7, 100), timesOf(14, 20)]).toEqual([0.9, 1, 3.6, 0.7])
  })
})

describe('the budgets', () => {
  it('go over, will go over, come near or hold', () => {
    const got = budgetsOf(status({}, [summary('custom', 'codex', 100, 120, { projectedMonthEnd: 200 }), summary('custom', 'claude', 100, 80, { projectedMonthEnd: 130 }), summary('custom', 'grok', 100, 85, { projectedMonthEnd: 95, status: 'near' }), summary('custom', 'antigravity', 100, 5), summary('claude-pro', 'cursor', 20, 90), summary('custom', 'copilot', 20, 90)]))
    expect(Object.fromEntries(got.map(({ plan: entry, state }) => [entry.provider, state]))).toEqual({ codex: 'over', claude: 'early', grok: 'near', antigravity: 'fine' })
    expect(got[0].last).toBe('2026-12-31')
  })

  it('can be set where the command line tool would not drop another plan or budget for it', () => {
    expect(freeTools(status({}))).toEqual(['all', 'claude', 'codex', 'grok', 'antigravity'])
    expect(freeTools(status({}, [summary('custom', 'codex', 1, 0), summary('cursor-pro', 'cursor', 20, 0)]))).toEqual(['claude', 'antigravity'])
    expect(freeTools(status({}, [summary('custom', 'all', 1, 0)]))).toEqual([])
  })
})
