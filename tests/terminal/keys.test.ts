import { describe, expect, it } from 'vitest'

import type { Data } from '../../src/terminal/data/data.js'
import { periodView } from '../../src/terminal/data/period.js'
import { planViews } from '../../src/terminal/data/plans.js'
import { FULL_CHARACTERS, type Screen } from '../../src/terminal/draw/screen.js'
import { createTheme } from '../../src/terminal/draw/theme.js'
import { frame, shownState } from '../../src/terminal/frame.js'
import type { Input } from '../../src/terminal/io/input.js'
import { InputParser } from '../../src/terminal/io/input.js'
import { actionFor } from '../../src/terminal/keys.js'
import { type Action, initialState, reduce, type State } from '../../src/terminal/state.js'
import { at, fullData, NOW, payload, SESSIONS } from './fixture.js'

/// Presses keys the way the running program does: each one acts on the frame the one before it left.
class Window {
  state: State
  readonly effects: Action[] = []
  constructor(change: Partial<State> = {}, private readonly width = 120, private readonly height = 34, public data: Data = fullData()) { this.state = { ...initialState(), ...change } }
  get screen(): Screen { return frame(this.state, this.data, { width: this.width, height: this.height, theme: createTheme('ember', 'full', null), chars: FULL_CHARACTERS, now: NOW, plans: planViews(this.data.plans, NOW), mouse: true }) }
  get text(): string { return this.screen.text().join('\n') }
  get status(): string { return this.screen.text().at(-1)! }
  send(input: Input): this {
    const action = actionFor(input, shownState(this.state, this.width, this.height), this.screen, this.data)
    if (action?.do === 'effect') this.effects.push(action)
    if (action) this.state = reduce(this.state, action)
    return this
  }
  press(...keys: string[]): this {
    for (const key of keys) { const parser = new InputParser(); for (const input of [...parser.feed(Buffer.from(key)), ...parser.settle()]) this.send(input) }
    return this
  }
  /// Clicks the place whose tip this is.
  click(tip: string): this {
    const spot = [...this.screen.clicks].reverse().find(click => click.tip === tip)
    if (!spot) throw new Error(`no "${tip}" among: ${this.screen.clicks.map(click => click.tip).join(' | ')}`)
    return this.send({ kind: 'mouse', what: 'press', x: spot.x, y: spot.y })
  }
}
const UP = '\x1b[A', DOWN = '\x1b[B', RIGHT = '\x1b[C', LEFT = '\x1b[D', ESCAPE = '\x1b', ENTER = '\r', BACKSPACE = '\x7f'

