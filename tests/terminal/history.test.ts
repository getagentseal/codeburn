import { describe, expect, it } from 'vitest'

import { getDateRange } from '../../src/cli-date.js'
import type { HistoryState } from '../../src/held-history.js'
import { type Data, emptyData } from '../../src/terminal/data/data.js'
import { isRead, loadingOf, notRead } from '../../src/terminal/data/history.js'
import { FULL_CHARACTERS } from '../../src/terminal/draw/screen.js'
import { createTheme } from '../../src/terminal/draw/theme.js'
import { frame } from '../../src/terminal/frame.js'
import { actionFor } from '../../src/terminal/keys.js'
import { initialState, reduce, type State } from '../../src/terminal/state.js'
import { fullData, LONG_AGO } from './fixture.js'

const GB = 1024 ** 3
const begin = (period: 'month' | '30days' | 'all'): number => getDateRange(period).range.start.getTime()
const MONTH = Math.min(begin('month'), begin('30days'))
const first = (change: Partial<HistoryState> = {}): HistoryState => ({ from: null, version: 0, reading: { from: MONTH, done: 2 * GB, total: 8 * GB }, isFirstTime: true, ...change })
const older = first({ from: MONTH, version: 1, reading: { from: begin('all'), done: GB, total: 4 * GB } })
const only = (...ids: Array<'today' | 'week' | '30days' | 'month'>): Partial<Data> => { const { periods } = fullData(); return { periods: Object.fromEntries(ids.map(id => [id, periods[id]])) } }
const at = (state: Partial<State> = {}): State => ({ ...initialState(), ...state })
const draw = (state: Partial<State>, data: Data, width = 120, height = 34) => frame(at(state), data, { width, height, theme: createTheme('ember', 'full', null), chars: FULL_CHARACTERS, now: new Date(), plans: [], mouse: true })
const text = (...given: Parameters<typeof draw>): string => draw(...given).text().join('\n')

describe('the first start', () => {
  it('shows one bar that says how far it is and that it happens only once', () => {
    const data = { ...emptyData(), history: first() }
    for (const [width, height] of [[160, 50], [120, 34], [80, 24], [44, 30], [80, 9]] as const) {
      const screen = text({}, data, width, height)
      expect(screen, `${width} by ${height}`).toMatch(/Reading your sessions.* 25%/)
      expect(screen).toContain('2.0 of 8.0 GB')
      expect(screen).toContain('only once')
      expect(screen).not.toContain('By project')
    }
  })

  it('says after an update that the sessions are read once more, not for the first time', () => {
    const data = { ...emptyData(), history: first({ isAfterUpdate: true }) }
    for (const [width, height] of [[160, 50], [80, 24], [44, 30], [80, 9]] as const) {
      const screen = text({}, data, width, height)
      expect(screen, `${width} by ${height}`).toMatch(/Reading your sessions once more +25%/)
      expect(screen).toContain('CodeBurn was updated.')
      expect(screen).not.toContain('first time')
    }
  })

  it('says that another app reads them', () => {
    const data = { ...emptyData(), history: first({ reading: { ...first().reading!, isElsewhere: true } }) }
    for (const [width, height] of [[160, 50], [80, 24], [44, 30], [80, 9]] as const) {
      expect(text({}, data, width, height), `${width} by ${height}`).toMatch(/Another CodeBurn app is reading +25%/)
    }
    expect(text({}, data)).toContain('This one opens as soon as it is done.')
  })

  it('is never full before the figures are there, and stands still while they are added up', () => {
    expect(loadingOf(at(), { ...emptyData(), history: first({ reading: { from: MONTH, done: 8 * GB, total: 8 * GB } }) })?.share).toBe(0.99)
    expect(loadingOf(at(), { ...emptyData(), history: older })).toMatchObject({ title: 'Adding it up...', share: 1 })
    expect(loadingOf(at(), fullData())).toBeNull()
  })

  it('says why there is nothing when it failed, and that no tool is there', () => {
    expect(loadingOf(at(), { ...emptyData(), history: first(), failures: { 'period:today': 'gone' } })).toBeNull()
    expect(loadingOf(at(), { ...emptyData(), history: older, empty: true })).toBeNull()
  })

  it('leaves the plans alone, which need no session', () => {
    expect(loadingOf(at({ page: 'plans' }), { ...emptyData(), history: first() })).toBeNull()
    expect(text({ page: 'plans' }, { ...emptyData(), history: first() })).toContain('25%')
  })
})

