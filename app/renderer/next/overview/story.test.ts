import { describe, expect, it } from 'vitest'

import type { DailyHistoryEntry, YieldJsonReport } from '../../lib/types'
import { sampleBlock, totals } from './sample'
import { averageOf, colorsOf, columnsOf, comparedOf, hourGrid, modelRows, monthCourse, movesOf, partsOf, peakOf, promptPrices, reasonOf, shippedOf, streamOf, trendOf, type SplitBy } from './story'

const block = sampleBlock()
const compared = comparedOf(block, 'week', null)!
const partsFor = (by: SplitBy, of = block) => partsOf(by, of.splits[by], colorsOf(by, of.splits[by]))

describe('what a period is held against', () => {
  it('names the same number of days the menu does', () => {
    expect(compared.than).toEqual({ kind: 'daysBefore', days: 7 })
    expect(comparedOf(sampleBlock({ total: totals({ from: '2026-11-22' }) }), '30days', null)!.than).toEqual({ kind: 'daysBefore', days: 30 })
    expect(comparedOf(block, 'week', { from: '2026-12-15', to: '2026-12-22' })!.than).toEqual({ kind: 'daysBefore', days: 8 })
  })

  it('stops yesterday at the hour of now, and names a day that is over as a whole', () => {
    const day = totals({ from: '2026-12-22' })
    expect(comparedOf(sampleBlock({ total: day, before: totals({ from: '2026-12-21', to: '2026-12-21', until: '14:30' }) }), 'today', null)!.than).toEqual({ kind: 'yesterday', time: '14:30' })
    expect(comparedOf(sampleBlock({ total: day, before: totals({ from: '2026-12-21', to: '2026-12-21' }) }), 'week', { from: '2026-12-22', to: '2026-12-22' })!.than).toEqual({ kind: 'dayBefore' })
    const after = (cost: number, recent?: number) => comparedOf(sampleBlock({ total: { ...day, cost: 515.82 }, before: totals({ cost }), ...(recent ? { recent: totals({ cost: recent }) } : {}) }), 'today', null)
    expect([after(1.1), after(5.15), after(5.16)?.before.cost, after(1.1, 100)?.before.cost]).toEqual([null, null, 5.16, 1.1])
  })

  it('says when a month is held against a shorter one', () => {
    const than = (to: string, before: string) => comparedOf(sampleBlock({ total: totals({ from: '2026-03-01', to }), before: totals({ from: '2026-02-01', to: before }) }), 'month', null)!.than
    expect(than('2026-03-20', '2026-02-20')).toEqual({ kind: 'month', month: '2026-02-01' })
    expect(than('2026-03-31', '2026-02-28')).toEqual({ kind: 'wholeMonth', month: '2026-02-01' })
  })

  it('names a month only for the month of the menu, from its second day on', () => {
    const first = sampleBlock({ total: totals({ from: '2027-01-01', to: '2027-01-01' }), before: totals({ from: '2026-12-31', to: '2026-12-31', until: '12:00' }) })
    expect(comparedOf(first, 'month', null)!.than).toEqual({ kind: 'yesterday', time: '12:00' })
    const month = sampleBlock({ total: totals({ from: '2026-12-01', to: '2026-12-22' }), before: totals({ from: '2026-11-09', to: '2026-11-30' }) })
    expect(comparedOf(month, 'month', { from: '2026-12-01', to: '2026-12-22' })!.than).toEqual({ kind: 'daysBefore', days: 22 })
  })

  it('holds the last months of a long period against the ones before', () => {
    const long = comparedOf(sampleBlock({ recent: totals({ cost: 70 }) }), 'lifetime', null)!
    expect([long.than.kind, long.now.cost]).toEqual(['halves', 70])
  })

  it('compares with nothing when nothing was used before or nobody knows', () => {
    expect(comparedOf(sampleBlock({ before: null }), 'week', null)).toBeNull()
    expect(comparedOf(sampleBlock({ before: totals({ cost: 0 }) }), 'week', null)).toBeNull()
  })

  it.each([[134, 100, 'more', 0.34], [66, 100, 'less', 0.34], [102, 100, 'same', 0], [98, 100, 'same', 0], [1000, 100, 'times', 10], [999, 100, 'more', 8.99], [0, 100, 'less', 1]])('%d after %d is %s', (now, before, kind, by) => {
    const trend = trendOf(now, before)
    expect(trend.kind).toBe(kind)
    expect(trend.by).toBeCloseTo(by as number)
  })
})

