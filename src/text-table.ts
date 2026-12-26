import { Chalk } from 'chalk'
import stripAnsi from 'strip-ansi'

import { maxOf } from './math-utils.js'
import { cut, textWidth, wrap } from './terminal/draw/text.js'

export type TableColumn = {
  header: string
  right?: boolean
  /// A name that may be cut to this many cells where the table is wider than the terminal.
  min?: number
  /// Left out where cutting names isn't enough, the highest number first.
  leaves?: number
}

/// Text that goes to a file or another program is never cut or left out.
export function terminalWidth(): number {
  return process.stdout.columns || Infinity
}

const cells = (text: string): number => textWidth(stripAnsi(text))
const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)
const measured = (columns: TableColumn[], rows: string[][]) => columns.map((column, i) => ({ ...column, i, width: maxOf(rows.map(row => cells(row[i] ?? '')), cells(column.header)) }))
const frame = (count: number, padding: number): number => count * (2 * padding + 1) + 1

/// The room a table needs with nothing cut or left out.
export function tableWidth(columns: TableColumn[], rows: string[][]): number {
  return sum(measured(columns, rows).map(({ width }) => width)) + frame(columns.length, 1)
}

/// Box-drawing table with right-aligned numeric columns and optional bold rows (e.g. a Combined/total row). In a
/// terminal too narrow for it, it gives up its roomy padding, then letters of names, then whole columns, which it
/// names below. Color is auto-detected; pass color:false to force plain text.
export function renderTable(
  columns: TableColumn[],
  rows: string[][],
  opts: { color?: boolean; boldRows?: ReadonlySet<number>; width?: number } = {},
): string {
  const c = new Chalk(opts.color === false ? { level: 0 } : {})
  const bold = opts.boldRows ?? new Set<number>()
  const room = opts.width ?? terminalWidth()
  const all = measured(columns, rows)
  const padding = sum(all.map(column => column.width)) + frame(all.length, 2) <= room ? 2 : 1

  let shown = all
  const least = (): number => sum(shown.map(({ width, min }) => min === undefined ? width : Math.min(min, width))) + frame(shown.length, padding)
  for (const column of all.filter(({ leaves }) => leaves !== undefined).sort((a, b) => b.leaves! - a.leaves!)) {
    if (least() <= room) break
    shown = shown.filter(one => one !== column)
  }
  const left = all.filter(column => !shown.includes(column)).map(column => column.header)
  for (let over = sum(shown.map(column => column.width)) + frame(shown.length, padding) - room; over > 0; over--) {
    const widest = shown.filter(({ width, min }) => min !== undefined && width > min).sort((a, b) => b.width - a.width)[0]
    if (!widest) break
    widest.width--
  }

  const gap = ' '.repeat(padding)
  const bar = (from: string, between: string, to: string): string => from + shown.map(({ width }) => '─'.repeat(width + 2 * padding)).join(between) + to
  const line = (row: string[], isBold: boolean): string => `│${gap}${shown.map(({ i, width, right }) => {
    const text = cells(row[i] ?? '') > width ? cut(stripAnsi(row[i]!), width) : row[i] ?? ''
    const fill = ' '.repeat(Math.max(0, width - cells(text)))
    const cell = right ? fill + text : text + fill
    return isBold ? c.bold(cell) : cell
  }).join(`${gap}│${gap}`)}${gap}│`
  return [
    bar('┌', '┬', '┐'),
    line(columns.map(column => column.header), false),
    bar('├', '┼', '┤'),
    ...rows.map((row, i) => line(row, bold.has(i))),
    bar('└', '┴', '┘'),
    ...(left.length ? [wrapLines(`No room for ${left.join(', ')}. A wider window shows ${left.length === 1 ? 'it' : 'them'}.`, room)] : []),
  ].join('\n')
}

/// Notes under a table, broken between words. What belongs to a "- " point or to a label with room behind it stays there.
export function wrapLines(text: string, room = terminalWidth()): string {
  return text.split('\n').flatMap(line => {
    if (textWidth(line) <= room) return [line]
    const start = /^(?:.* {2,})?(?:- )?/.exec(line)![0]
    return wrap(line.slice(start.length), room - start.length).map((part, i) => (i ? ' '.repeat(start.length) : start) + part)
  }).join('\n')
}
