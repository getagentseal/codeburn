import { describe, expect, it } from 'vitest'

import { type Data, emptyData } from '../../src/terminal/data/data.js'
import { planViews } from '../../src/terminal/data/plans.js'
import { FULL_CHARACTERS, PLAIN_CHARACTERS, type Screen } from '../../src/terminal/draw/screen.js'
import { glyphWidth, textWidth } from '../../src/terminal/draw/text.js'
import { createTheme, THEMES, type ThemeId } from '../../src/terminal/draw/theme.js'
import { frame, shownState } from '../../src/terminal/frame.js'
import { encodeLine } from '../../src/terminal/io/paint.js'
import { isSmall } from '../../src/terminal/panels/context.js'
import { BREAKDOWN_TABS, initialState, type MenuId, PAGES, reduce, type State } from '../../src/terminal/state.js'
import { fullData, NOW, payload, PLANS } from './fixture.js'
import { periodView } from '../../src/terminal/data/period.js'

const DATA = fullData()
type Look = { theme?: ThemeId; depth?: 'none' | '16' | '256' | 'full'; background?: string | null; plain?: boolean }
function draw(change: Partial<State>, width: number, height: number, data: Data = DATA, { theme = 'ember', depth = 'full', background = '#1d1f27', plain = false }: Look = {}): Screen {
  return frame({ ...initialState(), ...change }, data, { width, height, theme: createTheme(theme, depth, background), chars: plain ? PLAIN_CHARACTERS : FULL_CHARACTERS, now: NOW, plans: planViews(data.plans, NOW), mouse: true })
}
const lines = (screen: Screen): string => screen.text().join('\n')

const MENUS: MenuId[] = ['period', 'more', 'theme', 'tool', 'left', 'right']
const STATES: Array<[string, Partial<State>]> = [
  ...PAGES.map((page): [string, Partial<State>] => [page, { page }]),
  ...BREAKDOWN_TABS.map((tab): [string, Partial<State>] => [`breakdown ${tab}`, { page: 'breakdown', tab, period: '30days' }]),
  ...MENUS.map((menu): [string, Partial<State>] => [`menu ${menu}`, { page: menu === 'left' || menu === 'right' ? 'compare' : 'overview', overlay: { kind: 'menu', menu } }]),
  ['30 days', { period: '30days' }], ['total', { chart: 'total' }], ['habits', { page: 'compare', compareTab: 'habits' }],
  ['filters', { page: 'sessions', filter: { project: 'harbor-with-a-long-name', model: 'GPT-5.5', tool: 'codex' }, bucket: 11, search: 'map' }], ['nothing found', { page: 'sessions', search: 'no such thing', typing: true }],
  ['help', { overlay: { kind: 'help' } }], ['find', { overlay: { kind: 'find', text: 'map', index: 0 } }], ['session', { overlay: { kind: 'session', id: 'a' } }], ['wide letters', { page: 'sessions', overlay: { kind: 'session', id: 'b' } }],
  ['no price', { overlay: { kind: 'session', id: 'd' } }], ['gone', { overlay: { kind: 'session', id: 'nobody' } }], ['plan', { page: 'plans', overlay: { kind: 'plan', id: 'claude' } }], ['unread plan', { overlay: { kind: 'plan', id: 'kimi' } }], ['fixed', { page: 'optimize', overlay: { kind: 'fixed' } }],
]
const SIZES: Array<[number, number]> = [[8, 3], [30, 8], [36, 12], [40, 60], [55, 20], [56, 7], [56, 20], [60, 40], [75, 24], [76, 20], [80, 24], [100, 10], [100, 30], [111, 30], [112, 30], [120, 34], [149, 45], [150, 45], [160, 50], [220, 70]]

function expectSound(screen: Screen, name: string): void {
  const faults: string[] = []
  for (const [y, line] of screen.cells.entries()) {
    if (line.length !== screen.width) faults.push(`line ${y} has ${line.length} cells`)
    for (const [x, { text }] of line.entries()) {
      const size = text === '' ? 0 : textWidth(text)
      if (text === '' ? glyphWidth(line[x - 1]?.text ?? '') !== 2 : size !== (line[x + 1]?.text === '' ? 2 : 1)) faults.push(`${JSON.stringify(text)} at ${x},${y} is ${size} wide`)
    }
  }
  for (const { x, y, w, h, tip } of screen.clicks) if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > screen.width || y + h > screen.height) faults.push(`"${tip}" lies outside: ${x},${y} ${w} by ${h}`)
  // An amount that lost its last digits would be a wrong amount.
  const cutAmount = lines(screen).match(/[$][\d,.]*(…|\.\.\.)/)
  if (cutAmount) faults.push(`${cutAmount[0]} is cut`)
  expect(faults, name).toEqual([])
}