describe('a later start', () => {
  it('only opens, and shows a bar where there is much to read all the same', () => {
    const opening = first({ isFirstTime: false, reading: { from: MONTH, done: 0, total: 0 } })
    expect(loadingOf(at(), { ...emptyData(), history: opening })).toEqual({ title: 'Opening your sessions...', share: null, details: [] })
    expect(loadingOf(at(), emptyData())).toEqual({ title: 'Opening your sessions...', share: null, details: [] })
    expect(loadingOf(at(), { ...emptyData(), history: { ...opening, reading: { from: MONTH, done: GB, total: 2 * GB } } })?.share).toBe(0.5)
  })

  it('shows no bar that stands still when the first one was closed halfway and nearly all is saved', () => {
    const data = { ...fullData(), ...only('today', 'week', '30days', 'month'), history: { ...older, reading: { from: LONG_AGO, done: 0, total: 0 } } }
    expect(text({}, data)).not.toMatch(/Reading older days| 0%/)
    expect(loadingOf(at({ page: 'compare' }), { ...data, models: null })).toEqual({ title: 'Reading older days...', share: null, details: ['Everything up to 30 days works meanwhile.'] })
  })
})

describe('older days', () => {
  const data = { ...fullData(), ...only('today', 'week', '30days', 'month'), history: older }

  it('open once they are read', () => {
    expect((['today', 'week', '30days', 'month', 'all', 'lifetime'] as const).filter(id => isRead(id, data))).toEqual(['today', 'week', '30days', 'month'])
    expect((['all', 'lifetime'] as const).filter(id => isRead(id, { ...data, history: { ...older, from: begin('all') } }))).toEqual(['all'])
    expect(isRead('lifetime', { ...data, history: { ...older, from: LONG_AGO } })).toBe(true)
    expect(isRead('day:2001-01-01', data)).toBe(false)
    expect(isRead('lifetime', { ...data, history: { ...older, hasFailed: true } })).toBe(true)
  })

  it('say how far they are when someone asks for them, by key or by click', () => {
    const screen = draw({}, data), label = screen.text()[0]!.indexOf('Lifetime')
    expect(actionFor({ kind: 'text', text: '5' }, at(), screen, data)).toEqual({ do: 'say', message: '6 months opens as soon as it is read: 25% so far.', waitsFor: 'all' })
    expect(actionFor({ kind: 'mouse', what: 'press', x: label + 1, y: 0 }, at(), screen, data)).toEqual({ do: 'say', message: 'Lifetime opens as soon as it is read.', waitsFor: 'lifetime' })
    expect(actionFor({ kind: 'text', text: '3' }, at(), screen, data)).toEqual({ do: 'period', period: '30days' })
    expect(notRead('Lifetime', 'lifetime', { ...data, history: { ...older, reading: { from: LONG_AGO, done: GB, total: 2 * GB } } })).toContain('50%')
  })

  it('keep that up to date, and stop saying it once they are there', () => {
    const asked = reduce(at(), { do: 'say', message: '6 months opens as soon as it is read: 25% so far.', waitsFor: 'all' })
    const later = { ...data, history: { ...older, reading: { ...older.reading!, done: older.reading!.total * 0.75 } } }
    expect(text(asked, later)).toContain('6 months opens as soon as it is read: 75% so far.')
    expect(text(asked, { ...data, history: { ...older, from: begin('all') } })).not.toContain('as soon as')
    expect(text(reduce(asked, { do: 'say', message: 'Mouse on.' }), later)).toContain('Mouse on.')
  })

  it('are read behind a page that works, with a small bar at its foot', () => {
    const screen = text({}, data)
    expect(screen).toContain('By project')
    expect(screen).toMatch(/Reading older days .* 25%/)
    expect(text({}, { ...data, history: { ...older, from: LONG_AGO, reading: null } })).not.toContain('Reading older days')
  })

  it('are what Compare waits for', () => {
    expect(text({ page: 'compare' }, { ...data, models: null })).toMatch(/Reading older days.* 25%[^]*Everything up to 30 days works meanwhile/)
    expect(loadingOf(at({ page: 'compare' }), { ...data, models: null, history: { ...older, from: LONG_AGO, reading: null } })).toEqual({ title: 'Adding it up...', share: null, details: [] })
    expect(loadingOf(at({ page: 'optimize' }), { ...data, findings: null })?.title).toContain('ways to save')
  })
})
