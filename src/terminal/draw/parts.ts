/// The parts every page is made of: panels, bars, lists, tiles, large figures. They know nothing about CodeBurn.

import type { Action, SortKey } from '../state.js'
import type { Area, Screen, Style } from './screen.js'
import { glyphs, textWidth, wrap } from './text.js'
import type { Color, Surface, Tone } from './theme.js'

type Link = { action: Action | null; tip: string }

export type PanelOptions = {
  title?: string
  /// Makes the title a link.
  open?: Link
  tabs?: Array<{ label: string; active: boolean; action: Action }>
  /// Stands at the right of the frame's top line.
  note?: string
  noteTone?: Tone
  noteOpen?: Link
  foot?: string
  footTone?: Tone
  footOpen?: Link
  surface?: Surface
}

/// Draws a frame and answers with the room inside it.
export function panel(screen: Screen, area: Area, tone: Tone, options: PanelOptions = {}): Area {
  const { x, y, w, h } = area, { frame } = screen.chars, line: Style = { color: screen.theme.frame(tone) }, bottom = y + h - 1, end = x + w - 1
  screen.fill(area, options.surface)
  screen.put(x, y, frame.topLeft + frame.across.repeat(Math.max(0, w - 2)) + frame.topRight, tone, line)
  for (let j = y + 1; j < bottom; j++) { screen.put(x, j, frame.down, tone, line); screen.put(end, j, frame.down, tone, line) }
  screen.put(x, bottom, frame.bottomLeft + frame.across.repeat(Math.max(0, w - 2)) + frame.bottomRight, tone, line)

  let at = x + 2
  const tabs = options.tabs ?? [], isTight = tabs.reduce((sum, tab) => sum + textWidth(tab.label) + 2, 0) > w - 4
  const label = (from: number, row: number, text: string, color: Tone, style: Style, open?: Link, padded = ` ${text} `): number => {
    if (open) screen.click({ x: from, y: row, w: textWidth(padded), h: 1 }, open.action, open.tip)
    return screen.put(from, row, padded, color, style)
  }
  for (const tab of tabs) {
    if (at + textWidth(tab.label) + (isTight ? 1 : 2) > end) break
    at = label(at, y, tab.label, tab.active ? tone : 'sub', { bold: tab.active, underline: tab.active && screen.coarse }, tab.active ? undefined : { action: tab.action, tip: `Show ${tab.label.toLowerCase()}` }, isTight ? `${tab.label} ` : undefined)
  }
  if (options.title) at = label(at, y, screen.cut(options.title, w - 6), tone, { bold: true }, options.open)
  if (options.note && textWidth(options.note) + 4 <= end - at) label(end - 2 - textWidth(options.note) - 1, y, options.note, options.noteTone ?? 'sub', {}, options.noteOpen)
  if (options.foot) {
    const text = screen.cut(options.foot, w - 6)
    label(end - 2 - textWidth(text) - 1, bottom, text, options.footTone ?? 'sub', {}, options.footOpen)
  }
  return { x: x + 2, y: y + 1, w: w - 4, h: h - 2 }
}

const EIGHTHS = 8

/// How much of a bar is filled, in eighths of a cell. Anything above nothing shows, and only all of it fills the last one.
function filledEighths(screen: Screen, share: number, room: number): number {
  if (!(share > 0)) return 0
  const all = room * EIGHTHS, least = screen.chars.plain ? EIGHTHS : 1
  return share >= 1 ? all : Math.max(least, Math.min(all - least, Math.round(share * all / least) * least))
}

/// Each cell has two colors, which makes the change from cold to hot twice as fine. A color for all of it is painted, so
/// no font leaves a seam between two cells. `until` goes on in a weaker color: where the use is heading.
export function bar(screen: Screen, x: number, y: number, room: number, share: number, options: { until?: number; tone?: Tone; toLeft?: boolean } = {}): void {
  const { chars, theme, coarse } = screen, { tone, toLeft } = options, filled = filledEighths(screen, share, room), heading = Math.round(Math.min(1, options.until ?? 0) * room)
  const colorAt = (cell: number, isWeak: boolean): Color => tone && !isWeak ? theme.tone(tone) : theme.heat(cell / room, isWeak)
  const paint = (at: number, i: number, isWeak: boolean): void => {
    const color = colorAt(i, isWeak)
    if (coarse || chars.plain || (tone && !isWeak)) screen.put(at, y, isWeak ? chars.ahead : chars.bar, 'ink', { color })
    else screen.put(at, y, chars.half, 'ink', { color, back: colorAt(i + 0.5, isWeak) })
  }
  for (let i = 0; i < room; i++) {
    const at = toLeft ? x + room - 1 - i : x + i, part = Math.min(EIGHTHS, filled - i * EIGHTHS), isAhead = i < heading, empty = theme.empty(screen.ground(at, y))
    if (part === EIGHTHS) paint(at, i, false)
    // Only blocks from the left exist, so to the left it is the rest of the cell that is written.
    else if (part > 0) {
      const color = colorAt(i, false), behind = coarse ? undefined : isAhead ? colorAt(i, true) : empty
      screen.put(at, y, chars.parts[toLeft ? EIGHTHS - part : part]!, 'ink', toLeft && behind ? { color: behind, back: color } : { color, inverse: toLeft, back: behind })
    } else if (isAhead) paint(at, i, true)
    else screen.put(at, y, coarse ? chars.rest : chars.bar, 'ink', { color: empty })
  }
}

