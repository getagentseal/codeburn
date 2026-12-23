// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { CohortObservation } from '../../lib/types'
import { sessionsBehind, sizesOf } from './Alike'
import { apart, spaced, swarm } from './charts'
import { halfway } from './Models'
import { answerOf, cheaper, closeText, guessed, keepPair, middleOf, mixOf, namesOf, pairOf, priceless, readPair, sharedEdits, sharedPart, sharedPrompts, sessionName, steadier, timesScale, typicalSession, unbroken, winsOf, type Shared } from './pair'
import { costsOf, editsOf, kindOf, modelOf, sessionOf } from './sample'

beforeEach(() => { localStorage.clear(); setCurrentLocale('en'); setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }) })

const prompts = (...kinds: Array<ReturnType<typeof kindOf>>) => ({ kinds, sessions: { a: { count: 0, list: [] }, b: { count: 0, list: [] } }, unplaced: 0 })
const shared = (a: number, b: number, count = 10): Shared => ({ category: `${a}${b}`, name: '', value: { a, b }, count: { a: count, b: count }, better: cheaper(a, b) })

describe('which two', () => {
  const models = ['x', 'y', 'z'].map(id => modelOf(id, { model: id }))
  it('starts with the two used for the most edits', () => {
    expect(pairOf(models, null)).toEqual({ a: 'x', b: 'y' })
    expect(pairOf([modelOf('bill', { model: 'bill', cost: 900, totalTurns: 4000, editTurns: 0 }), ...models], null)).toEqual({ a: 'x', b: 'y' })
    expect(pairOf(models.slice(0, 1), null)).toBeNull()
    expect(pairOf([], null)).toBeNull()
  })
  it('keeps the chosen ones, and fills in for one that is gone', () => {
    expect(pairOf(models, { a: 'z', b: 'x' })).toEqual({ a: 'z', b: 'x' })
    expect(pairOf(models, { a: 'gone', b: 'x' })).toEqual({ a: 'y', b: 'x' })
    expect(pairOf(models, { a: 'x', b: 'gone' })).toEqual({ a: 'x', b: 'y' })
    expect(pairOf(models, { a: 'x', b: 'x' })).toEqual({ a: 'y', b: 'x' })
  })
  it('knows them by name too, as other pages have them', () => {
    const named = [modelOf('Opus', { model: 'opus-1' }), modelOf('Opus', { model: 'opus-2' }), modelOf('Sonnet', { model: 'sonnet-5' })]
    expect(pairOf(named, { a: 'Sonnet', b: 'Opus' })).toEqual({ a: 'sonnet-5', b: 'opus-1' })
    expect(pairOf(named, { a: 'Sonnet', b: '' })).toEqual({ a: 'sonnet-5', b: 'opus-1' })
  })
  it('remembers them, and reads nothing out of something broken', () => {
    expect(readPair()).toBeNull()
    keepPair({ a: 'x', b: 'z' })
    expect(readPair()).toEqual({ a: 'x', b: 'z' })
    for (const broken of ['{', '{"a":1,"b":"z"}', '{"a":"x"}', '3']) { localStorage.setItem('codeburn.compareModels.v1', broken); expect(readPair()).toBeNull() }
  })
  it('calls two models with one name by their ids', () => {
    expect([...namesOf([modelOf('Opus', { model: 'opus-1' }), modelOf('Opus', { model: 'opus-2' }), modelOf('Sonnet'), modelOf('', { model: 'old', name: undefined })]).values()]).toEqual(['opus-1', 'opus-2', 'Sonnet', 'old'])
  })
})

