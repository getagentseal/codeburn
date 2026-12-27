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

function Board({ ids, start, on = true, kept = true }: { ids: CardId[]; start: Layout; on?: boolean; kept?: boolean }) {
  const [layout, setLayout] = useState(start), [arranging, setArranging] = useState(on)
  return <CardBoard cards={ids.map(id => ({ id, card: <section className="cb-tile"><button type="button">open {id}</button></section> }))} layout={layout} kept={kept} onLayout={next => { onLayout(next); setLayout(next) }} arranging={arranging} onArranging={setArranging} />
}
const ALL: Layout = { order: CARDS, hidden: [] }
const show = (ids: CardId[] = ['chart', 'plans', 'savings', 'month'], start = ALL, on = true) => { const view = render(<Board ids={ids} start={start} on={on} />); lay(); return view }
const order = () => [...document.querySelectorAll('[data-card]')].map(slot => slot.getAttribute('data-card'))
const grab = (name: RegExp) => screen.getByRole('button', { name })
const said = () => screen.getByRole('status').textContent
const pointer = (type: string, x: number, y: number, over: { pointerId?: number; buttons?: number } = {}) => act(() => { window.dispatchEvent(Object.assign(new MouseEvent(type, { clientX: x, clientY: y, buttons: over.buttons ?? 1, bubbles: true }), { pointerId: over.pointerId ?? 0 })) })

beforeEach(() => { setCurrentLocale('en'); onLayout.mockClear() })
afterEach(cleanup)

describe('reading', () => {
  it('shows the cards in the kept order, without a way to move them', () => {
    show(['chart', 'plans', 'month'], { order: ['month', ...CARDS.filter(id => id !== 'month')], hidden: ['plans'] }, false)
    expect(order()).toEqual(['month', 'chart'])
    expect(screen.queryByRole('button', { name: /place/ })).toBeNull()
    expect(screen.getByText('open chart').closest('[inert]')).toBeNull()
  })

  it('offers the hidden cards that have something to show below the others, one click away', () => {
    show(['chart', 'flow', 'models'], FIRST_LAYOUT, false)
    expect(order()).toEqual(['chart'])
    expect([...screen.getByRole('group', { name: 'More cards' }).querySelectorAll('button')].map(button => button.textContent)).toEqual(['Where the cost went', 'Models compared'])
    fireEvent.click(screen.getByRole('button', { name: 'Show Models compared' }))
    expect(order()).toEqual(['chart', 'models'])
    expect(onLayout).toHaveBeenLastCalledWith({ order: CARDS, hidden: ['flow', 'hours'] })
    expect(document.activeElement).toBe(document.querySelector('[data-card=models]'))
    expect(said()).toBe('Models compared is shown')
    fireEvent.click(screen.getByRole('button', { name: 'Show Where the cost went' }))
    expect(screen.queryByRole('group', { name: 'More cards' })).toBeNull()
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
    show(undefined, FIRST_LAYOUT)
    expect(screen.queryByRole('button', { name: 'Original layout' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Hide This month' }))
    fireEvent.click(screen.getByRole('button', { name: 'Original layout' }))
    expect(onLayout).toHaveBeenLastCalledWith(FIRST_LAYOUT)
    expect(order()).toEqual(['chart', 'plans', 'savings', 'month'])
  })
})

describe('leaving the mode', () => {
  const bar = () => { const button = document.createElement('button'); button.setAttribute('data-arrange', ''); document.body.append(button); return button }

  it.each([['Done', () => fireEvent.click(screen.getByRole('button', { name: 'Done' }))], ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })]])('with %s gives the focus back to the button in the bar', (_, leave) => {
    const button = bar()
    show()
    ;(_ === 'Done' ? screen.getByRole('button', { name: 'Done' }) : grab(/^This month/)).focus()
    leave()
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    expect(document.activeElement).toBe(button)
    button.remove()
  })

  it('works with Escape from anywhere, after an open menu', () => {
    const menu = document.createElement('div')
    menu.className = 'cb-menu'
    document.body.append(menu)
    show()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
    menu.remove()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
  })

  it('has the focus on Done after the original layout is back', () => {
    show(['chart', 'plans'], { order: CARDS, hidden: ['month'] })
    screen.getByRole('button', { name: 'Original layout' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'Original layout' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Done' }))
  })

  it('does not claim a layout is saved that is not', () => {
    render(<Board ids={['chart', 'plans']} start={FIRST_LAYOUT} kept={false} />)
    expect(document.querySelector('.cb-arrange-bar p')!.textContent).toContain("couldn't be saved")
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

  it('follows only the finger that took the card', () => {
    show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    const held = order()
    pointer('pointermove', 220, 20, { pointerId: 7 })
    pointer('pointerup', 220, 20, { pointerId: 7 })
    expect(order()).toEqual(held)
    expect(onLayout).not.toHaveBeenCalled()
    pointer('pointerup', 20, 20)
    expect(onLayout).toHaveBeenCalledTimes(1)
  })

  it('puts the card down when the button was let go where nobody told', () => {
    show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    pointer('pointermove', 220, 20, { buttons: 0 })
    expect(document.querySelector('.held')).toBeNull()
    expect(onLayout).toHaveBeenCalledTimes(1)
  })

  it('keeps nothing for a card that went away with new numbers', () => {
    const view = show()
    fireEvent.pointerDown(grab(/^This month/), { button: 0, clientX: 10, clientY: 60 })
    pointer('pointermove', 20, 20)
    view.rerender(<Board ids={['chart', 'plans', 'savings']} start={FIRST_LAYOUT} />)
    pointer('pointerup', 20, 20)
    expect(onLayout).not.toHaveBeenCalled()
    expect(said()).toBe('')
    expect(order()).toEqual(['chart', 'plans', 'savings'])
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
