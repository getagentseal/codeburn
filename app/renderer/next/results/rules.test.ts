// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import { setActiveCurrency } from '../../lib/format'
import type { Worth } from '../plans/rules'
import { apart, didOf, leftOutOf, mergedOf, mostChanged, strataOf, surenessOf, toolsOf, workOf } from './rules'
import { evidenceOf, mergedOn, reportOf, sampleReport } from './sample'

const NOW = new Date(2026, 11, 22, 12).getTime()
afterEach(() => setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }))

describe('the layers', () => {
  it('stand on each other, from the first month with lines, at the days that were counted', () => {
    const strata = strataOf(sampleReport())!
    expect(strata.from).toBe('2026-10-01')
    expect(strata.days).toBe(83)
    expect(strata.at).toEqual([0, 31 / 83, 61 / 83, 1])
    expect(strata.layers).toEqual([
      { month: '2026-10', commits: 2, added: 100, left: 60, from: 0, low: [0, 0, 0, 0], high: [0, 90, 70, 60] },
      { month: '2026-12', commits: 1, added: 300, left: 270, from: 2, low: [70, 60], high: [70, 330] },
    ])
    expect(strata.top).toBe(330)
  })

  it('are as high as the highest day, which need not be today', () => {
    expect(strataOf(reportOf({ '2026-10': { added: 100, left: [100, 20, 10] } }))!.top).toBe(100)
  })

  it('are none without a line', () => {
    expect(strataOf(reportOf({}))).toBeNull()
  })

  const changed = (written: Parameters<typeof reportOf>[0]) => mostChanged(strataOf(reportOf(written))!, NOW)?.month
  it('name the month that lost the most, but none of a few lines, and none where it is the current one', () => {
    expect(changed({ '2026-09': { added: 400, left: [400, 400, 400, 320] }, '2026-10': { added: 400, left: [400, 300, 240] }, '2026-12': { added: 400, left: [380] } })).toBe('2026-10')
    expect(changed({ '2026-09': { added: 400, left: [400, 400, 400, 400] }, '2026-10': { added: 400, left: [400, 300, 280] }, '2026-12': { added: 100, left: [60] } })).toBeUndefined()
    expect(changed({ '2026-09': { added: 40, left: [40, 40, 40, 0] }, '2026-10': { added: 400, left: [400, 300, 240] }, '2026-12': { added: 500, left: [500] } })).toBe('2026-10')
  })

  it('name none that is close to all of them', () => {
    expect(changed({ '2026-10': { added: 100, left: [90, 89, 88] }, '2026-12': { added: 300, left: [270] } })).toBeUndefined()
    expect(changed({ '2026-10': { added: 100, left: [100, 100, 100] }, '2026-11': { added: 100, left: [94, 94] } })).toBe('2026-11')
    expect(changed({ '2026-10': { added: 100, left: [100, 100, 100] }, '2026-11': { added: 100, left: [95, 95] } })).toBeUndefined()
    expect(changed({ '2026-12': { added: 100, left: [1] } })).toBeUndefined()
  })

  it('keep their names apart, inside of the chart', () => {
    expect(apart([50, 100], 19, 260)).toEqual([50, 100])
    expect(apart([50, 52, 53], 19, 260)).toEqual([50, 69, 88])
    expect(apart([1, 2], 20, 260)).toEqual([10, 30])
    expect(apart([200, 255, 258], 20, 260)).toEqual([200, 230, 250])
    const many = apart(Array(12).fill(259), 19, 260)
    expect(many.every((at, i) => at >= 9.5 && (!i || at - many[i - 1]! >= 19))).toBe(true)
  })
})

describe('how sure the match is', () => {
  it('is told by lines, not by commits', () => {
    const report = sampleReport({ byEvidence: evidenceOf({ recorded: { commits: 1, added: 100 }, 'edited-files': { commits: 9, added: 60 }, 'commit-call': { commits: 1, added: 40 }, 'time-window': { commits: 50, added: 150 }, family: { commits: 1, added: 50 } }) })
    expect(surenessOf(report)).toEqual([{ id: 'proven', share: 0.25 }, { id: 'matched', share: 0.25 }, { id: 'inferred', share: 0.5 }])
  })

  it('names no way that found nothing', () => {
    expect(surenessOf(sampleReport()).map(({ id }) => id)).toEqual(['matched'])
  })
})

it('lists what is left out, and only that', () => {
  const report = sampleReport()
  expect(leftOutOf(report)).toEqual([])
  report.leftOut = { lines: 7, sessions: 3, commits: { ...report.leftOut.commits, time: 2, gone: 1 } }
  expect(leftOutOf(report)).toEqual([{ id: 'lines', count: 7 }, { id: 'gone', count: 1 }, { id: 'time', count: 2 }, { id: 'sessions', count: 3 }])
})

