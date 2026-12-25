import { describe, expect, it } from 'vitest'

import { compact, createMoney, duration, moment, percent, shortMoment } from '../../src/terminal/draw/numbers.js'
import { bar, figure, figureWidth } from '../../src/terminal/draw/parts.js'
import { FULL_CHARACTERS, PLAIN_CHARACTERS, Screen } from '../../src/terminal/draw/screen.js'
import { cut, cutMiddle, textWidth, wrap } from '../../src/terminal/draw/text.js'
import { createTheme, THEMES, type ThemeId, type Tone } from '../../src/terminal/draw/theme.js'
import { characters, colorDepth, lookFromEnv } from '../../src/terminal/io/colors.js'
import { encodeLine, Painter, to256 } from '../../src/terminal/io/paint.js'
import { at, NOW } from './fixture.js'

const dollars = createMoney({ symbol: '$', rate: 1, digits: 2 })

describe('amounts', () => {
  it('keeps every digit up to 100,000 and shortens above only where room is short', () => {
    expect([0, 0.004, 0.005, 12.4, 999.994, 999.995, 1013.4, 99_999].map(dollars.short)).toEqual(['$0.00', '<$0.01', '$0.01', '$12.40', '$999.99', '$1,000', '$1,013', '$99,999'])
    expect([99_999.5, 124_300, 999_499, 999_500, 1_240_000, 999_499_999, 2.5e9].map(dollars.short)).toEqual(['$100K', '$124K', '$999K', '$1.00M', '$1.24M', '$999M', '$2.50B'])
    expect(dollars.full(1_240_000)).toBe('$1,240,000')
    expect([dollars.fit(1_240_000, 10), dollars.fit(1_240_000, 9)]).toEqual(['$1,240,000', '$1.24M'])
  })

  it('counts in the currency chosen', () => {
    const yen = createMoney({ symbol: '¥', rate: 150, digits: 0 })
    expect([yen.full(12.4), yen.full(0.001)]).toEqual(['¥1,860', '<¥1'])
  })
})

it('never rounds a share to nothing or to all', () => {
  expect([0, 0.0001, 0.0149, 0.5, 0.994, 0.996, 1, 1.35].map(percent)).toEqual(['0%', '<1%', '1%', '50%', '99%', '>99%', '100%', '135%'])
})

it('names counts, lengths and moments the short way', () => {
  expect([999, 1_000, 999_949, 999_950, 2.44e6, 1.2e9].map(compact)).toEqual(['999', '1.0K', '999.9K', '1.0M', '2.4M', '1.2B'])
  expect([0.2, 59.4, 60, 61, 47 * 60 + 59, 48 * 60].map(duration)).toEqual(['<1 min', '59 min', '1 h', '1 h 1 min', '47 h 59 min', '2 days'])
  expect([at(18, 9), at(19, 9), at(25, 9)].map(date => moment(date, NOW))).toEqual(['09:00', 'Thu 09:00', '25 Mar'])
  expect(shortMoment(at(19, 9), NOW)).toBe('Thu')
})

describe('text', () => {
  it('is measured as the terminal draws it', () => {
    expect(['abc', '行程', '🗺️', '👩‍💻', 'é', 'e\u0301', '▆…≥', '\x1b[31m'].map(textWidth)).toEqual([3, 4, 2, 2, 1, 1, 3, 4])
  })

  it('is cut to its room, never through a letter', () => {
    expect([cut('harbor', 6), cut('harbor', 5), cut('行程ページ', 6), cut('harbor', 0), cut('harbor', 1)]).toEqual(['harbor', 'harb…', '行程…', '', '…'])
    expect(cutMiddle('scratch-2026-11-17-f55f26', 14)).toMatch(/^.+….*f55f26$/)
    for (let room = 0; room < 30; room++) expect(textWidth(cutMiddle('行程-with-a-long-name-end', room)), String(room)).toBeLessThanOrEqual(room)
  })

  it('is wrapped at spaces, and long words inside', () => {
    expect(wrap('one two three', 7)).toEqual(['one two', 'three'])
    expect(wrap('a-very-long-word', 6).every(line => textWidth(line) <= 6)).toBe(true)
  })
})