describe('the chart', () => {
  it('adds up to the total in every split and never names what nobody recorded', () => {
    for (const by of ['model', 'project', 'tool', 'branch', 'work'] as const) {
      const parts = partsFor(by), columns = columnsOf(block, by, 'cost', parts)
      expect(columns.reduce((sum, column) => sum + column.sum, 0)).toBeCloseTo(100)
      expect(columns.map(column => column.values.reduce((a, value) => a + value, 0))).toEqual(columns.map(column => column.sum))
    }
    const parts = partsFor('project')
    expect(parts.parts[parts.partOf(2)]).toMatchObject({ name: undefined, color: 'var(--series-rest)' })
    expect(parts.parts[parts.partOf(-1)]).toMatchObject({ name: null, color: 'var(--series-rest)' })
  })

  it('tells branches of the same name apart by their project', () => {
    expect(partsFor('branch').parts.map(part => part.name)).toEqual(['api/main', 'site/main', null, undefined])
    const one = sampleBlock(); one.splits.branch.rows = [one.splits.branch.rows[0]]
    expect(partsFor('branch', one).parts[0].name).toBe('main')
  })

  it('keeps the color of a name when a filter leaves fewer of them', () => {
    const filtered = { rows: [{ name: 'Sonnet 5', cost: 30 }, { name: 'Tiny', cost: 1 }], cells: [] }
    const colors = colorsOf('model', filtered, block.splits.model)
    expect(colors.get('Sonnet 5')).toBe(colorsOf('model', block.splits.model).get('Sonnet 5'))
    const priceless = { rows: [{ name: 'mystery-coder-9', cost: 0, tokens: 2_400_000 }, { name: 'unused', cost: 0, tokens: 0 }], cells: [] }
    expect([...colorsOf('model', priceless).keys()]).toEqual(['mystery-coder-9'])
    expect(new Set(colors.values()).size).toBe(2)
  })

  it('gives a color to five names at most and puts the rest together', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ name: `m${i}`, cost: 8 - i }))
    const parts = partsOf('model', { rows, cells: [] }, colorsOf('model', { rows, cells: [] }))
    expect(parts.parts.filter(part => part.name).length).toBe(5)
    expect(parts.parts[parts.partOf(7)].name).toBeNull()
  })

  it('finds the highest column and an average of the days that can have data', () => {
    const columns = columnsOf(sampleBlock({ firstDay: '2026-12-16' }), 'model', 'cost', partsFor('model'))
    expect(peakOf(columns)).toMatchObject({ column: { at: '2026-12-16', sum: 50 }, alone: false })
    expect(columns[0].unknown).toBe(true)
    expect(averageOf(block, columns)).toBeCloseTo(100 / 7)
    expect(averageOf(block, columns.slice(0, 2))).toBeNull()
    expect(peakOf(columnsOf(sampleBlock({ splits: { ...block.splits, model: { rows: [], cells: [] } } }), 'model', 'cost', partsFor('model')))).toBeNull()
  })

  it('leaves out the hours at both ends that nobody worked', () => {
    const hours = sampleBlock({ bucket: 'hour', buckets: Array.from({ length: 24 }, (_, i) => i), splits: { ...block.splits, model: { rows: block.splits.model.rows, cells: [[6, 0, 5, 0], [21, 0, 5, 0]] } } })
    const at = columnsOf(hours, 'model', 'cost', partsFor('model')).map(column => column.at)
    expect([at[0], at.at(-1)]).toEqual([6, 21])
  })
})

