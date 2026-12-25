import { describe, expect, it } from 'vitest'

import { type Data, emptyData, EVERYTHING } from '../../src/terminal/data/data.js'
import { periodView, withSessionDetails } from '../../src/terminal/data/period.js'
import { planViews } from '../../src/terminal/data/plans.js'
import { createMoney } from '../../src/terminal/draw/numbers.js'
import { FULL_CHARACTERS, PLAIN_CHARACTERS, type Screen } from '../../src/terminal/draw/screen.js'
import { glyphWidth, textWidth } from '../../src/terminal/draw/text.js'
import { createTheme, THEMES, type ThemeId } from '../../src/terminal/draw/theme.js'
import { frame, shownState } from '../../src/terminal/frame.js'
import { encodeLine } from '../../src/terminal/io/paint.js'
import { isSmall } from '../../src/terminal/panels/context.js'
import { allProviderNames, providerDisplayName } from '../../src/providers/index.js'
import { BREAKDOWN_TABS, initialState, type MenuId, PAGES, type PanelId, PANELS, reduce, type State, SESSIONS_LIST } from '../../src/terminal/state.js'
import { at, fullData, type Made, NOW, payload, PLANS, REPORT, SESSIONS } from './fixture.js'

const DATA = fullData()
type Look = { theme?: ThemeId; depth?: 'none' | '16' | '256' | 'full'; background?: string | null; plain?: boolean; now?: Date }
function draw(change: Partial<State>, width: number, height: number, data: Data = DATA, { theme = 'ember', depth = 'full', background = '#1d1f27', plain = false, now = NOW }: Look = {}): Screen {
  return frame({ ...initialState(), ...change }, data, { width, height, theme: createTheme(theme, depth, background), chars: plain ? PLAIN_CHARACTERS : FULL_CHARACTERS, now, plans: planViews(data.plans, now), mouse: true })
}
const lines = (screen: Screen): string => screen.text().join('\n')

const MENUS: MenuId[] = ['period', 'more', 'theme', 'tool', 'panels', 'left', 'right']
const STATES: Array<[string, Partial<State>]> = [
  ...PAGES.map((page): [string, Partial<State>] => [page, { page }]),
  ...BREAKDOWN_TABS.map((tab): [string, Partial<State>] => [`breakdown ${tab}`, { page: 'breakdown', tab, period: '30days' }]),
  ...MENUS.map((menu): [string, Partial<State>] => [`menu ${menu}`, { page: menu === 'left' || menu === 'right' ? 'compare' : 'overview', overlay: { kind: 'menu', menu } }]),
  ['30 days', { period: '30days' }], ['total', { chart: 'total' }], ['habits', { page: 'compare', compareTab: 'habits' }],
  ['filters', { page: 'sessions', filter: { project: 'harbor-with-a-long-name', model: 'GPT-5.5', tool: 'codex' }, bucket: 11, search: 'map' }], ['nothing found', { page: 'sessions', search: 'no such thing', typing: true }],
  ['help', { overlay: { kind: 'help' } }], ['find', { overlay: { kind: 'find', text: 'map', index: 0 } }], ['session', { overlay: { kind: 'session', key: 'a atlas' } }], ['wide letters', { page: 'sessions', overlay: { kind: 'session', key: 'b harbor-with-a-long-name' } }],
  ['no price', { overlay: { kind: 'session', key: 'd atlas' } }], ['gone', { overlay: { kind: 'session', key: 'nobody' } }], ['plan', { page: 'plans', overlay: { kind: 'plan', id: 'claude' } }], ['unread plan', { overlay: { kind: 'plan', id: 'kimi' } }], ['fixed', { page: 'optimize', overlay: { kind: 'fixed' } }],
]
const STARTED: Data = { ...DATA, periods: { ...DATA.periods, today: periodView('today', payload({ startedBy: [[1, 0], [3, 0]] }))! } }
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

/// Goes along the edges of every box: both sides go down to the same line, and boxes beside each other touch.
function openBoxes(screen: Screen): string[] {
  const faults: string[] = [], at = (x: number, y: number): string => screen.cells[y]?.[x]?.text ?? '', tip = screen.text().findIndex(line => line.startsWith(' tip ')), last = tip < 0 ? screen.height - 1 : tip
  for (let y = 0; y < screen.height; y++) for (let x = 0; x < screen.width; x++) {
    if (at(x, y) !== '╭') continue
    let end = x + 1, bottom = y + 1
    while (end < screen.width && at(end, y) !== '╮' && at(end, y) !== '╭') end++
    // The last line of the window and the tip above it are not part of the page, and a long page goes on below them.
    while (bottom < last && at(x, bottom) === '│' && /[│┃]/.test(at(end, bottom))) bottom++
    if (at(end, y) !== '╮' || !(bottom === last || (at(x, bottom) === '╰' && at(end, bottom) === '╯'))) faults.push(`the box at ${x},${y} is open at ${bottom}`)
    if (end + 1 < screen.width && !/^[╭┃│ ]$/.test(at(end + 1, y))) faults.push(`${JSON.stringify(at(end + 1, y))} stands beside the box at ${x},${y}`)
  }
  return faults
}

