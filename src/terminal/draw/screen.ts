/// One frame: a grid of cells, and what a click or the wheel does at each spot. Knows nothing about CodeBurn.

import type { Action } from '../state.js'
import { cut, cutMiddle, glyphs, glyphWidth, textWidth } from './text.js'
import type { Color, Surface, Theme, Tone } from './theme.js'

export type Area = { x: number; y: number; w: number; h: number }
export const contains = (area: Area, x: number, y: number): boolean => x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h

/// `text` is empty in the second half of a double-width character.
/// `isBar` is a cell of a bar, whose background is a color of its own.
export type Cell = { text: string; fg: Color; bg?: Color; bold?: boolean; underline?: boolean; inverse?: boolean; isBar?: boolean }
export type Style = { bold?: boolean; underline?: boolean; inverse?: boolean; on?: Surface | 'accent'; color?: Color; back?: Color }

/// How a spot lights up under the mouse.
export type Glow = 'row' | 'frame' | 'none'
export type Click = Area & {
  /// Null catches the click without doing anything, so a box does not close when it is clicked.
  action: Action | null
  tip: string
  glow: Glow
  /// The list this spot is a row of, for the arrow keys. `id` stays with the row when the list changes around it.
  row?: { list: string; id: string; chosen?: boolean }
}
/// A list the wheel scrolls. `top` is the first line on screen, `last` the furthest it can be, `page` how many lines
/// are shown, `ids` every entry in its order, `across` how many of them stand in one line.
export type Wheel = Area & { list: string; top: number; last: number; page: number; ids: string[]; across?: number; rows?: Click[] }

export type Characters = {
  plain: boolean
  bar: string
  half: string
  /// What a bar ends in: one to seven eighths of a cell, from the left.
  parts: string
  rest: string
  ahead: string
  eighths: string
  floor: string
  frame: { topLeft: string; topRight: string; bottomLeft: string; bottomRight: string; across: string; down: string }
  up: string
  down: string
  dot: string
  atLeast: string
  ellipsis: string
  back: string
  next: string
  thumb: string
  rail: string
}

