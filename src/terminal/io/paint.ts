/// Sends a frame to the terminal: only the lines that changed, all in one piece, so nothing flickers.

import { BSU, ESU } from '../../ink-win.js'
import type { Cell, Screen } from '../draw/screen.js'
import type { Color, ColorDepth } from '../draw/theme.js'

const CUBE = [0, 95, 135, 175, 215, 255]

/// The nearest of the 256 colors: from the color cube, or from the finer row of grays.
export function to256(hex: string): number {
  const channels = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16))
  const cube = channels.map(value => CUBE.reduce((best, step, i) => Math.abs(step - value) < Math.abs(CUBE[best]! - value) ? i : best, 0))
  const gray = Math.max(0, Math.min(23, Math.round((channels.reduce((sum, value) => sum + value, 0) / 3 - 8) / 10)))
  const distance = (parts: number[]): number => parts.reduce((sum, value, i) => sum + (value - channels[i]!) ** 2, 0)
  return distance(cube.map(i => CUBE[i]!)) <= distance(channels.map(() => 8 + gray * 10)) ? 16 + 36 * cube[0]! + 6 * cube[1]! + cube[2]! : 232 + gray
}

function colorCode(color: Color, layer: 38 | 48, depth: ColorDepth): string {
  if (color === 'default') return ''
  if (color === 'faint') return ';2'
  if (color.startsWith('ansi:')) return `;${color.slice(5)}`
  if (depth === '256') return `;${layer};5;${to256(color)}`
  return `;${layer};2;${[1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16)).join(';')}`
}

const styleCode = (cell: Cell, depth: ColorDepth): string =>
  `\x1b[0${cell.bold ? ';1' : ''}${cell.underline ? ';4' : ''}${cell.inverse ? ';7' : ''}${colorCode(cell.fg, 38, depth)}${cell.bg ? colorCode(cell.bg, 48, depth) : ''}m`

const isBlank = (cell: Cell): boolean => cell.text === ' ' && !cell.bg && !cell.underline && !cell.inverse
/// Terminals disagree about the width of these, so the cursor is put in place again behind each.
const UNSURE = /[^\x20-\x7e\u2010-\u2027\u2039\u203a\u2190-\u21ff\u2200-\u22ff\u2500-\u25fc\u2800-\u28ff]/

/// A full block goes out as an empty cell in its color. Many terminals draw the character smaller than the cell, which
/// cuts bars and large figures into stripes.
const asPainted = (cell: Cell): Cell => cell.text === '█' ? { ...cell, text: ' ', inverse: !cell.inverse } : cell

export function encodeLine(line: Cell[], depth: ColorDepth): string {
  let end = line.length
  while (end > 0 && isBlank(line[end - 1]!)) end--
  let out = '', style = '', known: Cell | null = null
  for (let x = 0; x < end; x++) {
    const cell = asPainted(line[x]!)
    if (!cell.text) continue
    if (!known || cell.fg !== known.fg || cell.bg !== known.bg || cell.bold !== known.bold || cell.underline !== known.underline || cell.inverse !== known.inverse) {
      const next = styleCode(cell, depth)
      if (next !== style) out += style = next
      known = cell
    }
    out += cell.text
    if (UNSURE.test(cell.text)) out += `\x1b[${x + (line[x + 1]?.text === '' ? 3 : 2)}G`
  }
  // In a full line the cursor still stands on the last cell, and clearing from there would take it away.
  return `${out}\x1b[0m${end < line.length ? '\x1b[K' : ''}`
}

export class Painter {
  private lines: string[] = []
  private isWiped = false

  constructor(private readonly write: (text: string) => void) {}

  /// Forgets what is on screen, so the next frame is sent whole.
  forget(): void { this.lines = [] }

  /// The same from an empty screen. It can flash, so not while a window is being pulled larger or smaller.
  wipe(): void { this.forget(); this.isWiped = true }

  draw(screen: Screen): void {
    const lines = screen.cells.map(line => encodeLine(line, screen.theme.depth))
    // Beside its last column a narrowed terminal can still show what stood there when it was wider, until that is erased.
    const erase = this.lines.length ? '' : '\x1b[2K'
    const changed = lines.flatMap((line, y) => line === this.lines[y] ? [] : `\x1b[${y + 1};1H${erase}${line}`)
    if (changed.length) this.write(BSU + (this.isWiped ? '\x1b[2J' : '') + changed.join('') + ESU)
    this.lines = lines
    this.isWiped = false
  }
}
