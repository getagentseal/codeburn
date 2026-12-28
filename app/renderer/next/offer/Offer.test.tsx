// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { countLaunch } from '../../components/StarNudge'
import { LOCALES, setCurrentLocale } from '../../i18n'
import type { MenubarPayload, News } from '../../lib/types'
import { ReplayRecap } from '../recap/RecapCard'
import { Offer } from './Offer'
import { useNews } from './useNews'

const { bridge } = vi.hoisted(() => ({ bridge: {} as Record<string, ReturnType<typeof vi.fn>> }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: bridge }))

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } })

const card = () => screen.queryByRole('dialog')
const steps = () => bridge['telemetryTrack']!.mock.calls.map(([name, props]) => [name, (props as { step: string }).step].join(' '))
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
type Recap = { year: number | null } | null
const read = (recap: Recap, complete = true) => ({ recap: recap ?? undefined, hydration: { complete } }) as unknown as MenubarPayload
function App({ payload }: { payload: MenubarPayload | null }) { return <Offer payload={payload} news={useNews()} /> }
const start = (recap: Recap = { year: 2026 }) => { cleanup(); countLaunch(); return render(<App payload={read(recap)} />) }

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
    const { rerender } = render(<App payload={read({ year: 2026 })} />)
    expect(document.querySelector('.cb-offer')).toBeNull()
    about.remove()
    rerender(<App payload={read({ year: 2026 })} />)
    expect(document.querySelector('.cb-offer')).not.toBeNull()
  })

  it('is not there where no recap can be started', () => {
    delete bridge['startRecap']
    start(); start()
    expect(card()).toBeNull()
  })

  it('can replay after dismissal without resetting the launch offer', async () => {
    start(); start()
    await press('Dismiss')
    render(<ReplayRecap year={2026} combined={true} />)
    await press('Play my recap')
    expect(card()).not.toBeNull()
    await press('Dismiss')
    start()
    expect(card()).toBeNull()
  })

  it('passes the combined scope when the overview includes paired usage', async () => {
    start()
    const { rerender } = start()
    rerender(<App payload={{ ...read({ year: 2026 }), combined: {} } as MenubarPayload} />)
    await press('Play my recap')
    expect(bridge['startRecap']).toHaveBeenCalledWith('combined')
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

describe('a message with a picture', () => {
  const news: News = { id: 'languages', title: { en: 'The recap speaks nine languages.', 'zh-CN': '年度回顾支持九种语言。' }, text: { en: 'Pick yours at the top of the page.' }, button: { en: 'Have a look' }, url: 'https://codeburn.app/recap', image: 'data:image/png;base64,AAAA' }
  const begin = async (recap: Recap = null) => { const view = start(recap); await act(async () => {}); return view }
  beforeEach(() => { bridge['getNews'] = vi.fn().mockResolvedValue(news) })
  afterEach(() => { delete bridge['getNews'] })

  it('is a card from the second start on, in the language of the app, and gone for good when closed', async () => {
    await begin()
    expect(card()).toBeNull()
    setCurrentLocale('zh-CN')
    await begin()
    expect(screen.getByRole('heading').textContent).toBe('年度回顾支持九种语言。')
    setCurrentLocale('en')
    await begin()
    expect(card()!.textContent).toContain('Pick yours at the top of the page.')
    expect(card()!.querySelector('img')!.getAttribute('src')).toBe(news.image)
    await press('Dismiss')
    expect(card()).toBeNull()
    await begin()
    expect(card()).toBeNull()
    bridge['getNews'] = vi.fn().mockResolvedValue({ ...news, id: 'next' })
    await begin()
    expect(card()).not.toBeNull()
    await press('Dismiss')
    bridge['getNews'] = vi.fn().mockResolvedValue(news)
    await begin()
    expect(card()).toBeNull()
    expect(bridge['telemetryTrack']!.mock.calls).toEqual(
      [['languages', 'shown'], ['languages', 'closed'], ['next', 'shown'], ['next', 'closed']].map(([id, step]) => ['news', { id, step }]))
  })

  it('opens its page and is over then', async () => {
    await begin(); await begin()
    await press('Have a look')
    expect(bridge['openExternal']).toHaveBeenCalledWith('https://codeburn.app/recap')
    expect(card()).toBeNull()
    expect(steps()).toEqual(['news shown', 'news clicked'])
  })

  it('waits until the history has said whether there is a recap, and for the next start after it', async () => {
    await begin()
    cleanup(); countLaunch()
    const { rerender } = render(<App payload={null} />)
    await act(async () => {})
    expect(card()).toBeNull()
    rerender(<App payload={read(null, false)} />)
    expect(card()).toBeNull()
    rerender(<App payload={read({ year: 2026 })} />)
    expect(screen.getByRole('heading').textContent).toBe('Your 2026 with AI is ready')
    await press('Dismiss')
    expect(card()).toBeNull()
    await begin({ year: 2026 })
    expect(screen.getByRole('heading').textContent).toBe('The recap speaks nine languages.')
  })
})
