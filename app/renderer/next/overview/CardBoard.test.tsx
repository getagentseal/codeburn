// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import { CardBoard } from './CardBoard'
import { CARDS, FIRST_LAYOUT, type CardId, type Layout } from './layout'

const onLayout = vi.fn<(layout: Layout) => void>()
let boxes = new Map<Element, { left: number; top: number; width: number; height: number }>()

/** Cards of 100 by 50, three in a row. */
function lay() {
  boxes = new Map([...document.querySelectorAll('[data-card]')].map((slot, i) => [slot, { left: i % 3 * 100, top: Math.floor(i / 3) * 50, width: 100, height: 50 }]))
}
const boxOf = (element: Element) => boxes.get(element) ?? { left: 0, top: 0, width: 1000, height: 200 }
for (const [name, side] of [['offsetLeft', 'left'], ['offsetTop', 'top'], ['offsetWidth', 'width'], ['offsetHeight', 'height']] as const) {
  Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get(this: HTMLElement) { return boxOf(this)[side] } })
}
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1000 })
HTMLElement.prototype.getBoundingClientRect = function () { const { left, top, width, height } = boxOf(this); return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } }

function Board({ ids, start, on = true }: { ids: CardId[]; start: Layout; on?: boolean }) {
  const [layout, setLayout] = useState(start), [arranging, setArranging] = useState(on)
  return <CardBoard cards={ids.map(id => ({ id, card: <section className="cb-tile"><button type="button">open {id}</button></section> }))} layout={layout} onLayout={next => { onLayout(next); setLayout(next) }} arranging={arranging} onArranging={setArranging} />
}
const show = (ids: CardId[] = ['chart', 'plans', 'savings', 'month'], start = FIRST_LAYOUT, on = true) => { const view = render(<Board ids={ids} start={start} on={on} />); lay(); return view }
const order = () => [...document.querySelectorAll('[data-card]')].map(slot => slot.getAttribute('data-card'))
const grab = (name: RegExp) => screen.getByRole('button', { name })
const said = () => screen.getByRole('status').textContent
const pointer = (type: string, x: number, y: number) => act(() => { window.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true })) })

beforeEach(() => { setCurrentLocale('en'); onLayout.mockClear() })
afterEach(cleanup)

describe('reading', () => {
  it('shows the cards in the kept order, without a way to move them', () => {
    show(['chart', 'plans', 'month'], { order: ['month', ...CARDS.filter(id => id !== 'month')], hidden: ['plans'] }, false)
    expect(order()).toEqual(['month', 'chart'])
    expect(screen.queryByRole('button', { name: /place/ })).toBeNull()
    expect(screen.getByText('open chart').closest('[inert]')).toBeNull()
  })

  it('leads back when every card is hidden', () => {
    show(['chart', 'month'], { order: CARDS, hidden: ['chart', 'month'] }, false)
    fireEvent.click(screen.getByRole('button', { name: 'Arrange cards' }))
    expect(screen.getByRole('button', { name: 'Show Cost over time' })).toBeTruthy()
  })
})

describe('arranging with the keyboard', () => {
  it('moves a card with the arrows, keeps the focus on it and says where it is', () => {
    show()
    grab(/^Plans and limits, place 2 of 4/).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(order()).toEqual(['chart', 'savings', 'plans', 'month'])
    expect(document.activeElement).toBe(grab(/^Plans and limits, place 3 of 4/))
    expect(said()).toBe('Plans and limits, place 3 of 4')
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(order()).toEqual(['chart', 'savings', 'month', 'plans'])
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(onLayout).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(order()).toEqual(['plans', 'chart', 'savings', 'month'])
  })

  it('leaves the cards that have nothing to show where they were', () => {
    show(['chart', 'month', 'hours'])
    grab(/^Cost by time of day/).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    const { order: kept } = onLayout.mock.calls[0]![0]
    expect(kept.filter(id => id !== 'hours')).toEqual(CARDS.filter(id => id !== 'hours'))
    expect(kept.indexOf('hours')).toBe(kept.indexOf('month') - 1)
  })

  it('hides a card, goes on to the next one, and shows it again in its old place', () => {
    show()
    grab(/^Plans and limits/).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' })
    expect(order()).toEqual(['chart', 'savings', 'month'])
    expect(said()).toBe('Plans and limits is hidden')
    expect(document.activeElement).toBe(grab(/^Ways to spend less, place/))
    fireEvent.click(screen.getByRole('button', { name: 'Show Plans and limits' }))
    expect(order()).toEqual(['chart', 'plans', 'savings', 'month'])
    expect(document.activeElement).toBe(grab(/^Plans and limits, place/))
  })

  it('ends with Escape, and nothing in a card can be reached meanwhile', () => {
    show()
    expect(screen.getByText('open chart').closest('[inert]')).toBeTruthy()
    grab(/^Cost over time/).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
  })

  it('offers the original layout only when it differs', () => {
    show()
    expect(screen.queryByRole('button', { name: 'Original layout' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Hide This month' }))
    fireEvent.click(screen.getByRole('button', { name: 'Original layout' }))
    expect(onLayout).toHaveBeenLastCalledWith(FIRST_LAYOUT)
    expect(order()).toEqual(['chart', 'plans', 'savings', 'month'])
  })
})

describe('arranging with the pointer', () => {
  it('makes room while a card is over another one and keeps the order when it is let go', () => {
    show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    expect(order()).toEqual(['month', 'chart', 'plans', 'savings'])
    expect(onLayout).not.toHaveBeenCalled()
    pointer('pointerup', 20, 20)
    expect(onLayout).toHaveBeenCalledTimes(1)
    expect(onLayout.mock.calls[0]![0].order.slice(0, 3)).toEqual(['computers', 'month', 'chart'])
    expect(said()).toBe('This month, place 1 of 4')
  })

  it.each([
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['a lost pointer', () => pointer('pointercancel', 20, 20)],
  ])('puts everything back with %s and stays in the mode', (_, stop) => {
    show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    stop()
    expect(order()).toEqual(['chart', 'plans', 'savings', 'month'])
    pointer('pointermove', 220, 20)
    pointer('pointerup', 220, 20)
    expect(onLayout).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
  })

  it('does nothing for a plain click or another button', () => {
    show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 12, 61)
    pointer('pointerup', 12, 61)
    fireEvent.pointerDown(grab(/^This month/), { button: 2, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    expect(order()).toEqual(['chart', 'plans', 'savings', 'month'])
    expect(onLayout).not.toHaveBeenCalled()
  })
})
