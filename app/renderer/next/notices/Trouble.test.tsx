// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { ErrorBoundary } from '../../components/ErrorBoundary'
import { IdeScopePicker } from '../../components/IdeScopePicker'
import { ToastHost } from '../../components/ToastHost'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { dismissToast, showToast } from '../../lib/toast'
import type { CliError, UpdateStatus } from '../../lib/types'
import { About } from './About'
import { Crash, RetryContext, Stale } from './Trouble'

const { bridge } = vi.hoisted(() => ({ bridge: {} as Record<string, unknown> }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))
const host = vi.hoisted(() => ({ mac: true }))
vi.mock('../../lib/platform', async orig => ({ ...await orig<typeof import('../../lib/platform')>(), isMacPlatform: () => host.mac }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const write = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  stored.clear()
  stored.set('codeburn.design', 'next')
  host.mac = true
  setCurrentLocale('en')
  for (const key of Object.keys(bridge)) delete bridge[key]
  Object.assign(bridge, { platform: 'darwin', openExternal: vi.fn().mockResolvedValue(undefined), getUpdateStatus: vi.fn().mockResolvedValue(null), setIdeScope: vi.fn().mockResolvedValue(undefined) })
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } })
  write.mockClear()
})
afterEach(() => { cleanup(); act(() => dismissToast()); setCurrentLocale('en'); vi.useRealTimers() })