describe('every page at every size', () => {
  for (const [name, state] of STATES) {
    it(name, () => {
      for (const [width, height] of SIZES) {
        const screen = draw(state, width, height)
        expectSound(screen, `${name} at ${width} by ${height}`)
        if (!(width < 36 || height < 7 || (width < 56 && height < 12))) expect(screen.text().at(-1), `${width} by ${height}`).toMatch(/q Quit$/)
      }
    })
  }

  it('with nothing read, with nothing to read, and with huge amounts', () => {
    const huge = payload({ models: { 'Opus 4.8': Array.from({ length: 24 }, (_, hour) => hour * 12_345_678.9) }, sessions: [{ id: 'a', title: 'Everything', project: 'atlas', model: 'Opus 4.8', cost: 4_321_987.65, prompts: 98_765 }], unpriced: ['other'] })
    const large = { ...DATA, periods: { ...DATA.periods, today: periodView('today', huge)! } }
    for (const [data, name] of [[emptyData(), 'nothing read'], [{ ...emptyData(), empty: true }, 'nothing there'], [large, 'huge']] as const) {
      for (const [state, change] of STATES) for (const [width, height] of SIZES) expectSound(draw(change, width, height, data), `${name}, ${state} at ${width} by ${height}`)
    }
  })

  it('in every color set, on light and dark, in few colors and in none', () => {
    for (const theme of Object.keys(THEMES) as ThemeId[]) for (const background of ['#ffffff', '#000000', null]) expectSound(draw({ page: 'live' }, 120, 34, DATA, { theme, background }), theme)
    for (const page of PAGES) {
      const bare = draw({ page }, 120, 34, DATA, { depth: 'none' })
      expect(bare.cells.map(line => encodeLine(line, 'none')).join('')).not.toMatch(/\x1b\[0(;1)?(;4)?(;7)?;(2|3\d|4\d|9\d)/)
      const plain = draw({ page }, 120, 34, DATA, { depth: '16', plain: true })
      expectSound(plain, `plain ${page}`)
      expect(lines(plain).replace(/[行程ページに地図を追加する🗺️]/gu, ''), page).toMatch(/^[\x20-\x7e\n]*$/)
    }
  })
})

describe('a click', () => {
  it('leads somewhere from every place on every page', () => {
    for (const [name, change] of STATES) {
      for (const [width, height] of [[160, 50], [120, 34], [80, 24], [60, 30], [44, 40]] as const) {
        const before = shownState({ ...initialState(), ...change }, width, height)
        for (const { action, tip, row } of draw(change, width, height).clicks) {
          // What is shown already stays as it is.
          if (!action || action.do === 'effect' || row?.chosen || (action.do === 'search' && before.typing)) continue
          const after = reduce(before, action)
          expect(after, `${name} at ${width}: "${tip}" does nothing`).not.toEqual(before)
          expect(lines(draw(after, width, height)), `${name} at ${width}: "${tip}" shows nothing new`).not.toBe('')
        }
      }
    }
  })

  it('never does what lies below an open box', () => {
    const open = draw({ overlay: { kind: 'session', id: 'a' } }, 120, 34)
    expect(open.clicks.some(click => click.action?.do === 'go' || click.action?.do === 'period')).toBe(false)
    expect(open.clicks[0]).toMatchObject({ x: 0, y: 0, action: { do: 'close' } })
  })
})

describe('what the screens say', () => {
  it('marks what is not known instead of showing zero', () => {
    const screen = lines(draw({ page: 'sessions' }, 120, 34, { ...DATA, periods: { today: periodView('today', payload({ unpriced: ['local-model'] }))! } }))
    expect(screen).toMatch(/Fix the login redirect.*no price/)
    expect(screen).toContain('≥ $10.00 today')
    expect(lines(draw({ page: 'overview' }, 120, 34, { ...DATA, live: null }))).toContain('? limits not read')
  })

  it('counts a part as a part while files are still being read', () => {
    const data = { ...DATA, reading: { done: 199, total: 200 }, periods: { today: periodView('today', payload({ hydration: { indexedFiles: 199, totalFiles: 200 } }))! } }, screen = lines(draw({}, 120, 34, data))
    expect(screen).toContain('≥ $10.00 today.')
    expect(screen).toContain('Reading older days')
    expect(screen).toContain('99%')
  })

  it('shows a session with what it cost in the time on screen', () => {
    const data = fullData(), month = data.periods['30days']!
    data.periods['30days'] = { ...month, sessionList: month.sessionList.map(session => session.id === 'a' ? { ...session, cost: 48 } : session) }
    const box = (period: State['period']): string => lines(draw({ period, overlay: { kind: 'session', id: 'a' } }, 120, 34, data, { plain: true }))
    expect(box('today')).toMatch(/\| \$6\.40/)
    expect(box('30days')).toMatch(/\| \$48\.00/)
  })

  it('keeps names that are cut readable in the bottom line', () => {
    const screen = draw({ period: 'today' }, 120, 34), row = screen.clicks.find(click => click.tip.includes('harbor-with-a-long-name'))!
    expect(screen.text()[row.y]).toContain('harbor-wit')
    expect(draw({ mouse: { x: row.x + 1, y: row.y } }, 120, 34).text().at(-1)).toContain('harbor-with-a-long-name')
  })

  it('lists a running session that found no room for a card', () => {
    const live = Array.from({ length: 12 }, (_, i) => ({ ...DATA.live![0]!, id: i ? `x${i}` : 'b' })), data = { ...DATA, live: [...live.slice(1), live[0]!] }
    expect(lines(draw({ page: 'live' }, 120, 34, data))).toMatch(/Also today[\s\S]*行程ページ/)
  })
})

it('small windows ask for no page they do not have', () => {
  expect(shownState({ ...initialState(), page: 'compare', period: 'all' }, 50, 40)).toMatchObject({ page: 'overview', period: 'today' })
  expect(isSmall(56, 20)).toBe(false)
})