describe('what changed', () => {
  it('is unsure when what nobody can name moved as much as the rest', () => {
    const odd = sampleBlock({ total: totals({ cost: 106 }), before: totals({ cost: 100 }) })
    const moves = (nameless: [number, number]) => {
      odd.splits.project.rows = [{ name: 'api', key: 'a', cost: 51, before: { cost: 50 } }, { name: 'site', key: 's', cost: 46, before: { cost: 50 } }, { name: null, cost: nameless[0], before: { cost: nameless[1] } }]
      return movesOf(odd, 'project', comparedOf(odd, 'week', null)!).unsure
    }
    expect([moves([9, 0]), moves([9, 9])]).toEqual([true, false])
  })

  it('lists the largest moves first and adds up to the whole change', () => {
    const moves = movesOf(block, 'model', compared)
    expect(moves.rows.map(move => [move.name, move.by])).toEqual([['Opus 5.5', 30], ['Sonnet 5', -15], ['Haiku 4.5', 5]])
    expect([moves.rows.reduce((sum, move) => sum + move.by, 0), moves.others]).toEqual([20, null])
  })

  it('puts the rest in one line, together with names beyond the list', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ name: `p${i}`, cost: 20 - i, before: { cost: 0 } }))
    const moves = movesOf({ ...block, splits: { ...block.splits, project: { rows, cells: [], others: { count: 3, cost: 4, before: { cost: 1 } } } } }, 'project', compared)
    expect(moves.rows).toHaveLength(5)
    expect(moves.others).toEqual({ count: 7, before: 1, now: 15 + 14 + 13 + 12 + 4, by: 57 })
  })

  it('names a reason only when it is one', () => {
    expect(reasonOf(movesOf(block, 'model', compared), true)).toMatchObject({ name: 'Opus 5.5', by: 30, before: 30 })
    expect(reasonOf(movesOf(block, 'model', compared), false)).toMatchObject({ name: 'Sonnet 5', by: -15 })
    const nameless = sampleBlock(); nameless.splits.project.rows[2] = { name: null, cost: 30, before: { cost: 0 } }
    expect(reasonOf(movesOf(nameless, 'project', compared), true)).toBeNull()
  })

  it('uses the last months, not the whole, for a long period', () => {
    const long = sampleBlock({ recent: totals({ cost: 70 }) })
    long.splits.model.rows[0].recent = { cost: 45 }
    expect(movesOf(long, 'model', comparedOf(long, 'lifetime', null)!).rows.find(move => move.name === 'Opus 5.5')!.by).toBe(15)
  })
})

describe('the way of the cost', () => {
  const stream = streamOf(block.flow, name => name === 'Opus 5.5' ? 'blue' : undefined)

  it('gives every column the same total, largest first and all others last', () => {
    for (const column of [0, 1, 2]) expect(stream.stops.filter(stop => stop.column === column).reduce((sum, stop) => sum + stop.cost, 0)).toBe(100)
    expect(stream.stops.filter(stop => stop.column === 1).map(stop => stop.name)).toEqual(['api', 'site', null])
  })

  it('keeps bands inside the names they join, without a gap or an overlap', () => {
    for (const stop of stream.stops) {
      expect(stop.top).toBeGreaterThanOrEqual(-0.01)
      expect(stop.top + stop.height).toBeLessThanOrEqual(stream.height + 0.01)
      const out = stream.bands.filter(band => band.from === stop).reduce((sum, band) => sum + band.cost, 0)
      const into = stream.bands.filter(band => band.to === stop).reduce((sum, band) => sum + band.cost, 0)
      if (stop.column < 2) expect(out).toBeCloseTo(stop.cost)
      if (stop.column > 0) expect(into).toBeCloseTo(stop.cost)
    }
    expect(stream.stops[0].color).toBe('blue')
  })

  it('joins the kinds of work of one model and project into one band, and keeps all others last even when they cost the most', () => {
    const { stops, bands } = streamOf({ models: ['a'], projects: ['p'], work: ['x', 'y'], cells: [[0, 0, 0, 3], [0, 0, 1, 4], [0, -1, 0, 20]], missing: 0 }, () => undefined)
    expect(stops.filter(stop => stop.column === 1).map(stop => [stop.name, stop.cost])).toEqual([['p', 7], [null, 20]])
    expect(bands.filter(band => band.from.column === 0).map(band => band.cost)).toEqual([7, 20])
  })

  it('draws nothing broken for no cost at all', () => {
    expect(streamOf({ models: [], projects: [], work: [], cells: [], missing: 0 }, () => undefined)).toMatchObject({ stops: [], bands: [] })
  })
})

