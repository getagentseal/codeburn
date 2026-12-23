// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { EMPTY_FILTERS } from '../lib/investigation'
import { backState, EMPTY_NAV_HISTORY, forwardState, type NavState, pushState } from '../lib/navHistory'
import { chooseAhead, Place, useKept } from './place'

const START: NavState = { section: 'spend', period: 'week', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: 60 }

let ready = true, go: (patch: Partial<NavState>) => void, back: () => void, forward: () => void, move: (project: string) => void, draw: () => void

function Board({ name }: { name: string }) {
  const [by, setBy] = useKept('by', 'project')
  const [, again] = useState(0)
  draw = () => again(count => count + 1)
  if (!ready) return <p>Reading</p>
  return <>
    <p>{name} by {by}</p>
    <button onClick={() => setBy('model')}>Model</button>
    <button>Row, $4.{ready ? '10' : ''}</button>
    <button>Show</button><button>Show</button>
  </>
}

function Host() {
  const [state, setState] = useState(() => ({ nav: { ...START }, history: EMPTY_NAV_HISTORY })), [project, setProject] = useState('')
  const { nav } = state
  go = patch => act(() => setState(({ nav, history }) => ({ nav: { ...nav, ...patch }, history: pushState(history, nav, { ...nav, ...patch }) })))
  const to = (way: typeof backState) => () => act(() => setState(old => { const found = way(old.history, old.nav); return found ? { nav: found.state, history: found.history } : old }))
  back = to(backState); forward = to(forwardState)
  move = path => act(() => setProject(path))
  return (
    <Place on nav={nav} project={project}>
      <div className="ct">
        <header key={nav.section} className="cb-bar"><button onClick={back}>Back</button><input aria-label="search" /></header>
        <div key={`${nav.section}${project}`} className="body"><Board name={nav.section} /></div>
      </div>
    </Place>
  )
}

const body = () => document.querySelector<HTMLElement>('.body')!
const button = (name: string, nth = 0) => screen.getAllByRole('button', { name })[nth]!
const scroll = (top: number) => { body().scrollTop = top; fireEvent.scroll(body()) }

afterEach(() => { cleanup(); ready = true })

describe('a place in the history', () => {
  it('has what was chosen there, how far down one was and what had the focus', () => {
    render(<Host />)
    fireEvent.click(button('Model'))
    scroll(700)
    button('Show', 1).focus()
    go({ section: 'optimize' })
    expect([body().scrollTop, screen.queryByText('optimize by project') !== null]).toEqual([0, true])
    scroll(90)
    back()
    expect(screen.getByText('spend by model')).toBeTruthy()
    expect([body().scrollTop, document.activeElement]).toEqual([700, button('Show', 1)])
    forward()
    expect(screen.getByText('optimize by project')).toBeTruthy()
    expect(body().scrollTop).toBe(90)
  })

  it('starts other days at the top with the same choice, and has the old one on the way back', () => {
    render(<Host />)
    scroll(700)
    go({ period: 'month' })
    expect(body().scrollTop).toBe(0)
    fireEvent.click(button('Model'))
    go({ period: 'today' })
    expect(screen.getByText('spend by model')).toBeTruthy()
    back(); back()
    expect(screen.getByText('spend by project')).toBeTruthy()
    expect(body().scrollTop).toBe(700)
  })

  it('stays where it is when a list shows more or is sorted', () => {
    render(<Host />)
    scroll(700)
    go({ visibleCount: 120 })
    go({ sort: 'name' })
    expect(body().scrollTop).toBe(700)
  })

  it('waits for a page that is read again, but not once somebody does something', async () => {
    render(<Host />)
    scroll(700)
    button('Show', 1).focus()
    go({ section: 'optimize' })
    ready = false
    back()
    ready = true
    act(draw)
    await waitFor(() => expect(document.activeElement).toBe(button('Show', 1)))

    go({ section: 'optimize' })
    ready = false
    back()
    fireEvent.wheel(window)
    scroll(20)
    ready = true
    act(draw)
    await act(async () => { await Promise.resolve() })
    expect([body().scrollTop, document.activeElement]).toEqual([20, document.body])
  })

  it('leaves the focus on the way back where nothing on the page had it', () => {
    render(<Host />)
    go({ section: 'optimize' })
    go({ section: 'periods' })
    button('Back').focus()
    fireEvent.click(button('Back'))
    expect(document.activeElement).toBe(button('Back'))
    fireEvent.click(button('Back'))
    expect(document.activeElement).toBe(button('Back'))
  })

  it('starts anew in another project', () => {
    render(<Host />)
    fireEvent.click(button('Model'))
    scroll(700)
    move('/code/web')
    expect(screen.getByText('spend by project')).toBeTruthy()
    expect(body().scrollTop).toBe(0)
  })

  it('opens the next page on what was chosen for it', () => {
    render(<Host />)
    chooseAhead('by', 'branch')
    go({ section: 'optimize' })
    expect(screen.getByText('optimize by branch')).toBeTruthy()
    go({ section: 'periods' })
    expect(screen.getByText('periods by project')).toBeTruthy()
  })
})
