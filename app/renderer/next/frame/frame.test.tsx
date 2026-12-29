// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { projectScopeOptions } from '../../components/ProjectScopePicker'
import type { DailyHistoryEntry, DateRange } from '../../lib/types'
import { placeNames } from '../compare/days'
import { ReadContext } from '../history'
import { HistoryContext, ViewBar } from './Bar'
import { DateMenu } from './DateMenu'
import { lastDayOf, rangeText, shiftMonths, viewText } from './dates'
import type { Filters } from './FilterMenu'
import { Segments } from './Segments'
import { Sidebar } from './Sidebar'

const mocks = vi.hoisted(() => ({ getUnfilteredProjects: vi.fn(), getProjectFilter: vi.fn(), companionStatus: vi.fn(async () => ({ supported: false })), openExternal: vi.fn(), startRecap: vi.fn(async (_scope?: string) => 'http://127.0.0.1:4748') }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const stored = new Map<string, string>()
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value) },
  removeItem: (key: string) => { stored.delete(key) },
}
vi.stubGlobal('localStorage', storage)

const NOW = new Date(2026, 11, 22, 12)
const dayName = (year: number, month: number, day: number) => new Date(year, month - 1, day).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
const used = (date: string, cost: number) => ({ date, cost } as DailyHistoryEntry)

beforeEach(() => {
  stored.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mocks.getUnfilteredProjects.mockResolvedValue({ projects: [{ name: 'site', path: '/w/site', cost: 3, sessions: 2 }, { name: 'api', path: '/w/api', cost: 9, sessions: 2 }] })
  mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: [] })
})
afterEach(() => { vi.useRealTimers() })

describe('the dates under the title', () => {
  it('names the exact days, with the year only where it is needed', () => {
    expect(viewText('week', null, NOW)).toBe('Dec 15 to Dec 22')
    expect(viewText('month', null, NOW)).toBe('Dec 1 to Dec 22')
    expect(viewText('today', null, NOW)).toBe('Tuesday, December 22')
    expect(viewText('week', { from: '2025-12-30', to: '2026-01-02' }, NOW)).toBe('Dec 30, 2025 to Jan 2, 2026')
    expect(rangeText({ from: '2025-02-03', to: '2025-02-03' }, NOW)).toContain('2025')
    expect(viewText('lifetime', null, NOW)).not.toContain('1970')
  })

  it('counts months across a year and a leap day', () => {
    expect([shiftMonths('2026-01', -1), shiftMonths('2026-12', 1), lastDayOf('2028-02'), lastDayOf('2026-02')]).toEqual(['2025-12', '2027-01', '2028-02-29', '2026-02-28'])
  })
})

