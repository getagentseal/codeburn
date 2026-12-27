import { describe, expect, it } from 'vitest'

import type { BreakdownWork } from '../../lib/types'
import { sampleBlock } from '../overview/sample'
import type { Compared } from '../overview/story'
import { areasOf, BYS, changeOf, gridOf, kindsOf, leadOf, listOf, offered, seriesOf, sorted, squaresOf, tokenRows, toneOf, topOf, type Item, type Listing } from './rows'
import { fullAnswer, itemsOf, sampleBreakdown, sampleModel, shortAnswer } from './sample'

const compared = (kind: 'days' | 'halves' = 'days') => ({ than: { kind }, now: {}, before: {} }) as unknown as Compared
const listing = (values: number[], over: Partial<Listing> = {}, each?: (i: number) => Partial<Item>): Listing => {
  const items = itemsOf(values, each)
  return { by: 'project', unit: 'cost', items, others: null, cut: false, total: values.reduce((a, b) => a + b, 0) + (over.others?.value ?? 0), ...over }
}
const view = { project: false, tool: false, account: false, coming: false }

describe('the names of a split', () => {
  it('add up to the whole, the largest first and what nobody recorded last', () => {
    const { items, total, unit } = listOf('project', fullAnswer(), compared())!
    expect([unit, total, items.map(item => [item.name, item.value])]).toEqual(['cost', 100, [['api', 70], ['site', 25], [null, 5]]])
    const some = sampleBreakdown()
    some.splits.project!.rows[2]!.cost = 90
    expect(listOf('project', fullAnswer(some), null)!.items.map(item => item.name)).toEqual(['api', 'site', null])
  })

  it('are the same before the full answer is here', () => {
    for (const by of ['project', 'branch', 'model', 'work', 'tool'] as const) {
      const [short, full] = [shortAnswer(), fullAnswer()].map(data => listOf(by, data, compared())!)
      expect(short!.items.map(({ id, value, change }) => [id, value, change])).toEqual(full!.items.map(({ id, value, change }) => [id, value, change]))
      expect(short!.items.every(item => item.detail === undefined)).toBe(true)
    }
  })

  it('have the change of the last three months over all days, not of all days', () => {
    const some = sampleBreakdown()
    Object.assign(some.splits.project!.rows[0]!, { recent: { cost: 30 }, before: { cost: 20 } })
    expect(listOf('project', fullAnswer(some), compared('halves'))!.items[0]!.change).toEqual({ now: 30, before: 20 })
    expect(listOf('project', fullAnswer(some), compared())!.items[0]!.change).toEqual({ now: 70, before: 20 })
    expect(listOf('project', fullAnswer(some), null)!.items[0]!.change).toBeNull()
  })

  it('are ranked by tokens when nothing has a price', () => {
    const some = sampleBreakdown()
    some.splits.model!.rows.forEach((row, i) => { row.cost = 0; row.tokens = [5, 900, 40][i] })
    const { unit, items, total } = listOf('model', fullAnswer(some), compared())!
    expect([unit, total, items.map(item => [item.name, item.value, item.change])]).toEqual(['tokens', 945, [['Sonnet 5', 900, null], ['Haiku 4.5', 40, null], ['Opus 5.5', 5, null]]])
  })

  it('of commands are counted, and say when only ten were sent', () => {
    const long = Array.from({ length: 10 }, (_, i) => ({ name: `T${i}`, calls: 20 - i }))
    expect(listOf('command', shortAnswer({ tools: long } as never), null)).toMatchObject({ unit: 'uses', cut: true, total: 155 })
    expect(listOf('command', shortAnswer(), null)).toMatchObject({ cut: false, total: 50 })
    const some = sampleBreakdown()
    some.uses.command = { rows: some.uses.command.rows, others: { count: 7, uses: 9 } }
    expect(listOf('command', fullAnswer(some), null)).toMatchObject({ cut: false, total: 59, others: { count: 7, value: 9 } })
  })

  it('keep the sum of names that were not sent', () => {
    const some = sampleBreakdown()
    some.splits.branch!.others = { count: 12, cost: 8, tokens: 1 }
    expect(listOf('branch', fullAnswer(some), null)).toMatchObject({ others: { count: 12, value: 8 }, total: 108 })
  })
})