/// Where the text beside it starts.
export function dot(screen: Screen, x: number, y: number, tone: Tone): number {
  const color = screen.theme.maker(tone)
  if (!color) return x
  screen.put(x, y, screen.chars.dot, tone, { color })
  return x + 2
}

export function chip(screen: Screen, x: number, y: number, label: string, { action, tip }: Link, style: { key?: string; accent?: Tone; selected?: boolean } = {}): number {
  const text = ` ${style.key ? `${style.key} ` : ''}${label}`.trimEnd() + ' '
  const surface: Style = { on: style.accent ? 'accent' : style.selected ? 'selected' : 'chip', bold: Boolean(style.accent || style.selected) }
  screen.put(x, y, text, style.accent ?? (style.key ? 'sub' : 'ink'), surface)
  if (style.key) screen.put(x + 1, y, style.key, 'orange', { ...surface, bold: true })
  screen.click({ x, y, w: textWidth(text), h: 1 }, action, tip)
  return x + textWidth(text) + 1
}

/// Writes wrapped text and answers with the next free line.
export function paragraph(screen: Screen, area: Area, text: string, tone: Tone = 'ink', style: Style = {}): number {
  const lines = wrap(text, area.w)
  lines.slice(0, area.h).forEach((line, i) => screen.put(area.x, area.y + i, i === area.h - 1 && lines.length > area.h ? screen.cut(`${line} ${lines[i + 1]}`, area.w) : line, tone, style))
  return area.y + Math.min(lines.length, area.h)
}

/// Three cells wide, one string per row. The 0 is an 8 without its middle.
const DIGITS: Record<string, string[]> = {
  0: ['▄▄▄', '█ █', '█▄█'], 1: ['▄▄ ', ' █ ', '▄█▄'], 2: ['▄▄▄', '▄▄█', '█▄▄'], 3: ['▄▄▄', '▄▄█', '▄▄█'], 4: ['▄ ▄', '█▄█', '  █'],
  5: ['▄▄▄', '█▄▄', '▄▄█'], 6: ['▄▄▄', '█▄▄', '█▄█'], 7: ['▄▄▄', '  █', '  █'], 8: ['▄▄▄', '█▄█', '█▄█'], 9: ['▄▄▄', '█▄█', '▄▄█'],
}
export const FIGURE_HEIGHT = 3
export const figureWidth = (text: string): number => glyphs(text).reduce((sum, glyph) => sum + (DIGITS[glyph] ? 4 : 2), -1)

export function figure(screen: Screen, x: number, y: number, text: string, tone: Tone): number {
  for (const glyph of glyphs(text)) {
    const digit = DIGITS[glyph]
    if (digit) digit.forEach((cells, row) => screen.put(x, y + row, cells, tone))
    else screen.put(x, glyph === '.' || glyph === ',' ? y + 2 : y, glyph === '.' ? '▄' : glyph, tone, { bold: true })
    x += digit ? 4 : 2
  }
  return x
}

export type Tile = {
  area: Area
  tone: Tone
  label: string
  /// The longest first. One that isn't a figure is a word, and never drawn large.
  values: string[]
  atLeast?: boolean
  valueTone: Tone
  /// The longest first. One that has no room is left out, never cut.
  notes?: string[]
  open: Link
}
export const TALL_TILE = 5
const FIGURE = /^\D{0,3}[\d.,]+[KMB%]?$/

