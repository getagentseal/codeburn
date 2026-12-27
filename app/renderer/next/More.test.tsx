// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { useCut } from './More'

afterEach(cleanup)

function List({ count, first }: { count: number; first: number }) {
  const [shown, more] = useCut('test.all', Array.from({ length: count }, (_, i) => `row ${i}`), first)
  return <section className="cb-tile"><button type="button">sort</button>{shown.map(name => <button key={name} type="button" className="row">{name}</button>)}{more}</section>
}
const rows = () => document.querySelectorAll('.row').length

it('leads to the whole list and back, and says how long it is', () => {
  render(<List count={1200} first={3} />)
  expect(rows()).toBe(3)
  const more = screen.getByRole('button', { name: 'Show all 1,200' })
  expect(more.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(more)
  expect(rows()).toBe(1200)
  fireEvent.click(screen.getByRole('button', { name: 'Show fewer', expanded: true }))
  expect(rows()).toBe(3)
})

it('never hides a single row, nor offers what is there already', () => {
  render(<><List count={4} first={3} /></>)
  expect([rows(), screen.queryByText(/^Show/)]).toEqual([4, null])
  cleanup()
  render(<List count={5} first={3} />)
  expect(rows()).toBe(3)
})

it('goes on with the first new row from the keyboard, and leaves the pointer alone', async () => {
  Element.prototype.scrollIntoView = vi.fn()
  const user = userEvent.setup()
  render(<List count={9} first={3} />)
  screen.getByText('Show all 9').focus()
  await user.keyboard('{Enter}')
  expect(document.activeElement!.textContent).toBe('row 3')
  screen.getByText('Show fewer').focus()
  await user.keyboard('{Enter}')
  expect(document.activeElement!.textContent).toBe('Show all 9')
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  await user.click(screen.getByText('Show all 9'))
  expect(document.activeElement!.textContent).toBe('Show fewer')
})