describe('every page at every size', () => {
  it('has every box closed, with both sides on the same line', () => {
    for (const page of PAGES) for (const period of ['today', '30days', 'lifetime'] as const) for (const [width, height] of SIZES) {
      expect(openBoxes(draw({ page, period }, width, height)), `${page} ${period} at ${width} by ${height}`).toEqual([])
    }
  })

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

  it('with sessions that others started', () => {
    for (const [name, state] of STATES) for (const [width, height] of SIZES) expectSound(draw(state, width, height, STARTED), `${name} at ${width} by ${height}`)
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
    expect(screen).toMatch(/4 sessions .*≥ \$10\.00/)
    expect(lines(draw({ page: 'overview' }, 120, 34, { ...DATA, live: null }))).toContain('? limits not read')
  })

  it('counts a part as a part while a file cannot be read', () => {
    const data = { ...DATA, periods: { today: periodView('today', payload({ hydration: { indexedFiles: 199, totalFiles: 200 } }))! } }, screen = lines(draw({}, 120, 30, data))
    expect(screen).toContain('≥ $10.00')
    expect(lines(draw({ unit: 'tokens' }, 120, 30, data))).toMatch(/≥ 4\.0M.*≥ 40\.0K/)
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

  it('fills a bar of Compare only for 100%, and says how few edits a rate comes from', () => {
    const key = 'pair:claude-opus-4-8:gpt-5.5', known = DATA.comparisons[key]!, category = (name: string, a: [number, number], b: [number, number]) => ({ ...known.categories[0]!, category: name, oneShotRateA: a[0], editTurnsA: a[1], oneShotRateB: b[0], editTurnsB: b[1], winner: 'a' as const })
    const data = { ...DATA, comparisons: { [key]: { ...known, categories: [category('coding', [94, 145], [83, 107]), category('debugging', [100, 103], [84, 64]), category('delegation', [57, 14], [78, 46])] } } }
    for (const [width, height] of [[160, 50], [120, 40], [80, 40]] as const) {
      const screen = draw({ page: 'compare' }, width, height, data), row = (name: string) => { const y = screen.text().findIndex(line => line.includes(name)); return { text: screen.text()[y]!, bold: screen.cells[y]!.filter(cell => cell.bold).map(cell => cell.text).join(''), left: screen.cells[y]!.filter(cell => cell.text === '█' && cell.fg === screen.theme.tone('orange')).length, all: screen.cells[y]!.filter(cell => /[█-▏░]/.test(cell.text)).length / 2 } }
      expect(row('Debugging').text, String(width)).toMatch(/100% of 103 .*84% of 64/)
      expect(row('Debugging').left, String(width)).toBe(row('Debugging').all)
      expect(row('Coding').left, String(width)).toBeLessThan(row('Coding').all)
      expect(row('Coding').bold, String(width)).toBe('94% of 145')
      expect(row('Delegation').text, String(width)).toMatch(/57% of 14 .*78% of 46/)
      expect(row('Delegation').bold, String(width)).toBe('')
    }
  })

  it('names no winner of Compare that worked on only a few edits', () => {
    const key = 'pair:claude-opus-4-8:gpt-5.5', known = DATA.comparisons[key]!, metric = (label: string, formatFn: 'percent' | 'decimal' | 'cost') => ({ section: '', label, valueA: 81, valueB: 100, formatFn, winner: 'b' as const })
    const bold = (edits: number, label: string): string => {
      const data = { ...DATA, models: [{ ...DATA.models![0]!, editTurns: 400 }, { ...DATA.models![1]!, editTurns: edits }], comparisons: { [key]: { ...known, metrics: [metric('One-shot rate', 'percent'), metric('Retry rate', 'decimal'), metric('Cost / edit', 'cost'), metric('Cost / call', 'cost')] } } }
      const screen = draw({ page: 'compare' }, 160, 50, data)
      return screen.cells[screen.text().findIndex(line => line.includes(label))]!.filter(cell => cell.bold).map(cell => cell.text).join('')
    }
    for (const label of ['One-shot rate', 'Tries again', 'Cost of an edit']) { expect(bold(3, label), label).toBe(''); expect(bold(30, label), label).not.toBe('') }
    // This one does not depend on edits.
    expect(bold(3, 'Cost of a call')).not.toBe('')
  })

  it('gives the hours and days of the chart one color', () => {
    const screen = draw({}, 160, 50), top = screen.text().findIndex(line => line.includes('By hour'))
    const colors = new Set(screen.cells.slice(top + 1, top + 5).flatMap(line => line.slice(0, 75).filter(cell => /[▁▂▃▄▅▆▇█]/.test(cell.text)).map(cell => cell.fg)))
    expect(colors).toEqual(new Set([screen.theme.tone('orange'), screen.theme.tone('track')]))
  })

  it('promises no saving for what may be worth its cost', () => {
    const { findings } = DATA, keep = { ...DATA, findings: { ...findings!, findings: findings!.findings.map(finding => ({ ...finding, class: 'keep' as const })) } }
    const text = lines(draw({ page: 'optimize' }, 160, 50, keep))
    expect(text).toContain('~$40.00 extra in 30 days, maybe worth it')
    expect(text).not.toMatch(/~[$]40[.]00 could be saved/)
  })

  it('has every tab of the breakdown on a line that is just wide enough', () => {
    for (const width of [160, 80, 64, 60, 56]) expect(lines(draw({ page: 'breakdown' }, width, 30)), String(width)).toMatch(/Project .*Model .*Tool .*(Activity|Work) .*Branch .*Day .*Actions .*Other/)
  })

  it('says what the chosen finding would save, beside the button that fixes it', () => {
    for (const [width, height] of [[160, 50], [120, 34], [80, 24]] as const) expect(lines(draw({ page: 'optimize' }, width, height)), `${width} by ${height}`).toMatch(/~[$]40[.]00 could be saved in 30 days[^]*Fix it/)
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
    const other = { ...DATA.live![0]!, id: 'elsewhere', project: 'lighthouse' }, live = [...DATA.live!, other]
    expect(lines(draw({ page: 'live' }, 120, 34, { ...DATA, live }))).toContain('Live 2')
    const part = lines(draw({ page: 'live' }, 120, 34, { ...DATA, live, scope: { ...EVERYTHING, project: ['atlas'] } }))
    expect(part).toContain('Live 1')
    expect(part).not.toContain('lighthouse')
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
    expect(draw({ period: 'month' }, 120, 34, { ...DATA, periods: { ...DATA.periods, month: periodView('month', answer)! } }).text().join('\n')).toContain('▼ 75% vs the day before')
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
    const narrow = draw({ period: 'all' }, 112, 34, data), wide = draw({ period: 'all' }, 290, 45, data)
    const pointed = (screen: Screen, width: number, height: number): string => { const y = screen.text().findIndex(line => /\$9[02]\.00 +█/.test(line)); return lines(draw({ period: 'all', mouse: { x: screen.text()[y]!.indexOf('█'), y } }, width, height, data)) }
    expect(pointed(wide, 290, 45)).toContain('Sun 18 Jan $90.00')
    expect(lines(narrow)).toContain('Every 3 days')
    expect(pointed(narrow, 112, 34)).toContain('18 Jan to 20 Jan $92.00')
    expect(narrow.clicks.filter(click => click.action?.do === 'go' && click.action.bucket !== undefined)).toEqual([])
  })

  it('names no day after the end of a time that is over', () => {
    const answer = payload({ buckets: Array.from({ length: 80 }, (_, i) => { const day = new Date(2024, 4, 27 + i * 7); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` }), models: { 'Opus 4.8': Array.from({ length: 80 }, (_, i) => i === 79 ? 9 : 1) } })
    answer.overview!.bucket = 'week'
    answer.overview!.total.to = '2025-12-03'
    const data = { ...DATA, periods: { ...DATA.periods, custom: periodView('custom', answer)! } }, text = draw({ period: 'custom' }, 190, 34, data).text(), y = text.findIndex(line => line.includes('$10.00')), x = text[y]!.slice(0, 95).lastIndexOf('█')
    expect(lines(draw({ period: 'custom', mouse: { x, y } }, 190, 34, data))).toContain('24 Nov to 3 Dec $10.00')
  })

  it('gives a model only what is its own in a session with several', () => {
    const own = DATA.periods.today!, sessionList = own.sessionList.map(session => session.id === 'c' ? { ...session, model: 'Opus 4.8', models: ['Opus 4.8', 'Sonnet 5'], cost: 3.5, byModel: { 'Opus 4.8': { cost: 2, tokens: 900 }, 'Sonnet 5': { cost: 1.5, tokens: 100 } } } : session)
    const page = (tab: 'model' | 'project', pick: string): string => lines(draw({ page: 'breakdown', tab, pick }, 160, 45, { ...DATA, periods: { ...DATA.periods, today: { ...own, sessionList, rows: { ...own.rows, project: own.rows.project.map(row => ({ ...row, cost: 9.9 })) } } } }))
    expect(page('model', 'model:Sonnet 5:')).toMatch(/Sonnet 5 ─[^]*1 session[^]*[█▌] +atlas +[$]1[.]50/)
    expect(page('model', 'model:Sonnet 5:')).toMatch(/Sessions of Sonnet 5 .*its part of each[^]*13:30 +[$]1[.]50/)
    expect(page('project', 'project:atlas:')).toMatch(/Opus 4[.]8 +[$]8[.]40[^]*Sonnet 5 +[$]1[.]50/)
    expect(page('project', 'project:atlas:')).not.toContain('Deleted sessions')
  })

  it('names what no session accounts for, and adds nothing up to more than the row', () => {
    const own = DATA.periods.today!, project = (cost: number, unpriced = own.unpriced): string => lines(draw({ page: 'breakdown', tab: 'project', pick: 'project:atlas:' }, 160, 45, { ...DATA, periods: { ...DATA.periods, today: { ...own, unpriced, rows: { ...own.rows, project: own.rows.project.map(row => row.name === 'atlas' ? { ...row, cost } : row) } } } }))
    expect(project(10)).toMatch(/Opus 4[.]8 +[$]6[.]40[^]*Sonnet 5 +[$]1[.]50[^]*Deleted sessions +[$]2[.]10/)
    expect(project(10, new Set(['local-model']))).toMatch(/Sonnet 5 +[$]1[.]50[^]*local-model +no price[^]*Deleted sessions/)
    expect(project(5)).not.toMatch(/Opus 4[.]8 +[$]6[.]40/)
  })

  it('puts the models that find no line of their own together in one', () => {
    const own = DATA.periods.today!, byModel = Object.fromEntries([4, 3, 2, 0.75, 0.5, 0.25].map((cost, i) => [`model-${i}`, { cost, tokens: 10 }]))
    const today = { ...own, sessionList: [{ ...own.sessionList[0]!, cost: 10.5, models: Object.keys(byModel), byModel }], rows: { ...own.rows, project: own.rows.project.map(row => ({ ...row, cost: 10.5 })) } }
    const text = lines(draw({ page: 'breakdown', tab: 'project', pick: 'project:atlas:' }, 160, 45, { ...DATA, periods: { ...DATA.periods, today } }))
    expect(text).toMatch(/model-3 +[$]0[.]75[^]*2 more +[$]0[.]75/)
    expect(text).not.toContain('model-4')
  })

  it('stands while a session that just started is not yet known in full', () => {
    const today = DATA.periods.today!, data = { ...DATA, periods: { ...DATA.periods, today: { ...today, sessionList: today.sessionList.map((session, i) => i ? session : { ...session, models: null, byModel: undefined }) } } }
    expect(lines(draw({ page: 'breakdown', tab: 'model' }, 160, 50, data))).toContain('Sessions of')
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
  })

  it('is always right for a day that is over', () => {
    const id = 'day:2026-03-17' as const, day = { ...DATA.periods.today!, id, from: '2026-03-17', to: '2026-03-17' }, data = { ...DATA, periods: { ...DATA.periods, [id]: day }, readAt: { today: NOW, [id]: at(18, 14, 5) } }
    expect(draw({ period: id }, 120, 34, data).text().at(-1)).not.toContain('Figures from')
    expect(draw({ period: id }, 120, 34, { ...data, periods: { ...data.periods, [id]: { ...day, isPartial: true } } }).text().at(-1)).toContain('Figures from 14:05')
  })
})

describe('plans', () => {
  const window = (label: string, usedPct: number): typeof PLANS[number]['windows'][number] => ({ label, usedPct, resetsAt: at(29, 9).toISOString() })
  const pools = { ...PLANS[0]!, id: 'cursor', name: 'Grok Build Pro', windows: [window('Monthly', 36), window('Auto', 33), window('API', 100)] }

  it('are not used up when only a pool or a model of theirs is', () => {
    const data = { ...DATA, plans: [pools] }
    for (const [width, height] of [[190, 50], [120, 34], [80, 24], [60, 30], [44, 40]] as const) {
      const text = lines(draw({}, width, height, data)) + lines(draw({ page: 'plans' }, width, height, data))
      expect(text, `${width} by ${height}`).toContain('36%')
      expect(text, `${width} by ${height}`).not.toMatch(/used up|100%|back /)
    }
    expect(lines(draw({ page: 'plans', overlay: { kind: 'plan', id: 'cursor' } }, 120, 34, data))).toMatch(/API.*[^]*100%/)
  })

  const several = (windows: typeof PLANS[number]['windows'], count = 5): Data => ({ ...DATA, plans: Array.from({ length: count }, (_, i) => ({ ...PLANS[0]!, id: `p${i}`, name: `Plan ${i}`, windows })) })

  it('show the whole name of every limit, with its bar', () => {
    const names = ['gemini-3.1-pro', 'gemini-3.1-flash', 'Weekly · Opus'], data = several(names.map((name, i) => window(name, 20 + i)), 4)
    for (const [width, height] of [[190, 50], [160, 50], [120, 34], [100, 30], [80, 24], [60, 30]] as const) {
      const text = lines(draw({ page: 'plans' }, width, height, data))
      for (const [i, name] of names.entries()) expect(text, `${name}, ${width} by ${height}`).toMatch(new RegExp(`${name} +[^ 0-9][^%]* ${20 + i}%`))
    }
    expect(lines(draw({ page: 'plans' }, 160, 50, data))).toMatch(/gemini-3\.1-pro.* 20% +resets 29 Mar/)
  })

  it('keep all cards on screen where whole names would push some off', () => {
    expect(lines(draw({ page: 'plans' }, 120, 24, several([window('GPT-5.3-Codex-Spark · Weekly', 20)], 9)))).toContain('Plan 8')
  })

  it('do not say that a plan will last when a model of it runs out before', () => {
    const lasts = [{ ...window('5-hour', 1), resetsAt: at(18, 17).toISOString() }, { ...window('Weekly', 40), resetsAt: at(20, 9).toISOString() }], opus = (usedPct: number) => ({ ...window('Weekly · Opus', usedPct), resetsAt: at(20, 9).toISOString() })
    const page = (...windows: typeof lasts) => draw({ page: 'plans' }, 120, 34, several(windows, 1))
    expect(lines(page(...lasts, opus(40)))).toContain('will last')
    expect(lines(page(...lasts, opus(90)))).toMatch(/Plan 0 .* Opus out Thu \d\d:\d\d /)
    expect(lines(page(...lasts, opus(100)))).toMatch(/Plan 0 .* Opus used up /)
    for (const used of [90, 100]) expect(lines(page(...lasts, opus(used)))).not.toContain('will last')
    // The whole plan matters more.
    expect(lines(page({ ...lasts[1]!, usedPct: 100 }, opus(100)))).toMatch(/Plan 0 ─+ used up /)
  })

  it('say that a plan will last only when every limit of it is known to', () => {
    const limit = (label: string, usedPct: number, resetsAt: Date | null) => ({ label, usedPct, resetsAt: resetsAt && resetsAt.toISOString() }), fine = limit('5-hour', 10, at(18, 17)), weekly = limit('Weekly', 40, at(20, 9))
    const page = (...windows: ReturnType<typeof limit>[]): string => lines(draw({ page: 'plans' }, 120, 34, several(windows as typeof PLANS[number]['windows'], 1))) + lines(draw({}, 120, 34, several(windows as typeof PLANS[number]['windows'], 1)))
    expect(page(fine, weekly)).toContain('will last')
    // A limit nothing was used of yet has no time it starts again.
    expect(page(limit('5-hour', 0, null), weekly)).toContain('will last')
    expect(page(fine, weekly, limit('API', 60, null))).toContain('will last')
    // No time it starts again, or only just started.
    for (const unknown of [limit('Weekly', 78, null), limit('Weekly', 60, at(25, 12)), limit('Weekly · Opus', 50, null)]) expect(page(fine, unknown), unknown.label).not.toContain('will last')
    // The first page shows the limit that is closest to its end.
    expect(page(fine, limit('Weekly', 78, null))).toMatch(/Plan 0 .* 78% +reset unknown/)
    for (const model of [limit('Spark · 5-hour', 99, at(18, 20)), limit('Weekly · Opus', 95, null)]) {
      expect(page(weekly, model), model.label).not.toContain('will last')
      expect(page(weekly, model), model.label).toMatch(/Plan 0 .* (Spark|Opus) almost (used )?up[^]*Plan 0 .* 40% +(Spark|Opus) almost/)
    }
    expect(page(limit('5-hour', 99, at(18, 20)), weekly)).toContain('almost used up')
    // The whole plan matters more than a model that is no worse off.
    expect(page(limit('Weekly', 95, null), limit('Weekly · Opus', 95, null))).not.toContain('Opus almost used up ─')
    const screen = draw({}, 120, 34, several([weekly, limit('Weekly · Opus', 95, null)] as typeof PLANS[number]['windows'], 1)), row = screen.cells.find(cells => cells.map(cell => cell.text).join('').includes('Opus almost'))!
    expect(row[row.map(cell => cell.text).join('').indexOf('Opus almost')]!.fg).toBe(screen.theme.tone('amber'))
  })

  it('warn on the first page of a model that runs out, and of a limit that is almost used up', () => {
    const resetsAt = at(20, 9).toISOString(), claude = { ...PLANS[0]!, windows: [{ ...window('Weekly', 40), resetsAt }, { ...window('Weekly · Opus', 90), resetsAt }] }
    const copilot = (resets: string | null) => ({ ...PLANS[0]!, id: 'copilot', name: 'Copilot Pro', windows: [{ label: 'Premium requests', usedPct: 88, resetsAt: resets }] })
    for (const [width, height] of [[160, 50], [120, 34], [80, 24], [44, 40]] as const) {
      const text = (reset: string | null): string => lines(draw({}, width, height, { ...DATA, plans: [claude, copilot(reset)] }))
      expect(text(null), `${width} by ${height}`).toMatch(/Claude Max.* 40% +Opus out/)
      expect(text(null), `${width} by ${height}`).toMatch(/Copilot Pro.* 88% +almost/)
      expect(text(at(30, 2).toISOString()), `${width} by ${height}`).toMatch(/Copilot Pro.* 88% +(runs )?out Sat/)
    }
    // The one in worse shape stands first.
    expect(planViews([{ ...PLANS[0]!, id: 'fine', windows: [{ ...window('Weekly', 60), resetsAt }] }, claude], NOW).map(plan => plan.id)).toEqual(['claude', 'fine'])
  })

  it('mark what their work is worth once, on the card and beside the bar, when a part has no price or is still being read', () => {
    const month = DATA.periods.month!, rows = { ...month.rows, tool: month.rows.tool.map(row => ({ ...row, atLeast: true })) }
    const text = lines(draw({ page: 'plans' }, 160, 50, { ...DATA, periods: { ...DATA.periods, month: { ...month, rows } } }))
    expect(text).toMatch(/pay [$]200, work worth ≥ [$]/)
    expect(text).toMatch(/≥ [$][\d.,]+ +you pay [$]200/)
    expect(text).not.toContain('≥ ≥')
  })

  it('leave out one that nobody uses, but not on their own page', () => {
    const plans = planViews([pools, { id: 'plan:grok', name: 'Dear Plan', tool: 'grok', readAt: null, windows: [], problem: 'limits not read yet', price: 300, isIdle: true }], NOW)
    const text = (page: State['page']): string => lines(frame({ ...initialState(), page }, DATA, { width: 120, height: 34, theme: createTheme('ember', 'full', null), chars: FULL_CHARACTERS, now: NOW, plans, mouse: true }))
    expect(text('overview')).not.toContain('Dear Plan')
    expect(text('plans')).toMatch(/Dear Plan[^]*you entered \$300/)
  })

  it('say why a tool could not answer', () => {
    const plan = (away: 'signedOut' | 'notRunning'): Data['plans'][number] => ({ id: away, name: away, tool: 'claude', readAt: null, windows: [], problem: 'Open it first.', price: null, away })
    const screen = draw({}, 120, 34, { ...DATA, plans: [plan('signedOut'), plan('notRunning')] })
    expect(lines(screen)).toMatch(/signedOut.*no login found[^]*notRunning.*app not open/)
    expect(screen.clicks.some(click => click.tip === 'notRunning: Open it first.')).toBe(true)
  })

  it('ask for limits nobody has read when they are clicked', () => {
    const screen = draw({}, 120, 34, { ...DATA, plans: [{ id: 'not-asked:claude', name: 'Claude', tool: 'claude', readAt: null, windows: [], problem: 'limits not read yet', price: null }] })
    expect(lines(screen)).toContain('click to read')
    expect(screen.clicks.find(click => click.tip === 'Read the limits of Claude')?.action).toEqual({ do: 'effect', effect: { run: 'readLimits' } })
  })
})

describe('a window of any size', () => {
  const OWN = DATA.periods.today!, FULL = { ...DATA, reports: { today: { ...REPORT, shell: [{ name: 'npm', calls: 5 }, { name: 'git', calls: 3 }] } } }
  const TABLES = ['Plans', 'By project', 'By model', 'By activity', 'By tool', 'Sessions', 'Agent tools', 'Shell commands', 'MCP servers', 'Skills and agents']
  /// In the order of `PANELS`. A figure is named Sessions too, so that one is told by its rows.
  const TITLES = [/By hour/, /─ Plans ─/, /By project/, /By model/, /By activity/, /By tool/, /Fix the login redirect/, /Agent tools/, /Shell commands/, /MCP servers/, /Skills and agents/]
  /// Every line of a page, from its top to its end.
  function whole(change: Partial<State>, width: number, height: number, data: Data = FULL): string[] {
    const seen: string[] = []
    for (let to = 0; ;) {
      const scroll = Object.fromEntries(['overview', 'narrow', 'actions', 'other'].map(name => [`page-${name}`, to]))
      const screen = draw({ ...change, scroll }, width, height, data), page = screen.wheels.find(wheel => wheel.rows), text = screen.text()
      if (!page) return text
      expect(page.top, `${width} by ${height}`).toBe(to)
      for (let y = 0; y < page.h; y++) seen[to + y] = text[page.y + y]!
      if (to === page.last) return seen
      to = Math.min(page.last, to + page.page)
    }
  }

  it('reaches every table, in the same order', () => {
    for (const width of [36, 44, 55, 56, 66, 75, 76, 90, 100, 111, 112, 130, 149, 150, 190, 220]) {
      for (const height of [14, 20, 24, 31, 32, 45, 60]) {
        const text = whole({}, width, height).join('\n'), name = `${width} by ${height}`, places = TABLES.map(title => text.lastIndexOf(`─ ${title} ─`))
        expect(places.filter(place => place < 0), `${name}: ${TABLES.filter((_, i) => places[i]! < 0).join()}`).toEqual([])
        expect(places, name).toEqual([...places].sort((a, b) => a - b))
        expect(text, name).toMatch(/(By hour|Every \d hours) /)
        expect(text, name).toContain('npm')
      }
    }
  })

  it('is as sound with any panel hidden, and with all of them', () => {
    for (const hidden of [...PANELS.map(id => [id]), ['chart', 'project', 'work', 'sessions', 'skills'], PANELS] as PanelId[][]) {
      for (const [width, height] of [[50, 40], [66, 30], [80, 24], [112, 34], [160, 50]] as const) {
        const name = `${width} by ${height} without ${hidden.join()}`, text = whole({ hidden }, width, height).join('\n')
        expectSound(draw({ hidden }, width, height, FULL), name)
        TITLES.forEach((title, i) => expect(title.test(text), `${name}: ${title.source}`).toBe(!hidden.includes(PANELS[i]!)))
      }
    }
  })

  it('says how many rows a table left out', () => {
    const project = Array.from({ length: 14 }, (_, i) => ({ ...OWN.rows.project[0]!, name: `place ${i}`, key: `/w/${i}`, cost: 20 - i })), data = { ...FULL, periods: { ...DATA.periods, today: { ...OWN, rows: { ...OWN.rows, project } } } }
    for (const [width, height] of [[50, 40], [80, 24], [112, 30]] as const) {
      const text = whole({}, width, height, data).join('\n'), shown = project.filter(row => new RegExp(`${row.name} `).test(text)).length
      expect(shown, `${width}`).toBeGreaterThan(4)
      expect(text, `${width}`).toContain(` ${14 - shown} more `)
    }
    // Hidden sessions leave their lines to it.
    expect(lines(draw({ hidden: ['sessions'] }, 160, 45, data))).toMatch(/place 0 [^]*place 13 /)
    expect(lines(draw({}, 160, 45, data))).not.toContain('place 9 ')
  })

  it('leaves nothing out of the lists that have no other page', () => {
    const reports = { today: { ...REPORT, shell: Array.from({ length: 40 }, (_, i) => ({ name: `command-${i}-`, calls: 90 - i })) } }, skills = Array.from({ length: 25 }, (_, i) => ({ name: `helper-${i}-`, cost: 30 - i, calls: 3 })), accounts = skills.map((_, i) => ({ name: `account-${i}-`, cost: 1 }))
    const data = { ...FULL, reports, periods: { ...DATA.periods, today: { ...OWN, skills, accounts } } }
    for (const [width, height] of [[80, 20], [120, 24], [56, 14]] as const) {
      for (const [tab, name, count] of [['actions', 'command', 40], ['actions', 'helper', 25], ['other', 'account', 25]] as const) {
        const { wheels } = draw({ page: 'breakdown', tab }, width, height, data), at = `${tab} at ${width} by ${height}`
        if (wheels.some(wheel => wheel.rows)) expect(new Set(whole({ page: 'breakdown', tab }, width, height, data).join().match(new RegExp(`${name}-\\d+-`, 'g'))).size, at).toBe(count)
        else expect(wheels.some(wheel => wheel.ids.length === count), at).toBe(true)
      }
    }
  })

  it('says in the narrow view that its lists are not from today', () => {
    const idle = payload()
    idle.current.calls = idle.overview!.total.calls = 0
    const data = { ...FULL, periods: { ...DATA.periods, today: periodView('today', idle)! } }
    expect(whole({}, 50, 24, data).join('\n')).toMatch(/today[^]*The last 7 days[^]*Every 2 days[^]*By project/)
    expect(whole({}, 50, 24).join('\n')).not.toContain('The last 7 days')
  })

  it('keeps the bars of the chart apart, equally wide and evenly named', () => {
    const buckets = Array.from({ length: 30 }, (_, i) => { const day = new Date(2026, 1, 17 + i); return `2026-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` })
    const month = periodView('30days', payload({ buckets, models: { 'Opus 4.8': buckets.map((_, i) => 60 + i) } }))!, data = { ...FULL, periods: { ...DATA.periods, '30days': month } }
    for (let width = 56; width <= 230; width++) {
      const text = draw({ period: '30days' }, width, 40, data).text(), top = text.findIndex(line => /By day|Every \d+ days/.test(line)), end = width < 76 ? width : Math.floor(width / 2)
      const bars = [...text[top + 3]!.slice(0, end).matchAll(/█+/g)], names = [...text[top + 4]!.slice(0, end).matchAll(/\d+ [A-Z][a-z]+/g)], apart = (all: RegExpMatchArray[]): number[] => [...new Set(all.slice(1).map((one, i) => one.index! - all[i]!.index!))]
      expect(new Set(bars.map(bar => bar[0].length)).size, `${width}: widths`).toBe(1)
      expect(apart(bars).length, `${width}: gaps`).toBe(1)
      expect(apart(names).length, `${width}: names`).toBeLessThanOrEqual(1)
      expect(names.length, `${width}: names`).toBeGreaterThan(1)
      expect(bars.length, `${width}`).toBeGreaterThanOrEqual(10)
    }
  })

  it('rounds the top of the chart instead of cutting it', () => {
    const buckets = Array.from({ length: 24 }, (_, hour) => hour), data = { ...FULL, periods: { ...DATA.periods, today: periodView('today', payload({ buckets, models: { 'Opus 4.8': buckets.map(hour => hour === 11 ? 138.95 : 0) } }))! } }
    expect(lines(draw({}, 160, 50, data))).toMatch(/\$139 .*█/)
  })

  it('has nothing on it that does not work', () => {
    const own = draw({}, 50, 40).clicks.filter(click => click.action?.do === 'chart')
    expect(own).toHaveLength(1)
    expect(lines(draw({ chart: 'total' }, 50, 40))).not.toEqual(lines(draw({}, 50, 40)))
  })
})

describe('at first sight', () => {
  it('writes the name CodeBurn in its own color, whatever the colors and the size', () => {
    for (const theme of Object.keys(THEMES) as ThemeId[]) for (const background of ['#ffffff', '#000000', null]) for (const [width, height] of [[150, 40], [40, 30]] as const) {
      const line = draw({}, width, height, DATA, { theme, background }).cells[0]!, start = line.map(cell => cell.text).join('').indexOf('CodeBurn')
      expect(start, `${theme} ${width}`).toBeGreaterThanOrEqual(0)
      expect(new Set(line.slice(start, start + 8).map(cell => cell.fg))).toEqual(new Set(['#ff8c42']))
    }
  })

  it('a chart takes no more than a strip, and Live has none', () => {
    for (const [width, height] of [[220, 70], [160, 50], [100, 30]] as const) {
      const text = draw({}, width, height).text(), top = text.findIndex(line => line.includes('By hour')), end = text.findIndex((line, y) => y > top && line.startsWith('╰'))
      expect(end - top + 1, `${width} by ${height}`).toBeLessThanOrEqual(6)
    }
    expect(lines(draw({ page: 'live' }, 160, 50))).not.toMatch(/last hour|per minute|By hour/)
    expect(lines(draw({ page: 'breakdown' }, 160, 50))).not.toContain('By hour')
  })

  it('a session without a title says its project once', () => {
    const row = draw({}, 160, 50).text().find(line => line.includes('13:30'))!
    expect(row.match(/atlas/g)).toHaveLength(1)
    expect(draw({ page: 'breakdown', pick: 'project:atlas:' }, 160, 50).text().find(line => line.includes('13:30'))).toContain('No title')
  })

  it('no context is fuller than full', () => {
    const live = [{ ...DATA.live![0]!, contextTokens: 210_000 }]
    expect(lines(draw({ page: 'live' }, 120, 34, { ...DATA, live }))).toMatch(/context +210\.0K tokens/)
  })
})

describe('the four figures at the top', () => {
  const today = DATA.periods.today!, day = (cost: number, calls: number, sessions: number, atLeast = false): Data => ({ ...DATA, periods: { ...DATA.periods, today: { ...today, cost, calls, sessions, atLeast, sessionsAtLeast: atLeast } } })
  const DAYS = [DATA, day(395.16, 2126, 7), day(395.16, 2126, 7, true), day(12_345.6, 123_456, 1234, true), day(4_321_987, 12_345_678, 98_765), day(0.004, 3, 1)]
  const cards = (text: string): string[] => { const rows = text.split('\n'), from = rows.findIndex(row => /─ (Cost|Tokens)/.test(row)); return rows.slice(from, rows.findIndex((row, i) => i > from && row.includes('╰')) + 1) }

  it('are all large or all small, and nothing around them is cut', () => {
    const seen = new Set<string>()
    for (const [i, data] of DAYS.entries()) for (const unit of ['cost', 'tokens'] as const) for (const height of [24, 32, 50]) for (const width of [56, 57, 60, 68, 75, 76, 90, 100, 111, 112, 113, 118, 130, 150, 160, 220]) {
      const rows = cards(lines(draw({ unit }, width, height, data))), at = `day ${i} in ${unit} at ${width} by ${height}`
      const parts = rows.slice(1, -1).map(row => row.split('││')), large = [0, 1, 2, 3].map(tile => parts.some(part => /[▄▀█]/.test(part[tile]!)))
      expect(new Set(large).size, `${at}\n${rows.join('\n')}`).toBe(1)
      expect(rows.join('\n'), at).not.toContain('…')
      seen.add(`${large[0] ? 'large' : 'small'} ${rows.length}`)
    }
    expect([...seen].sort()).toEqual(['large 5', 'small 3'])
  })

  it('are small in low cards where a window is narrow, however high it is', () => {
    const rows = cards(lines(draw({}, 60, 50, day(395.16, 2126, 7))))
    expect(rows).toHaveLength(3)
    expect(rows[1]).toMatch(/│ \$395\.16 +││ 2,126 +││ 7 +││ \d+% +│/)
  })
})

describe('a tool that says what it cost, but counts no tokens', () => {
  const sessions = [{ id: 'a', title: 'Counted work', project: 'atlas', model: 'Opus 4.8', cost: 6, prompts: 2, start: at(18, 9) }, { id: 'k', title: 'Uncounted work', project: 'harbor', model: 'house-model', tool: 'housetool', cost: 40, prompts: 3, start: at(18, 11) }]
  function day(made: typeof sessions): Data {
    const answer = payload({ sessions: made, models: Object.fromEntries(made.map(({ model, cost }) => [model, Array.from({ length: 24 }, (_, hour) => hour === 9 ? cost : 0)])), projects: Object.fromEntries(made.map(({ project, cost }) => [project, cost])) })
    const block = answer.overview!, isCounted = (i: number): boolean => made[i]!.id === 'a', all = made.length > 1 ? 1_000_000 : 0
    Object.assign(block.total, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: all })
    block.splits.tool.rows.forEach((row, i) => Object.assign(row, { cost: made[i]!.cost, tokens: isCounted(i) ? all : 0 }))
    block.splits.model.rows.forEach((row, i) => { row.tokens = isCounted(i) ? all : 0 })
    for (const cell of block.splits.model.cells) cell[3] = isCounted(cell[1]) ? all : 0
    answer.current.topModels.forEach((model, i) => Object.assign(model, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: isCounted(i) ? all : 0 }))
    const report = made.map((session, i) => ({ sessionId: session.id, project: session.project, provider: session.tool ?? 'claude', cost: session.cost, isEstimated: false, turns: 1, startedAt: session.start.toISOString(), endedAt: session.start.toISOString(), models: [session.model], title: session.title, durationMs: 60_000, cacheHitPercent: null, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: isCounted(i) ? all : 0 }))
    return { ...DATA, live: [], periods: { ...DATA.periods, today: withSessionDetails(periodView('today', answer)!, report) }, details: { today: report } }
  }
  const shown = (change: Partial<State>, data: Data): string => lines(draw({ ...change, unit: 'tokens' }, 160, 50, data))

  it('is listed with a question mark beside those that do', () => {
    const data = day(sessions), text = shown({}, data)
    for (const name of ['housetool', 'harbor', 'house-model', 'Uncounted work']) expect(text, name).toMatch(new RegExp(`${name}.* \\? `))
    // In large figures: at least 1.0M, and nobody knows how much of it went in.
    expect(text).toMatch(/─ In ─[^]*│ ≥ ▄▄ [^]*│ \? /)
    for (const tab of ['project', 'model', 'tool'] as const) expect(shown({ page: 'breakdown', tab }, data), tab).toMatch(/≥ 1\.0M tokens/)
    expect(shown({ page: 'breakdown', tab: 'other' }, data)).toMatch(/New input.* \? /)
    expect(shown({ overlay: { kind: 'session', key: 'k harbor' } }, data)).not.toMatch(/ 0 +tokens/)
  })

  it('is shown in dollars where it is the only one', () => {
    const text = shown({}, day(sessions.slice(1)))
    expect(text).toMatch(/By hour[^]{0,400}\$40/)
    expect(text).toMatch(/housetool.*\$40\.00/)
    expect(text).not.toMatch(/─ (In|Out) [^]*─ (In|Out) [^]*│ +0 +│/)
  })
})

describe('tokens', () => {
  const tokens = (change: Partial<State>, width = 160, height = 50, data = DATA): string => lines(draw({ ...change, unit: 'tokens' }, width, height, data))

  it('stand for dollars on every first view, by kind', () => {
    const text = tokens({}, 100, 30)
    expect(text).toMatch(/Tokens.*In .*Out .*From cache[^]*4\.0M.*40\.0K.*60\.0K.*3\.6M/)
    expect(text.split('\n').filter(line => line.includes('$')).every(line => /at API prices|Coding|Exploration|Testing/.test(line))).toBe(true)
    expect(tokens({ page: 'sessions' }, 190)).toMatch(/in +out +cached +written +started +tokens[^]*Add a map.*12\.0K +24\.0K +1\.8M +144\.0K +09:12 +2\.0M/)
  })

  it('come first where there are most of them', () => {
    const rows = DATA.periods.today!.rows, few = rows.model.map((row, i) => ({ ...row, tokens: { sum: i * 1_000_000, kinds: null } }))
    const text = tokens({ page: 'breakdown', tab: 'model' }, 160, 45, { ...DATA, periods: { ...DATA.periods, today: { ...DATA.periods.today!, rows: { ...rows, model: few } } } })
    expect(text).toMatch(/Sonnet 5.*2\.0M[^]*GPT-5\.5.*1\.0M/)
  })

  it('are what the chart shows and the last column sorts by', () => {
    const own = DATA.periods.today!, buckets = own.buckets.map((bucket, hour) => ({ ...bucket, tokens: hour === 11 ? 7_700_000 : 0 })), sessionList = own.sessionList.map(session => session.id === 'c' ? { ...session, tokens: { sum: 9_900_000, kinds: null } } : session)
    const data = { ...DATA, periods: { ...DATA.periods, today: { ...own, buckets, sessionList } } }
    expect(tokens({}, 160, 50, data)).toMatch(/By hour[^]{0,400}7\.7M/)
    expect(tokens({ page: 'sessions', sort: 'cost' }, 160, 50, data)).toMatch(/9\.9M[^]*2\.0M/)
  })

  it('that no row can claim are said, and what nobody counts stays in dollars', () => {
    // 18 prompts of 165K tokens each, of 4.0M in all.
    expect(tokens({ page: 'breakdown' })).toMatch(/atlas.*2\.5M[^]*harbor-with-a-long-name.*495\.0K[^]*Not recorded.*1\.0M/)
    expect(tokens({})).toMatch(/By activity ─+ cost ─/)
    expect(tokens({ page: 'breakdown', tab: 'work' })).toMatch(/Coding.*\$6\.00/)
  })

  it('of a project are not known before its sessions are read', () => {
    const data = { ...DATA, details: {}, periods: { today: periodView('today', payload())! } }
    expect(tokens({ page: 'breakdown' }, 160, 50, data)).toContain('Reading...')
    expect(tokens({ page: 'sessions' }, 160, 50, data)).toMatch(/Add a map.* \?/)
  })

  it('marks a cost that is only a part or an estimate, as everywhere', () => {
    const today = { ...DATA.periods.today!, atLeast: true, estimated: true }, data = { ...DATA, periods: { ...DATA.periods, today: { ...today, rows: { ...today.rows, project: today.rows.project.map(row => ({ ...row, atLeast: true })) } } } }
    expect(tokens({}, 160, 50, data)).toContain('≥ $10.00 at API prices')
    expect(tokens({ page: 'breakdown' }, 160, 50, data)).toContain('≥ $7.00 at API prices')
  })
})

describe('the tool menu', () => {
  it('counts a tool as used that has a session, even one without a cost and without tokens', () => {
    const today = DATA.periods.today!, data = { ...DATA, periods: { ...DATA.periods, today: { ...today, rows: { ...today.rows, tool: today.rows.tool.filter(row => row.name !== 'codex') } } } }
    expect(draw({ overlay: { kind: 'menu', menu: 'tool' } }, 120, 34, data).clicks.map(click => click.tip)).toContain('Only codex')
  })

  it('lists every tool found, and shows all the time of one not used in this one', () => {
    const screen = draw({ page: 'sessions', overlay: { kind: 'menu', menu: 'tool' } }, 120, 34), action = (tip: string) => screen.clicks.find(click => click.tip.startsWith(tip))?.action
    expect(lines(screen)).toMatch(/All tools[^]*Claude[^]*codex[^]*opencode[^]*Kimi Code/)
    expect(action('Only codex')).toEqual({ do: 'effect', effect: { run: 'showTool', tool: 'codex' } })
    expect(action('Only Kimi Code')).toEqual({ do: 'effect', effect: { run: 'showTool', tool: 'kimicode', period: 'lifetime' } })
  })

  it('still knows the other tools when only one is shown, and says on every page that it is a part', () => {
    const data = { ...DATA, scope: { ...DATA.scope, provider: 'claude' }, tools: [{ key: 'claude', name: 'Claude' }, { key: 'codex', name: 'codex' }] }, all = { do: 'effect', effect: { run: 'showTool', tool: 'all' } }
    const menu = draw({ overlay: { kind: 'menu', menu: 'tool' } }, 120, 34, data)
    expect(menu.clicks.filter(click => click.row?.list === 'menu').map(click => [click.tip, click.row!.chosen])).toEqual([['All tools', false], ['Only Claude', true], ['Only codex', false]])
    for (const page of PAGES) for (const [width, height] of [[160, 50], [120, 34], [80, 24]] as const) {
      const screen = draw({ page }, width, height, data)
      expect(lines(screen), `${page} ${width}`).toContain('only Claude')
      expect(screen.text().at(-1), `${page} ${width}`).toContain('p Claude')
      expect(screen.clicks.find(click => click.tip === 'Show all tools')?.action, `${page} ${width}`).toEqual(all)
    }
    expect(lines(draw({}, 44, 40, data))).toContain('only Claude')
  })

  it('says what is left of a tool whose files are gone', () => {
    const lifetime = DATA.periods.lifetime!, tool = [...lifetime.rows.tool, { ...lifetime.rows.tool[0]!, name: 'Old Tool', key: 'old', cost: 12.5 }], data = { ...DATA, periods: { ...DATA.periods, lifetime: { ...lifetime, rows: { ...lifetime.rows, tool } } } }
    expect(lines(draw({ page: 'sessions', period: 'lifetime', filter: { tool: 'Old Tool' } }, 120, 34, data))).toContain('The files of these sessions are gone. Their cost was kept: $12.50')
    expect(lines(draw({ page: 'sessions', period: 'today', overlay: { kind: 'menu', menu: 'tool' } }, 120, 34, data))).toContain('Old Tool')
  })
})

describe('a small window', () => {
  it('breaks the facts of a session only between two of them', () => {
    const box = lines(draw({ overlay: { kind: 'session', key: 'a atlas' } }, 44, 40))
    expect(box).toMatch(/● Claude, Opus 4[.]8, Today 09:12, +│[^\n]*\n[^\n]*│   40 min, 12 prompts, atlas, +│[^\n]*\n[^\n]*│   91% from cache +│/)
  })

  it('says a hint in full, in place of the buttons', () => {
    const said = lines(draw({ message: 'Make the window wider for this.' }, 44, 40))
    expect(said).toContain('Make the window wider for this.')
    expect(said).toContain('q Quit')
    expect(said).not.toContain('Panels')
    expect(lines(draw({}, 30, 8))).toMatch(/36 by 12 is enough, now 30 by\s+8[.]/)
  })
})

describe('a plan without a login', () => {
  it('says why in full', () => {
    const problem = 'No Claude Code login found in ~/.claude or in the macOS Keychain. Start claude and log in there once.', plans = DATA.plans!.slice(0, 2).map(plan => ({ ...plan, windows: [], readAt: null, problem }))
    const page = lines(draw({ page: 'plans' }, 100, 30, { ...DATA, plans }))
    expect(page.match(/there once[.]/g)).toHaveLength(2)
    expect(page).not.toContain('…')
  })
})

describe('few colors', () => {
  it('make the chosen row one stripe, with its bar as it was', () => {
    const screen = draw({ page: 'sessions', selected: { list: SESSIONS_LIST, id: 'a atlas' } }, 120, 40, DATA, { depth: '16', background: null })
    const y = screen.text().findIndex(line => line.includes('Add a map view')), row = screen.cells[y]!.slice(2, 80), letters = row.filter(cell => /[a-z$\d]/i.test(cell.text))
    expect(letters.length).toBeGreaterThan(10)
    expect(new Set(letters.map(cell => `${cell.fg} ${cell.inverse}`)).size).toBe(1)
    expect(row.filter(cell => /[█░]/.test(cell.text)).every(cell => !cell.inverse)).toBe(true)
  })
})

describe('a finding', () => {
  it('lists its sessions by name, each on its own line', () => {
    const report = DATA.findings!, first = report.findings[0]!, today = periodView('today', payload({ sessions: [{ id: '5eed0000-aaaa', title: 'Draw the map', model: 'Opus 4.8', cost: 1 }] }))!
    const told = (explanation: string): string => lines(draw({ page: 'optimize', finding: first.id }, 160, 45, { ...DATA, periods: { today }, findings: { ...report, findings: [{ ...first, explanation }] } }))
    const listed = told('Sessions costing more than others: -w-atlas/5eed0000-aaaa on 2026-03-18: $6.40; Temporary folders/ses_1234567890 on 2026-03-17: $3.00 (4.1x avg); +7 more. These usually come from broad prompts.')
    expect(listed).toMatch(/costing more than others:[^]*\n[^\n]* Draw the map, 18 Mar: [$]6[.]40 [^]*\n[^\n]*Temporary folders ses_1234, 17 Mar: [$]3[.]00 \(4[.]1x avg\) [^]*\n[^\n]*and 7 more [^]*\n[^\n]*These usually come/)
    expect(told('Nothing is listed: only told. As one text.')).toContain('Nothing is listed: only told. As one text.')
  })
})

describe('sessions that another one started', () => {
  const list = (change: Partial<State> = {}, data = STARTED, width = 160): string => lines(draw({ page: 'sessions', ...change }, width, 45, data))

  it('are part of it in a list, with their number, and the sum stays the same', () => {
    expect(list()).toMatch(/4 sessions, 2 of them sub sessions ─+ [$]10[.]00 /)
    expect(list()).toMatch(/Add a map view to the trip page [+]2 +atlas +[^\n]*[$]8[.]50/)
    expect(list()).not.toMatch(/行程ページに[^\n]*harbor/)
    expect(lines(draw({}, 160, 50, STARTED))).toMatch(/Add a map view to the trip page [+]2 sub sessions +atlas +09:12 +[$]8[.]50/)
  })

  it('keep their number where the name has to be cut', () => {
    expect(list({}, STARTED, 60)).toMatch(/Add a map[^\n]*… [+]2 +/)
  })

  it('stand alone where the one that started them is left out', () => {
    expect(list({ filter: { tool: 'codex' } })).toMatch(/1 session ─+ [$]2[.]10 [^]*行程ページに/)
    expect(list({ search: 'login' })).toMatch(/1 session ─[^]*Fix the login redirect/)
  })

  it('are listed in the box of that one, each a way to its own box and back', () => {
    const top = { kind: 'session', key: 'a atlas' } as const, box = draw({ overlay: top }, 160, 45, STARTED), run = box.clicks.find(({ row }) => row?.id === 'b harbor-with-a-long-name')!
    expect(lines(box)).toMatch(/[$]6[.]40 itself, the rest in 2 sub sessions/)
    expect(lines(box)).toMatch(/2 sub sessions and 3 helpers[^]*行程ページに[^\n]*GPT-5[.]5 +[$]2[.]10[^]*Fix the login redirect +local-model +[$]0[.]00[^]*Check the map tiles +Haiku 4[.]5 +[$]1[.]50/)
    const opened = reduce({ ...initialState(), overlay: top }, run.action!), own = draw(opened, 160, 45, STARTED)
    expect(lines(own)).toContain('Started by Add a map view to the trip page')
    expect(reduce(opened, { do: 'back' }).overlay).toEqual(top)
    expect(reduce(reduce(opened, { do: 'back' }), { do: 'back' }).overlay).toBeNull()
    expect(reduce(opened, { do: 'close' }).overlay).toBeNull()
    expect(own.clicks.find(({ tip }) => tip === 'Add a map view to the trip page')?.action).toEqual({ do: 'open', overlay: top })
  })

  it('cost dollars in the box, whatever is chosen elsewhere', () => {
    const box = lines(draw({ unit: 'tokens', overlay: { kind: 'session', key: 'a atlas' } }, 160, 45, STARTED))
    expect(box).toMatch(/[$]6[.]40 itself, the rest in 2 sub sessions/)
    expect(box).toMatch(/GPT-5[.]5 +[$]2[.]10[^]*Check the map tiles +Haiku 4[.]5 +[$]1[.]50/)
  })

  it('leave a session without a price marked, and count its tokens', () => {
    const own = periodView('today', payload({ startedBy: [[1, 0], [3, 0]], unpriced: ['local-model'] }))!
    expect(list({}, { ...DATA, periods: { ...DATA.periods, today: own } })).toMatch(/Add a map view to the trip page [^\n]*≥ [$]8[.]50/)
  })
})

describe('one session opened', () => {
  const open = { overlay: { kind: 'session', key: 'a atlas' } } as const

  it('says what the list beside it does not: models, helpers, what stood out, and each prompt with calls and time', () => {
    const box = lines(draw(open, 160, 45))
    for (const known of [/Kept for reuse +[█-▏░]* +144[.]0K +[$]2[.]50/, /Haiku 4[.]5 +[█-▏░]* +[$]0[.]50/, /plus 3 helpers +[$]1[.]75/, /Prompt 4 cost 6 times a usual one +[$]2[.]20/, /already held 48[.]0K tokens +~[$]0[.]90/, /Prompt 2 waited 9 min {20}/, /09:15 +Step 3 of the map view +5 +3 min +[$]1[.]75 +[$]0[.]50/]) expect(box).toMatch(known)
  })

  it('keeps what stood out and the prompts in a small window', () => {
    for (const [width, height] of [[80, 24], [44, 34], [120, 30]] as const) expect(lines(draw(open, width, height)), `${width} by ${height}`).toMatch(/Worth a look[^]*Prompt 4 cost[^]*12 prompts[^]*Step 1 of/)
  })

  it('shows the tokens of a session whose prompts no one can price, and says so', () => {
    const box = lines(draw({ overlay: { kind: 'session', key: 'b harbor-with-a-long-name' } }, 160, 45))
    expect(box).toMatch(/No cost per prompt for codex yet[^]*Answers +[█-▏░]* +6[.]0K/)
    expect(box).not.toContain('Reading its prompts')
    expect(lines(draw(open, 160, 45, { ...DATA, insights: {} }))).toContain('Reading its prompts...')
    expect(lines(draw(open, 160, 45, { ...DATA, insights: {}, failures: { 'insight:a': 'gone' } }))).toContain('Its prompts could not be read')
  })
})

describe('what each day cost', () => {
  it('stands under each bar where there are few, without cutting any', () => {
    const buckets = Array.from({ length: 7 }, (_, i) => `2026-03-${12 + i}`), week = { ...periodView('week', payload({ buckets, models: { 'Opus 4.8': [3.456, 0, 12.3, 220, 1, 8, 9.99] } }))!, from: '2026-03-12', to: '2026-03-18' }, data = { ...DATA, periods: { ...DATA.periods, week } }
    const screen = draw({ period: 'week' }, 160, 50, data)
    expect(lines(screen)).toMatch(/[$]3[.]46 +[$]0 +[$]12[.]30 +[$]220(?:[.]00)? +[$]1[.]00 +[$]8[.]00 +[$]9[.]99 [^]*Thu 12 +Fri 13 +Sat 14 +Sun 15 +Mon 16 +Tue 17 +Wed 18/)
    expect(screen.clicks.find(click => click.tip === 'Open Tue 17 Mar')?.action).toEqual({ do: 'go', page: 'overview', period: 'day:2026-03-17' })
    expect(lines(draw({ period: 'week' }, 56, 50, data))).toMatch(/[$]220 [^]*[$]0 /)
  })

  it('is listed on Breakdown, the newest first, with its sessions and the way to the day', () => {
    const state = { page: 'breakdown', tab: 'day', period: '30days' } as const, screen = draw(state, 160, 50)
    expect(lines(screen)).toMatch(/Wed 18 Mar +90 +1% +[$]33[.]50[^]*Mon 16 Mar +540 +7% +[$]189[.]00/)
    expect(lines(screen)).toMatch(/─ Wed 18 Mar ─+ [$]33[.]50 ─╮/)
    expect(screen.clicks.find(click => click.tip === 'Open Wed 18 Mar')?.action).toEqual({ do: 'go', page: 'overview', period: 'today' })
    expect(draw({ ...state, pick: 'day:2026-03-16' }, 160, 50).clicks.find(click => click.tip === 'Open Mon 16 Mar')?.action).toEqual({ do: 'go', page: 'overview', period: 'day:2026-03-16' })
    expect(lines(draw({ ...state, unit: 'tokens' }, 160, 50))).toMatch(/Mon 16 Mar +6[.]0K +12[.]0K +540[.]0K +42[.]0K +\d+% +600[.]0K/)
  })

  it('is given by the hour within one day, and says what lies outside the days that are kept', () => {
    expect(lines(draw({ page: 'breakdown', tab: 'day' }, 160, 50))).toMatch(/09:00 +64% +[$]6[.]40[^]*11:00 +21% +[$]2[.]10/)
    const month = DATA.periods['30days']!, kept = [...DATA.daily.values()].reduce((sum, { cost }) => sum + cost, 0)
    const data = { ...DATA, periods: { ...DATA.periods, lifetime: { ...month, id: 'lifetime' as const, cost: kept + 500 } } }
    expect(lines(draw({ page: 'breakdown', tab: 'day', period: 'lifetime' }, 160, 70, data))).toMatch(/Before these days +\d+% +[$]500[.]00/)
  })

  it('has no tokens instead of none where nobody kept them', () => {
    const daily = new Map([...DATA.daily].map(([day, use]) => [day, day === '2026-03-16' ? { ...use, tokens: null } : use])), text = lines(draw({ page: 'breakdown', tab: 'day', period: '30days', unit: 'tokens' }, 160, 50, { ...DATA, daily }))
    expect(text).toMatch(/Mon 16 Mar +[?] +[?]/)
    const today = DATA.periods.today!, hours = { ...today, buckets: today.buckets.map(bucket => bucket.id === 9 ? { ...bucket, tokens: 0 } : bucket) }
    expect(lines(draw({ page: 'breakdown', tab: 'day', unit: 'tokens' }, 160, 50, { ...DATA, periods: { ...DATA.periods, today: hours } }))).toMatch(/09:00 +[?] +[?]/)
    // Without them nobody knows what all the days are together.
    expect(text).toMatch(/Sun 15 Mar .*K +[?] +[\d.]+K/)
  })

  it('is not $0 where only a model without a price was used', () => {
    const buckets = Array.from({ length: 7 }, (_, i) => `2026-03-${12 + i}`), local = { id: 'x', title: 'Try the local model', project: 'atlas', model: 'local-model', start: at(17, 10), cost: 0 }
    const answer = payload({ buckets, models: { 'Opus 4.8': [3, 0, 12, 22, 1, 0, 9], 'local-model': [0, 0, 0, 0, 0, 0, 0] }, unpriced: ['local-model'], sessions: [local, { id: 'y', title: 'Mixed', project: 'atlas', model: 'Opus 4.8', start: at(18, 9), cost: 9 }] })
    const week = { ...periodView('week', answer)!, from: '2026-03-12', to: '2026-03-18' }, part = { ...week, sessionList: week.sessionList.map(session => session.id === 'y' ? { ...session, atLeast: true } : session) }
    const text = lines(draw({ period: 'week' }, 160, 50, { ...DATA, periods: { ...DATA.periods, week: part } }))
    expect(text).toMatch(/[$]3[.]00 +[$]0 +[$]12[.]00 +[$]22[.]00 +[$]1[.]00 +[?] +≥ [$]9[.]00/)
    // A week is named after its first day, and its sessions can be from any other.
    const weeks = { ...part, unit: 'week' as const, buckets: [{ ...part.buckets[0]!, id: '2026-03-09', cost: 0 }, { ...part.buckets[0]!, id: '2026-03-16', cost: 0 }], sessionList: part.sessionList.filter(session => session.id === 'x') }
    const pointed = (x: number): string => lines(draw({ period: 'week', mouse: { x, y: 10 } }, 160, 50, { ...DATA, periods: { ...DATA.periods, week: weeks } })), notes = Array.from({ length: 40 }, (_, x) => pointed(x))
    expect(notes.some(shown => shown.includes('week of 16 Mar no price'))).toBe(true)
    expect(notes.some(shown => shown.includes('week of 9 Mar nothing'))).toBe(true)
    const daily = new Map(buckets.map(day => [day, { cost: day === '2026-03-17' ? 0 : 5, calls: 3, tokens: { sum: 100, kinds: null } }]))
    expect(lines(draw({ page: 'breakdown', tab: 'day', period: 'week' }, 160, 50, { ...DATA, daily, periods: { ...DATA.periods, week: part } }))).toMatch(/Tue 17 Mar +3 +[?] +no price/)
  })

  it('is marked where a session of it has no price', () => {
    const month = DATA.periods['30days']!, data = { ...DATA, periods: { ...DATA.periods, '30days': { ...month, atLeast: true, sessionList: month.sessionList.map((session, i) => i ? session : { ...session, cost: null }) } } }
    const text = lines(draw({ page: 'breakdown', tab: 'day', period: '30days' }, 160, 50, data))
    expect(text).toMatch(/Wed 18 Mar .*≥ [$]33[.]50/)
    expect(text).toMatch(/Mon 16 Mar .* [$]189[.]00/)
    expect(text).not.toMatch(/Mon 16 Mar .*≥/)
  })
})

describe('what the old dashboard said', () => {
  it('is on the first page too: the one-shot rate, the average session, and the cost of skills and agents', () => {
    const text = lines(draw({}, 160, 50))
    expect(text).toMatch(/cache +1-shot +cost [^]*1-shot +cost /)
    expect(text).toMatch(/Coding +80% +[$]6[.]00/)
    expect(text).toMatch(/Exploration {5,}[$]3[.]00/)
    expect(text).toContain(' $2.50 each ')
    expect(text).toMatch(/explorer +9x +[$]1[.]10[^]*review +4x +[$]1[.]00/)
    const part = periodView('today', payload({ unpriced: ['local-model'] }))!
    expect(lines(draw({}, 160, 50, { ...DATA, periods: { ...DATA.periods, today: part } }))).toContain(' ~$2.50 each ')
  })
})

describe('what only the full report says', () => {
  const TIPS = ['One-shot rate on Coding is 61% over 40 edit turns. Add the constraints up front.', 'src/map.ts was reworked across 5 sessions (31 edits).']
  const OWN = { ...REPORT, languages: [{ name: 'typescript', calls: 12 }, { name: 'css', calls: 3 }], tips: TIPS, speed: new Map([['Opus 4.8', 41.26]]), overhead: new Map([[DATA.periods.today!.rows.project[0]!.key!, 23_400]]) }
  const data = { ...DATA, reports: { today: OWN } }, later = (seconds: number): Date => new Date(Math.ceil(NOW.getTime() / 24_000) * 24_000 + seconds * 1000)

  it('stands beside its model and its project, and leaves first where there is no room', () => {
    expect(lines(draw({ page: 'breakdown', tab: 'model' }, 170, 45, data))).toMatch(/tok[/]s +calls [^]*Opus 4[.]8 .* 41[.]3 .*[^]*41[.]3 tokens a second/)
    expect(lines(draw({ page: 'breakdown', tab: 'project' }, 170, 45, data))).toMatch(/overhead +sessions [^]* 23[.]4K [^]*~23[.]4K tokens before the first prompt/)
    for (let width = 56; width <= 170; width++) for (const head of draw({}, width, 45, data).text().filter(line => line.includes('tok/s'))) expect(head, String(width)).toContain('1-shot')
    expect(lines(draw({ page: 'breakdown', tab: 'model' }, 170, 45, { ...DATA, reports: {} }))).not.toContain('tok/s')
  })

  it('is a tip above the last line, another one after a while, and nothing moves', () => {
    const at = (seconds: number, change: Partial<State> = {}, width = 170, height = 45): string[] => draw(change, width, height, data, { now: later(seconds) }).text()
    expect(at(1).at(-2)).toMatch(/^ tip One-shot rate on Coding is 61% .* up front[.]/)
    expect(at(13).at(-2)).toMatch(/^ tip src[/]map[.]ts was reworked/)
    expect(at(1).at(-3)).toBe(at(13).at(-3))
    // The longest one takes two lines here, so the short one gets them as well.
    expect(at(1, {}, 76).at(-3)).toMatch(/^ tip One-shot rate/)
    expect(at(13, {}, 76).at(-3)).toMatch(/^ tip src[/]map[.]ts/)
    for (const none of [at(1, { hidden: ['tips'] }), at(1, { page: 'sessions' }), at(1, {}, 170, 29)]) expect(none.join()).not.toContain(' tip ')
  })

  it('are languages on Breakdown, and on the first page once their tool is chosen', () => {
    expect(lines(draw({ page: 'breakdown', tab: 'actions' }, 160, 50, data))).toMatch(/─ Languages ─[^]*typescript +12/)
    expect(lines(draw({}, 160, 60, data))).not.toContain('Languages')
    const chosen = { ...data, scope: { ...data.scope, provider: 'grok' } }
    expect(lines(draw({}, 160, 60, chosen))).toMatch(/─ Agent tools ─.*─ Skills and agents ─.*─ Languages ─/)
    const menu: Partial<State> = { hidden: ['tools', 'languages'], overlay: { kind: 'menu', menu: 'panels' } }
    expect(lines(draw(menu, 160, 60, chosen))).toMatch(/Skills and agents[^]*Languages[^]*Tips[^]*Show all/)
    expect(lines(draw(menu, 160, 60, data))).not.toContain('Languages')
  })
})

describe('what has no price', () => {
  const unpriced = ['local-model']

  it('is not worth $0 in the box of a session', () => {
    const today = DATA.periods.today!, known = DATA.insights.a!, byModel = { 'Opus 4.8': { cost: 6.4, tokens: 1e6 }, 'local-model': { cost: 0, tokens: 5e6 } }
    const data = { ...DATA, periods: { ...DATA.periods, today: { ...today, unpriced: new Set(unpriced), sessionList: today.sessionList.map(session => session.id === 'a' ? { ...session, atLeast: true, models: Object.keys(byModel), byModel } : session) } },
      insights: { a: { ...known, models: Object.entries(byModel).map(([name, { cost }]) => ({ name, cost })), helpers: { count: 2, cost: 0, list: [] }, prompts: known.prompts.map(prompt => prompt.text.startsWith('Step 1 of') ? { ...prompt, cost: 0, helperCost: 0 } : prompt) } } }
    const text = lines(draw({ overlay: { kind: 'session', key: 'a atlas' } }, 160, 45, data))
    expect(text).toMatch(/local-model +[█-▏░]* +no price/)
    expect(text).toMatch(/plus 2 helpers +no price/)
    expect(text).toMatch(/Step 1 of the map view .* no price/)
    expect(text).not.toContain('$0.00')
    expect(lines(draw({ overlay: { kind: 'session', key: 'a atlas' } }, 160, 45, { ...data, insights: {} }))).toMatch(/local-model +[█-▏░]* +no price/)
  })

  it('is not worth $0 as a skill, and makes no average and no trend', () => {
    const answer = payload({ models: { 'local-model': Array<number>(24).fill(0) }, sessions: [{ id: 'x', project: 'atlas', model: 'local-model', start: at(18, 10), cost: 0 }], unpriced })
    answer.current.skills = [{ name: 'review', turns: 4, cost: 0 }] as typeof answer.current.skills
    const data = { ...DATA, periods: { ...DATA.periods, today: periodView('today', answer)! } }, text = lines(draw({}, 160, 50, data))
    expect(text).toMatch(/review +4x +no price/)
    expect(text).toMatch(/Cost at API prices ─[^]*│ no price +││/)
    expect(text).not.toContain('$0.00 each')
    expect(text).not.toMatch(/100% vs yesterday/)
    expect(lines(draw({ page: 'breakdown', tab: 'actions' }, 160, 50, data))).toMatch(/review .*4x +no price/)
  })
})

describe('words that need room', () => {
  it('keep an amount whole or leave it out, and head no column that is empty', () => {
    const month = { ...DATA.periods.today!, cost: 2708.45 }, data = { ...DATA, periods: { ...DATA.periods, today: month } }
    for (let width = 44; width <= 170; width++) expect(lines(draw({ unit: 'tokens' }, width, 45, data)), String(width)).not.toMatch(/╰─.*…/)
    expect(lines(draw({ unit: 'tokens' }, 160, 45, data))).toContain('$2,708 at API prices')
    const answer = payload()
    answer.current.topActivities = [{ name: 'Coding', cost: 6, turns: 20, oneShotRate: null }]
    expect(lines(draw({}, 160, 50, { ...DATA, periods: { ...DATA.periods, today: periodView('today', answer)! } }))).not.toMatch(/Coding +\d+%/)
  })
})

describe('the first start', () => {
  it('names every tool CodeBurn reads, once, or says how many more there are', () => {
    const data = { ...emptyData(), empty: true }, wide = lines(draw({}, 160, 50, data)), named = new Set(allProviderNames().map(providerDisplayName))
    expect(wide).toContain(`Reads ${named.size} tools`)
    for (const name of named) expect(wide).toContain(`● ${name}`)
    const small = lines(draw({}, 80, 24, data))
    expect((small.match(/● /g)?.length ?? 0) + Number(small.match(/(\d+) more/)![1])).toBe(named.size)
  })
})

describe('one day', () => {
  const day = 'day:2026-03-17' as const, today = DATA.periods.today!, data = { ...DATA, firstDay: '2026-03-16', periods: { ...DATA.periods, [day]: { ...today, id: day, from: '2026-03-17', to: '2026-03-17' } } }

  it('stands in the top line with the way to the days beside it, in every width', () => {
    for (const width of [62, 80, 100, 120, 139, 140, 150, 160, 220]) {
      const screen = draw({ period: day }, width, 34, data), action = (tip: string) => screen.clicks.find(click => click.tip === tip)?.action
      expect(screen.text()[0], String(width)).toMatch(/ ‹ +(Tue )?17 Mar (▼ )? ›( |$)/)
      expect(action('The day before'), String(width)).toEqual({ do: 'period', period: 'day:2026-03-16' })
      expect(action('The day after'), String(width)).toEqual({ do: 'period', period: 'today' })
      expectSound(screen, `one day, ${width}`)
    }
    // No room for arrows: the keys still go there.
    for (const width of [56, 76]) expect(draw({ period: day }, width, 34, data).text()[0]).toMatch(/ 17 Mar ▼$/)
    expect(draw({ period: 'day:2026-03-16' }, 160, 34, data).clicks.some(click => click.tip === 'The day before')).toBe(false)
    expect(lines(draw({ period: 'day:2025-12-31' }, 160, 34, data))).toContain('Wed 31 Dec 2025')
  })

  it('shows all its figures, and opens from its bar in the chart', () => {
    expect(lines(draw({ period: day }, 160, 50, data))).toMatch(/By hour[^]*By project[^]*atlas +[$]7[.]00[^]*Sessions[^]*Add a map view/)
    const bar = draw({ period: '30days' }, 160, 50, data).clicks.find(click => click.tip === 'Open Tue 17 Mar')
    expect(bar?.action).toEqual({ do: 'go', page: 'overview', period: day })
    expect(draw({ period: day }, 160, 50, data).clicks.find(click => click.tip === 'Sessions, 09:00')?.action).toEqual({ do: 'go', page: 'sessions', period: day, bucket: 9 })
  })

  it('says at what hour its sessions began, and the day of one from before', () => {
    const own = data.periods[day]!, moved = { ...data, periods: { ...data.periods, [day]: { ...own, sessionList: own.sessionList.map((session, i) => ({ ...session, start: i ? at(17, 10, 5) : at(16, 23) })) } } }
    for (const page of ['overview', 'sessions'] as const) expect(lines(draw({ page, period: day }, 160, 50, moved)), page).toMatch(/ 10:05 [^]* 16 Mar /)
    expect(lines(draw({ page: 'sessions', period: '30days' }, 160, 50, DATA))).not.toMatch(/ 17 Mar .* 10:05 /)
  })

  it('is found by its date, but not with the name of its month alone', () => {
    const found = (text: string, page: State['page'] = 'overview') => draw({ page, overlay: { kind: 'find', text, index: 0 } }, 120, 34, data).clicks.filter(click => click.row?.list === 'find')
    expect(found('17 mar')[0]).toMatchObject({ tip: 'Tue 17 Mar', action: { do: 'period', period: day } })
    expect(found('yester', 'plans')[0]).toMatchObject({ tip: 'Yesterday', action: { do: 'go', page: 'overview', period: day } })
    expect(found('mar').map(click => click.tip)).not.toContain('Tue 17 Mar')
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