describe('DateMenu', () => {
  const open = (value: DateRange | null = null, daily: DailyHistoryEntry[] = []) => {
    const onSelect = vi.fn()
    const view = render(<DateMenu value={value} daily={daily} onSelect={onSelect} />)
    return { onSelect, ...view, day: (y: number, m: number, d: number) => screen.getByRole('button', { name: dayName(y, m, d) }) }
  }

  it('takes two days in either order', () => {
    const { onSelect, day } = open()
    fireEvent.click(day(2026, 12, 9))
    expect(onSelect).not.toHaveBeenCalled()
    expect(day(2026, 12, 9)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(day(2026, 11, 30))
    expect(onSelect).toHaveBeenCalledWith({ from: '2026-11-30', to: '2026-12-09' })
  })

  it('never offers a day that has not come yet', () => {
    const { day } = open()
    expect(day(2026, 12, 22)).toBeEnabled()
    expect(day(2026, 12, 23)).toBeDisabled()
    const forward = screen.getByRole('button', { name: 'Next month' })
    expect(forward).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(forward)
    expect(day(2026, 12, 22)).toBeInTheDocument()
    expect(screen.queryByText('January 2027')).toBeNull()
  })

  it('shows how much each day was used, and nothing on a day without use', () => {
    const { day } = open(null, [used('2026-12-10', 40), used('2026-12-11', 20), used('2026-12-12', 0)])
    const bar = (d: number) => day(2026, 12, d).querySelector('s')?.style.getPropertyValue('--v')
    expect([bar(10), bar(11), bar(12), bar(13)]).toEqual(['100%', '50%', undefined, undefined])
  })

  it('offers no day that is still to be read', () => {
    const history = { from: new Date(2026, 9, 14).getTime(), version: 1, reading: null, isFirstTime: true }
    render(<ReadContext.Provider value={history}><DateMenu value={{ from: '2026-10-20', to: '2026-10-21' }} daily={[]} onSelect={vi.fn()} /></ReadContext.Provider>)
    expect(screen.getByRole('button', { name: dayName(2026, 10, 14) })).toBeEnabled()
    expect(screen.getByRole('button', { name: dayName(2026, 10, 13) })).toBeDisabled()
  })

  it('starts on the last chosen day, or today', () => {
    const start = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-autofocus]')?.dataset.day
    expect(start(open({ from: '2026-08-02', to: '2026-08-20' }).container)).toBe('2026-08-20')
    expect(start(open().container)).toBe('2026-12-22')
  })

  it('has its quick ranges right', () => {
    const { onSelect } = open()
    for (const name of ['Yesterday', 'Last week', 'Last month', 'Last 90 days']) fireEvent.click(screen.getByRole('button', { name }))
    expect(onSelect.mock.calls.map(([range]) => `${range.from} ${range.to}`)).toEqual(['2026-12-21 2026-12-21', '2026-12-14 2026-12-20', '2026-11-01 2026-11-30', '2026-09-24 2026-12-22'])
  })

  it('walks with the arrow keys, over the end of a month, never past today', async () => {
    const { container } = open({ from: '2026-11-02', to: '2026-11-03' })
    const reachable = () => [...container.querySelectorAll<HTMLElement>('[data-day][tabindex="0"]')].map(el => el.dataset.day)
    const press = async (key: string) => {
      fireEvent.keyDown(container.querySelector('[data-day][tabindex="0"]')!, { key })
      await act(async () => { await new Promise(done => requestAnimationFrame(() => done(null))) })
    }
    expect(reachable()).toEqual(['2026-11-03'])
    for (let i = 0; i < 5; i++) await press('ArrowUp')
    expect(reachable()).toEqual(['2026-09-29'])
    expect(document.activeElement).toHaveAttribute('data-day', '2026-09-29')
    for (let i = 0; i < 20; i++) await press('ArrowDown')
    expect(reachable()).toEqual(['2026-12-22'])
  })

  it('keeps a day to start from on screen when the months change', () => {
    const { container } = open()
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
    expect(container.querySelectorAll('[data-day][tabindex="0"]')).toHaveLength(1)
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    expect(container.querySelectorAll('[data-day][tabindex="0"]')).toHaveLength(1)
  })
})