/// Tiles side by side. All their figures are large, or none is.
export function tiles(screen: Screen, all: Tile[]): void {
  const marked = (tile: Tile): string => tile.atLeast ? `${screen.chars.atLeast} ` : ''
  const fitting = (tile: Tile, measure: (text: string) => number): string | undefined => tile.values.find(text => measure(text) + marked(tile).length <= tile.area.w - 4)
  const isLarge = !screen.chars.plain && all.every(tile => tile.area.h >= TALL_TILE && (!FIGURE.test(tile.values[0]!) || fitting(tile, figureWidth) !== undefined))
  for (const tile of all) {
    const { area, tone, valueTone, open } = tile, room = panel(screen, area, tone, { title: tile.label, foot: tile.notes?.find(text => textWidth(text) <= area.w - 6) })
    screen.click(area, open.action, open.tip, { glow: 'frame' })
    const large = isLarge && FIGURE.test(tile.values[0]!), y = large ? room.y : room.y + Math.floor((room.h - 1) / 2)
    if (large) figure(screen, screen.put(room.x, y, marked(tile), valueTone, { bold: true }), y, fitting(tile, figureWidth)!, valueTone)
    else screen.put(room.x, y, screen.cut(marked(tile) + (fitting(tile, textWidth) ?? tile.values.at(-1)!), room.w), valueTone, { bold: true })
  }
}

export type Column<Row> = {
  text: (row: Row) => string
  tone?: Tone | ((row: Row) => Tone)
  head?: string
  sort?: SortKey
  /// When it gets tight the highest number leaves first. A column without one stays.
  leaves?: number
}
export type ListOptions<Row> = {
  /// Names the list for scrolling and for the arrow keys.
  id: string
  scroll: number
  columns: Array<Column<Row>>
  name: (row: Row) => string
  /// What tells a row from the others for good. Its name, when that is enough.
  rowId?: (row: Row) => string
  nameTone?: (row: Row) => Tone
  /// What stands right behind the name, and is never cut.
  tail?: (row: Row) => string
  nameHead?: string
  /// Room a name should have before columns leave for it.
  nameRoom?: number
  heads?: boolean
  sorted?: SortKey
  bar?: (row: Row) => number
  barRoom?: number
  dot?: (row: Row) => Tone
  chosen?: (row: Row) => boolean
  /// Where the rest is, for a list that can't scroll.
  more?: Link
  open?: (row: Row) => { action: Action | null; tip: string }
}

const GAP = 2, SHORTEST_BAR = 5

/// The arrow keys would never get past two rows that answer to the same id.
function distinct(ids: string[]): string[] {
  const seen = new Set<string>()
  return ids.map((id, i) => { const own = seen.has(id) ? `${id} ${i}` : id; seen.add(own); return own })
}

/// A name for each row that fits. Names that would read the same after cutting keep their ends.
function fittingNames(screen: Screen, names: string[], room: number): (name: string) => string {
  const seen = new Map<string, number>()
  for (const name of new Set(names)) { const short = screen.cut(name, room); seen.set(short, (seen.get(short) ?? 0) + 1) }
  return name => { const short = screen.cut(name, room); return seen.get(short)! > 1 && room > 11 ? screen.cutMiddle(name, room) : short }
}

