import { describe, expect, it } from 'vitest'

import { textWidth } from '../src/terminal/draw/text.js'
import { renderTable, tableWidth, wrapLines } from '../src/text-table.js'

const COLUMNS = [{ header: 'Name', min: 6 }, { header: 'Calls', right: true }, { header: 'Reason', right: true, leaves: 2 }, { header: 'Written', right: true, leaves: 1 }]
const ROWS = [['a rather long name', '1,234', '10', '99.9K'], ['short', '5', '0', '1.2M']]
const table = (width?: number) => renderTable(COLUMNS, ROWS, { color: false, ...(width ? { width } : {}) }).split('\n')
const widest = (lines: string[]) => Math.max(...lines.map(line => textWidth(line)))

describe('text table', () => {
  it('has room to breathe, and is whole where nobody says how wide the window is', () => {
    expect(table()[3]).toBe('│  a rather long name  │  1,234  │      10  │    99.9K  │')
    expect(table(200)).toEqual(table())
  })

  it('gives up its padding first', () => {
    expect(tableWidth(COLUMNS, ROWS)).toBe(49)
    expect(table(49)[3]).toBe('│ a rather long name │ 1,234 │     10 │   99.9K │')
  })

  it('then cuts names, never numbers', () => {
    expect(table(40)[3]).toBe('│ a rather… │ 1,234 │     10 │   99.9K │')
    for (let width = 37; width < 60; width++) expect(widest(table(width))).toBeLessThanOrEqual(width)
  })

  it('then leaves out whole columns and says which', () => {
    expect(table(36)[1]).toBe('│ Name           │ Calls │ Written │')
    expect(table(36).slice(-2)).toEqual(['No room for Reason. A wider window', 'shows it.'])
    expect(table(20)[1]).toBe('│ Name     │ Calls │')
    expect(table(20).slice(6).join(' ')).toBe('No room for Reason, Written. A wider window shows them.')
  })

  it('breaks notes between words and keeps a point together', () => {
    expect(wrapLines('one two three\n  - four five six', 12)).toBe('one two\nthree\n  - four\n    five six')
    expect(wrapLines('one two three', Infinity)).toBe('one two three')
    expect(wrapLines('Total:    $5.00 - one two three', 24)).toBe('Total:    $5.00 - one\n          two three')
  })
})
