import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

import { ACCENT_PRESETS, parseAccent } from '../windows/src/lib/accent'
import { PayloadCache, type Selection } from '../windows/src/lib/cache'
import { addDays, formatDateKey } from '../windows/src/lib/dates'
import { trendWindow } from '../windows/src/lib/history'
import { evenPace, hasReset, levelOf, tightLines } from '../windows/src/lib/limits'
import type { DailyEntry, MenubarPayload } from '../windows/src/lib/payload'
import { EMPTY_QUOTA, type QuotaSummary } from '../windows/src/lib/quota'
import { NO_READING, amountRead, hear, isAlive } from '../windows/src/lib/reading'
import {
  ORIGINAL_LAYOUT, SECTIONS, hide, iconGrid, layoutLines, linesMoving, moveToLine, openSections, parseLayout, togglePin,
  visitedAfter, type Layout,
} from '../windows/src/lib/sections'
import { ALL_TOOLS, toolsOf } from '../windows/src/lib/tools'
import { contrast, fromHSB, parseHex, toHSB, toHex, tonesOf, type RGB } from '../windows/src/lib/tones'

// The rules are the menu bar app's, see PopoverLayoutTests, AccentTonesTests and
// PopoverSectionsTests under mac/Tests.

const saved = (layout: Partial<Layout>) => parseLayout(JSON.stringify(layout))

describe('the arrangement of the popover', () => {
  it('shows every section and opens Trend at first, and after a damaged save', () => {
    for (const text of [null, '', '{', '{"shown":3}']) expect(parseLayout(text)).toEqual(ORIGINAL_LAYOUT)
    expect(openSections(ORIGINAL_LAYOUT, null)).toEqual(['trend'])
  })

  it('puts a new section behind its neighbour and marks it until it is used', () => {
    const layout = saved({ shown: SECTIONS.filter(section => section !== 'models').reverse(), pinned: ['trend'] })
    expect(layout.shown.indexOf('models')).toBe(layout.shown.indexOf('activity') + 1)
    expect(layout.unseen).toEqual(['models'])
    expect(togglePin(layout, 'models').unseen).toEqual([])
  })

  it('shows every section once, whatever was saved', () => {
    const layout = parseLayout(JSON.stringify({
      shown: ['trend', 'trend', 'receipts', 'models'], hidden: ['models', 'pulse'], pinned: ['receipts', 'pulse', 'models'], unseen: ['nonsense'],
    }))
    expect([...layout.shown, ...layout.hidden].sort()).toEqual([...SECTIONS].sort())
    expect(layout.hidden).toEqual(['pulse'])
    expect(layout.pinned).toEqual(['models'])
  })

  it('never opens a hidden section', () => {
    const layout = hide(togglePin(ORIGINAL_LAYOUT, 'models'), 'trend')
    expect(layout.pinned).toEqual(['models'])
    expect(togglePin(layout, 'trend')).toBe(layout)
    expect(openSections(layout, 'trend')).toEqual(['models'])
  })

  it('opens the clicked section above the pinned ones, which keep the order of the icons', () => {
    const layout = togglePin(togglePin(ORIGINAL_LAYOUT, 'pulse'), 'limits')
    expect(openSections(layout, null)).toEqual(['limits', 'trend', 'pulse'])
    expect(openSections(layout, visitedAfter(layout, 'stats', 'models'))).toEqual(['stats', 'limits', 'trend', 'pulse'])
    expect(visitedAfter(layout, 'stats', 'stats')).toBeNull()
    expect(visitedAfter(layout, 'trend', 'stats')).toBe('stats')
  })

  it('moves every line to every place without losing one', () => {
    const start = hide(hide(ORIGINAL_LAYOUT, 'pulse'), 'limits')
    for (const section of SECTIONS) {
      for (let line = 1; line < layoutLines(start).length; line++) {
        const layout = moveToLine(start, section, line)
        expect(layoutLines(layout)).toEqual(linesMoving(start, section, line))
        expect(new Set([...layout.shown, ...layout.hidden]).size).toBe(SECTIONS.length)
      }
    }
  })

  it('drops an icon where it is let go, and past the end as the last one', () => {
    const grid = iconGrid(11, 344)
    for (let index = 0; index < 11; index++) expect(grid.slot(grid.center(index).x, grid.center(index).y)).toBe(index)
    expect(grid.slot(330, grid.center(10).y)).toBe(10)
    expect(grid.slot(-50, -50)).toBe(0)
  })
})

