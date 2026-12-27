// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import { Ask, Remove, Row } from './parts'

beforeEach(() => setCurrentLocale('en'))
afterEach(cleanup)

function Names({ busy, onGone = () => {} }: { busy?: boolean; onGone?: (name: string) => void }) {
  const [names, setNames] = useState(['one', 'two', 'three'])
  return <section className="cb-tile"><input aria-label="New" />{names.map(name => <Row key={name} name={name}><Remove name={name} busy={busy} onRemove={() => { onGone(name); setNames(list => list.filter(other => other !== name)) }} /></Row>)}</section>
}
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }))

it('removes at the second click, and forgets the first when the focus goes', async () => {
  const gone = vi.fn()
  render(<Names onGone={gone} />)
  await press('Remove two')
  expect(gone).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('textbox'))
  await press('Remove two')
  expect(gone).not.toHaveBeenCalled()
  await press('Remove? two')
  expect(gone.mock.calls).toEqual([['two']])
})

it('goes on with the next row, then the one before, then the rest of the card', async () => {
  render(<Names />)
  for (const [name, next] of [['two', 'Remove three'], ['three', 'Remove one']]) {
    await press(`Remove ${name}`)
    await press(`Remove? ${name}`)
    expect(screen.getByRole('button', { name: next })).toHaveFocus()
  }
  await press('Remove one')
  await press('Remove? one')
  expect(screen.getByRole('textbox')).toHaveFocus()
})

it('keeps the focus, but does nothing, while another change is written', async () => {
  const gone = vi.fn()
  render(<Names busy onGone={gone} />)
  await press('Remove one')
  await press('Remove one')
  expect(gone).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Remove one' })).toHaveFocus()
})

function Asking({ onYes }: { onYes: () => void }) {
  const [asked, setAsked] = useState(false)
  return (
    <section className="cb-tile">
      <button type="button">Other</button>
      <div className="cb-item">
        <Row name="Laptop"><button type="button">Rename</button><button type="button" onClick={() => setAsked(true)}>Forget</button></Row>
        {asked && <Ask text="Forget the laptop?" yes="Forget it" onNo={() => setAsked(false)} onYes={() => { setAsked(false); onYes() }} />}
      </div>
    </section>
  )
}

it.each<[string, () => unknown, number]>([
  ['cancelled', () => press('Cancel'), 0],
  ['left with Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }), 0],
  ['answered', () => press('Forget it'), 1],
])('starts a question at Cancel, on the left, and gives the focus back when it is %s', async (_, end, times) => {
  const yes = vi.fn()
  render(<Asking onYes={yes} />)
  await press('Forget')
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  expect([...screen.getByRole('group').querySelectorAll('button')].map(button => button.textContent)).toEqual(['Cancel', 'Forget it'])
  await end()
  expect(screen.queryByRole('group')).toBeNull()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Forget' })).toHaveFocus())
  expect(yes).toHaveBeenCalledTimes(times)
})