describe('models side by side', () => {
  it('leaves a gap where a model had no prompts or no edits', () => {
    expect(modelRows(block).map(row => [row.name, row.perPrompt, row.firstTry])).toEqual([['Opus 5.5', 1, 0.8], ['Sonnet 5', 0.5, 0.6], ['Haiku 4.5', null, null]])
  })

  it('compares only models that did a fair part', () => {
    expect(promptPrices(block)).toEqual({ kind: 'apart', high: 'Opus 5.5', low: 'Sonnet 5', times: 2 })
    const few = sampleBlock(); few.models[1].prompts = 4
    expect(promptPrices(few)).toEqual({ kind: 'one', name: 'Opus 5.5', cost: 1 })
    const near = sampleBlock(); near.models[1].promptCost = 57
    expect(promptPrices(near)).toEqual({ kind: 'same' })
    near.splits.model.rows[2].cost = 5
    near.models[2] = { ...near.models[2], prompts: 500, promptCost: 5 }
    expect(promptPrices(near)).toEqual({ kind: 'sameTwo', high: 'Opus 5.5', low: 'Sonnet 5' })
    expect(promptPrices(sampleBlock({ models: [] }))).toEqual({ kind: 'none' })
  })
})

describe('when the work happens', () => {
  it('finds the three hours that cost the most', () => {
    const grid = hourGrid(block)!
    expect(grid.best).toEqual({ from: 9, share: 0.8 })
    expect(grid.rows).toHaveLength(8)
    expect(grid.rows[1].sum).toBe(50)
  })

  it('takes the earliest three hours when several cost the same', () => {
    expect(hourGrid(sampleBlock({ hours: { from: '2026-12-15', to: '2026-12-22', days: ['2026-12-15'], cells: [[0, 12, 5]], missing: 0 } }))!.best).toEqual({ from: 10, share: 1 })
  })

  it('averages a weekday over how often it came, from the first day there is data', () => {
    const many = (firstDay: string) => hourGrid(sampleBlock({ firstDay, hours: { from: '2026-12-01', to: '2026-12-22', cells: [[1, 9, 40]], missing: 0 } }))!.rows[1].sum
    expect(many('2026-06-01')).toBe(10)
    expect(many('2026-12-09')).toBe(20)
  })

  it('counts what has no hour into the whole', () => {
    const missing = (cost: number) => hourGrid(sampleBlock({ hours: { ...block.hours, missing: cost } }))!
    expect(missing(5).best.share).toBeCloseTo(80 / 105)
    expect([missing(5).missing, missing(60).missing]).toEqual([false, true])
  })

  it('says nothing without a single hour', () => {
    expect(hourGrid(sampleBlock({ hours: { from: '2026-12-15', to: '2026-12-22', days: [], cells: [], missing: 100 } }))).toBeNull()
  })
})