describe('the accent colour', () => {
  const white: RGB = [255, 255, 255]
  const dark: RGB = [27, 28, 31]
  const expectReadable = (pick: RGB) => {
    const { mark, text, fill } = tonesOf(pick)
    const name = toHex(pick)
    expect(contrast(mark.light, white), name).toBeGreaterThanOrEqual(3)
    expect(contrast(mark.dark, dark), name).toBeGreaterThanOrEqual(3)
    expect(contrast(text.light, [241, 242, 244]), name).toBeGreaterThanOrEqual(4.5)
    expect(contrast(text.dark, dark), name).toBeGreaterThanOrEqual(4.5)
    expect(contrast(fill.light, white), name).toBeGreaterThanOrEqual(4.5)
    expect(contrast(fill.dark, white), name).toBeGreaterThanOrEqual(4.5)
  }

  it('shows every preset as it is', () => {
    for (const { color } of ACCENT_PRESETS) {
      expectReadable(color)
      expect(tonesOf(color)).toMatchObject({ isAdjusted: false, mark: { light: color } })
    }
  })

  it('keeps any own colour readable and says when it had to change it', () => {
    for (let hue = 0; hue < 360; hue += 24) {
      for (const saturation of [0, 0.1, 0.5, 1]) {
        for (const brightness of [0, 0.3, 0.7, 1]) expectReadable(fromHSB({ hue, saturation, brightness }))
      }
    }
    expect(tonesOf([0xff, 0xd6, 0x0a]).isAdjusted).toBe(true)
  })

  it('reads colour codes in the usual forms and nothing else', () => {
    expect(parseHex(' 2b62c4 ')).toEqual([0x2b, 0x62, 0xc4])
    expect(parseHex('#26c')).toEqual([0x22, 0x66, 0xcc])
    for (const text of ['', '#', '#12345', 'blue', '#12345g', '+12345']) expect(parseHex(text), text).toBeNull()
    for (const color of [[0x3a, 0x7d, 0x8c], [0, 0, 0], [255, 0, 128], [90, 90, 90]] as RGB[]) expect(fromHSB(toHSB(color))).toEqual(color)
  })

  it('keeps what was chosen before', () => {
    expect(parseAccent('blue', undefined).accent).toBe('blue')
    expect(parseAccent('orange', undefined)).toEqual({ accent: 'own', accentOwn: '#FF9F0A' })
    expect(parseAccent('yellow', undefined)).toEqual({ accent: 'own', accentOwn: '#FFD60A' })
    expect(parseAccent('red', '#123456')).toEqual({ accent: 'red', accentOwn: '#123456' })
    expect(parseAccent('nonsense', 'nonsense').accent).toBe('ember')
  })
})

describe('the days of the trend', () => {
  const now = new Date(2026, 11, 24, 12)
  const key = (daysAgo: number) => formatDateKey(addDays(now, -daysAgo))
  const day = (daysAgo: number, cost = 1) => ({ date: key(daysAgo), cost, calls: 1, inputTokens: 10, outputTokens: 0 }) as DailyEntry
  const days = (count: number) => Array.from({ length: count }, (_, daysAgo) => day(daysAgo))
  const chosen = (window: ReturnType<typeof trendWindow>) => window.bars.filter(bar => bar.isChosen).map(bar => bar.date)

  it('puts today among the days before it, and a day nobody used is an empty bar', () => {
    const window = trendWindow(days(60), 'today', [], now)
    expect(window).toMatchObject({ unit: 'day', countToToday: 19, before: { cost: 19 } })
    expect(window.bars).toHaveLength(19)
    expect(chosen(window)).toEqual([key(0)])
    expect(trendWindow([day(2, 5)], 'today', [], now).bars.map(bar => bar.cost)).toEqual([...Array(16).fill(0), 5, 0, 0])
  })

  it('marks the days of a longer period', () => {
    expect(chosen(trendWindow(days(100), 'week', [], now))).toHaveLength(8)
    expect(chosen(trendWindow(days(100), '30days', [], now))).toHaveLength(31)
  })

  it('compares only with days that were recorded, and averages since the first', () => {
    expect(trendWindow(days(37), 'today', [], now).before).toBeNull()
    expect(trendWindow(days(38), 'today', [], now).before?.cost).toBe(19)
    expect(trendWindow(days(21), 'all', [], now).recordedCount).toBe(3)
    expect(trendWindow([day(0), day(20)], '30days', [], now).recordedCount).toBe(21)
    expect(trendWindow([], 'all', [], now).recordedCount).toBe(1)
  })

  it('draws six months in weeks that hold every day once', () => {
    const { bars, unit } = trendWindow(days(182), 'all', [], now)
    expect(unit).toBe('week')
    expect(bars.map(bar => bar.cost)).toEqual(Array(26).fill(7))
    expect(bars[25].date).toBe(key(6))
  })

  it('shows chosen days with the days around them, however long ago', () => {
    expect(chosen(trendWindow(days(200), 'today', [key(3), key(25)], now))).toEqual([key(25), key(3)])
    const old = trendWindow(days(200), 'today', [key(150)], now)
    expect(old.countToToday).toBeNull()
    expect(old.bars.length).toBeGreaterThanOrEqual(19)
    expect(chosen(old)).toEqual([key(150)])
    for (const [oldest, unit] of [[60, 'day'], [82, 'week'], [200, 'week']] as const) {
      const window = trendWindow(days(300), 'today', [key(oldest), key(1)], now)
      expect(window).toMatchObject({ unit, lastDay: key(0) })
      expect(chosen(window)).toHaveLength(2)
    }
  })
})