describe('the keys', () => {
  it('open every page and every period', () => {
    const window = new Window()
    expect(['i', 's', 'e', 'l', 'o', 'c'].map(key => window.press(key).state.page)).toEqual(['live', 'sessions', 'breakdown', 'plans', 'optimize', 'compare'])
    window.press('s')
    expect(['2', '3', '4', '5', '6', '1'].map(key => window.press(key).state.period)).toEqual(['week', '30days', 'month', 'all', 'lifetime', 'today'])
    expect([window.press(RIGHT).state.period, window.press(LEFT, LEFT).state.period]).toEqual(['week', 'lifetime'])
  })

  it('go back step by step, through what was open and where it was scrolled', () => {
    const window = new Window({ period: 'week' }).press('s', '/', 'login', ESCAPE)
    expect(window.state).toMatchObject({ page: 'sessions', overlay: null })
    expect(window.press('b').state).toMatchObject({ page: 'overview', period: 'week' })
    expect(window.press('b').state.page).toBe('overview')
  })

  it('walk through a list, open a row and find the way back to it', () => {
    const window = new Window({ page: 'sessions' }).press(DOWN)
    expect(window.status).toMatch(/^ 2 of 4: /)
    window.press('j', 'j', 'j', 'j')
    expect(window.status).toMatch(/^ 4 of 4: /)
    expect(window.press('g').status).toMatch(/^ 1 of 4: /)
    expect(window.press('G', ENTER).state.overlay).toMatchObject({ kind: 'session', key: 'a atlas' })
    expect(window.press(ESCAPE).status).toMatch(/^ 4 of 4: /)
  })

  it('stay on their row when a new one comes in above it', () => {
    const window = new Window({ page: 'sessions' }).press(DOWN, DOWN), chosen = window.state.selected!.id
    const today = periodView('today', payload({ sessions: [...SESSIONS, { id: 'new', title: 'Just started', project: 'atlas', model: 'Opus 4.8', start: at(18, 15, 30), cost: 0.2 }] }))!
    window.data = { ...window.data, periods: { ...window.data.periods, today } }
    expect(window.status).toMatch(/^ 4 of 5: /)
    expect(window.press(ENTER).state.overlay).toEqual({ kind: 'session', key: chosen })
  })

  it('tell the two parts of a session apart that worked in two folders', () => {
    const today = periodView('today', payload({ sessions: [{ id: 'a', title: 'One', project: 'atlas', model: 'Opus 4.8', start: at(18, 12), cost: 1 }, { id: 'a', title: 'Two', project: 'harbor', model: 'Opus 4.8', start: at(18, 11), cost: 9 }] }))!
    const window = new Window({ page: 'sessions' }, 120, 34, fullData({ periods: { today } })).press(DOWN, ENTER)
    expect(window.state.overlay).toEqual({ kind: 'session', key: 'a harbor' })
    expect(window.text).toContain('Two')
  })

  it('keep showing the row they chose when they move on to its details', () => {
    const window = new Window({ page: 'sessions' }, 160, 45).press(DOWN, 'G')
    expect(window.press('\t').state.selected!.list).not.toBe('sessions-table')
    expect(window.state.pick).toBe('a atlas')
    expect(window.text).toContain('Step 0 of the map view')
    const findings = new Window({ page: 'optimize' }).press(DOWN, '\t')
    expect(findings.state.finding).toBe('outliers')
  })

  it('scroll with the row they are on', () => {
    const window = new Window({ page: 'breakdown', tab: 'model' }, 80, 20)
    window.press(...Array<string>(8).fill('j'))
    expect(window.screen.clicks.some(click => click.row?.id === window.state.selected?.id && click.row?.list === window.state.selected?.list)).toBe(true)
  })

  it('reach every list of a page with Tab', () => {
    const window = new Window({}, 160, 50), lists = new Set<string>()
    for (let i = 0; i < 14; i++) lists.add(window.press('\t').state.selected!.list)
    expect([...lists]).toEqual([...new Set(window.screen.clicks.flatMap(click => click.row ? [click.row.list] : []))])
  })

  it('read a long finding to its end', () => {
    const window = new Window({ page: 'optimize' }, 112, 20).press('\t', '\t', ' ', ' ', ' ')
    expect(window.text).toContain('Then edit.')
  })
})

describe('typing', () => {
  it('goes into the open field and nowhere else', () => {
    const window = new Window().press('/', 'q', 'l', 'o', 'g')
    expect(window.state).toMatchObject({ page: 'overview', overlay: { kind: 'find', text: 'qlog' } })
    expect(window.effects).toEqual([])
    window.press(BACKSPACE, '\x15', 'login')
    expect(window.state.overlay).toMatchObject({ text: 'login' })
    expect(window.press(ENTER).state.overlay).toMatchObject({ kind: 'session', key: 'd atlas' })
  })

  it('filters the sessions, letters of any language included', () => {
    const window = new Window({ page: 'sessions' }).click('Search titles, projects, models and tools').press('地', '図')
    expect(window.text).toContain('1 session')
    expect(window.press(ENTER, 'q').effects).toEqual([{ do: 'effect', effect: { run: 'quit' } }])
  })

  it('opens the row the arrows chose, without leaving the field first', () => {
    const window = new Window({ page: 'sessions' }).click('Search titles, projects, models and tools').press('a', DOWN, DOWN), chosen = window.state.selected!.id
    expect(window.press(ENTER).state.overlay).toEqual({ kind: 'session', key: chosen })
  })

  it('goes on when an answer comes in meanwhile', () => {
    const window = new Window().press('/', 'ma')
    window.state = reduce(window.state, { do: 'say', message: 'Limits read.' })
    expect(window.press('p').state).toMatchObject({ page: 'overview', overlay: { kind: 'find', text: 'map' } })
  })

  it('never takes pasted text for keys', () => {
    const window = new Window().press('\x1b[200~qrf\x1b[201~')
    expect(window.effects).toEqual([])
    expect(window.press('/', '\x1b[200~fix\nlogin\x1b[201~').state.overlay).toMatchObject({ text: 'fix login' })
  })
})