/// Rows with a bar, a name and figures on the right. Answers with the bar's room, so neighbours can agree on one.
export function list<Row>(screen: Screen, area: Area, rows: Row[], options: ListOptions<Row>): { bar: number } {
  const heads = options.heads ? 1 : 0, shown = area.h - heads, first = area.y + heads
  if (shown < 1) return { bar: 0 }
  const top = screen.isLong ? 0 : Math.max(0, Math.min(options.scroll, rows.length - shown)), visible = rows.slice(top, top + shown)
  const dots = options.dot && screen.theme.maker('orange') ? 2 : 0, ids = distinct(rows.map(options.rowId ?? options.name))
  let columns = options.columns.map(column => ({ ...column, room: Math.max(0, ...rows.map(row => textWidth(column.text(row)))) })).filter(column => column.room > 0)
    .map(column => options.heads ? { ...column, room: Math.max(column.room, textWidth(column.head ?? '')) } : column)
  let bars = options.bar ? Math.max(SHORTEST_BAR, Math.min(options.barRoom ?? 14, Math.floor(area.w * 0.26))) : 0
  const nameRoom = (): number => area.w - (bars ? bars + GAP : 0) - dots - columns.reduce((sum, column) => sum + column.room + GAP, 0)
  const tailOf = (row: Row): string => { const tail = options.tail?.(row); return tail ? ` ${tail}` : '' }, widthOf = (row: Row): number => textWidth(options.name(row)) + textWidth(tailOf(row))
  const longest = Math.max(0, ...rows.map(widthOf))
  while (nameRoom() < Math.min(options.nameRoom ?? 12, Math.max(6, longest))) {
    const next = columns.reduce((most, column) => (column.leaves ?? 0) > (most?.leaves ?? 0) ? column : most, columns[0])
    if (!next?.leaves) break
    columns = columns.filter(column => column !== next)
  }
  if (nameRoom() < 8) bars = 0
  if (bars) bars = Math.max(SHORTEST_BAR, bars - Math.max(0, Math.max(0, ...visible.map(widthOf)) - nameRoom()))

  const room = nameRoom(), short = fittingNames(screen, visible.map(options.name), room), end = area.x + area.w, names = area.x + (bars ? bars + GAP : 0) + dots
  if (heads) {
    if (options.nameHead) screen.put(names, area.y, options.nameHead, 'mute')
    let x = end
    for (const column of [...columns].reverse()) {
      const sorted = column.sort !== undefined && column.sort === options.sorted
      if (column.head) screen.putRight(x, area.y, column.head, sorted ? 'ink' : 'mute', { bold: sorted })
      if (column.head && column.sort) screen.click({ x: x - column.room, y: area.y, w: column.room, h: 1 }, { do: 'sort', by: column.sort }, `Sort by ${column.head}`)
      x -= column.room + GAP
    }
  }
  visible.forEach((row, i) => {
    const y = first + i
    if (options.chosen?.(row)) {
      screen.fill({ x: area.x - 1, y, w: area.w + 2, h: 1 }, 'selected')
      if (screen.coarse) screen.put(area.x - 1, y, '>', 'orange', { bold: true })
    }
    if (bars) bar(screen, area.x, y, bars, options.bar!(row))
    if (dots) dot(screen, names - 2, y, options.dot!(row))
    const tail = tailOf(row), name = short(options.name(row))
    const after = screen.put(names, y, tail ? screen.cut(name, room - textWidth(tail)) : name, options.nameTone?.(row) ?? 'ink')
    if (tail) screen.put(after, y, tail, 'pink')
    let x = end
    for (const column of [...columns].reverse()) {
      screen.putRight(x, y, column.text(row), typeof column.tone === 'function' ? column.tone(row) : column.tone ?? 'sub')
      x -= column.room + GAP
    }
    // A row that opens nothing still lights up, so a name that was cut can be read in the bottom line.
    const { action, tip } = options.open?.(row) ?? { action: null, tip: options.name(row) }
    screen.click({ x: area.x - 1, y, w: area.w + 2, h: 1 }, action, tip, { row: { list: options.id, id: ids[top + i]!, chosen: options.chosen?.(row) } })
  })
  if (screen.isLong) {
    // On the frame below the last row.
    const text = ` ${rows.length - shown} more `, x = end - textWidth(text)
    if (rows.length > shown && options.more) { screen.put(x, area.y + area.h, text, 'sub'); screen.click({ x, y: area.y + area.h, w: textWidth(text), h: 1 }, options.more.action, options.more.tip) }
    return { bar: bars }
  }
  scrollbar(screen, { x: area.x + area.w + 1, y: first, w: 1, h: shown }, options.id, top, rows.length)
  screen.wheels.push({ x: area.x - 2, y: area.y - 1, w: area.w + 4, h: area.h + 2, list: options.id, top, last: Math.max(0, rows.length - shown), page: shown, ids })
  return { bar: bars }
}

/// Wrapped text that scrolls when it is longer than its room.
export function scrolledText(screen: Screen, area: Area, id: string, scroll: number, text: Array<{ text: string; tone: Tone }>): void {
  if (area.h < 1) return
  const lines = text.flatMap(part => wrap(part.text, area.w).map(line => ({ line, tone: part.tone }))), last = Math.max(0, lines.length - area.h), top = Math.min(scroll, last)
  lines.slice(top, top + area.h).forEach(({ line, tone }, i) => screen.put(area.x, area.y + i, line, tone))
  scrollbar(screen, { x: area.x + area.w + 1, y: area.y, w: 1, h: area.h }, id, top, lines.length)
  screen.wheels.push({ ...area, w: area.w + 2, list: id, top, last, page: area.h, ids: [] })
}

export function scrollbar(screen: Screen, area: Area, list: string, top: number, total: number): void {
  const last = total - area.h
  if (last <= 0) return
  const size = Math.max(1, Math.round(area.h * area.h / total)), from = Math.round(top / last * (area.h - size))
  for (let i = 0; i < area.h; i++) {
    const thumb = i >= from && i < from + size
    screen.put(area.x, area.y + i, thumb ? screen.chars.thumb : screen.chars.rail, thumb ? 'ink' : 'mute')
    screen.click({ x: area.x, y: area.y + i, w: 1, h: 1 }, { do: 'scroll', list, to: Math.round(i / Math.max(1, area.h - 1) * last) }, 'Scroll', { glow: 'none' })
  }
}