describe('the splits on offer', () => {
  it('are those with a name in them', () => {
    expect(offered(fullAnswer(), view)).toEqual(BYS.filter(by => by !== 'server'))
    const some = sampleBreakdown()
    some.splits.branch!.rows = [{ ...some.splits.branch!.rows[2]!, name: null }]
    expect(offered(fullAnswer(some), view)).not.toContain('branch')
  })

  it('leave out what the page is already filtered by', () => {
    expect(offered(fullAnswer(), { ...view, project: true, tool: true, account: true })).toEqual(['folder', 'branch', 'model', 'work', 'command', 'skill', 'helper'])
  })

  it('keep the place of folder and account only while they are still coming', () => {
    const data = shortAnswer()
    expect(offered(data, view)).not.toContain('folder')
    expect(offered(data, { ...view, coming: true })).toContain('folder')
    expect(offered(data, { ...view, coming: true })).not.toContain('account')
    data.claudeConfigs = { options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] } as never
    expect(offered(data, { ...view, coming: true })).toContain('account')
    expect(offered(data, view)).not.toContain('account')
  })
})

describe('the figures', () => {
  it('name the costliest of a split with its share', () => {
    expect(topOf(sampleBlock(), 'project')).toEqual({ name: 'api', share: 0.7 })
  })
  it('name no winner among equals, and the project of a branch that two projects have', () => {
    const equal = sampleBlock(), twins = sampleBlock()
    equal.splits.project.rows[1]!.cost = equal.splits.project.rows[0]!.cost + 0.001
    expect(topOf(equal, 'project')).toBeNull()
    twins.splits.branch.rows = [{ ...twins.splits.branch.rows[0]!, name: 'fix/retry', project: 'api', cost: 60 }, { ...twins.splits.branch.rows[0]!, name: 'main', project: 'web', cost: 30 }]
    expect(topOf(twins, 'branch')).toEqual({ name: 'fix/retry', share: 0.6 })
    twins.splits.branch.rows[1]!.name = 'fix/retry'
    expect(topOf(twins, 'branch')).toEqual({ name: 'fix/retry', share: 0.6, project: 'api' })
  })
  it('stay away when only one was used, or most of it has no name', () => {
    const one = sampleBlock(), unknown = sampleBlock()
    one.splits.project.rows = one.splits.project.rows.slice(0, 1)
    unknown.splits.project.rows[2]!.cost = 70
    expect([topOf(one, 'project'), topOf(unknown, 'project')]).toEqual([null, null])
  })
})

describe('a change', () => {
  const item = (now: number, before: number, over: Partial<Item> = {}) => ({ ...itemsOf([now])[0]!, change: { now, before }, ...over })
  it('is a share of what was before, or new, or nothing', () => {
    expect(changeOf(item(150, 100))).toEqual({ kind: 'by', by: 0.5 })
    expect(changeOf(item(5, 0, { isNew: true }))).toEqual({ kind: 'new' })
    expect(changeOf(item(5, 0))).toEqual({ kind: 'none' })
    expect([changeOf(item(0, 0)), changeOf(itemsOf([5])[0]!)]).toEqual([null, null])
  })
  it('shades an area only from a tenth on', () => {
    expect([item(111, 100), item(110, 100), item(90, 100), item(89, 100), item(5, 0), itemsOf([5])[0]!].map(toneOf)).toEqual(['more', 'same', 'same', 'less', 'more', 'same'])
  })
})

