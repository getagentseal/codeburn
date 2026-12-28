import { describe, expect, it } from 'vitest'

import type { OverviewBlock } from '../../src/overview-block.js'
import type { DeviceUsage } from '../../src/sharing/host.js'
import { daysOf, jointChart } from '../../src/sharing/joint.js'

type Block = Pick<OverviewBlock, 'bucket' | 'buckets' | 'firstDay' | 'unplaced' | 'estimated'> & { from: string; to: string; cells: OverviewBlock['splits']['model']['cells'] }
const blockOf = ({ from, to, cells, ...rest }: Block) => ({ ...rest, total: { from, to }, splits: { model: { rows: [], cells } } }) as unknown as OverviewBlock

const day = (date: string, cost: number, calls = 1, inputTokens = 100) => ({ date, cost, calls, inputTokens, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1 })
const here = (cost: number, daily: ReturnType<typeof day>[] = []): DeviceUsage => ({ id: 'local', name: 'Studio', local: true, payload: { current: { cost }, history: { daily } } })
const other = (cost: number, daily: ReturnType<typeof day>[], over: object = {}): DeviceUsage => ({ id: 'fp', name: 'MacBook', local: false, payload: { current: { cost }, history: { daily } }, ...over })
const hours = Array.from({ length: 24 }, (_, i) => i)
/// What each column holds, by computer.
const drawn = (chart: ReturnType<typeof jointChart>) => Object.fromEntries(chart.split.cells.map(([at, row, cost, tokens]) => [`${chart.buckets[at]} ${chart.split.rows[row]!.name}`, [cost, tokens]]))

const week = (cells: Block['cells']) => blockOf({ bucket: 'day', buckets: ['2026-12-19', '2026-12-20', '2026-12-21'], firstDay: '2026-12-20', from: '2026-12-19', to: '2026-12-21', cells })