describe('an empty today', () => {
  it('leads to the 7 days it shows instead', () => {
    const idle = payload({ sessions: [] })
    idle.current.calls = idle.overview!.total.calls = 0
    const window = new Window({}, 120, 34, fullData({ periods: { ...fullData().periods, today: periodView('today', idle)! } }))
    expect(window.text).toContain('these are the last 7 days')
    expect(window.click('Go to Sessions').state).toMatchObject({ page: 'sessions', period: 'week' })
  })
})

describe('the mouse', () => {
  it('shows what it clicks, whatever the keys had chosen', () => {
    const window = new Window({ page: 'sessions' }, 160).press(DOWN, DOWN, DOWN), first = window.screen.clicks.find(click => click.row?.list === window.state.selected!.list)!
    window.send({ kind: 'mouse', what: 'press', x: first.x, y: first.y })
    expect(window.state).toMatchObject({ pick: first.row!.id, selected: null })
  })

  it('opens, goes back and closes', () => {
    const window = new Window().click('30 days').click('Go to Sessions')
    expect(window.state).toMatchObject({ page: 'sessions', period: '30days' })
    expect(window.click('One step back').state.page).toBe('overview')
    window.click('Colors')
    expect(window.state.overlay).toEqual({ kind: 'menu', menu: 'theme' })
    expect(window.send({ kind: 'mouse', what: 'press', x: 1, y: 10 }).state).toMatchObject({ overlay: null, page: 'overview' })
  })

  it('shows the full name of what it is on, and scrolls only the list it is on', () => {
    const window = new Window({ page: 'overview' }, 120, 34), list = window.screen.wheels.find(wheel => wheel.last > 0)
    const row = window.screen.clicks.find(click => click.tip.includes('harbor-with-a-long-name'))!
    expect(window.send({ kind: 'mouse', what: 'move', x: row.x, y: row.y }).status).toContain('harbor-with-a-long-name')
    if (list) expect(Object.keys(window.send({ kind: 'mouse', what: 'wheelDown', x: list.x, y: list.y }).state.scroll)).toEqual([list.list])
  })

  it('narrows the sessions to one bar of the chart, and lets go of it again', () => {
    const window = new Window({}, 160, 50), bar = window.screen.clicks.find(click => click.action?.do === 'go' && click.action.bucket === 11)!
    window.send({ kind: 'mouse', what: 'press', x: bar.x, y: bar.y })
    expect(window.state).toMatchObject({ page: 'sessions', bucket: 11 })
    expect(window.click('Remove this filter').state.bucket).toBeNull()
  })
})

describe('what changes something', () => {
  it('only names the fix that is chosen', () => {
    expect(new Window({ page: 'optimize' }).press('f').effects).toEqual([{ do: 'effect', effect: { run: 'applyFix', finding: 'read-edit-ratio' } }])
    expect(new Window({ page: 'optimize', finding: 'outliers' }).press('f').effects).toEqual([])
    expect(new Window().press('f').effects).toEqual([])
  })

  it('does nothing behind an open box', () => {
    const window = new Window({ page: 'optimize' }).press('?', 'f', 'x', 'v')
    expect(window.effects).toEqual([])
    expect(window.state.overlay).toEqual({ kind: 'help' })
  })
})

describe('a small window', () => {
  it('says why a page does not open instead of doing nothing', () => {
    expect(new Window({}, 48, 40).press('s').status).toContain('Make the window wider')
    expect(new Window({}, 120, 12).press('s').status).toContain('Make the window taller')
  })
})