describe('the title', () => {
  it('names one name only when it is more than half', () => {
    expect(leadOf(listing([51, 49]))).toEqual({ kind: 'half', name: 'name 0' })
    expect(leadOf(listing([50, 50]))).toEqual({ kind: 'plain' })
    expect(leadOf(listing([9]))).toEqual({ kind: 'only', name: 'name 0' })
  })
  it('says how few make up half, of all there are', () => {
    expect(leadOf(listing([30, 25, 20, 15, 10]))).toEqual({ kind: 'few', count: 2, all: 5, share: 0.55 })
    expect(leadOf(listing([30, 25, 20, 15], { others: { count: 9, value: 10 } }))).toEqual({ kind: 'few', count: 2, all: 13, share: 0.55 })
    // A name without a price is one of them.
    expect(leadOf(listing([30, 25, 20, 15, 10, 0]))).toMatchObject({ all: 6 })
    expect(leadOf(listing(Array.from({ length: 260 }, () => 1)))).toEqual({ kind: 'spread', all: 260, share: 0.01 })
    expect(leadOf(listing(Array.from({ length: 28 }, (_, i) => i ? 3 : 4)))).toEqual({ kind: 'spread', all: 28, share: 0.05 })
    expect(leadOf(listing([9, 0]))).toMatchObject({ kind: 'half' })
  })
  it('says nothing about the whole while more than a tenth has no name', () => {
    const last = (i: number) => i === 1 ? { name: null } : {}
    expect(leadOf(listing([89, 11], {}, last))).toEqual({ kind: 'plain' })
    expect(leadOf(listing([90, 10], {}, last))).toEqual({ kind: 'half', name: 'name 0' })
  })
  it('names the command used most, and none when two are level', () => {
    expect(leadOf(listing([12, 8], { unit: 'uses', by: 'command' }))).toEqual({ kind: 'most', name: 'name 0', value: 12 })
    expect(leadOf(listing([12, 12], { unit: 'uses', by: 'command' }))).toEqual({ kind: 'plain' })
  })
})

describe('the areas', () => {
  const many = (n: number) => areasOf(listing(Array.from({ length: n }, (_, i) => n - i)))
  it.each([[1, 1, null], [2, 2, null], [12, 12, null], [13, 13, null], [14, 12, 2], [60, 12, 48], [177, 146, 31]])('of %i names are %i and the rest', (n, shown, rest) => {
    const { items, rest: left } = many(n)
    expect([items.length, left?.count ?? null]).toEqual([shown, rest])
    expect(items.reduce((sum, item) => sum + item.value, 0) + (left?.value ?? 0)).toBe(n * (n + 1) / 2)
  })
  it('show how evenly it is spread when all are small, and nothing when they are too small for that', () => {
    const equal = (n: number) => areasOf(listing(Array.from({ length: n }, () => 1)))
    expect([equal(260).items.length, equal(260).rest]).toEqual([260, null])
    expect([equal(900).items.length, equal(900).rest]).toEqual([0, { count: 900, value: 900 }])
  })
  it('fold names too small to see, leave out zeros, and keep what nobody recorded', () => {
    const { items, rest } = areasOf(listing([900, 90, 4, 3, 2, 0], {}, i => i === 4 ? { name: null } : {}))
    expect([items.map(item => item.value), rest]).toEqual([[900, 90, 2], { count: 2, value: 7 }])
    expect(areasOf(listing([0, 0]))).toEqual({ items: [], rest: null })
  })
  it('fill the box, each as large as its value, without lying on each other', () => {
    for (const values of [[1], [1, 1], [70, 25, 5], Array.from({ length: 13 }, (_, i) => 100 / (i + 1))]) {
      const squares = squaresOf(values, 600, 300), all = values.reduce((a, b) => a + b, 0)
      squares.forEach(({ x, y, w, h }, i) => {
        expect(w * h).toBeCloseTo(values[i]! / all * 180_000, 3)
        expect(x >= 0 && y >= 0 && x + w <= 600.001 && y + h <= 300.001).toBe(true)
        squares.slice(i + 1).forEach(other => expect(Math.min(x + w, other.x + other.w) - Math.max(x, other.x) > 0.001 && Math.min(y + h, other.y + other.h) - Math.max(y, other.y) > 0.001).toBe(false))
      })
    }
  })
})

describe('one name over the days', () => {
  const sums = (by: Parameters<typeof seriesOf>[1], id: number, data = fullAnswer()) => seriesOf(data.overview!, by, listOf(by, data, null)!.items[id]!).map(column => column.sum)
  it('has what it cost on each of them', () => {
    expect(sums('project', 0)).toEqual([0, 50, 0, 20, 0, 0, 0, 0])
    expect(sums('project', 0, shortAnswer())).toEqual(sums('project', 0))
    expect(sums('command', 0)).toEqual([0, 30, 0, 10, 0, 0, 0, 0])
    expect(sums('folder', 1)).toEqual([0, 30, 0, 0, 0, 0, 0, 0])
  })
  it('has its tokens when it has no price', () => {
    const data = fullAnswer()
    for (const rows of [data.overview!.splits.model.rows, data.overview!.breakdown!.splits.model!.rows]) rows[2]!.cost = 0
    data.overview!.splits.model.cells[4]![2] = 0
    expect(seriesOf(data.overview!, 'model', listOf('model', data, null)!.items[2]!).map(column => column.sum)).toEqual([0, 0, 0, 0, 0, 0, 0, 100_000])
  })
})