describe('a large figure', () => {
  it('has a round 0 that is no 8, and reaches the terminal without a full block that could be smaller than its cell', () => {
    const text = '$1,234,567,890.12K', screen = new Screen(80, 3, createTheme('ember', 'full', null), FULL_CHARACTERS)
    expect(figure(screen, 0, 0, text, 'gold')).toBe(figureWidth(text) + 1)
    expect(screen.text()).toEqual([
      '$ ▄▄    ▄▄▄ ▄▄▄ ▄ ▄   ▄▄▄ ▄▄▄ ▄▄▄   ▄▄▄ ▄▄▄  ▄    ▄▄  ▄▄▄ K',
      '   █    ▄▄█ ▄▄█ █▄█   █▄▄ █▄▄   █   █▄█ █▄█ █ █    █  ▄▄█',
      '  ▄█▄ , █▄▄ ▄▄█   █ , ▄▄█ █▄█   █ , █▄█ ▄▄█ ▀▄▀ ▄ ▄█▄ █▄▄',
    ])
    for (const depth of ['none', '16', '256', 'full'] as const) for (const line of screen.cells) expect(encodeLine(line, depth)).not.toContain('█')
  })

  it('has its full blocks in the color they were drawn in', () => {
    const screen = new Screen(3, 1, createTheme('ember', 'full', null), FULL_CHARACTERS)
    screen.put(0, 0, '█▄', 'ink', { color: '#0a141e' })
    expect(encodeLine(screen.cells[0]!, 'full')).toBe('\x1b[0;7;38;2;10;20;30m \x1b[0;38;2;10;20;30m▄\x1b[0m\x1b[K')
  })
})