describe('the same kind of work', () => {
  it('needs 5 sessions on both', () => {
    const kinds = prompts(kindOf('coding', costsOf(1, { sessions: 5 }), costsOf(2, { sessions: 5 })), kindOf('docs', costsOf(1, { sessions: 4 }), costsOf(2)), kindOf('testing', costsOf(1), costsOf(2, { sessions: 4 })), kindOf('free', costsOf(null), costsOf(2)))
    expect(sharedPrompts(kinds).map(row => row.category)).toEqual(['coding'])
  })
  it('needs 20 edits on both', () => {
    const rows = sharedEdits([editsOf('coding', [20, 80], [20, 90]), editsOf('docs', [19, 80], [50, 90]), editsOf('testing', [50, 80], [19, 90]), editsOf('odd', [50, null], [50, 90])], key => key.toUpperCase())
    expect(rows).toEqual([{ category: 'coding', name: 'CODING', value: { a: 0.8, b: 0.9 }, count: { a: 20, b: 20 }, better: 'b' }])
  })
  it('calls nothing cheaper that is less than 10% apart, or shown as the same amount', () => {
    expect([cheaper(1, 1.09), cheaper(1.09, 1), cheaper(1, 1.11), cheaper(1.11, 1), cheaper(0, 0), cheaper(0, 1)]).toEqual(['close', 'close', 'a', 'b', 'close', 'a'])
    expect(cheaper(0.00001, 0.00002)).toBe('close')
  })
  it('says how close two are of which neither is cheaper', () => {
    expect([closeText({ a: 1, b: 1.05 }), closeText({ a: 0.011, b: 0.014 }), closeText({ a: 0.001, b: 0.004 }), closeText({ a: 1, b: 2 })]).toEqual(['Less than 10% apart', 'Less than $0.01 apart', 'Less than $0.01 apart', 'About the same in most of the work'])
    setActiveCurrency({ code: 'JPY', symbol: '¥', rate: 157 })
    expect(closeText({ a: 0.00001, b: 0.00002 })).toBe('Less than ¥1 apart')
  })
  it('counts the percents that are shown', () => {
    expect([steadier(0.8, 0.84), steadier(0.8, 0.85), steadier(0.85, 0.8), steadier(0.804, 0.846)]).toEqual(['close', 'b', 'a', 'b'])
  })
  it('weighs each kind by what both did of it, the same for both', () => {
    const rows = [{ ...shared(1, 2), count: { a: 90, b: 10 } }, { ...shared(4, 4), count: { a: 0, b: 100 } }]
    expect(answerOf(rows, cheaper)!.value).toEqual({ a: 2.5, b: 3 })
    expect(answerOf([], cheaper)).toBeNull()
  })
  it('names a winner only when most of the work says so', () => {
    expect(answerOf([shared(1, 2), shared(3, 3)], cheaper)!.better).toBe('close')
    expect(answerOf([shared(1, 2, 11), shared(3, 3)], cheaper)!.better).toBe('a')
    expect(answerOf([shared(2, 1, 11), shared(3, 3)], cheaper)!.better).toBe('b')
    // One dear kind decides the average, and more of the work says the opposite.
    expect(answerOf([shared(1, 2, 30), shared(20, 5, 10)], cheaper)!.better).toBe('mixed')
    expect(answerOf([shared(1, 1.05)], cheaper)!.better).toBe('close')
  })
  it('counts who is ahead in more of them', () => {
    expect(winsOf([shared(1, 2), shared(1, 3), shared(2, 1)])).toEqual({ side: 'a', wins: 2 })
    expect(winsOf([shared(2, 1), shared(1, 1)])).toEqual({ side: 'b', wins: 1 })
    expect(winsOf([shared(1, 2), shared(2, 1)])).toBeNull()
  })
  it('says how much of all prompts that is', () => {
    const kinds = prompts(kindOf('coding', costsOf(1, { prompts: 60 }), costsOf(1, { prompts: 20 })), kindOf('docs', costsOf(1, { prompts: 20, sessions: 1 }), costsOf(1, { prompts: 0, sessions: 0 })))
    expect(sharedPart(kinds, sharedPrompts(kinds))).toBe(0.8)
    expect(sharedPart(prompts(), [])).toBe(0)
  })
  it('tells a model without a price from one with little work, and an estimate from an amount', () => {
    const none = prompts(kindOf('coding', costsOf(1, { estimated: 5 }), costsOf(null, { prompts: 0, unpriced: 30 })), kindOf('docs', costsOf(1), costsOf(null, { prompts: 0 })))
    expect([priceless(none, 'a'), priceless(none, 'b')]).toEqual([false, true])
    expect(priceless(prompts(kindOf('coding', costsOf(1), costsOf(null, { prompts: 0 }))), 'b')).toBe(false)
    expect([guessed(none, 'a'), guessed(none, 'b')]).toEqual([true, false])
  })
})

