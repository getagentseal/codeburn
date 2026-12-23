import { describe, expect, it } from 'vitest'

import { type Data, emptyData, EVERYTHING } from '../../src/terminal/data/data.js'
import { periodView } from '../../src/terminal/data/period.js'
import { planViews } from '../../src/terminal/data/plans.js'
import { createMoney } from '../../src/terminal/draw/numbers.js'
import { FULL_CHARACTERS, PLAIN_CHARACTERS, type Screen } from '../../src/terminal/draw/screen.js'
import { glyphWidth, textWidth } from '../../src/terminal/draw/text.js'
import { createTheme, THEMES, type ThemeId } from '../../src/terminal/draw/theme.js'
import { frame, shownState } from '../../src/terminal/frame.js'
import { encodeLine } from '../../src/terminal/io/paint.js'
import { isSmall } from '../../src/terminal/panels/context.js'
import { BREAKDOWN_TABS, initialState, type MenuId, PAGES, reduce, type State } from '../../src/terminal/state.js'
import { at, fullData, type Made, NOW, payload, PLANS, SESSIONS } from './fixture.js'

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
  ['help', { overlay: { kind: 'help' } }], ['find', { overlay: { kind: 'find', text: 'map', index: 0 } }], ['session', { overlay: { kind: 'session', key: 'a atlas' } }], ['wide letters', { page: 'sessions', overlay: { kind: 'session', key: 'b harbor-with-a-long-name' } }],
  ['no price', { overlay: { kind: 'session', key: 'd atlas' } }], ['gone', { overlay: { kind: 'session', key: 'nobody' } }], ['plan', { page: 'plans', overlay: { kind: 'plan', id: 'claude' } }], ['unread plan', { overlay: { kind: 'plan', id: 'kimi' } }], ['fixed', { page: 'optimize', overlay: { kind: 'fixed' } }],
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
    const open = draw({ overlay: { kind: 'session', key: 'a atlas' } }, 120, 34)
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
    const box = (period: State['period']): string => lines(draw({ period, overlay: { kind: 'session', key: 'a atlas' } }, 120, 34, data, { plain: true }))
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