describe('a bar', () => {
  const colors = (share: number, room: number, depth: '16' | 'full', plain = false): string[] => {
    const screen = new Screen(room, 1, createTheme('ember', depth, '#1d1f27'), plain ? PLAIN_CHARACTERS : FULL_CHARACTERS)
    bar(screen, 0, 0, room, share, { tone: 'blue' })
    return screen.cells[0]!.map(cell => cell.text === screen.chars.bar && cell.fg !== screen.theme.tone('track') ? cell.fg : '')
  }

  it('ends in a fainter cell, so that two short ones differ', () => {
    const blue = '#6aa5f7', faint = (share: number): string => colors(share, 5, 'full')[0]!
    expect(colors(1, 5, 'full')).toEqual([blue, blue, blue, blue, blue])
    expect(colors(0.94, 5, 'full').filter(color => color === blue)).toHaveLength(4)
    expect(colors(0.94, 5, 'full')[4]).not.toMatch(/^$|#6aa5f7/)
    expect(new Set([faint(0.04), faint(0.13), faint(0.2)]).size).toBe(3)
    expect(faint(0.2)).toBe(blue)
    expect(faint(0.0001)).not.toBe('')
    expect(faint(0)).toBe('')
  })

  it('has whole cells only where the terminal has no colors in between', () => {
    expect(colors(0.5, 5, '16')).toEqual(['ansi:34', 'ansi:34', 'ansi:34', '', ''])
    expect(colors(0.01, 5, '16').filter(Boolean)).toHaveLength(1)
  })
})

describe('a frame on its way to the terminal', () => {
  const theme = createTheme('ember', 'full', '#1d1f27'), screenWith = (text: string, y = 1): Screen => { const screen = new Screen(12, 3, theme, FULL_CHARACTERS); screen.put(0, y, text); return screen }

  it('sends only the lines that changed, and nothing for the same frame', () => {
    const sent: string[] = [], painter = new Painter(text => sent.push(text))
    painter.draw(screenWith('one'))
    painter.draw(screenWith('one'))
    painter.draw(screenWith('two'))
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('two')
    expect(sent[1]!.match(/\x1b\[\d+;1H/g)).toEqual(['\x1b[2;1H'])
    painter.forget()
    painter.draw(screenWith('two'))
    expect(sent[2]!.match(/\x1b\[\d+;1H/g)).toHaveLength(3)
  })

  it('erases what a narrower window left beside a line, and starts from an empty screen once its size stays', () => {
    const sent: string[] = [], painter = new Painter(text => sent.push(text)), erased = (text: string): number => (text.match(/\x1b\[\d+;1H\x1b\[2K/g) ?? []).length
    painter.draw(screenWith('one'))
    painter.draw(screenWith('two'))
    painter.forget()
    painter.draw(screenWith('two'))
    painter.wipe()
    painter.draw(screenWith('two'))
    painter.draw(screenWith('one'))
    expect(sent.map(erased)).toEqual([3, 0, 3, 3, 0])
    expect(sent.map(text => text.includes('\x1b[2J'))).toEqual([false, false, false, true, false])
  })

  it('never passes on what could steer the terminal', () => {
    const line = encodeLine(screenWith('a\x1b[31mb\x07\x9b').cells[1]!, 'full').replace(/\x1b\[[\d;]*[mGK]/g, '')
    expect(line).toBe('a[31mb')
  })

  it('does not clear the last cell of a full line', () => {
    expect(encodeLine(screenWith('x'.repeat(12)).cells[1]!, 'full')).not.toContain('\x1b[K')
    expect(encodeLine(screenWith('x').cells[1]!, 'full')).toContain('\x1b[K')
  })

  it('leaves no half of a wide letter behind', () => {
    const screen = screenWith('行程')
    screen.put(1, 1, 'x')
    expect(screen.cells[1]!.slice(0, 4).map(cell => cell.text)).toEqual([' ', 'x', '程', ''])
  })
})

describe('colors', () => {
  const channel = (value: number): number => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  const light = (hex: string): number => [1, 3, 5].map(i => channel(parseInt(hex.slice(i, i + 2), 16) / 255)).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i]!, 0)
  const contrast = (a: string, b: string): number => { const [low, high] = [light(a), light(b)].sort((x, y) => x - y); return (high! + 0.05) / (low! + 0.05) }

  it('stay readable in every set, on light and on dark', () => {
    for (const id of Object.keys(THEMES) as ThemeId[]) for (const background of ['#1d1f27', '#000000', '#ffffff', '#fdf6e3']) {
      const theme = createTheme(id, 'full', background)
      for (const tone of ['ink', 'sub', 'gold', 'red', 'orange', 'green', 'blue', 'purple', 'teal', 'pink', 'violet', 'amber'] as Tone[]) {
        expect(contrast(theme.tone(tone) as string, background), `${id} ${tone} on ${background}`).toBeGreaterThan(tone === 'ink' ? 7 : 3.9)
      }
    }
  })

  it('find their nearest neighbor among 256', () => {
    expect([to256('#000000'), to256('#ffffff'), to256('#ff0000'), to256('#808080')]).toEqual([16, 231, 196, 244])
  })

  it('follow what the terminal says about itself', () => {
    expect([colorDepth({ NO_COLOR: '1' }, 3), colorDepth({}, 3), colorDepth({}, 1), colorDepth({}, 0)]).toEqual(['none', 'full', '16', 'none'])
    expect([characters({ LANG: 'C' }, 'linux').plain, characters({ LANG: 'de_DE.UTF-8' }, 'linux').plain, characters({}, 'darwin').plain, characters({}, 'win32').plain, characters({ WT_SESSION: '1' }, 'win32').plain]).toEqual([true, false, false, true, false])
    expect([lookFromEnv({ COLORFGBG: '0;15' }), lookFromEnv({ COLORFGBG: '15;default;0' }), lookFromEnv({})]).toEqual(['light', 'dark', null])
  })
})
