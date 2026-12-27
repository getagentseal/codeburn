// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Polled } from '../../hooks/usePolled'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { CliError, CompanionUpdateStatus, HistoryState, MenubarPayload, UpdateStatus } from '../../lib/types'
import { ReadContext } from '../history'
import type { NoticesProps } from './list'
import { Notices } from './Notices'

const { bridge, push } = vi.hoisted(() => ({ bridge: {} as Record<string, unknown>, push: { update: (_: unknown) => {}, companions: (_: unknown) => {} } }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const NOW = new Date(2026, 11, 22, 18).getTime(), TODAY = '2026-12-22'
const day = (cost: number, tokens = 0) => ({ date: TODAY, cost, inputTokens: tokens, outputTokens: 0 })
const answer = (over: Partial<MenubarPayload> = {}, today = day(5)) => ({ current: {}, history: { daily: [today] }, ...over }) as unknown as MenubarPayload
const polled = (over: Partial<Polled<MenubarPayload>> = {}): Polled<MenubarPayload> => ({ data: answer(), dataKey: 'week', error: null, loading: false, switching: false, lastSuccessAt: NOW, refresh: vi.fn(), ...over }) as Polled<MenubarPayload>
const failure: CliError = { kind: 'bad-json', message: 'unexpected end of file' }
const reading = (indexedFiles: number, totalFiles = 3310) => answer({ hydration: { complete: false, indexedFiles, totalFiles } } as Partial<MenubarPayload>)
const update = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({ currentVersion: '0.9.29', latestVersion: '0.9.30', updateAvailable: true, tag: 'desktop-v0.9.30', install: 'available', ...over }) as UpdateStatus
const companions = (over: Partial<CompanionUpdateStatus> = {}): CompanionUpdateStatus => ({ state: 'available', version: '0.9.29', behind: ['cli'], steps: {}, ...over }) as CompanionUpdateStatus
const refused = companions({ state: 'error', behind: ['cli', 'menubar'], steps: { menubar: { state: 'done', to: '0.9.29' }, cli: { state: 'error', code: 'permission', message: 'npm may not write there.', command: 'sudo npm install -g codeburn@0.9.29' } } } as Partial<CompanionUpdateStatus>)

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
async function show(props: Partial<NoticesProps> = {}) {
  const all: NoticesProps = { overview: polled(), news: null, provider: 'all', section: 'overview', from: new Date(2026, 11, 22, 17, 40).getTime(), ready: true, onRetry: vi.fn(), onNavigate: vi.fn(), ...props }
  const tree = (next: Partial<NoticesProps> = {}) => <><div className="cb-bar"><nav><button type="button">Back</button></nav><button type="button">Bar</button></div><Notices {...all} {...next} /></>
  const view = render(tree())
  await settle()
  return { ...all, ...view, again: async (next: Partial<NoticesProps>) => { view.rerender(tree(next)); await settle() } }
}
const lines = () => [...document.querySelectorAll('.cb-notice')].map(line => line.querySelector('p')!.textContent)
const shown = () => lines()[0]
const heard = () => [...screen.getByRole('status').children].map(line => line.textContent)
const press = async (name: string) => { const button = screen.getByRole('button', { name }); button.focus(); fireEvent.click(button); await settle() }
const over = (value: number, kind = 'usd') => stored.set('codeburn.dailyBudget', JSON.stringify({ kind, value }))

beforeEach(() => {
  stored.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  for (const key of Object.keys(bridge)) delete bridge[key]
  Object.assign(bridge, {
    platform: 'darwin', arch: 'arm64',
    openExternal: vi.fn().mockResolvedValue(undefined),
    getUpdateStatus: vi.fn().mockResolvedValue(null), onUpdateStatus: (listen: typeof push.update) => { push.update = listen; return () => {} },
    downloadUpdate: vi.fn(), installUpdate: vi.fn(),
    getCompanionUpdate: vi.fn().mockResolvedValue(null), onCompanionUpdate: (listen: typeof push.companions) => { push.companions = listen; return () => {} },
    updateCompanions: vi.fn(),
  })
})
afterEach(() => { cleanup(); setCurrentLocale('en'); vi.useRealTimers() })

describe('a refresh that failed', () => {
  it('says from when the numbers are and why, and tries again', async () => {
    const { onRetry } = await show({ overview: polled({ error: failure }) })
    expect(shown()).toBe("The last update didn't work. These numbers are from 17:40.The reason given was: unexpected end of file")
    expect(document.querySelector('.cb-notice')).not.toHaveClass('alert')
    await press('Try again')
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('names the day when it was another one, and claims no time it does not know', async () => {
    const { again } = await show({ overview: polled({ error: failure }), from: new Date(2026, 11, 20, 9, 5).getTime() })
    expect(shown()).toMatch(/These numbers are from .*20.*\./)
    await again({ overview: polled({ error: failure }), from: null })
    expect(shown()).toMatch(/^The last update didn't work\. These numbers are from an earlier one\./)
  })

  it('stays while the next try runs, and only then says it is over', async () => {
    const { again, onRetry } = await show({ overview: polled({ error: failure }) })
    await again({ overview: polled({ loading: true }) })
    expect(shown()).toMatch(/^The last update didn't work/)
    await press('Try again')
    expect(onRetry).not.toHaveBeenCalled()
    await again({ overview: polled() })
    expect(lines()).toEqual(['The numbers are up to date again.'])
    expect(heard()).toEqual(['The numbers are up to date again.'])
    await press('Dismiss')
    expect(lines()).toEqual([])
  })

  it('leaves the focus on the line when its button goes with the fault', async () => {
    const { again } = await show({ overview: polled({ error: failure }) })
    await press('Try again')
    await again({ overview: polled({ loading: true }) })
    await again({ overview: polled() })
    expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveFocus()
  })

  it('is not told about another period that is read for the first time', async () => {
    const { again } = await show({ overview: polled({ error: failure }) })
    await again({ overview: polled({ dataKey: 'month', loading: true }) })
    expect(lines()).toEqual([])
  })

  it('calls a first reading that goes on by its name, with the numbers of before', async () => {
    await show({ overview: polled({ error: { kind: 'timeout', message: 'timed out', cold: true } }) })
    expect(lines()).toEqual(['Your history is still being read, which can take a few minutes. Until then these numbers are from 17:40.'])
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('speaks for the two pages that show these numbers, leaves the others alone, and a page without numbers', async () => {
    const { again } = await show({ overview: polled({ error: failure }), section: 'today' })
    expect(lines()).toHaveLength(1)
    await again({ overview: polled({ error: failure }), section: 'sessions' })
    expect(lines()).toEqual([])
    await again({ overview: polled({ data: null, error: failure }) })
    expect(lines()).toEqual([])
  })
})

describe('numbers that are not complete', () => {
  it('says how far the history is, with the share as a bar, and when all of it is there', async () => {
    const { again } = await show({ overview: polled({ data: reading(1204) }) })
    expect(shown()).toBe('Reading your history: 1,204 of 3,310 files. You can go on, older days fill in as it reads.')
    expect(document.querySelector<HTMLElement>('.cb-meter i')!.style.getPropertyValue('--v')).toMatch(/^36\.37/)
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    await again({ overview: polled({ data: reading(2000) }) })
    expect(shown()).toMatch(/2,000 of 3,310/)
    expect(heard()).toEqual([expect.stringMatching(/1,204 of 3,310/)])
    await again({ overview: polled() })
    expect(lines()).toEqual(['All of your history is read.'])
    expect(document.body).toHaveFocus()
  })

  it('says how much of the older days is read during the first reading', async () => {
    const at = (history: Partial<HistoryState>) => ({ from: 1, version: 1, isFirstTime: true, reading: { from: 0, done: 3e9, total: 12e9 }, ...history })
    const tree = (history: HistoryState) => <ReadContext.Provider value={history}><Notices overview={polled({ data: reading(3, 9) })} news={null} provider="all" section="sessions" from={NOW} ready onRetry={() => {}} onNavigate={() => {}} /></ReadContext.Provider>
    const view = render(tree(at({})))
    await settle()
    expect(shown()).toBe('Reading your history: 3 GB of 12 GB. You can go on, older days fill in as it reads.')
    expect(document.querySelector<HTMLElement>('.cb-notice .cb-meter i')!.style.getPropertyValue('--v')).toBe('25%')

    view.rerender(tree(at({ isFirstTime: false, reading: null })))
    expect(shown()).toBe('Reading your history: 3 of 9 files. You can go on, older days fill in as it reads.')
  })

  it('claims an end only when the answer says so', async () => {
    const { again } = await show({ overview: polled({ data: reading(1204) }) })
    await again({ overview: polled({ data: reading(3310) }) })
    expect(lines()).toEqual([])
    await again({ overview: polled({ data: reading(1204) }) })
    await again({ overview: polled({ data: null, loading: true }) })
    expect(shown()).toMatch(/1,204/)
    await again({ overview: polled({ data: null, error: failure }) })
    expect(lines()).toEqual([])
  })

  it('takes the partial answer that is kept beside whole numbers', async () => {
    await show({ overview: polled({ degraded: reading(10) }) })
    expect(shown()).toMatch(/^Reading your history: 10 of/)
  })

  it('says when tools could not be read, before how far the history is, on every page', async () => {
    const { again, onRetry } = await show({ section: 'plans', overview: polled({ data: answer({ ...reading(10), stale: true } as Partial<MenubarPayload>) }) })
    expect(lines()).toEqual(["Some of your tools couldn't be read just now. You see what was saved before, so recent work may be missing."])
    await press('Try again')
    expect(onRetry).toHaveBeenCalled()
    await again({ overview: polled() })
    expect(lines()).toEqual(['All of your tools could be read again.'])
    await again({ overview: polled(), section: 'settings' })
    expect(lines()).toEqual([])
  })

  it('drops what is over once nobody looks', async () => {
    const { again } = await show({ overview: polled({ data: reading(1) }) })
    await again({ overview: polled() })
    expect(lines()).toEqual(['All of your history is read.'])
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    hidden.mockRestore()
    expect(lines()).toEqual([])
  })
})

describe('the daily budget', () => {
  it.each([
    [6.4, day(5), 'all', null],
    [6.25, day(5), 'all', 'Today is at 80% of your daily budget: $5.00 of $6.25.'],
    [5, day(5), 'all', 'Today is over your daily budget: $5.00 of $5.00.'],
    [5, day(5), 'claude', 'Today is over your daily budget: $5.00 of $5.00.'],
    [2, { ...day(5), date: '2026-12-21' }, 'all', null],
  ])('of $%s', async (value, today, provider, said) => {
    over(value)
    await show({ provider, overview: polled({ data: answer({}, today) }) })
    expect(shown() ?? null).toBe(said)
    if (said) expect(document.querySelector('.cb-notice')!.classList.contains('alert')).toBe(said.includes('over'))
  })

  it('is marked as an estimate where the numbers say so', async () => {
    over(5)
    const current = { providerDetails: [{ id: 'grok', label: 'Grok Build', cost: 5, estimatedCostUSD: 2 }] }
    const { again } = await show({ overview: polled({ data: answer({ current, overview: { total: { from: TODAY, to: TODAY } } } as never) }) })
    expect(shown()).toBe('Today is over your daily budget: ~$5.00 of $5.00.')
    // Thirty days with an estimate in them say nothing about today.
    await again({ overview: polled({ data: answer({ current, overview: { total: { from: '2026-11-23', to: TODAY } } } as never) }) })
    expect(shown()).toBe('Today is over your daily budget: $5.00 of $5.00.')
  })

  it('in tokens is only compared when every tool is shown', async () => {
    over(1000, 'tokens')
    const data = answer({}, day(0, 1500))
    const { again } = await show({ overview: polled({ data }) })
    expect(shown()).toBe('Today is over your daily budget: 1.5K of 1K tokens, without cache.')
    await again({ overview: polled({ data }), provider: 'claude' })
    expect(lines()).toEqual([])
  })

  it('goes to its setting, and closed it stays closed for today only', async () => {
    over(5)
    const { onNavigate, unmount } = await show()
    await press('Change it')
    expect(onNavigate).toHaveBeenCalledWith('settings')
    await press('Dismiss')
    expect(lines()).toEqual([])
    expect(stored.get('codeburn.dailyBudget.dismissed')).toBe(TODAY)
    unmount()
    vi.setSystemTime(NOW + 24 * 3_600_000)
    await show({ overview: polled({ data: answer({}, { ...day(5), date: '2026-12-23' }) }) })
    expect(shown()).toMatch(/over your daily budget/)
  })
})

describe('the daily budget, closed before it is used up', () => {
  it('is said again once it is', async () => {
    over(6)
    const { again } = await show()
    expect(shown()).toMatch(/^Today is at 83%/)
    await press('Dismiss')
    expect(lines()).toEqual([])
    await again({ overview: polled({ data: answer({}, day(5.5)) }) })
    expect(lines()).toEqual([])
    await again({ overview: polled({ data: answer({}, day(6.5)) }) })
    expect(shown()).toMatch(/^Today is over/)
  })
})

describe('a newer version', () => {
  const offer = async (status: UpdateStatus) => { bridge.getUpdateStatus = vi.fn().mockResolvedValue(status); return show() }

  it('updates in place where that works', async () => {
    await offer(update())
    expect(shown()).toBe('CodeBurn 0.9.30 is available. Updating downloads it and restarts CodeBurn.')
    await press('Update')
    expect(bridge.downloadUpdate).toHaveBeenCalled()
    act(() => push.update(update({ install: 'downloading' })))
    expect(shown()).toBe('Downloading CodeBurn 0.9.30. It restarts by itself when it is ready.')
    // Closed here, nobody would hear that it failed.
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    act(() => push.update(update({ install: 'ready' })))
    expect(shown()).toBe('Restarting CodeBurn to finish the update…')
    act(() => push.update(update({ install: 'ready', installFailed: true })))
    expect(shown()).toBe("The update couldn't be installed. CodeBurn 0.9.29 goes on working.")
    expect(document.querySelector('.cb-notice')).toHaveClass('alert')
    await press('Try again')
    expect(bridge.installUpdate).toHaveBeenCalled()
  })

  it.each([
    ['darwin', 'https://github.com/getagentseal/codeburn/releases/download/desktop-v0.9.30/CodeBurn-0.9.30-arm64.dmg'],
    ['win32', 'https://apps.microsoft.com/detail/9P0R4ZL5XMB8'],
    ['linux', 'https://github.com/getagentseal/codeburn/releases/tag/desktop-v0.9.30'],
  ])('is downloaded elsewhere on %s', async (platform, url) => {
    bridge.platform = platform
    await offer(update({ install: undefined }))
    expect(shown()).toBe('CodeBurn 0.9.30 is available.')
    await press('Download')
    expect(bridge.openExternal).toHaveBeenCalledWith(url)
  })

  it('is downloaded when this window cannot replace the app', async () => {
    delete bridge.downloadUpdate
    await offer(update())
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
  })

  it('closed stays closed until the next one', async () => {
    const { unmount } = await offer(update())
    await press('Dismiss')
    expect(lines()).toEqual([])
    expect(stored.get('codeburn.updateDismissed')).toBe('desktop-v0.9.30')
    unmount()
    await offer(update())
    expect(lines()).toEqual([])
    act(() => push.update(update({ latestVersion: '0.9.31', tag: 'desktop-v0.9.31' })))
    expect(shown()).toMatch(/0\.9\.31/)
  })

  it('says nothing without one, without a bridge for it, and without an answer', async () => {
    await offer(update({ updateAvailable: false }))
    expect(lines()).toEqual([])
    cleanup()
    delete bridge.getUpdateStatus; delete bridge.getCompanionUpdate
    await show()
    expect(lines()).toEqual([])
  })
})

describe('the menu bar app and the command line tool', () => {
  const at = async (status: CompanionUpdateStatus) => { bridge.getCompanionUpdate = vi.fn().mockResolvedValue(status); return show() }

  it.each([
    [['cli', 'menubar'], 'The menu bar app and the command line tool are older than CodeBurn 0.9.29.'],
    [['menubar'], 'The menu bar app is older than CodeBurn 0.9.29.'],
    [['cli'], 'The command line tool is older than CodeBurn 0.9.29.'],
  ])('%s behind', async (behind, said) => {
    await at(companions({ behind } as Partial<CompanionUpdateStatus>))
    expect(shown()).toBe(said)
    await press('Update')
    expect(bridge.updateCompanions).toHaveBeenCalled()
  })

  it('tells what runs, without a way to close it, and what came of it', async () => {
    await at(companions({ state: 'running', behind: ['cli', 'menubar'], steps: { menubar: { state: 'done', to: '0.9.29' } } } as Partial<CompanionUpdateStatus>))
    expect(shown()).toBe('Updating the command line tool…The menu bar app is now at version 0.9.29.')
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    act(() => push.companions(companions({ state: 'done', steps: { cli: { state: 'done', to: '0.9.29' } } } as Partial<CompanionUpdateStatus>)))
    expect(shown()).toBe('The command line tool is now at version 0.9.29.')
    await press('Dismiss')
    expect(stored.get('codeburn.companionDismissed')).toBe('done:0.9.29')
    expect(lines()).toEqual([])
  })

  it('gives the command when it was refused', async () => {
    await at(refused)
    expect(shown()).toBe("The command line tool couldn't be updated.npm may not write there.The menu bar app is now at version 0.9.29.Run this in a terminal instead:sudo npm install -g codeburn@0.9.29")
    expect(document.querySelector('.cb-notice')).toHaveClass('alert')
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } })
    await press('Copy')
    expect(write).toHaveBeenCalledWith('sudo npm install -g codeburn@0.9.29')
    await press('Try again')
    expect(bridge.updateCompanions).toHaveBeenCalled()
  })

  it.each([
    [{ state: 'skipped', code: 'not_propagated', to: '0.9.29' }, "Version 0.9.29 of the command line tool isn't on npm yet. CodeBurn tries again by itself."],
    [{ state: 'skipped', code: 'managed', message: 'Homebrew has not shipped it yet.' }, 'Homebrew has not shipped it yet.'],
    [{ state: 'done', code: 'up_to_date' }, null],
    [{ state: 'skipped', code: 'not_installed' }, null],
  ])('step %o', async (cli, said) => {
    await at(companions({ state: 'done', steps: { cli } } as Partial<CompanionUpdateStatus>))
    expect(shown() ?? null).toBe(said)
  })
})

describe('the star', () => {
  it('is asked for from the third start on, once there is something to see, and only once', async () => {
    stored.set('codeburn.launchCount', '2')
    const { again, unmount } = await show()
    expect(lines()).toEqual([])
    stored.set('codeburn.launchCount', '3')
    await again({ ready: false })
    expect(lines()).toEqual([])
    await again({ ready: true })
    expect(shown()).toBe('CodeBurn is free and open. If it helps you, a star on GitHub keeps it going.')
    await press('Star it')
    expect(bridge.openExternal).toHaveBeenCalledWith('https://github.com/getagentseal/codeburn')
    expect(lines()).toEqual([])
    expect(stored.get('codeburn.starNudgeDone')).toBe('1')
    unmount()
    await show()
    expect(lines()).toEqual([])
  })

  it('closed is an answer as well, and an editor never asks', async () => {
    stored.set('codeburn.launchCount', '9')
    vi.stubGlobal('codeburn', { host: 'vscode' })
    const { unmount } = await show()
    expect(lines()).toEqual([])
    unmount()
    vi.stubGlobal('codeburn', undefined)
    await show()
    await press('Dismiss')
    expect(bridge.openExternal).not.toHaveBeenCalled()
    expect(stored.get('codeburn.starNudgeDone')).toBe('1')
  })
})

describe('several at once', () => {
  const all = async (props: Partial<NoticesProps> = {}) => {
    over(5)
    stored.set('codeburn.launchCount', '3')
    bridge.getUpdateStatus = vi.fn().mockResolvedValue(update())
    bridge.getCompanionUpdate = vi.fn().mockResolvedValue(refused)
    return show({ overview: polled({ data: { ...reading(10), history: { daily: [day(5)] } } as unknown as MenubarPayload, error: failure }), ...props })
  }

  it('shows one line, what the numbers are worth first, and the others behind a button', async () => {
    await all()
    expect(lines()).toHaveLength(1)
    expect(shown()).toMatch(/^The last update didn't work/)
    await press('5 more notices')
    const rest = within(screen.getByRole('dialog', { name: '5 more notices' }))
    expect([...document.querySelectorAll('.cb-notice-rest .cb-notice p')].map(line => line.textContent!.slice(0, 24))).toEqual(['Reading your history: 10', 'Today is over your daily', "The command line tool co", 'CodeBurn 0.9.30 is avail', 'CodeBurn is free and ope'])
    expect(rest.getAllByRole('button').some(button => button === document.activeElement)).toBe(true)
  })

  it('puts a budget that is only near behind what is wrong', async () => {
    await all({ overview: polled() })
    stored.set('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 6 }))
    cleanup()
    await show()
    expect(shown()).toMatch(/^The command line tool couldn't/)
  })

  it('keeps the focus in the list when one of them is closed, and gives it back with Escape', async () => {
    await all()
    await press('5 more notices')
    const menu = screen.getByRole('dialog')
    const first = within(menu).getAllByRole('button', { name: 'Dismiss' })[0]
    first.focus(); fireEvent.click(first); await settle()
    expect(document.querySelectorAll('.cb-notice-rest .cb-notice')).toHaveLength(4)
    expect(menu.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: '4 more notices' })).toHaveFocus()
  })

  it('shuts the list with the last of them, and the focus never gets lost', async () => {
    over(5)
    bridge.getUpdateStatus = vi.fn().mockResolvedValue(update())
    await show()
    await press('1 more notice')
    const last = within(screen.getByRole('dialog')).getByRole('button', { name: 'Dismiss' })
    last.focus(); fireEvent.click(last); await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('.cb-notices')!.contains(document.activeElement)).toBe(true)
    act(() => push.companions(companions()))
    expect(screen.getByRole('button', { name: '1 more notice' })).toHaveAttribute('aria-expanded', 'false')
    act(() => push.companions(companions({ state: 'idle' })))
    await press('Dismiss')
    expect(lines()).toEqual([])
    expect(screen.getByRole('button', { name: 'Bar' })).toHaveFocus()
  })

  it('reads out each of them once', async () => {
    const { again } = await all()
    const nodes = () => [...screen.getByRole('status').children], first = nodes()
    expect(first).toHaveLength(6)
    act(() => push.update(update({ install: 'downloading' })))
    const kept = first.filter(node => node.isConnected)
    expect(kept).toHaveLength(5)
    expect(nodes().slice(0, 5)).toEqual(kept)
    expect(heard()[5]).toBe('Downloading CodeBurn 0.9.30. It restarts by itself when it is ready.')
    const texts = heard()
    await again({ overview: polled({ data: { ...reading(20), history: { daily: [day(5)] } } as unknown as MenubarPayload, error: failure }) })
    expect(lines()[0]).toMatch(/^The last update/)
    expect(heard()).toEqual(texts)
  })
})

it('tells a message for everyone, and leaves one with a picture to its card', async () => {
  const news = { id: 'languages', title: 'The recap speaks nine languages.', text: 'Pick yours at the top of the page.', button: 'Have a look', shown: vi.fn(), open: vi.fn(), close: vi.fn() }
  const { again } = await show({ news })
  expect(lines()).toEqual(['The recap speaks nine languages.Pick yours at the top of the page.'])
  await press('Have a look')
  await press('Dismiss')
  expect([news.shown, news.open, news.close].map(call => call.mock.calls.length)).toEqual([1, 1, 1])
  await again({ news: { ...news, image: 'data:image/png;base64,AAAA' } })
  expect(lines()).toEqual([])
})

it.each(LOCALES)('has every text in %s', async code => {
  setCurrentLocale(code)
  over(5)
  stored.set('codeburn.launchCount', '3')
  bridge.getUpdateStatus = vi.fn().mockResolvedValue(update())
  bridge.getCompanionUpdate = vi.fn().mockResolvedValue(refused)
  await show({ overview: polled({ data: reading(10), error: failure }) })
  fireEvent.click(document.querySelector('[aria-haspopup]')!)
  expect(document.body.textContent).not.toMatch(/next\.|shell\.|shared\.|\{\w+\}|[\u2013\u2014]/)
})