describe('the chart of all computers', () => {
  it('has the days only another computer worked on, and counts a shared day of each', () => {
    const chart = jointChart([here(5, [day('2026-12-20', 5, 2)]), other(7, [day('2026-04-02', 9), day('2026-12-19', 3), day('2026-12-20', 4, 3)])], week([[1, 0, 2, 20], [1, 1, 3, 30]]))
    expect(drawn(chart)).toEqual({ '2026-12-20 Studio': [5, 50], '2026-12-19 MacBook': [3, 116], '2026-12-20 MacBook': [4, 116] })
    expect(chart.split.rows).toEqual([{ name: 'Studio', key: 'local', cost: 5, tokens: 50 }, { name: 'MacBook', key: 'fp', cost: 7, tokens: 232 }])
    expect(chart.total).toEqual({ cost: 12, tokens: 282 })
    expect(chart.unplaced).toBeUndefined()
    // The strip shows every day there is, not only those of the period.
    expect(chart.daily).toEqual([{ date: '2026-04-02', cost: 9, calls: 1 }, { date: '2026-12-19', cost: 3, calls: 1 }, { date: '2026-12-20', cost: 9, calls: 5 }])
    expect(chart.firstDay).toBe('2026-04-02')
  })

  it('starts a long period with the first day of any computer', () => {
    // A new computer with two days of its own in the last six months.
    const block = blockOf({ bucket: 'day', buckets: ['2026-12-20', '2026-12-21'], firstDay: '2026-12-20', from: '2026-06-01', to: '2026-12-21', cells: [[0, 0, 5, 50]] })
    const chart = jointChart([here(5), other(9, [day('2026-05-30', 100), day('2026-07-01', 9)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.at(-1)]).toEqual(['week', '2026-06-29', '2026-12-21'])
    expect(drawn(chart)).toEqual({ '2026-12-14 Studio': [5, 50], '2026-06-29 MacBook': [9, 116] })
  })

  it('draws a long period by the week when this computer was first used today', () => {
    // Alone it has one day, so its own chart has hours.
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-06-01', to: '2026-12-21', unplaced: { cost: 2, tokens: 5 }, estimated: [[9, 1], [10, 1]], cells: [[9, 0, 4, 40], [10, 0, 1, 10]] })
    const chart = jointChart([here(7), other(12, [day('2026-07-06', 9), day('2026-10-05', 3)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.at(-1)]).toEqual(['week', '2026-07-06', '2026-12-21'])
    expect(drawn(chart)).toEqual({ '2026-12-21 Studio': [7, 55], '2026-07-06 MacBook': [9, 116], '2026-10-05 MacBook': [3, 116] })
    expect(chart.unplaced).toBeUndefined()
    expect(chart.estimated).toEqual([[chart.buckets.indexOf('2026-12-21'), 2]])
  })

  it('keeps the columns of this computer when no other one is older', () => {
    const block = blockOf({ bucket: 'week', buckets: ['2026-06-01', '2026-06-08'], firstDay: '2026-06-03', from: '2025-06-01', to: '2026-08-12', cells: [[0, 0, 5, 50], [1, 0, 1, 10]] })
    const chart = jointChart([here(6), other(1, [day('2026-06-09', 1)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.length]).toEqual(['week', '2026-06-01', 11])
    expect(drawn(chart)).toEqual({ '2026-06-01 Studio': [5, 50], '2026-06-08 Studio': [1, 10], '2026-06-08 MacBook': [1, 116] })
  })

  it('draws a single day by the hour, and says what has no hour', () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 21, hour, minute).toISOString()
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-20', from: '2026-12-21', to: '2026-12-21', unplaced: { cost: 1, tokens: 5 }, cells: [[9, 0, 4, 40]] })
    const peer = other(10, [day('2026-12-21', 10)])
    peer.payload!.history!.timeline = { points: [{ timestamp: at(9, 0), cost: 2 }, { timestamp: at(9, 45), cost: 3 }, { timestamp: at(14, 15), cost: 1 }] }
    const chart = jointChart([here(5), peer], block)
    expect(drawn(chart)).toEqual({ '9 Studio': [4, 40], '9 MacBook': [5, 0], '14 MacBook': [1, 0] })
    expect(chart.unplaced).toEqual({ cost: 5, tokens: 0 })
    // Nobody knows the tokens of an hour elsewhere, so no row claims to.
    expect(chart.split.rows.every(row => row.tokens === undefined)).toBe(true)
  })

  it('draws no hour of another day, and no more than the total beside it', () => {
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-12-21', to: '2026-12-21', cells: [] })
    const peer = (cost: number) => other(cost, [], { payload: { current: { cost }, history: { timeline: { points: [[20, 23, 3], [21, 1, 6], [21, 2, 2]].map(([date, hour, cost]) => ({ timestamp: new Date(2026, 11, date!, hour!).toISOString(), cost: cost! })) } } } })
    expect(drawn(jointChart([here(0), peer(4)], block))).toEqual({ '1 MacBook': [3, 0], '2 MacBook': [1, 0] })
    // Where it is another day already, the rest of its day is not in this one.
    expect(jointChart([here(0), peer(11)], block)).toMatchObject({ unplaced: { cost: 3, tokens: 0 } })
  })

  it('draws no hour a computer did not send', () => {
    // Both were first used today, so a long period is one day. Over a long period the other one sends days, at midnight.
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-06-01', to: '2026-12-21', cells: [[9, 0, 5, 50]] })
    const peer = other(10, [day('2026-12-21', 10)])
    peer.payload!.history!.timeline = { points: [{ timestamp: new Date(2026, 11, 21).toISOString(), cost: 10 }] }
    const chart = jointChart([here(5), peer], block)
    expect(drawn(chart)).toEqual({ '9 Studio': [5, 50] })
    expect(chart.unplaced).toEqual({ cost: 10, tokens: 0 })
  })

  it('draws no more in days than the total beside them', () => {
    expect(drawn(jointChart([here(0), other(5, [day('2026-12-20', 6), day('2026-12-21', 2)])], week([])))).toEqual({ '2026-12-20 MacBook': [3.75, 116], '2026-12-21 MacBook': [1.25, 116] })
  })

  it('marks what can be an estimate in every column', () => {
    const peer = other(10, [day('2026-12-20', 8), day('2026-12-21', 2)])
    peer.payload!.current!.estimatedCostUSD = 5
    expect(jointChart([here(5), peer], { ...week([[1, 0, 5, 50]]), estimated: [[1, 1]] }).estimated).toEqual([[1, 5], [2, 1]])
    expect(jointChart([here(5), other(10, [day('2026-12-20', 10)])], week([[1, 0, 5, 50]])).estimated).toBeUndefined()
  })

  it('takes nothing for granted that another version sends', () => {
    const odd = [null, { date: '2026-04', cost: 1, calls: 1 }, { date: '2026-11-99', cost: 1, calls: 1 }, { cost: 1, calls: 1 }, { date: '2026-12-20', cost: 1, calls: 2, topModels: null }, { date: '2026-12-21', calls: 3, topModels: [null, { calls: 1 }, { name: 'Opus 5.5', calls: 2 }, { name: 'Haiku 5.5', calls: 0 }] }]
    expect(daysOf(other(1, odd as unknown as ReturnType<typeof day>[]))).toEqual([
      { date: '2026-12-20', cost: 1, calls: 2, tokens: 0, topModels: [] },
      { date: '2026-12-21', cost: 0, calls: 3, tokens: 0, topModels: [{ name: 'Opus 5.5', calls: 2 }] },
    ])
    // It knows its tokens, but not of which day they are.
    const old = other(1, [{ date: '2026-12-20', cost: 1, calls: 2 }] as unknown as ReturnType<typeof day>[])
    old.payload!.current!.inputTokens = 5000
    expect(jointChart([here(5), old], week([[1, 0, 5, 50]])).unplaced).toEqual({ cost: 0, tokens: 5000 })
  })

  it('leaves out a computer that did not answer, and names what an old one did not send', () => {
    const silent: DeviceUsage = { id: 'x', name: 'Off', local: false, error: 'timeout' }
    const chart = jointChart([here(5), silent, other(50, [day('2026-12-21', 20)])], week([[1, 0, 5, 50]]))
    expect(chart.split.rows.map(row => row.name)).toEqual(['Studio', 'MacBook'])
    expect(chart.unplaced).toEqual({ cost: 30, tokens: 0 })
    expect(jointChart([here(5), { id: 'y', name: 'Old', local: false, payload: {} }], week([[1, 0, 5, 50]])).daily).toEqual([])
  })
})