describe('the limits', () => {
  const now = Date.parse('2026-12-24T12:00:00Z')
  const hour = 3_600_000
  const weekly = (usedPct: number, resetsIn: number) => ({ label: 'Weekly', usedPct, resetsAt: new Date(now + resetsIn).toISOString() })
  const tool = (name: string, ...windows: ReturnType<typeof weekly>[]) => ({ id: name.toLowerCase(), name, connection: 'connected', windows }) as unknown as QuotaSummary

  it('changes colour by the percent that is shown', () => {
    expect([69.4, 69.5, 94.4, 94.5].map(levelOf)).toEqual(['calm', 'tight', 'tight', 'full'])
  })

  it('has no even pace for an old reading, and knows nothing about a window reset since', () => {
    expect(evenPace(weekly(50, 84 * hour), now - 60_000, now)).toBe(0.5)
    expect(evenPace(weekly(50, 84 * hour), now - 24 * hour, now)).toBeNull()
    expect(hasReset(weekly(93, -60_000), now - hour, now)).toBe(true)
    expect(hasReset(weekly(93, -60_000), now - 30_000, now)).toBe(false)
  })

  it('names the tools that are nearly used up, the fullest first', () => {
    vi.useFakeTimers({ now })
    const lines = tightLines([tool('Claude', weekly(82, 27 * hour)), tool('Codex', weekly(104, hour)), tool('Cursor', weekly(40, hour)), tool('Kimi', weekly(97, -hour))], now - 2 * hour)
    vi.useRealTimers()
    expect(lines.map(line => line.replaceAll('\u00a0', ' '))).toEqual([
      'Codex · Weekly over limit (104%) · resets in 1h 0m', 'Claude · Weekly 82% · resets in 1d 3h',
    ])
  })
})

describe('the first reading of the session files', () => {
  const hearing = (...lines: object[]) => lines.reduce<typeof NO_READING>((reading, line) => hear(reading, JSON.stringify(line), 1_000), NO_READING)
  const start = { kind: 'providers', cold: true, providers: ['claude', 'codex'], bytes: { claude: 300, codex: 100 } }
  const tick = { kind: 'tick', provider: 'claude', done: 3, total: 9, bytes: { done: 60, total: 300 } }

  it('adds up what is read over all tools', () => {
    expect(amountRead(NO_READING)).toBeNull()
    expect(amountRead(hearing(start, tick))).toEqual({ done: 60, total: 400 })
    expect(amountRead(hearing(start, tick, { kind: 'provider', provider: 'claude', state: 'done' }, { kind: 'keepalive' }))).toEqual({ done: 300, total: 400 })
  })

  it('does not go back when a second period is read beside it', () => {
    expect(amountRead(hearing(start, tick, start, { ...tick, bytes: { done: 20, total: 300 } }))).toEqual({ done: 60, total: 400 })
  })

  it('says nothing when only new files are read or the size is not known, but is not stuck either', () => {
    expect(amountRead(hearing({ ...start, cold: false }, tick))).toBeNull()
    const older = hearing({ kind: 'providers', cold: true, providers: ['claude'] }, { kind: 'tick', provider: 'claude', done: 50, total: 158 })
    expect(amountRead(older)).toBeNull()
    expect(isAlive(older, 40_000)).toBe(true)
    expect(isAlive(hear(older, 'cut {', 50_000), 90_000)).toBe(true)
    expect(isAlive(older, 50_000)).toBe(false)
  })
})

describe('what was read', () => {
  const today: Selection = { period: 'today', provider: ALL_TOOLS, days: [], scope: 'local', claudeConfigSourceId: null }

  it('is over at midnight', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 23, 59, 50) })
    const cache = new PayloadCache<number>()
    cache.set(today, 12)
    expect(cache.get(today)).toBe(12)
    vi.setSystemTime(new Date(2026, 11, 27, 0, 0, 10))
    expect([cache.get(today), cache.age(today)]).toEqual([null, Infinity])
    vi.useRealTimers()
  })

  it('comes from the read that was started last', () => {
    const cache = new PayloadCache<number>()
    const slow = cache.begin(today)
    cache.clearInFlight(today)
    const second = cache.begin(today)
    expect([cache.isLatest(today, slow), cache.isLatest(today, second)]).toEqual([false, true])
  })

  it('leaves a way back from a period without the chosen tool', () => {
    const empty = { current: { cost: 0, providerDetails: [] } } as unknown as MenubarPayload
    expect(toolsOf(empty, 'cursor', EMPTY_QUOTA).map(tool => tool.id)).toEqual([ALL_TOOLS])
    expect(toolsOf(empty, ALL_TOOLS, EMPTY_QUOTA)).toEqual([])
  })
})
