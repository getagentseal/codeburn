// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SplashThenNudge } from '../../components/StarNudge'
import { LOCALES, setCurrentLocale } from '../../i18n'
import type { HistoryState, ScanProgressEvent } from '../../lib/types'
import { ReadContext } from '../history'
import { First, type FirstProps } from './First'

const { bridge, push } = vi.hoisted(() => ({ bridge: {} as Record<string, unknown>, push: { progress: (_: unknown) => {} } }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))
const host = vi.hoisted(() => ({ mac: true }))
vi.mock('../../lib/platform', async orig => ({ ...await orig<typeof import('../../lib/platform')>(), isMacPlatform: () => host.mac }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const cover = () => document.querySelector<HTMLElement>('.cb-first-cover')
const send = (...events: ScanProgressEvent[]) => act(() => { for (const event of events) push.progress(event) })
const found = (providers: string[], cold = true) => ({ kind: 'providers', providers, cold }) as ScanProgressEvent
const start = (provider: string) => ({ kind: 'provider', provider, state: 'start' }) as ScanProgressEvent
const done = (provider: string) => ({ kind: 'provider', provider, state: 'done' }) as ScanProgressEvent
const tick = (n: number, total: number) => ({ kind: 'tick', provider: 'claude', done: n, total }) as ScanProgressEvent
const consent = (over: object | null = {}) => { bridge.telemetryStatus = vi.fn().mockResolvedValue(over && { enabled: true, defaultEnabled: true, onboarded: false, ...over }) }

async function show(props: Partial<FirstProps> = {}) {
  const all: FirstProps = { ready: false, slow: false, tools: [], onRetry: vi.fn(), over: false, onOver: vi.fn(), ...props }
  const tree = (next: Partial<FirstProps> = {}) => <><div className="win"><button type="button">Behind</button></div><First {...all} {...next} /></>
  const view = render(tree())
  await settle()
  return { ...all, ...view, again: async (next: Partial<FirstProps>) => { view.rerender(tree(next)); await settle() } }
}

beforeEach(() => {
  stored.clear()
  host.mac = true
  setCurrentLocale('en')
  for (const key of Object.keys(bridge)) delete bridge[key]
  Object.assign(bridge, { onProgress: (listen: typeof push.progress) => { push.progress = listen; return () => {} }, completeOnboarding: vi.fn().mockResolvedValue(true), openExternal: vi.fn().mockResolvedValue(undefined) })
  consent({ onboarded: true })
})
afterEach(() => { cleanup(); setCurrentLocale('en') })

describe('the reading', () => {
  const meter = () => document.querySelector<HTMLElement>('.cb-meter')
  const far = () => [...document.querySelectorAll('.far span')].map(part => part.textContent)

  it('claims nothing it does not know', async () => {
    await show()
    expect(cover()).toHaveTextContent('Reading your sessions…')
    expect(meter()).toBeNull()
    send(found(['claude', 'codex'], false), start('claude'), tick(5, 10))
    expect(meter()).toBeNull()
    expect(cover()!.querySelector('h2')).toHaveTextContent('Reading your sessions…')
    expect(cover()).not.toHaveTextContent(/files|tools|first time/)
  })

  it('names the tool, the files and the tools of a first reading', async () => {
    await show()
    send(found(['claude', 'codex', 'kimi']))
    expect(meter()).toHaveClass('none')
    expect(meter()).not.toHaveAttribute('aria-valuenow')
    expect(far()).toEqual(['0 of 3 tools read'])
    send(done('codex'), start('claude'), tick(1204, 3310))
    expect(cover()!.querySelector('h2')).toHaveTextContent('Reading Claude…')
    expect(far()).toEqual(['1 of 3 tools read', '1,204 of 3,310 files'])
    expect(meter()).toHaveAttribute('aria-valuenow', '36')
    expect(cover()).toHaveTextContent('Only the first time. After this it opens at once.')
    send(done('claude'), start('kimi'))
    expect(cover()!.querySelector('h2')).toHaveTextContent('Reading Kimi…')
    expect(far()).toEqual(['2 of 3 tools read'])
    expect(meter()).toHaveClass('none')
  })

  it('says how much is read where the tool knows it, and nothing about the older days behind it', async () => {
    const at = (history: Partial<HistoryState>) => ({ from: null, version: 0, isFirstTime: true, reading: null, ...history })
    const tree = (history: HistoryState) => <ReadContext.Provider value={history}><First ready={false} slow={false} tools={[]} onRetry={() => {}} over={false} onOver={() => {}} /></ReadContext.Provider>
    const view = render(tree(at({ reading: { from: 0, done: 1.24e9, total: 4e9 } })))
    await settle()
    send(found(['claude', 'codex']), start('claude'), tick(1204, 3310))
    expect(far()).toEqual(['1.2 GB of 4 GB'])
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '31')
    expect(cover()).toHaveTextContent('Only the first time.')

    view.rerender(tree(at({ from: 1, version: 1, reading: { from: 0, done: 0, total: 9e9 } })))
    expect(far()).toEqual([])
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')

    view.rerender(tree(at({ isFirstTime: false })))
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('says that another app reads, and which tool takes long', async () => {
    const reading = { from: 0, done: 1e9, total: 4e9, tool: 'codex' }
    const tree = (history: Partial<HistoryState>) => <ReadContext.Provider value={{ from: null, version: 0, isFirstTime: true, reading, ...history }}><First ready={false} slow={false} tools={[]} onRetry={() => {}} over={false} onOver={() => {}} /></ReadContext.Provider>
    const view = render(tree({ reading: { ...reading, isElsewhere: true } }))
    await settle()
    expect(cover()!.querySelector('h2')).toHaveTextContent('Another CodeBurn app is reading your sessions…')
    expect(far()).toEqual(['1 GB of 4 GB'])

    view.rerender(tree({ isStuck: true }))
    expect(cover()!.querySelector('h2')).toHaveTextContent('Reading your sessions…')
    expect(screen.getByRole('status')).toHaveTextContent('Still reading Codex. This is taking longer than usual.')
    view.rerender(tree({ isStuck: true, reading: { from: 0, done: 0, total: 0 } }))
    expect(screen.getByRole('status')).toHaveTextContent(/^This is taking longer than usual\.$/)
    view.rerender(tree({}))
    expect(cover()).not.toHaveTextContent('longer than usual')
  })

  it('is gone the moment there is something to show, and never comes back', async () => {
    const { onOver, again } = await show()
    expect(document.querySelector('.win')).toHaveAttribute('inert')
    await again({ ready: true })
    expect(cover()).toBeNull()
    expect(document.querySelector('.win')).not.toHaveAttribute('inert')
    expect(onOver).toHaveBeenCalled()
    await again({ ready: false, over: true })
    expect(cover()).toBeNull()
  })

  it('says when it takes long, keeps saying it, and looks again', async () => {
    const { again, onRetry } = await show()
    expect(screen.queryByRole('button', { name: 'Look again' })).toBeNull()
    await again({ slow: true })
    expect(screen.getByRole('status')).toHaveTextContent('This is taking longer than usual. The reading goes on, so look again in a moment.')
    await again({ slow: false })
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('is read out as one sentence, whatever moves', async () => {
    await show()
    send(found(['claude']), start('claude'), tick(1, 10), tick(2, 10))
    expect(screen.getByRole('status')).toHaveTextContent(/^Reading your sessions…$/)
  })

  it('works without news of the reading and without a bridge for the statistics', async () => {
    delete bridge.onProgress; delete bridge.telemetryStatus
    await show()
    expect(cover()).not.toBeNull()
  })
})

describe('the first start', () => {
  const step = () => document.querySelector('.cb-next span')!.textContent
  const head = () => document.querySelector<HTMLElement>('.cb-first > h2')!
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  const key = (name: string, target: Element = document.activeElement!) => { fireEvent.keyDown(target, { key: name }) }
  const rows = () => [...document.querySelectorAll('.cb-setting b')].map(row => row.textContent)
  const tools = () => [...document.querySelectorAll('.cb-first-tools li')].map(row => row.textContent)
  const last = async (props: Partial<FirstProps> = {}) => { consent(); const view = await show(props); key('ArrowRight'); key('ArrowRight'); return view }

  it('comes only once, and never where there are no statistics to know it from', async () => {
    await show({ ready: true })
    expect(cover()).toBeNull()
    cleanup()
    consent(null)
    await show({ ready: true })
    expect(cover()).toBeNull()
    cleanup()
    consent(); delete bridge.completeOnboarding
    await show({ ready: true })
    expect(cover()).toBeNull()
    cleanup()
    bridge.telemetryStatus = vi.fn().mockRejectedValue(new Error('x'))
    await show({ ready: true })
    expect(cover()).toBeNull()
  })

  it('stays until it was closed, also when everything is read by then', async () => {
    consent()
    const { again, onOver } = await show()
    await again({ ready: true })
    expect(onOver).toHaveBeenCalled()
    await again({ ready: true, over: true })
    expect(screen.getByRole('dialog', { name: 'Welcome to CodeBurn' })).toHaveAttribute('aria-modal', 'true')
    expect(document.querySelector('.win')).toHaveAttribute('inert')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
  })

  it('goes forward and back, with the focus on what is new', async () => {
    consent()
    await show()
    expect(step()).toBe('1 of 3')
    expect(head()).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    press('Next')
    expect(head()).toHaveTextContent('Find out what to change')
    expect(head()).toHaveFocus()
    press('Next')
    expect(head()).toHaveTextContent('Your work stays on this computer')
    expect(rows()).toEqual(['No account', 'No keys', 'No upload of your work'])
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull()
    press('Back')
    expect(step()).toBe('2 of 3')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    press('Next')
    press('Get started')
    expect(cover()).toHaveClass('reading')
  })

  it('calls its made-up numbers an example, to the eye and read out', async () => {
    consent()
    await show()
    const example = () => document.querySelector('.cb-first-example')!
    const amounts = () => cover()!.textContent!.match(/\$[\d.]+/g)!
    expect(screen.getByRole('img', { name: "Example: website took 65% of today's cost" })).toBe(example())
    for (const name of ['Example', 'website', 'Fix the login', 'Shipped', 'Not shipped']) expect(example()).toHaveTextContent(name)
    expect(example().textContent!.match(/\$[\d.]+/g)).toEqual(amounts())
    for (const colored of example().querySelectorAll<HTMLElement>('.cb-today-block, .cb-dot')) expect(colored.style.getPropertyValue('--c')).not.toBe('')
    press('Next')
    expect(screen.getByRole('img', { name: 'Example: 71% of the cost went into work that shipped' })).toBe(example())
    for (const name of ['Example', 'Shipped', 'Not shipped', 'Reverted', "Can't tell", 'Long cache paid for, not needed']) expect(example()).toHaveTextContent(name)
    expect(example().textContent!.match(/\$[\d.]+/g)).toEqual(amounts())
    expect(example().querySelector('button, a, [tabindex]')).toBeNull()
    press('Next')
    expect(example()).toBeNull()
  })

  it('takes the keys, and none of them reaches the app', async () => {
    const behind = vi.fn()
    document.addEventListener('keydown', behind)
    consent()
    await show({ ready: true })
    key('ArrowLeft')
    expect(step()).toBe('1 of 3')
    key('ArrowRight'); key('Enter')
    expect(step()).toBe('3 of 3')
    key('ArrowRight')
    expect(step()).toBe('3 of 3')
    key('ArrowLeft')
    expect(step()).toBe('2 of 3')
    key('Enter', screen.getByRole('button', { name: 'Back' }))
    expect(step()).toBe('2 of 3')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight', metaKey: true })
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true })
    expect(step()).toBe('2 of 3')
    key('Enter')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    key('Enter')
    expect(cover()).toBeNull()
    expect(bridge.completeOnboarding).toHaveBeenCalledTimes(1)
    expect(behind).not.toHaveBeenCalled()
    document.removeEventListener('keydown', behind)
  })

  it.each([['Skip', () => press('Skip')], ['Escape', () => key('Escape')]])('is over with %s', async (_, leave) => {
    consent()
    await show({ ready: true })
    leave()
    await settle()
    expect(cover()).toBeNull()
    expect(document.querySelector('.win')).not.toHaveAttribute('inert')
    expect(bridge.completeOnboarding).toHaveBeenCalledTimes(1)
  })

  it('asks nothing about the statistics, says that they are on, and starts them only when it is over', async () => {
    await last()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(cover()).toHaveTextContent('Anonymous usage statistics are on, with none of this in them. You can turn them off in Settings.')
    press('What data we collect')
    expect(bridge.openExternal).toHaveBeenCalledWith('https://www.codeburn.app/telemetry')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    press('Get started')
    expect(vi.mocked(bridge.completeOnboarding as () => void).mock.calls).toEqual([[true]])
  })

  it('leaves the statistics off where somebody turned them off, and does not say they are on', async () => {
    consent({ enabled: false })
    await show()
    key('ArrowRight'); key('ArrowRight')
    expect(head()).toHaveTextContent('Your work stays on this computer')
    expect(cover()).not.toHaveTextContent('statistics')
    press('Get started')
    expect(vi.mocked(bridge.completeOnboarding as () => void).mock.calls).toEqual([[false]])
  })

  it('is over also when the answer could not be kept', async () => {
    bridge.completeOnboarding = vi.fn().mockRejectedValue(new Error('disk full'))
    await last({ ready: true })
    press('Get started')
    await settle()
    expect(cover()).toBeNull()
  })

  it('speaks of Full Disk Access only on a Mac', async () => {
    await last()
    expect(cover()).toHaveTextContent('If a tool looks empty later, allow Full Disk Access')
    cleanup()
    host.mac = false
    await last()
    expect(cover()).not.toHaveTextContent('Full Disk Access')
    expect(cover()).toHaveTextContent('Anonymous usage statistics are on')
  })

  it('shows the tools as they are found, each once', async () => {
    consent()
    const { again } = await show()
    expect(rows()).toEqual(['Looking for your tools…'])
    send(found(['codex']))
    expect(rows()).toEqual([])
    expect(tools()).toEqual(['Codex'])
    await again({ tools: ['codex', 'claude'] })
    expect(tools()).toEqual(['Codex', 'Claude'])
    await again({ tools: ['codex', 'claude', 'opencode', 'gemini', 'copilot', 'kimi'] })
    expect(tools()).toEqual(['Codex', 'Claude', 'Opencode', 'Gemini', 'Copilot', 'Kimi'])
    await again({ tools: ['codex', 'claude', 'opencode', 'gemini', 'copilot', 'kimi', 'cursor'] })
    expect(tools()).toHaveLength(6)
    expect(tools()[5]).toBe('And 2 more')
  })

  it('says that none was found only when it looked', async () => {
    consent()
    await show({ ready: true })
    expect(rows()).toEqual(['No tool found yet'])
  })
})

describe('the two designs', () => {
  const both = (hasData: boolean) => <SplashThenNudge hasData={hasData} hasError={false} first={{ tools: [], slow: false, onRetry: () => {} }} />
  const turn = (design: string) => act(() => { stored.set('codeburn.design', design); window.dispatchEvent(new Event('focus')) })

  it('each have their own start picture, and neither comes back when the design changes', async () => {
    stored.set('codeburn.design', 'today')
    const view = render(both(false))
    await settle()
    expect(document.querySelector('.splash')).not.toBeNull()
    expect(bridge.telemetryStatus).not.toHaveBeenCalled()
    turn('next')
    await settle()
    expect(document.querySelector('.splash')).toBeNull()
    expect(cover()).not.toBeNull()
    view.rerender(both(true))
    expect(cover()).toBeNull()
    turn('today')
    expect(document.querySelector('.splash')).toBeNull()
    view.rerender(both(false))
    turn('next')
    await settle()
    expect(cover()).toBeNull()
  })
})

it.each(LOCALES)('has every text in %s', async code => {
  setCurrentLocale(code)
  consent()
  await show({ slow: true })
  const texts: string[] = []
  for (let i = 0; i < 3; i++) { texts.push(cover()!.textContent!); fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' }) }
  fireEvent.click(document.querySelector('.cb-next button:last-child')!)
  send(found(['claude', 'codex']), start('claude'), tick(1, 2))
  texts.push(cover()!.textContent!)
  expect(new Set(texts).size).toBe(4)
  expect(texts.join(' ')).not.toMatch(/next\.|onboarding\.|\{\w+\}|[\u2013\u2014]/)
})