describe('one session at a time', () => {
  it('finds the middle', () => { expect([middleOf([]), middleOf([3]), middleOf([9, 1, 2]), middleOf([4, 1, 2, 10])]).toEqual([null, 3, 2, 3]) })
  it('names a typical session from five on, by the cost of a prompt', () => {
    const list = [1, 2, 3, 4, 50].map((cost, i) => sessionOf(String(i), cost, { prompts: 10 }))
    expect(typicalSession(list)).toBeCloseTo(0.3)
    expect(typicalSession(list.slice(1))).toBeNull()
  })
  it('is called by its name, else by where it ran', () => {
    expect(sessionName(sessionOf('1', 1), id => id)).toBe('Session 1')
    expect(sessionName(sessionOf('1', 1, { name: undefined }), () => 'Claude')).toBe('Claude in api')
  })
})

describe('what they were used for', () => {
  const kinds = (...shares: Array<[number, number]>) => prompts(...shares.map(([a, b], i) => kindOf(`k${i}`, costsOf(1, { prompts: a }), costsOf(1, { prompts: b }))))
  it('puts the smallest kinds together, and the parts still add up', () => {
    const mix = mixOf(kinds([40, 10], [30, 10], [10, 10], [10, 10], [5, 10], [3, 20], [2, 30]))!
    expect(mix.rows.map(row => row.name)).toEqual(['K0', 'K1', 'K6', 'K5', 'K2', null])
    expect(mix.rows.at(-1)!.share).toEqual({ a: expect.closeTo(0.15), b: expect.closeTo(0.2) })
    for (const side of ['a', 'b'] as const) expect(mix.rows.reduce((total, row) => total + row.share[side], 0)).toBeCloseTo(1)
    expect(mixOf(kinds([1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1]))!.rows).toHaveLength(6)
  })
  it('only calls their work the same when nearly all of it is', () => {
    expect(mixOf(kinds([50, 40], [50, 60]))!.alike).toBe(true)
    expect(mixOf(kinds([50, 35], [50, 65]))!.alike).toBe(false)
  })
  it('counts prompts without a price, and has nothing to say when one did nothing', () => {
    expect(mixOf(prompts(kindOf('coding', costsOf(1, { prompts: 0, unpriced: 5 }), costsOf(1))))!.rows[0]!.share).toEqual({ a: 1, b: 1 })
    expect(mixOf(kinds([5, 0]))).toBeNull()
  })
})