export const FULL_CHARACTERS: Characters = {
  plain: false, bar: '█', half: '▌', parts: ' ▏▎▍▌▋▊▉', rest: '░', ahead: '▒', eighths: ' ▁▂▃▄▅▆▇█', floor: '▁',
  frame: { topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯', across: '─', down: '│' },
  up: '▲', down: '▼', dot: '●', atLeast: '≥', ellipsis: '…', back: '‹', next: '›', thumb: '┃', rail: '│',
}
/// For `TERM=dumb`, old Windows consoles and languages other than UTF-8.
export const PLAIN_CHARACTERS: Characters = {
  plain: true, bar: '#', half: '#', parts: '', rest: '.', ahead: '-', eighths: ' __..##|#', floor: '_',
  frame: { topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+', across: '-', down: '|' },
  up: '+', down: '-', dot: '*', atLeast: '>=', ellipsis: '...', back: '<', next: '>', thumb: '#', rail: '|',
}

const BLANK: Cell = { text: ' ', fg: 'default' }
/// What bars are made of. In a chosen row of a terminal with few colors everything else turns into one plain stripe.
const BLOCKS = /[\u2580-\u2595]/

export class Screen {
  readonly cells: Cell[][]
  clicks: Click[] = []
  wheels: Wheel[] = []

  /// `isLong` is a whole page of which the window shows a part. Lists on it do not scroll, the page does.
  constructor(readonly width: number, readonly height: number, readonly theme: Theme, readonly chars: Characters, readonly isLong = false) {
    this.cells = Array.from({ length: height }, () => Array.from({ length: width }, () => BLANK))
  }

  /// True when there are no surfaces and no weaker colors, so characters have to tell things apart.
  get coarse(): boolean { return this.theme.depth === '16' || this.theme.depth === 'none' }

  cut(text: string, room: number): string { return cut(text, room, this.chars.ellipsis) }
  cutMiddle(text: string, room: number): string { return cutMiddle(text, room, this.chars.ellipsis) }

  /// Writes left to right and answers where the text ends. What lies outside the window is left out.
  put(x: number, y: number, text: string, tone: Tone = 'ink', style: Style = {}): number {
    const line = this.cells[y]
    if (!line) return x
    const own = this.look(tone, style)
    for (const glyph of glyphs(text)) {
      const size = glyphWidth(glyph)
      if (!size) continue
      if (x >= 0 && x + size <= this.width) {
        for (let i = 0; i < size; i++) this.release(x + i, y)
        const bg = own.bg ?? (style.on ? undefined : line[x]!.bg)
        line[x] = { ...own, bg, text: glyph }
        if (size === 2) line[x + 1] = { ...own, bg, text: '' }
      }
      x += size
    }
    return x
  }

  /// Writes so that the text ends before `end`, and answers where it starts.
  putRight(end: number, y: number, text: string, tone: Tone = 'ink', style: Style = {}): number {
    const start = end - textWidth(text)
    this.put(start, y, text, tone, style)
    return start
  }

  /// The color behind what is written next in this cell. None where it is the window's own.
  ground(x: number, y: number): Color | undefined { return this.cells[y]?.[x]?.bg }

  fill({ x, y, w, h }: Area, surface?: Surface): void {
    const bg = surface && this.theme.surface(surface) || undefined
    for (let j = Math.max(0, y); j < Math.min(this.height, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(this.width, x + w); i++) {
        this.release(i, j)
        this.cells[j]![i] = { text: ' ', fg: 'default', bg }
      }
    }
  }

  click(area: Area, action: Action | null, tip: string, more: { glow?: Glow; row?: Click['row'] } = {}): void {
    this.clicks.push({ ...area, action, tip, glow: 'row', ...more })
  }

  /// Copies what fits into `area` of a longer page, from its line `top` on.
  show(page: Screen, area: Area, top: number): void {
    for (let i = 0; i < area.h; i++) this.cells[area.y + i] = page.cells[top + i]!.map(cell => cell)
    for (const click of page.clicks) {
      const from = Math.max(click.y, top), to = Math.min(click.y + click.h, top + area.h)
      if (from < to) this.clicks.push({ ...click, y: from - top + area.y, h: to - from })
    }
    for (const wheel of page.wheels) if (wheel.y < top + area.h && wheel.y + wheel.h > top) this.wheels.push({ ...wheel, y: wheel.y - top + area.y })
  }

  /// A box on top: nothing below it can be clicked or scrolled any more.
  cover(): void {
    this.clicks = []
    this.wheels = []
  }

  highlight(click: Click): void {
    if (click.glow === 'none') return
    const { theme } = this, surface = theme.surface('hover'), empties = [undefined, 'chip', 'selected'].map(ground => theme.empty(ground && theme.surface(ground as Surface) || undefined))
    const lit = (color: Color): Color => surface && empties.includes(color) ? theme.empty(surface) : color
    for (let y = click.y; y < click.y + click.h; y++) {
      for (let x = click.x; x < click.x + click.w; x++) {
        const cell = this.cells[y]?.[x]
        if (!cell) continue
        if (click.glow === 'row') this.cells[y]![x] = surface ? { ...cell, bg: cell.isBar && cell.bg ? lit(cell.bg) : surface, fg: lit(cell.fg) } : cell.inverse || BLOCKS.test(cell.text) ? cell : { ...cell, fg: theme.tone('ink'), inverse: true }
        else if ((y === click.y || y === click.y + click.h - 1 || x === click.x || x === click.x + click.w - 1) && Object.values(this.chars.frame).includes(cell.text)) {
          this.cells[y]![x] = { ...cell, fg: this.theme.tone('ink'), bold: true }
        }
      }
    }
  }

  /// The lines as plain text.
  text(): string[] { return this.cells.map(line => line.map(cell => cell.text).join('').trimEnd()) }

  private look(tone: Tone, { bold, underline, inverse, on, color, back: own }: Style): Cell {
    if (on === 'accent') {
      const back = this.theme.tone(tone)
      return this.coarse ? { text: '', fg: back, inverse: true, bold } : { text: '', fg: this.theme.tone('on'), bg: back, bold }
    }
    const surface = on && this.theme.surface(on)
    return { text: '', fg: color ?? this.theme.tone(tone), bg: own ?? (surface || undefined), isBar: own !== undefined || undefined, bold, inverse, underline: underline || (on === 'selected' && !surface) || undefined }
  }

  /// Half of a double-width character can't stay when something is written over the other half.
  private release(x: number, y: number): void {
    const line = this.cells[y]!, cell = line[x]!
    if (cell.text === '' && line[x - 1]) line[x - 1] = { ...line[x - 1]!, text: ' ' }
    else if (line[x + 1]?.text === '' && cell.text !== '') line[x + 1] = { ...line[x + 1]!, text: ' ' }
  }
}