describe('a page without an answer', () => {
  const failed = (error: Partial<CliError>, retry: (() => void) | null = vi.fn()) => {
    const view = render(<RetryContext.Provider value={retry}><CliErrorPanel error={{ kind: 'nonzero', message: 'secret reason', ...error } as CliError} /></RetryContext.Provider>)
    return { ...view, title: screen.getByRole('heading', { level: 2 }).textContent, said: document.querySelector('.says')!.textContent }
  }

  it.each<[string, Partial<CliError>, string, string]>([
    ['the command is missing', { kind: 'not-found' }, "CodeBurn's command can't be found", 'This window reads your usage with the codeburn command. Install it, then try again.npm i -g codeburnCopy'],
    ['the engine is missing', { kind: 'not-found', stage: 'bundled-missing' } as Partial<CliError>, "CodeBurn can't reach its engine", 'Quit CodeBurn and open it again. If it keeps happening, install it again from codeburn.app.'],
    ['the engine is blocked', { kind: 'not-found', stage: 'bundled-denied' } as Partial<CliError>, "CodeBurn can't reach its engine", 'Security software may be blocking it. Allow CodeBurn there, then quit and open it again. If it keeps happening, install it again from codeburn.app.'],
    ['the files may not be read', { message: 'EACCES: permission denied, open x' }, 'CodeBurn may not read these files', 'In System Settings open Privacy & Security, then Full Disk Access, and turn on CodeBurn. Then try again.'],
    ['the first reading goes on', { kind: 'timeout', cold: true } as Partial<CliError>, 'Your history is still being read', 'The first time can take a few minutes. The numbers appear here once it is done.'],
    ['anything else', { kind: 'bad-json' }, "Your usage couldn't be read", 'So there are no numbers to show here. Your files are still there and nothing was changed.The reason given was: secret reason'],
  ])('says what happened and what to do when %s', (_, error, title, said) => {
    const shown = failed(error)
    expect(shown.title).toBe(title)
    expect(shown.said).toBe(said)
  })

  it('sends nobody to settings their system does not have', () => {
    host.mac = false
    expect(failed({ message: 'permission denied' }).said).toBe('Give your user account the right to read the folders of your AI tools. Then try again.')
  })

  it('reads again, and offers it only where that is possible', () => {
    const retry = vi.fn()
    failed({ kind: 'bad-json' }, retry)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalledTimes(1)
    cleanup()
    failed({ kind: 'bad-json' }, null)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('copies the command to install', async () => {
    failed({ kind: 'not-found' })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await settle()
    expect(write).toHaveBeenCalledWith('npm i -g codeburn')
  })

  it('looks as before in the design of before', () => {
    stored.delete('codeburn.design')
    const { container } = render(<CliErrorPanel error={{ kind: 'nonzero', message: 'boom' } as CliError} />)
    expect(container.querySelector('.cb')).toBeNull()
    expect(container.querySelector('.panel')).not.toBeNull()
  })
})

describe('a page that stopped working', () => {
  const Broken = () => { throw new Error('no such field') }
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it('keeps the bar, says why, and has a report to copy', async () => {
    const log = quiet()
    render(<ErrorBoundary fallback={(error, stack) => <Crash page="Plans" error={error} stack={stack} />}><Broken /></ErrorBoundary>)
    log.mockRestore()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Plans')
    expect(screen.getByText('This page stopped working')).toBeInTheDocument()
    expect(screen.getByText('The rest of CodeBurn goes on working and nothing was changed. Reload the page, or open another one.')).toBeInTheDocument()
    expect(screen.getByText('The reason given was: no such field')).toBeInTheDocument()
    expect(document.querySelector('details')).not.toHaveAttribute('open')
    fireEvent.click(within(document.querySelector('details')!).getByText('Copy'))
    await settle()
    expect(write.mock.calls[0][0]).toMatch(/^Error: no such field\n[^]*Broken[^]*\nCodeBurn \d+\.\d+\.\d+\S*, darwin$/)
  })

  it('reloads', () => {
    const reload = vi.fn(), before = window.location
    vi.stubGlobal('location', { ...before, reload })
    render(<Crash page="Plans" error={new Error('x')} stack={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload the page' }))
    expect(reload).toHaveBeenCalled()
    vi.stubGlobal('location', before)
  })

  it('stays the card of before without a new one', () => {
    const log = quiet()
    const { container } = render(<ErrorBoundary><Broken /></ErrorBoundary>)
    log.mockRestore()
    expect(container.querySelector('.error-boundary .error-card')).not.toBeNull()
  })
})

describe('the About window', () => {
  function Home() {
    const [open, setOpen] = useState(false)
    return <div className="win"><button type="button" onClick={() => setOpen(true)}>Open</button>{open && <About onClose={() => setOpen(false)} />}</div>
  }
  const open = async (status: Partial<UpdateStatus> | null = null) => {
    bridge.getUpdateStatus = vi.fn().mockResolvedValue(status)
    render(<Home />)
    const button = screen.getByRole('button', { name: 'Open' })
    button.focus(); fireEvent.click(button)
    await settle()
    return screen.getByRole('dialog')
  }

  it('takes the focus, leaves nothing behind it in reach, and gives the focus back', async () => {
    const dialog = await open()
    expect(dialog).toHaveFocus()
    expect(document.querySelector('.win')).toHaveAttribute('inert')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('.win')).not.toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
  })

  it('closes with its button and with a click beside it, not with one inside', async () => {
    const dialog = await open()
    fireEvent.click(dialog)
    expect(screen.getByRole('dialog')).toBe(dialog)
    fireEvent.click(dialog.parentElement!)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    fireEvent.click(document.querySelector('.cb-notice-about .cb-square')!)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each<[string, Partial<UpdateStatus> | null, string]>([
    ['the latest version', { currentVersion: '0.9.29', latestVersion: '0.9.29', updateAvailable: false }, "You're on the latest version"],
    ['no answer', null, 'Unable to check right now'],
    ['a newer one', { currentVersion: '0.9.29', latestVersion: '0.9.30', updateAvailable: true, tag: 'desktop-v0.9.30' }, 'CodeBurn 0.9.30 is available. Download'],
  ])('says only when asked that there is %s', async (_, status, said) => {
    const dialog = await open(status)
    expect(within(dialog).getByRole('status')).toBeEmptyDOMElement()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check for updates' }))
    expect(within(dialog).getByRole('status').textContent!.trim()).toContain(said)
  })

  it('leaves updates to a store that does them, and opens links outside', async () => {
    const dialog = await open({ storeManaged: true } as Partial<UpdateStatus>)
    expect(within(dialog).queryByRole('button', { name: 'Check for updates' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'GitHub' }))
    expect(bridge.openExternal).toHaveBeenCalledWith('https://github.com/getagentseal/codeburn')
  })
})

describe('what came of a press', () => {
  it('stands in a place that is there before, and goes by itself', () => {
    vi.useFakeTimers()
    render(<ToastHost />)
    const place = screen.getByRole('status')
    expect(place).toBeEmptyDOMElement()
    act(() => showToast('Saved'))
    expect(screen.getByRole('status')).toBe(place)
    expect(place).toHaveTextContent('Saved')
    expect(place.querySelector('svg')).toBeNull()
    act(() => showToast('Not saved', 'error'))
    expect(place.textContent).toBe('Not saved')
    expect(place.querySelector('svg')).not.toBeNull()
    act(() => { vi.advanceTimersByTime(3500) })
    expect(place).toBeEmptyDOMElement()
  })
})

describe('a page whose own numbers are from before', () => {
  it('says so with the reason, and reads again on a click', () => {
    const retry = vi.fn()
    render(<RetryContext.Provider value={retry}><Stale error={{ kind: 'timeout', message: 'timed out' }} /></RetryContext.Provider>)
    expect(screen.getByRole('status').textContent).toMatch(/^The last update didn't work. These numbers are from an earlier one. The reason given was: .+ Try again$/)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })
})

describe('the focus and the keys', () => {
  it('goes to the bar when the button that had it goes away', () => {
    const page = (failed: boolean) => <RetryContext.Provider value={() => {}}><div className="cb-bar"><button type="button">Filter</button></div>{failed && <CliErrorPanel error={{ kind: 'timeout', message: 'x' }} />}</RetryContext.Provider>
    const view = render(page(true))
    screen.getByRole('button', { name: 'Try again' }).focus()
    view.rerender(page(false))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Filter' }))
    // Nobody was on it: the focus stays where it is.
    view.rerender(page(true))
    screen.getByRole('button', { name: 'Filter' }).blur()
    view.rerender(page(false))
    expect(document.activeElement).toBe(document.body)
  })

  it('stay with the About window: no shortcut turns the page behind it', async () => {
    const heard = vi.fn(), onClose = vi.fn()
    document.addEventListener('keydown', heard)
    const view = render(<About onClose={onClose} />)
    await settle()
    fireEvent.keyDown(document.activeElement!, { key: '2', metaKey: true })
    expect(heard).not.toHaveBeenCalled()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
    heard.mockClear()
    fireEvent.keyDown(document.body, { key: '2', metaKey: true })
    expect(heard).toHaveBeenCalledTimes(1)
    document.removeEventListener('keydown', heard)
  })
})

describe('the projects of an editor', () => {
  const scope = { workspace: true, label: 'codeburn' }

  it('are a group of the filter, with the same two choices', () => {
    render(<IdeScopePicker scope={scope} />)
    const [here, all] = screen.getAllByRole('radio')
    expect(here).toHaveAttribute('aria-checked', 'true')
    expect(here).toHaveTextContent('codeburn')
    fireEvent.click(all)
    expect(bridge.setIdeScope).toHaveBeenCalledWith(false)
  })

  it('are not there without a folder, and the menu of before stays in the design of before', () => {
    const { container, unmount } = render(<IdeScopePicker scope={{ workspace: false, label: null }} />)
    expect(container).toBeEmptyDOMElement()
    unmount()
    stored.delete('codeburn.design')
    const before = render(<IdeScopePicker scope={scope} />)
    expect(screen.queryByRole('radio')).toBeNull()
    expect(before.container.querySelector('#ide-scope, button')).not.toBeNull()
  })
})

it.each(LOCALES)('has every text in %s', async code => {
  setCurrentLocale(code)
  const errors = [{ kind: 'not-found' }, { kind: 'not-found', stage: 'bundled-missing' }, { kind: 'not-found', stage: 'bundled-denied' }, { kind: 'nonzero', message: 'permission denied' }, { kind: 'timeout', cold: true }, { kind: 'bad-json' }] as CliError[]
  render(<>{errors.map((error, i) => <CliErrorPanel key={i} error={{ ...error, message: error.message ?? 'x' }} />)}<Crash page="x" error={new Error('x')} stack={null} /><About onClose={() => {}} /></>)
  await settle()
  expect(document.body.textContent).not.toMatch(/next\.|shell\.|shared\.|\{\w+\}|[\u2013\u2014]/)
})