describe('the merged pull requests', () => {
  it('count in the month of their last merge, with an empty month between', () => {
    const { months, undated } = mergedOf([mergedOn(12, 2, 4, 1), mergedOn(12, 3, 8, 2), mergedOn(10, 31, 5, 3), mergedOn(10, 1, 3, 4, { lastMergeAt: new Date(2026, 11, 1, 9).toISOString() })], NOW)
    expect(undated).toBe(0)
    expect(months).toEqual([
      { month: '2026-10', count: 1, cost: 5, guess: false, priceless: 0 },
      { month: '2026-11', count: 0, cost: null, guess: false, priceless: 0 },
      { month: '2026-12', count: 3, cost: 5, guess: false, priceless: 0 },
    ])
  })

  it('belong to the month of the clock on the wall', () => {
    expect(mergedOf([mergedOn(12, 1, 4, 1, { mergedAt: new Date(2026, 11, 1, 0, 5).toISOString() }), mergedOn(11, 1, 4, 2, { mergedAt: new Date(2026, 10, 30, 23, 55).toISOString() })], NOW).months.map(({ month, count }) => [month, count])).toEqual([['2026-11', 1], ['2026-12', 1]])
  })

  it('leave those without a price out of the average, and count them', () => {
    const [month] = mergedOf([mergedOn(12, 2, 6, 1), mergedOn(12, 3, 0, 2)], NOW).months
    expect(month).toMatchObject({ count: 2, cost: 6, priceless: 1 })
    expect(mergedOf([mergedOn(12, 3, 0, 2)], NOW).months).toEqual([{ month: '2026-12', count: 1, cost: null, guess: false, priceless: 1 }])
  })

  it('say when the average holds an estimate', () => {
    expect(mergedOf([mergedOn(12, 2, 6, 1), mergedOn(12, 3, 3, 2, { approx: true })], NOW).months[0]!.guess).toBe(true)
    expect(mergedOf([mergedOn(12, 2, 600, 1), mergedOn(12, 3, 3, 2, { approx: true })], NOW).months[0]!.guess).toBe(false)
  })

  it('take only the merged ones, of the last twelve months, and count those without a day', () => {
    const rows = [mergedOn(12, 2, 6, 1, { state: 'closed' }), mergedOn(12, 2, 6, 2, { state: 'open' }), mergedOn(12, 2, 6, 3, { mergedAt: new Date(2025, 11, 31, 12).toISOString() }), mergedOn(12, 2, 6, 4, { mergedAt: null })]
    expect(mergedOf(rows, NOW)).toEqual({ months: [], undated: 1 })
    expect(mergedOf([mergedOn(1, 2, 6, 1)], NOW).months).toHaveLength(12)
  })
})

const worth = (id: string, cost: number, amount: number, over: Partial<Worth> = {}): Worth => ({ key: id, id, name: id, label: null, price: { amount }, work: { cost, estimated: false, since: '2026-12-01' }, ...over })

describe('what the plans did', () => {
  it('compares those with a price and work, and counts the rest', () => {
    const rows = [worth('claude', 300, 100), worth('codex', 10, 20), worth('kimi', 5, 0, { price: null, missing: 'price' }), worth('gemini', 0, 20, { work: null, missing: 'work' }), worth('zcode', 9, 0, { price: { amount: 0, free: true } }), worth('antigravity', 1, 20, { missing: 'joined' })]
    expect(didOf(rows, NOW)).toMatchObject({ work: 310, price: 120, of: 4, says: 'more', guess: false, renewed: false })
    expect(didOf(rows, NOW)!.rows.map(row => row.id)).toEqual(['claude', 'codex'])
    expect(didOf(rows.slice(2), NOW)).toBeNull()
  })

  it('calls less than a hundredth the same', () => {
    expect([99, 99.1, 100.9, 101, 101.1].map(cost => didOf([worth('claude', cost, 100)], NOW)!.says)).toEqual(['less', 'same', 'same', 'more', 'more'])
  })

  it('knows an estimate, and a plan that did not start on the 1st', () => {
    const did = didOf([worth('claude', 300, 100), worth('cursor', 10, 20, { work: { cost: 10, estimated: true, since: '2026-12-09' } })], NOW)
    expect(did).toMatchObject({ guess: true, renewed: true })
  })

  it('counts the tools of the same subscription, and those recorded under another name', () => {
    const rows = [worth('gemini', 300, 20, { price: { amount: 20, plan: 'google-ai-pro' } }), worth('antigravity', 0, 20, { price: { amount: 20, plan: 'google-ai-pro' }, missing: 'joined' }), worth('kimi', 5, 19), worth('codex', 5, 0, { price: null, missing: 'price' })]
    expect([...toolsOf(didOf(rows, NOW)!, rows)]).toEqual(['gemini', 'kimi', 'kimicode', 'antigravity'])
  })
})

describe('the work by month', () => {
  const months: Array<[string, string, number, number]> = [['2025-12', 'claude', 9, 0], ['2026-10', 'claude', 30, 0], ['2026-10', 'codex', 5, 5], ['2026-12', 'claude', 40, 0]]

  it('is that of the tools that are compared, or of all', () => {
    expect(workOf(months, new Set(['claude']), NOW)).toEqual([{ month: '2026-10', cost: 30, estimated: 0 }, { month: '2026-11', cost: 0, estimated: 0 }, { month: '2026-12', cost: 40, estimated: 0 }])
    expect(workOf(months, null, NOW)[0]).toEqual({ month: '2026-10', cost: 35, estimated: 5 })
    expect(workOf(months, new Set(['cursor']), NOW)).toEqual([])
  })

  it('has this month from the Plans page, so that no two numbers differ', () => {
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    const did = didOf([worth('claude', 21, 10)], NOW)!
    expect(workOf(months, new Set(['claude']), NOW, did).at(-1)).toEqual({ month: '2026-12', cost: 42, estimated: 0 })
    expect(workOf(months, new Set(['claude']), NOW, { ...did, renewed: true }).at(-1)!.cost).toBe(40)
  })
})