describe('what the numbers cover', () => {
  const today = (made: Made, change: Partial<Data> = {}): Data => ({ ...DATA, periods: { ...DATA.periods, today: periodView('today', payload(made))! }, ...change })

  it('is said when the command line leaves something out', () => {
    const scope = { ...EVERYTHING, provider: 'codex', project: ['/Users/ada/atlas/'], exclude: ['old'] }
    for (const [width, height] of [[120, 34], [56, 20], [45, 20]] as const) expect(lines(draw({}, width, height, { ...DATA, scope })), `${width} by ${height}`).toMatch(/only codex in atl/)
    expect(draw({}, 120, 34, { ...DATA, scope }).text()[2]).toContain('$10.00 today (only codex in atlas, without old)')
    expect(lines(draw({ page: 'plans' }, 120, 34))).toContain('Work worth')
    expect(lines(draw({ page: 'plans' }, 120, 34, { ...DATA, scope }))).not.toContain('Work worth')
  })

  it('leaves out what runs in other projects than the one asked for', () => {
    const other = { ...DATA.live![0]!, id: 'elsewhere', project: 'harbor' }, live = [...DATA.live!, other]
    expect(lines(draw({ page: 'live' }, 120, 34, { ...DATA, live }))).toContain('Live 2')
    const part = lines(draw({ page: 'live' }, 120, 34, { ...DATA, live, scope: { ...EVERYTHING, project: ['atlas'] } }))
    expect(part).toContain('Live 1')
    expect(part).not.toContain('harbor')
  })

  it('gives a running session its cost of today or says that there is none yet', () => {
    const week = { ...DATA.periods.week!, sessionList: DATA.periods.today!.sessionList }, data = today({ sessions: SESSIONS.slice(1) })
    const text = lines(draw({ page: 'live' }, 120, 34, { ...data, periods: { ...data.periods, week } }))
    expect(text).toContain('Add a map view to the trip page')
    expect(text).toContain('no answer yet today')
    expect(lines(draw({ page: 'live' }, 120, 34, { ...data, periods: { today: data.periods.today } }))).toContain('cost not known yet')
  })

  it('compares the first day of a month with a day, not with a month', () => {
    const answer = payload({ before: 40 })
    answer.overview!.before = { ...answer.overview!.before!, from: '2026-02-28', to: '2026-02-28' }
    expect(draw({ period: 'month' }, 120, 34, { ...DATA, periods: { ...DATA.periods, month: periodView('month', answer)! } }).text()[2]).toContain('75% less than the day before')
  })

  it('says so when some cost has no hour', () => {
    const data = today({ unplaced: 5 }), text = lines(draw({ chart: 'total' }, 150, 45, data))
    expect(text).toContain('$5.00 at an unknown hour')
    expect(text).toContain('By hour')
    expect(text).not.toContain('Total')
  })

  it('shows every day in the chart, several to a bar where there is no room for each', () => {
    const buckets = Array.from({ length: 60 }, (_, i) => { const day = new Date(2026, 0, 18 + i); return `2026-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` })
    const data = { ...DATA, periods: { ...DATA.periods, all: periodView('all', payload({ buckets, models: { 'Opus 4.8': buckets.map((_, i) => i === 0 ? 90 : 1) } }))! } }
    const narrow = draw({ period: 'all' }, 112, 34, data), wide = draw({ period: 'all' }, 200, 45, data)
    expect(lines(wide)).toContain('most Sun 18 Jan $90.00')
    expect(lines(narrow)).toContain('Every 2 days')
    expect(lines(narrow)).toContain('most 18 Jan to 19 Jan $91.00')
    expect(narrow.clicks.filter(click => click.action?.do === 'go' && click.action.bucket !== undefined)).toEqual([])
  })

  it('names no day after the end of a time that is over', () => {
    const answer = payload({ buckets: Array.from({ length: 80 }, (_, i) => { const day = new Date(2024, 4, 27 + i * 7); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` }), models: { 'Opus 4.8': Array.from({ length: 80 }, (_, i) => i === 79 ? 9 : 1) } })
    answer.overview!.bucket = 'week'
    answer.overview!.total.to = '2025-12-03'
    expect(lines(draw({ period: 'custom' }, 120, 34, { ...DATA, periods: { ...DATA.periods, custom: periodView('custom', answer)! } }))).toContain('most 24 Nov to 3 Dec $10.00')
  })

  it('gives a model only what is its own in a session with several', () => {
    const own = DATA.periods.today!, sessionList = own.sessionList.map(session => session.id === 'c' ? { ...session, model: 'Opus 4.8', models: ['Opus 4.8', 'Sonnet 5'] } : session)
    const text = lines(draw({ page: 'breakdown', tab: 'model', pick: 'model:Sonnet 5:' }, 160, 45, { ...DATA, periods: { ...DATA.periods, today: { ...own, sessionList } } }))
    // Its only session had another model too, so nobody can say where its cost belongs.
    expect(text).toMatch(/Sonnet 5 ─[^]*1 session[^]*Most expensive sessions/)
    expect(text).not.toMatch(/▆ +atlas +[$]1[.]50/)
    expect(lines(draw({ page: 'breakdown', tab: 'model', pick: 'model:Opus 4.8:' }, 160, 45))).toMatch(/atlas +[$]6[.]40/)
  })

  it('names what no session accounts for, and adds nothing up to more than the row', () => {
    const own = DATA.periods.today!, project = (cost: number): string => lines(draw({ page: 'breakdown', tab: 'project', pick: 'project:atlas:' }, 160, 45, { ...DATA, periods: { ...DATA.periods, today: { ...own, rows: { ...own.rows, project: own.rows.project.map(row => row.name === 'atlas' ? { ...row, cost } : row) } } } }))
    expect(project(10)).toMatch(/Opus 4[.]8 +[$]6[.]40[^]*Sonnet 5 +[$]1[.]50[^]*The rest +[$]2[.]10/)
    expect(project(5)).not.toMatch(/Opus 4[.]8 +[$]6[.]40/)
  })

  it('is no count of a model before every model of each session is known', () => {
    const data = { ...DATA, details: {} }, filter = { model: 'Haiku 5' }
    expect(lines(draw({ page: 'sessions', filter }, 160, 45, data))).toContain('Reading...')
    expect(lines(draw({ page: 'sessions', filter }, 160, 45, { ...data, failures: { 'details:today': 'gone' } }))).toContain('CodeBurn could not read this:')
    for (const state of [{ page: 'sessions', filter }, { page: 'breakdown', tab: 'model' }] as const) expect(lines(draw(state, 160, 45, data))).not.toMatch(/\d sessions?|No sessions/)
    expect(lines(draw({ page: 'sessions', filter }, 160, 45))).toContain('No sessions here')
  })

  it('stays inside the chart, whatever an amount needs of its room', () => {
    const buckets = Array.from({ length: 30 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`).slice(0, 28), money = createMoney({ symbol: '¥', rate: 157, digits: 0 })
    for (const top of [40, 72, 400, 7_220, 90_000]) for (const width of [76, 78, 80, 84, 90, 112]) {
      const data = { ...DATA, money, periods: { ...DATA.periods, '30days': periodView('30days', payload({ buckets, models: { 'Opus 4.8': buckets.map((_, i) => top * (i + 1) / 28) } }))! } }
      const text = draw({ period: '30days' }, width, 24, data).text(), at = text.findIndex(line => /^╭─ (By day|Every)/.test(line)), edge = text[at]!.indexOf('╮')
      for (const line of text.slice(at + 1, at + 6)) expect(line[edge], `${top} at ${width}: ${line}`).toMatch(/[│╯]/)
    }
  })

  it('is from another time when it was not read again', () => {
    const old = { ...DATA, readAt: { today: at(18, 14, 5) } }
    expect(draw({}, 120, 34, old).text().at(-1)).toContain('Figures from 14:05')
    expect(draw({}, 120, 34, { ...old, failures: { 'period:today': 'gone' } }).text().at(-1)).toContain('reading again failed')
    expect(lines(draw({ page: 'live' }, 120, 34, old))).toContain('the hour before 14:05')
    expect(lines(draw({ page: 'live' }, 120, 34, { ...DATA, readAt: { today: NOW } }))).toContain('last hour')
  })
})

describe('plans that last', () => {
  it('are only called so when each of their limits is known to last, with the age of an old reading', () => {
    const lasting = { ...PLANS[0]!, windows: [{ label: '5-hour', usedPct: 10, resetsAt: at(18, 17).toISOString() }] }, headline = (plan: typeof lasting): string => draw({}, 120, 34, { ...DATA, plans: [plan] }).text()[2]!
    expect(headline(lasting)).toContain('All your plans last.')
    expect(headline({ ...lasting, windows: [...lasting.windows, { label: 'Fable', usedPct: 98, resetsAt: at(20, 9).toISOString() }] })).not.toContain('last.')
    expect(headline({ ...lasting, readAt: at(18, 13) })).toContain('All your plans last (read 13:00).')
  })
})

describe('the top line', () => {
  it('shows every page whole and every time, or the one time in words', () => {
    for (let width = 100; width <= 160; width++) {
      const top = draw({}, width, 34).text()[0]!
      expect(top, String(width)).toMatch(/Overview +Live 1 +Sessions +Breakdown +Plans +Optimize +Compare .*(Today ▼|Today +7 days +30 days +Month +6 months +Lifetime)/)
    }
  })
})