function filters(more: Partial<Filters> = {}): Filters {
  return {
    provider: 'all', providerOptions: [{ value: 'all', label: 'All providers' }, { value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex', muted: true }], onProvider: vi.fn(),
    account: null, onAccount: vi.fn(), project: null, onProject: vi.fn(), scope: 'local', scopeLocked: false, onScope: vi.fn(), ...more,
  }
}
const bar = (more: Partial<Filters> = {}, props: Partial<Parameters<typeof ViewBar>[0]> = {}) => (
  <ViewBar title="Sessions" dated period="week" onPeriod={() => {}} range={null} onRange={() => {}} daily={[]} filters={filters(more)} {...props} />
)

describe('the top bar', () => {
  // First of all that open this menu: the list is kept for as long as the app runs.
  it('asks for the projects only when their menu opens', async () => {
    render(bar())
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    expect(mocks.getUnfilteredProjects).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(await screen.findByRole('radio', { name: 'api' })).toBeInTheDocument()
    expect(mocks.getUnfilteredProjects).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search projects' }))
  })

  it('keeps a period closed until it is read, and says why', () => {
    const { rerender } = render(<ReadContext.Provider value={{ from: null, version: 0, reading: null, isFirstTime: true }}>{bar()}</ReadContext.Provider>)
    expect(['30 days', 'Month', '6 months', 'All'].map(name => screen.getByRole<HTMLButtonElement>('button', { name }).disabled)).toEqual([false, false, true, true])
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('title', 'Opens as soon as it is read')
    rerender(<ReadContext.Provider value={{ from: new Date(1970, 0, 1).getTime(), version: 2, reading: null, isFirstTime: false }}>{bar()}</ReadContext.Provider>)
    expect(screen.getByRole('button', { name: 'All' })).toBeEnabled()
  })

  it('marks the period, and none of them while own dates are chosen', () => {
    const onPeriod = vi.fn()
    const { rerender } = render(bar({}, { onPeriod }))
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '6 months' }))
    expect(onPeriod).toHaveBeenCalledWith('all')
    rerender(bar({}, { range: { from: '2026-12-01', to: '2026-12-04' } }))
    expect(within(screen.getByRole('group', { name: 'Period' })).getAllByRole('button').filter(el => el.getAttribute('aria-pressed') === 'true')).toEqual([])
    expect(screen.getByRole('button', { name: 'Choose date range' })).toHaveAttribute('data-on')
    expect(screen.getAllByText('Dec 1 to Dec 4')).toHaveLength(1)
  })

  it('names no dates and offers none on a page with dates of its own', () => {
    render(bar({}, { dated: false, sub: 'Tuesday' }))
    expect(screen.getByText('Tuesday')).toBeInTheDocument()
    expect(screen.queryByText(/ to /)).toBeNull()
    expect(screen.queryByRole('group', { name: 'Period' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Choose date range' })).toBeNull()
    for (const name of ['Projects', 'Tools']) expect(screen.getByRole('button', { name })).toBeInTheDocument()
  })

  it('goes back and forward only where there is something to go to', () => {
    const history = { canBack: true, canForward: false, onBack: vi.fn(), onForward: vi.fn() }
    render(<HistoryContext.Provider value={history}>{bar()}</HistoryContext.Provider>)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(history.onBack).toHaveBeenCalledOnce()
    const forward = screen.getByRole('button', { name: 'Forward' })
    expect(forward).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('aria-disabled', 'false')
  })

  it('names every filter that is on and takes each off by itself', () => {
    const on = filters({
      provider: 'claude', account: 'b', accounts: { selectedId: 'b', options: [{ id: 'b', label: 'Work', path: '/b' }] }, project: { name: 'site', path: '/w/site' }, scope: 'combined',
    })
    render(<ViewBar title="Sessions" dated period="week" onPeriod={() => {}} range={null} onRange={() => {}} daily={[]} filters={on} />)
    for (const name of ['Claude', 'Work', 'site', 'All computers']) fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` }))
    expect(on.onProvider).toHaveBeenCalledWith('all')
    expect(on.onAccount).toHaveBeenCalledWith('')
    expect(on.onProject).toHaveBeenCalledWith(null)
    expect(on.onScope).toHaveBeenCalledWith('local')
  })

  it('shows no account and no computers on a page that follows neither', () => {
    render(bar({ account: 'b', scope: 'combined', onAccount: undefined, onScope: undefined }))
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
    const groups = () => screen.getAllByRole('radiogroup').map(el => el.getAttribute('aria-label'))
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    expect(groups()).toEqual(['Tool'])
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(groups()).toEqual(['Project'])
  })

  it('never shows an inner name on a chip', () => {
    render(bar({ provider: 'gemini-cli', account: 'claude-config:a81f3c' }))
    expect(screen.getAllByRole('button', { name: /^Remove/ }).map(el => el.textContent)).toEqual(['Gemini Cli', 'Claude account'])
  })

  it('hands the focus on when a chip goes: to the next one, then to the menu', () => {
    const Page = () => {
      const [provider, setProvider] = useState('claude')
      const [scope, setScope] = useState<'local' | 'combined'>('combined')
      return bar({ provider, onProvider: setProvider, scope, onScope: setScope })
    }
    render(<Page />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Claude' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove All computers' }))
    fireEvent.click(document.activeElement!)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tools' }))
  })

  it('marks the menu whose filter is on', () => {
    const marked = () => ['Projects', 'Tools'].filter(name => screen.getByRole('button', { name }).hasAttribute('data-on'))
    const { rerender } = render(bar())
    expect(marked()).toEqual([])
    rerender(bar({ provider: 'claude' }))
    expect(marked()).toEqual(['Tools'])
    rerender(bar({ account: 'b' }))
    expect(marked()).toEqual(['Tools'])
    rerender(bar({ project: { name: 'site', path: '/w/site' } }))
    expect(marked()).toEqual(['Projects'])
    rerender(bar({ scope: 'combined' }))
    expect(marked()).toEqual(['Projects'])
    // Said by a chip, but not chosen here.
    rerender(bar({ scope: 'combined', scopeElsewhere: true }))
    expect(marked()).toEqual([])
  })

  it('shows no chips while nothing is filtered', () => {
    render(bar())
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
  })
})

describe('Segments', () => {
  it('moves its knob under the chosen one and hides it when there is none', () => {
    const left = vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return this.textContent === 'B' ? 40 : 2 })
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(38)
    const pick = (value: 'a' | 'b' | null) => <Segments label="Kind" options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} value={value} onChange={() => {}} />
    const { container, rerender } = render(pick('a'))
    const knob = container.querySelector('i')!
    expect([knob.hidden, knob.style.transform, knob.style.width]).toEqual([false, 'translateX(2px)', '38px'])
    rerender(pick('b'))
    expect(knob.style.transform).toBe('translateX(40px)')
    rerender(pick(null))
    expect(knob.hidden).toBe(true)
    left.mockRestore(); width.mockRestore()
  })

  it('takes a second line when there are more than five tabs, and only then', () => {
    const look = (count: number, look?: 'small' | 'tabs') => render(<Segments label="Kind" look={look} options={Array.from({ length: count }, (_, i) => ({ value: `${i}`, label: `Name ${i}` }))} value="0" onChange={() => {}} />).container.firstElementChild!.className
    expect([look(5, 'tabs'), look(6, 'tabs'), look(6, 'small'), look(6)]).toEqual(['cb-segments tabs', 'cb-segments tabs wrap', 'cb-segments small', 'cb-segments'])
  })
})

describe('the menus of projects and tools', () => {
  const search = () => screen.getByRole('searchbox', { name: 'Search projects' })
  const openProjects = async () => { fireEvent.click(screen.getByRole('button', { name: 'Projects' })); await screen.findByRole('radio', { name: 'api' }) }
  const openTools = () => { fireEvent.click(screen.getByRole('button', { name: 'Tools' })) }

  it('goes from the search field to the first project with down, and chooses it with Enter', async () => {
    const onProject = vi.fn()
    render(bar({ onProject }))
    await openProjects()
    fireEvent.change(search(), { target: { value: 'sit' } })
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onProject).toHaveBeenCalledWith({ name: 'site', path: '/w/site', label: 'site' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await openProjects()
    fireEvent.change(search(), { target: { value: 'sit' } })
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'site' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(onProject).toHaveBeenCalledOnce()
  })

  it('says so where a page follows the account only in part', () => {
    const accounts = { selectedId: null, options: [{ id: 'b', label: 'Work', path: '/b' }] }
    const { rerender } = render(bar({ accounts }))
    openTools()
    expect(screen.queryByText(/still show all accounts/)).toBeNull()
    rerender(bar({ accounts, accountInPart: true }))
    expect(screen.getByText(/still show all accounts/)).toBeInTheDocument()
  })

  it('chooses a tool, a project and the computers, and closes after each', async () => {
    const chosen = { onProvider: vi.fn(), onProject: vi.fn(), onScope: vi.fn() }
    render(bar(chosen))
    const choose = (name: string | RegExp) => { fireEvent.click(screen.getByRole('radio', { name })); expect(screen.queryByRole('dialog')).toBeNull() }
    openTools()
    choose(/Codex/)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tools' }))
    await openProjects()
    choose('api')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Projects' }))
    await openProjects()
    choose('All computers')
    expect(chosen.onProvider).toHaveBeenCalledWith('codex')
    expect(chosen.onProject).toHaveBeenCalledWith({ name: 'api', path: '/w/api', label: 'api' })
    expect(chosen.onScope).toHaveBeenCalledWith('combined')
  })

  it('finds a project by its name', async () => {
    render(bar())
    await openProjects()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search projects' }), { target: { value: 'sit' } })
    const projects = within(screen.getByRole('radiogroup', { name: 'Project' }))
    expect(projects.getAllByRole('radio').map(el => el.textContent)).toEqual(['site'])
  })

  it('names a project as the pages do, with more of its path only where two share a name', () => {
    const rows = ['/work/api', '/home/me/play/api', '/work/web'].map((path, i) => ({ name: path, path, cost: 9 - i, sessions: 2 }))
    expect(projectScopeOptions(rows as never, { project: [], exclude: [] }, placeNames).map(option => option.label)).toEqual(['work/api', 'play/api', 'web'])
  })

  it('says why other computers cannot be added while projects are filtered', async () => {
    render(bar({ scopeLocked: true }))
    await openProjects()
    expect(screen.queryByRole('radio', { name: 'All computers' })).toBeNull()
    expect(screen.getByText(/^Paired computers send totals/)).toBeInTheDocument()
  })

  it('offers accounts only when there are some, and in an editor its own places', () => {
    const { rerender } = render(bar({ onProject: undefined, host: <p>This workspace</p> }))
    openTools()
    expect(screen.queryByRole('radiogroup', { name: 'Claude account' })).toBeNull()
    openTools()
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.getByText('This workspace')).toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: 'Project' })).toBeNull()
    // No workspace is open: only the computers are left, and the button says so.
    rerender(bar({ onProject: undefined }))
    expect(screen.queryByRole('button', { name: 'Projects' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Computers' })).toBeInTheDocument()
    rerender(bar({ onProject: undefined, scopeElsewhere: true }))
    expect(screen.queryByRole('button', { name: 'Computers' })).toBeNull()
  })

  it('takes the focus, moves with the arrows inside a group, and gives it back on Escape', async () => {
    const user = userEvent.setup({ advanceTimers: () => {} })
    render(bar())
    openTools()
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'All tools' }))
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: /Codex/ }))
    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Claude' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tools' }))
  })

  it('stands behind its button for the Tab key', async () => {
    const user = userEvent.setup({ advanceTimers: () => {} })
    render(<>{bar()}<input aria-label="after" /></>)
    const button = screen.getByRole('button', { name: 'Tools' })
    openTools()
    await user.keyboard('{Tab}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'after' }))
    openTools()
    await user.keyboard('{Shift>}{Tab}{/Shift}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(button)
    await openProjects()
    await user.keyboard('{Tab}')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'All projects' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('stands under its button, inside the window, and follows it when the bar changes', async () => {
    const watched: Array<{ run: () => void; on: Element[] }> = []
    vi.stubGlobal('ResizeObserver', class {
      on: Element[] = []
      constructor(run: () => void) { watched.push({ run, on: this.on }) }
      observe(el: Element) { this.on.push(el) }
      disconnect() {}
    })
    const rect = vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect')
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(484)
    const at = (left: number) => { rect.mockReturnValue({ left, right: left + 80, bottom: 40 } as DOMRect) }
    try {
      at(236)
      const { container } = render(bar())
      await openProjects()
      const { style } = screen.getByRole('dialog')
      expect([style.left, style.top, style.maxHeight]).toEqual(['236px', '46px', `${window.innerHeight - 54}px`])
      at(900)
      watched.find(({ on }) => on.includes(container.querySelector('.cb-bar')!))!.run()
      expect(style.left).toBe(`${980 - 484}px`)
      at(-300)
      fireEvent(window, new Event('resize'))
      expect(style.left).toBe('8px')
    } finally {
      rect.mockRestore(); width.mockRestore(); vi.unstubAllGlobals(); vi.stubGlobal('localStorage', storage)
    }
  })

  it('closes on a click beside it', async () => {
    render(<>{bar()}<p>beside</p></>)
    await openProjects()
    fireEvent.mouseDown(screen.getByText('beside'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes when the focus goes elsewhere, and leaves it there', async () => {
    render(<>{bar()}<input aria-label="elsewhere" /></>)
    await openProjects()
    const other = screen.getByRole('textbox', { name: 'elsewhere' })
    act(() => other.focus())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(other)
  })
})

describe('the sidebar', () => {
  const show = (refreshed = { lastSuccessAt: NOW.getTime() - 5_000 as number | null, savedAt: null as number | null, refreshing: false }) => {
    const onNavigate = vi.fn(), onRefresh = vi.fn()
    return { onNavigate, onRefresh, ...render(<Sidebar active="models" onNavigate={onNavigate} refreshed={refreshed} onRefresh={onRefresh} />) }
  }

  it('reaches every page and marks the open one', () => {
    const { onNavigate, container } = show()
    const pages = [...container.querySelectorAll<HTMLElement>('.cb-page:not(.quiet)')]
    pages.forEach(page => fireEvent.click(page))
    expect(onNavigate.mock.calls.map(([id]) => id)).toEqual(['today', 'overview', 'spend', 'sessions', 'pullRequests', 'optimize', 'compare', 'results', 'plans', 'plugins', 'settings'])
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('title', expect.stringMatching(/T$/))
    expect(pages.every(page => page.querySelector('svg'))).toBe(true)
    expect(screen.getByRole('button', { name: 'Results' }).title).toMatch(/^Results\W+(Ctrl\+)?E$/)
    expect(container.querySelectorAll('[aria-current=page]')).toHaveLength(1)
    // Models is a view of Breakdown.
    expect(screen.getByRole('button', { name: 'Breakdown' })).toHaveAttribute('aria-current', 'page')
  })

  it('says whose app it is, with the logo in either width', () => {
    const { container } = show()
    const brand = container.querySelector('.cb-brand')!
    expect(brand.textContent).toBe('CodeBurn')
    expect(brand.querySelector('img')!.getAttribute('src')).toMatch(/flame/)
  })

  it('plays the recap again, whenever there is one', async () => {
    const { rerender } = show()
    expect(screen.queryByRole('button', { name: 'Play my recap' })).toBeNull()
    rerender(<Sidebar active="models" onNavigate={vi.fn()} recap={{ year: 2026, scope: 'combined' }} refreshed={{ lastSuccessAt: null, savedAt: null, refreshing: false }} onRefresh={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Play my recap' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Your 2026 with AI is ready' })).getByRole('button', { name: 'Play my recap' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mocks.startRecap).toHaveBeenCalledWith('combined')
    expect(screen.getByRole('button', { name: 'Play my recap' })).not.toBeNull()
  })

  it('says how old the numbers are and refreshes them', () => {
    const { onRefresh } = show()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh, refreshed 5s ago' }))
    expect(onRefresh).toHaveBeenCalledOnce()
  })

  it('tells a time the way the pages do', () => {
    show({ lastSuccessAt: null, savedAt: new Date(new Date().setHours(17, 5, 0, 0)).getTime(), refreshing: false })
    expect(document.querySelector('.next-refresh')!.textContent).toBe('as of 17:05')
  })

  it('turns its icon while numbers load', () => {
    const { container } = show({ lastSuccessAt: null, savedAt: null, refreshing: true })
    expect(container.querySelector('.next-refresh .cb-spin')).not.toBeNull()
    expect(show().container.querySelector('.cb-spin')).toBeNull()
  })

  it('never calls numbers fresh that were not loaded', () => {
    show({ lastSuccessAt: null, savedAt: null, refreshing: false })
    expect(screen.getByRole('button', { name: 'Refresh, not refreshed yet' })).toBeInTheDocument()
  })

  it('stays narrow once made narrow, with a name on every icon', async () => {
    const { unmount } = show()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    unmount()
    const { container } = show()
    expect(container.querySelector('nav')).toHaveClass('narrow')
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'Pull requests' })).toBeInTheDocument()
    await waitFor(() => expect(stored.get('codeburn.sidebarCollapsed')).toBeTruthy())
  })
})
