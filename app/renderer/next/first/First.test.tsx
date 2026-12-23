// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SplashThenNudge } from '../../components/StarNudge'
import { LOCALES, setCurrentLocale } from '../../i18n'
import type { ScanProgressEvent } from '../../lib/types'
import { First, type FirstProps } from './First'

const { bridge, push } = vi.hoisted(() => ({ bridge: {} as Record<string, unknown>, push: { progress: (_: unknown) => {} } }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))
const host = vi.hoisted(() => ({ mac: true }))
vi.mock('../../lib/platform', async orig => ({ ...await orig<typeof import('../../lib/platform')>(), isMacPlatform: () => host.mac }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) }, key: () => null, length: 0 })

/** Later by the clock of the page. */
let later = 0
const now = performance.now.bind(performance)
vi.spyOn(performance, 'now').mockImplementation(() => now() + later)

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const cover = () => document.querySelector<HTMLElement>('.cb-first-cover')
const send = (...events: ScanProgressEvent[]) => act(() => { for (const event of events) push.progress(event) })
const found = (providers: string[], cold = true) => ({ kind: 'providers', providers, cold }) as ScanProgressEvent
const start = (provider: string) => ({ kind: 'provider', provider, state: 'start' }) as ScanProgressEvent
const done = (provider: string) => ({ kind: 'provider', provider, state: 'done' }) as ScanProgressEvent
const tick = (n: number, total: number) => ({ kind: 'tick', provider: 'claude', done: n, total }) as ScanProgressEvent
const consent = (over: object | null = {}) => { bridge.telemetryStatus = vi.fn().mockResolvedValue(over && { enabled: false, defaultEnabled: true, onboarded: false, ...over }) }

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
  const last = async (props: Partial<FirstProps> = {}) => { consent(); const view = await show(props); key('Escape'); return view }

  it('comes only until it was answered, and never where there is nothing to ask', async () => {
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

  it('stays until it was answered, also when everything is read by then', async () => {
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
    expect(step()).toBe('1 of 4')
    expect(head()).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    press('Next')
    expect(head()).toHaveTextContent('Find out what to change')
    expect(head()).toHaveFocus()
    press('Next')
    expect(head()).toHaveTextContent('It stays on this computer')
    expect(rows()).toEqual(['No account', 'No keys', 'No uploads'])
    press('Back')
    expect(step()).toBe('2 of 4')
    press('Skip')
    expect(step()).toBe('4 of 4')
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull()
  })

  it('calls its made-up numbers an example, to the eye and read out', async () => {
    consent()
    await show()
    const example = () => document.querySelector('.cb-first-example')!
    const amounts = () => cover()!.textContent!.match(/\$[\d.]+/g)!
    expect(screen.getByRole('img', { name: "Example: website took 65% of today's cost" })).toBe(example())
    for (const name of ['Example', 'website', 'Fix the login', 'Shipped', 'Not shipped']) expect(example()).toHaveTextContent(name)
    expect(example().textContent!.match(/\$[\d.]+/g)).toEqual(amounts())
    press('Next')
    expect(screen.getByRole('img', { name: 'Example: 71% of the cost went into work that shipped' })).toBe(example())
    for (const name of ['Example', 'Shipped', 'Not shipped', 'Reverted', "Can't tell", 'Long cache paid for, not needed']) expect(example()).toHaveTextContent(name)
    expect(example().textContent!.match(/\$[\d.]+/g)).toEqual(amounts())
    expect(example().querySelector('button, a, [tabindex]')).toBeNull()
    press('Next')
    expect(example()).toBeNull()
  })

  it('takes the keys, and none of them reaches the app or gives the answer', async () => {
    const behind = vi.fn()
    document.addEventListener('keydown', behind)
    consent()
    await show()
    key('ArrowLeft')
    expect(step()).toBe('1 of 4')
    key('ArrowRight'); key('Enter')
    expect(step()).toBe('3 of 4')
    key('ArrowLeft')
    expect(step()).toBe('2 of 4')
    key('Enter', screen.getByRole('button', { name: 'Back' }))
    expect(step()).toBe('2 of 4')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight', metaKey: true })
    expect(step()).toBe('2 of 4')
    for (const name of ['Escape', 'Escape', 'Enter', 'ArrowRight']) key(name)
    expect(step()).toBe('4 of 4')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    expect(behind).not.toHaveBeenCalled()
    document.removeEventListener('keydown', behind)
  })

  it('takes no double click on the button before it for an answer', async () => {
    consent()
    await show()
    press('Next'); press('Next'); press('Next')
    press('Get started')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    expect(cover()).not.toBeNull()
    press('Back'); press('Next')
    press('Get started')
    expect(bridge.completeOnboarding).not.toHaveBeenCalled()
    later += 700
    press('Get started')
    expect(bridge.completeOnboarding).toHaveBeenCalledTimes(1)
  })

  it('asks in the words of before and sends what the switch says', async () => {
    await last()
    expect(head()).toHaveTextContent('Help improve CodeBurn')
    expect(cover()).toHaveTextContent('Share anonymous usage statistics: model and provider mix, task success rates, performance and errors. The daily report includes the names of the models, tools, skills and MCP servers you use, alongside bucketed counts of how often each one came up. Never your prompts, your code, or your project and file names.')
    const share = screen.getByRole('switch', { name: 'Anonymous usage statistics' })
    expect(share).toHaveAttribute('aria-checked', 'true')
    press('What data we collect')
    expect(bridge.openExternal).toHaveBeenCalledWith('https://www.codeburn.app/telemetry')
    fireEvent.click(share)
    expect(share).toHaveAttribute('aria-checked', 'false')
    press('Back')
    key('Escape')
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    later += 700
    press('Get started')
    await settle()
    expect(bridge.completeOnboarding).toHaveBeenCalledTimes(1)
    expect(bridge.completeOnboarding).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(cover()).toHaveClass('reading')
  })

  it.each([true, false])('starts the switch at the default of the app: %s', async preset => {
    consent({ defaultEnabled: preset })
    await show({ ready: true })
    key('Escape')
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', String(preset))
    later += 700
    press('Get started')
    expect(bridge.completeOnboarding).toHaveBeenCalledWith(preset)
    expect(cover()).toBeNull()
  })

  it('is over also when the answer could not be kept', async () => {
    bridge.completeOnboarding = vi.fn().mockRejectedValue(new Error('disk full'))
    await last({ ready: true })
    later += 700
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
    expect(screen.getByRole('button', { name: 'What data we collect' })).toBeInTheDocument()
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
  const turn = (design: string | null) => act(() => { if (design) stored.set('codeburn.design', design); else stored.delete('codeburn.design'); window.dispatchEvent(new Event('focus')) })

  it('each have their own start picture, and neither comes back when the design changes', async () => {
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
    turn(null)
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
  for (let i = 0; i < 4; i++) { texts.push(cover()!.textContent!); fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' }) }
  later += 700
  fireEvent.click(document.querySelector('.cb-next button:last-child')!)
  send(found(['claude', 'codex']), start('claude'), tick(1, 2))
  texts.push(cover()!.textContent!)
  expect(new Set(texts).size).toBe(5)
  expect(texts.join(' ')).not.toMatch(/next\.|onboarding\.|\{\w+\}|[\u2013\u2014]/)
})