describe('axes', () => {
  it('puts twice as much always as far away', () => {
    const { at } = timesScale([0.1, 1.6], 1)!
    expect(at(0.4) - at(0.2)).toBeCloseTo(at(1.6) - at(0.8))
    expect([at(0) , at(1e9)]).toEqual([0, 1])
    expect(timesScale([0, 0], 1)).toBeNull()
  })
  it('has a few round amounts in the shown currency, each once', () => {
    for (const amounts of [[0.46, 0.47], [0.02, 40], [900, 1100], [0.02, 0.06]]) for (const rate of [1, 0.92, 157]) {
      setActiveCurrency({ code: 'X', symbol: '¤', rate })
      const texts = timesScale(amounts, rate)!.ticks.map(tick => tick.text)
      expect(texts.length, `${amounts} ${rate}`).toBeGreaterThanOrEqual(2)
      expect(texts.length).toBeLessThanOrEqual(5)
      expect(new Set(texts).size).toBe(texts.length)
    }
  })
  it('leaves out the words that would stand on others', () => {
    const ticks = [0, 0.05, 0.5, 1].map(at => ({ at, text: '$1,000' }))
    expect(spaced(ticks, 200).map(tick => tick.at)).toEqual([0, 0.5, 1])
    expect(spaced(ticks, 0)).toHaveLength(4)
  })
  it('puts how many times as much left and right of the middle', () => {
    expect(halfway(1, 1)).toEqual({ a: 0.5, b: 0.5 })
    expect(halfway(4, 1)).toEqual({ a: 1, b: 0 })
    expect(halfway(1, 2)).toEqual({ a: 0.25, b: 0.75 })
    expect(halfway(100, 1)).toEqual({ a: 1, b: 0 })
    expect(halfway(0, 1)).toEqual({ a: 0, b: 1 })
  })
  it('keeps dots and names off each other', () => {
    const tops = swarm([0.5, 0.5, 0.5, 0.9], 100)
    expect(new Set(tops.slice(0, 3)).size).toBe(3)
    expect(tops[3]).toBe(0)
    // Hundreds of them stand closer, and still none on the edge because it ran out of room.
    const many = swarm(Array.from({ length: 600 }, (_, i) => (i % 97) / 97), 500)
    expect(Math.max(...many.map(Math.abs))).toBeLessThanOrEqual(42)
    expect(new Set(many.map((top, i) => `${i % 97} ${top}`)).size).toBe(600)
    expect(apart([10, 11, 100], 214)).toEqual([10, 27, 100])
    expect(apart([210, 212, 214], 214)).toEqual([180, 197, 214])
  })
  it('keeps a short name on one line and lets a long one break', () => {
    expect(unbroken('GPT-5.5 Pro')).toBe('GPT\u20115.5\u00a0Pro')
    expect(unbroken('feat/some-very-long-name')).toBe('feat/some-very-long-name')
  })
})

describe('edits that are alike', () => {
  const edit = (context: number, over: Partial<CohortObservation> = {}): CohortObservation => ({ sessionId: 's', provider: 'claude', project: 'api', timestamp: '2026-12-15T09:00:00', category: 'coding', model: 'x', costUSD: 1, costKnown: true, retries: 0, oneShot: true, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextProxyTokens: context, tokensReported: true, ...over })
  it('cuts them into three groups with as many in each and none in two', () => {
    const sizes = sizesOf([1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => edit(n * 1000)))!
    const inside = (n: number) => Object.values(sizes).filter(({ min, max }) => n >= (min ?? 0) && n <= (max ?? Infinity)).length
    expect(Array.from({ length: 9000 }, (_, n) => inside(n + 1)).every(count => count === 1)).toBe(true)
    expect(Object.values(sizes).map(({ min, max }) => [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(n => n * 1000 >= (min ?? 0) && n * 1000 <= (max ?? Infinity)).length)).toEqual([3, 3, 3])
  })
  it('has no groups where all are the same size, and leaves out what has none', () => {
    expect(sizesOf([edit(5), edit(5), edit(5)])).toBeNull()
    expect(sizesOf([])).toBeNull()
    expect(sizesOf([edit(0, { tokensReported: false }), ...[10, 20, 30].map(n => edit(n))])!.small.max).toBeGreaterThan(9)
  })
  it('adds up the edits of a session, and counts the ones without a price', () => {
    const [first, second] = sessionsBehind([edit(1), edit(1, { costUSD: 2 }), edit(1, { costUSD: 0, costKnown: false }), edit(1, { sessionId: 't', costUSD: 9 }), edit(1, { provider: 'codex' })])
    expect(first).toMatchObject({ sessionId: 't', cost: 9, edits: 1 })
    expect(second).toMatchObject({ sessionId: 's', provider: 'claude', cost: 3, edits: 3, unpriced: 1, day: '2026-12-15' })
  })
})
