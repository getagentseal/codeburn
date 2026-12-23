// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CARDS, FIRST_LAYOUT, isFirst, keepLayout, movedBeside, readLayout, widthsOf, type CardId } from './layout'

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) } })
const KEY = 'codeburn.overviewCards'
beforeEach(() => stored.clear())

describe('the widths of the cards', () => {
  it('are the ones of the first design in the first order', () => {
    expect(widthsOf(CARDS)).toEqual([6, 4, 2, 4, 2, 3, 3, 6, 3, 3])
  })

  it('leave no hole, whatever the order and whatever is hidden', () => {
    let seed = 7
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
    for (let i = 0; i < 3000; i++) {
      const cards = [...CARDS].map(id => ({ id, at: random() })).sort((a, b) => a.at - b.at).map(({ id }) => id).slice(0, 1 + Math.floor(random() * CARDS.length))
      let row = 0
      for (const width of widthsOf(cards)) {
        expect(width).toBeGreaterThanOrEqual(2)
        row += width
        expect(row).toBeLessThanOrEqual(6)
        if (row === 6) row = 0
      }
      expect(row).toBe(0)
    }
  })

  it('share a row evenly and give a card alone the whole line', () => {
    expect(widthsOf(['plans', 'month'])).toEqual([3, 3])
    expect(widthsOf(['changes', 'savings'])).toEqual([3, 3])
    expect(widthsOf(['month', 'flow', 'plans'])).toEqual([6, 6, 6])
    expect(widthsOf([])).toEqual([])
  })
})

describe('the kept layout', () => {
  it('comes back as it was left, and the first one is not kept', () => {
    const layout = { order: movedBeside(CARDS, 'flow', 'chart', 'before'), hidden: ['plans'] as CardId[] }
    expect(keepLayout(layout)).toBe(true)
    expect(readLayout()).toEqual(layout)
    expect(isFirst(layout)).toBe(false)
    keepLayout({ order: CARDS, hidden: [...FIRST_LAYOUT.hidden].reverse() })
    expect(stored.has(KEY)).toBe(false)
    expect(readLayout()).toEqual(FIRST_LAYOUT)
  })

  it('keeps that somebody shows every card, and what an earlier version kept', () => {
    keepLayout({ order: CARDS, hidden: [] })
    expect(readLayout()).toEqual({ order: CARDS, hidden: [] })
  })

  it('says when it could not be saved', () => {
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
    expect(keepLayout({ order: CARDS, hidden: ['plans'] })).toBe(false)
    set.mockRestore()
  })

  it('drops what it does not know and puts a new card where it belongs', () => {
    stored.set(KEY, JSON.stringify({ order: ['hours', 'gone', 'hours', 'chart', 'savings'], hidden: ['gone', 'hours'] }))
    const { order, hidden } = readLayout()
    expect([...order].sort()).toEqual([...CARDS].sort())
    expect(order.indexOf('plans')).toBe(order.indexOf('chart') + 1)
    expect(order.indexOf('hours')).toBeLessThan(order.indexOf('chart'))
    expect(hidden).toEqual(['hours'])
  })

  it.each(['{', 'null', '3', '{"order":5,"hidden":{"a":1}}', '[]'])('is the first one when it is damaged: %s', text => {
    stored.set(KEY, text)
    expect(readLayout()).toEqual(FIRST_LAYOUT)
  })
})

describe('moving', () => {
  it('puts a card beside another, on either side', () => {
    const order: CardId[] = ['chart', 'plans', 'month']
    expect(movedBeside(order, 'month', 'chart', 'before')).toEqual(['month', 'chart', 'plans'])
    expect(movedBeside(order, 'chart', 'plans', 'after')).toEqual(['plans', 'chart', 'month'])
    expect(movedBeside(order, 'plans', 'chart', 'after')).toEqual(order)
  })
})
