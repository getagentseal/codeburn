// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { countLaunch } from '../../components/StarNudge'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { RecapOffer } from './RecapOffer'

const { bridge } = vi.hoisted(() => ({ bridge: {} as Record<string, ReturnType<typeof vi.fn>> }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } })

const card = () => screen.queryByRole('dialog')
const steps = () => bridge['telemetryTrack']!.mock.calls.map(([name, props]) => [name, (props as { step: string }).step].join(' '))
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
const start = (recap: { year: number | null } | null = { year: 2026 }) => { cleanup(); countLaunch(); return render(<RecapOffer recap={recap ?? undefined} />) }

beforeEach(() => {
  stored.clear()
  setCurrentLocale('en')
  Object.assign(bridge, {
    telemetryTrack: vi.fn().mockResolvedValue(undefined),
    openExternal: vi.fn().mockResolvedValue(undefined),
    startRecap: vi.fn().mockResolvedValue('http://127.0.0.1:4321'),
  })
})
afterEach(() => { cleanup(); setCurrentLocale('en') })

describe('the offer of the recap', () => {
  it('waits for the second start, and for a history to look back on', () => {
    start()
    expect(card()).toBeNull()
    start(null)
    expect(card()).toBeNull()
    start()
    expect(screen.getByRole('heading').textContent).toBe('Your 2026 with AI is ready')
    start({ year: null })
    expect(screen.getByRole('heading').textContent).toBe('Your last 30 days with AI are ready')
  })

  it('does not cover another window of the app', () => {
    start(); start(null)
    const about = document.createElement('div')
    about.setAttribute('aria-modal', 'true')
    document.body.append(about)
    const { rerender } = render(<RecapOffer recap={{ year: 2026 }} />)
    expect(document.querySelector('.cb-recap')).toBeNull()
    about.remove()
    rerender(<RecapOffer recap={{ year: 2026 }} />)
    expect(document.querySelector('.cb-recap')).not.toBeNull()
  })

  it('is not there where no recap can be started', () => {
    delete bridge['startRecap']
    start(); start()
    expect(card()).toBeNull()
  })

  it('plays the chosen style, and is over then', async () => {
    start(); start()
    await press('City')
    expect(screen.getByRole('button', { name: 'City' }).getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('video')!.getAttribute('src')).toContain('city.mp4')
    await press('Play my recap')
    expect(bridge['openExternal']).toHaveBeenCalledWith('http://127.0.0.1:4321/?style=city')
    expect(card()).toBeNull()
    start()
    expect(card()).toBeNull()
    expect(steps()).toEqual(['recap shown', 'recap clicked'])
  })

  it('comes back until somebody answers it, and is counted as seen once', async () => {
    start(); start(); start()
    expect(card()).not.toBeNull()
    await press('Dismiss')
    expect(card()).toBeNull()
    start()
    expect(card()).toBeNull()
    expect(steps()).toEqual(['recap shown', 'recap closed'])
  })

  it('says how else to open it when it does not', async () => {
    bridge['startRecap']!.mockRejectedValue(new Error('no'))
    start(); start()
    await press('Play my recap')
    expect(screen.getByRole('alert').textContent).toContain('npx codeburn recap')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Play my recap' }).disabled).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(card()).toBeNull()
  })

  it('has its words in every language', () => {
    start()
    for (const locale of LOCALES) {
      setCurrentLocale(locale)
      stored.delete('codeburn.recapOffer')
      start()
      expect(card()!.textContent).not.toContain('next.')
    }
  })
})