describe('the order of the table', () => {
  it('turns around, with what is not known last both times', () => {
    const items = itemsOf([5, 9, 7], i => [{ tokens: 3 }, {}, { tokens: 8 }][i]!)
    expect(sorted(items, { by: 'tokens', up: false }).map(item => item.id)).toEqual(['n2', 'n0', 'n1'])
    expect(sorted(items, { by: 'tokens', up: true }).map(item => item.id)).toEqual(['n0', 'n2', 'n1'])
    expect(sorted(items, { by: 'name', up: true }).map(item => item.id)).toEqual(['n0', 'n1', 'n2'])
    expect(sorted(itemsOf([5, 9], i => ({ change: { now: [5, 9][i]!, before: [1, 8][i]! } })), { by: 'change', up: false }).map(item => item.id)).toEqual(['n0', 'n1'])
  })
})

describe('the tokens of the models', () => {
  it('are one row for a model that two tools used', () => {
    const rows = tokenRows(sampleBreakdown().models)
    expect(rows.map(row => [row.name, row.cost, row.calls, row.tools])).toEqual([['Opus 5.5', 60, 100, ['Claude']], ['Sonnet 5', 30, 200, ['Claude', 'Codex']], ['Haiku 4.5', 10, 100, ['Claude']]])
    expect(rows[1]!.parts!.map(part => Math.round(part))).toEqual([6, 12, 3, 9, 0])
  })
  it('have no price when one of the tools knows none', () => {
    expect(tokenRows([sampleModel('A', 0), sampleModel('A', 0, { tool: 'codex', toolName: 'Codex', unpriced: true })])[0]!.unpriced).toBe(true)
  })
  it('say what the cost is made of, unless a tenth of it can not be split', () => {
    const kinds = kindsOf(tokenRows(sampleBreakdown().models))!
    expect([kinds.top, kinds.total, kinds.missing]).toEqual(['cacheWrite', 100, 0])
    expect(kinds.sums.reduce((a, b) => a + b, 0)).toBeCloseTo(100)
    expect(kindsOf(tokenRows([sampleModel('A', 95), sampleModel('B', 5, { parts: undefined })]))!.missing).toBe(5)
    expect(kindsOf(tokenRows([sampleModel('A', 80), sampleModel('B', 20, { parts: undefined })]))).toBeNull()
    expect(kindsOf(tokenRows([sampleModel('A', 0)]))).toBeNull()
  })
})

describe('models by kind of work', () => {
  const work = (models: number, kinds: number): BreakdownWork[] => Array.from({ length: models * kinds }, (_, i) => ({ tool: 'claude', name: `m${i % models}`, work: `w${Math.floor(i / models)}`, key: `k${Math.floor(i / models)}`, calls: 1, tokens: 10, cost: models * kinds - i, estimated: 0 }))
  const all = (grid: ReturnType<typeof gridOf>) => grid!.rows.flatMap(row => row.cells).reduce((sum, cell) => sum + cell.cost, 0)
  it('add up to the whole and name the largest', () => {
    const grid = gridOf(sampleBreakdown().work)!
    expect(all(grid)).toBe(100)
    expect(grid.top).toMatchObject({ model: 'Opus 5.5', work: 'Coding', cell: { cost: 55 } })
    expect([grid.models, grid.rows.map(row => row.work)]).toEqual([['Opus 5.5', 'Sonnet 5', 'Haiku 4.5'], ['Coding', 'Debugging']])
  })
  it('fold what is too much, and never call the rest the largest', () => {
    const list = work(9, 12), grid = gridOf(list)!
    expect([grid.models, grid.rows.length, grid.rows.at(-1)!.work]).toEqual([['m0', 'm1', 'm2', null], 8, null])
    expect(all(grid)).toBe(list.reduce((sum, row) => sum + row.cost, 0))
    expect(grid.top!.model).toBe('m0')
  })
  it('go by tokens when nothing has a price', () => {
    expect(gridOf(sampleBreakdown().work.map(row => ({ ...row, cost: 0 })))).toMatchObject({ unit: 'tokens', top: { cell: { tokens: 500_000 } } })
    expect(gridOf([])).toBeNull()
  })
})