describe('where the month ends', () => {
  const daily = (from: number, to: number, month: string, cost: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ date: `${month}-${String(from + i).padStart(2, '0')}`, cost })) as DailyHistoryEntry[]
  const now = new Date(2026, 11, 22, 12)

  it('adds the average of the last seven days for each day left, those without use included', () => {
    const course = monthCourse([...daily(1, 30, '2026-11', 2), ...daily(1, 19, '2026-12', 4), ...daily(22, 22, '2026-12', 8)], '2026-06-01', now)
    expect([course.soFar, course.end, course.beforeByNow, course.before!.at(-1)]).toEqual([84, 84 + 9 * 24 / 7, 44, 60])
  })

  it('follows both quiet days after busy ones and busy days after quiet ones', () => {
    const end = (before: number, since: number, from: number) => monthCourse([...daily(1, from - 1, '2026-12', before), ...daily(from, 22, '2026-12', since)], '2026-06-01', now)
    expect([end(100, 7, 16).soFar, end(100, 7, 16).end]).toEqual([1549, 1549 + 9 * 7])
    expect(end(7, 100, 20).soFar).toBe(433)
    expect(end(7, 100, 20).end).toBeCloseTo(433 + 9 * 328 / 7)
  })

  it('gives no amount where one or two days are nothing like the others, except when there is little left to decide', () => {
    expect(monthCourse([...daily(1, 20, '2026-12', 4), ...daily(21, 21, '2026-12', 400), ...daily(22, 22, '2026-12', 600)], '2026-06-01', now)).toMatchObject({ uneven: true, basis: 0, end: 1080 })
    const course = (day: number) => monthCourse([...daily(1, day - 1, '2026-12', 4), ...daily(day, day, '2026-12', 400)], '2026-06-01', new Date(2026, 11, day, 12))
    expect(course(22)).toMatchObject({ uneven: true, basis: 0, soFar: 484, end: 484 })
    expect(course(30)).toMatchObject({ uneven: false, basis: 7 })
    expect(course(31)).toMatchObject({ uneven: false, end: 520 })
  })

  it('draws no forecast from one or two days, and says on how many it rests', () => {
    const course = (days: number) => monthCourse(daily(23 - days, 22, '2026-12', 4), `2026-12-${23 - days}`, now)
    expect([1, 2, 3, 9].map(days => course(days).basis)).toEqual([0, 0, 3, 7])
    expect([course(2).end, course(3).end]).toEqual([8, 12 + 9 * 4])
  })

  it('does not hold it against a month that was recorded in part', () => {
    expect(monthCourse([...daily(15, 30, '2026-11', 2), ...daily(1, 22, '2026-12', 4)], '2026-11-15', now).before).toBeNull()
  })

  it('compares the 31st with the end of a shorter month', () => {
    const course = monthCourse([...daily(1, 30, '2026-11', 2), ...daily(1, 31, '2026-12', 4)], '2026-06-01', new Date(2026, 11, 31, 12))
    expect([course.beforeByNow, course.end]).toEqual([60, 124])
  })
})

describe('whether it shipped', () => {
  const report = (over: object, details = [{ commitCount: 3 }, { commitCount: 1 }]) => ({ summary: { productive: { costUSD: 60 }, reverted: { costUSD: 5 }, abandoned: { costUSD: 15 }, total: { costUSD: 100, sessions: 9 }, ...over }, details }) as unknown as YieldJsonReport

  it('adds up, and counts what nobody can tell on its own', () => {
    const shipped = shippedOf(report({ ambiguous: { costUSD: 12 }, untracked: { costUSD: 8 } }))!
    expect(shipped.parts.map(part => [part.id, part.share])).toEqual([['committed', 0.6], ['notShipped', 0.15], ['reverted', 0.05], ['unclear', 0.2]])
    expect([shipped.known, shipped.commits, shipped.perCommit]).toEqual([0.8, 4, 25])
  })

  it('has no price for a commit without one', () => {
    expect(shippedOf(report({}, []))!.perCommit).toBeNull()
    expect(shippedOf(report({ total: { costUSD: 0, sessions: 0 } }))).toBeNull()
  })
})
