import { describe, expect, it } from 'vitest'

import type { SessionRow } from '../src/sessions-report.js'
import { columnsFor, linesOf, tableLine } from '../src/sessions-tui.js'
import { textWidth } from '../src/terminal/draw/text.js'

const row = (more: Partial<SessionRow>): SessionRow => ({
  sessionId: 'one', project: 'tide-api', provider: 'claude', models: ['claude-opus-4-6'], title: 'Fix the login', startedAt: '2026-07-10T10:00:00.000Z',
  cost: 1.5, calls: 3, turns: 1, cacheHitPercent: 90, isEstimated: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, savingsUSD: 0, ...more,
} as SessionRow)

const crowded = [
  row({ title: 'Review the change of the map page and list what is wrong with it, the worst first, with file and line', project: 'a-project-with-a-long-name', provider: 'antigravity' }),
  row({ models: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'], cost: 25477.82 }),
]
const lines = linesOf(crowded, new Set())
const widths = (width: number) => Object.fromEntries(columnsFor(lines, width).map(column => [column.key, column.width]))

describe('sessions list', () => {
  it('leaves most of a small window to the names of the sessions', () => {
    const { session, project, models } = widths(122)
    expect(session).toBeGreaterThan(project!)
    expect(session).toBeGreaterThanOrEqual(30)
    expect([project, models]).toEqual([18, 14])
  })

  it('fits every window and uses all of a wide one', () => {
    for (const width of [60, 72, 80, 92, 100, 122, 150, 222]) {
      const columns = columnsFor(lines, width)
      for (const line of lines) expect(textWidth(tableLine(line, columns))).toBeLessThanOrEqual(width - 4)
    }
    expect(textWidth(tableLine(lines[0]!, columnsFor(lines, 222)))).toBe(218)
  })

  it('never cuts a tool or an amount, and says how many models it leaves out', () => {
    const columns = columnsFor(lines, 122)
    expect(tableLine(lines[0]!, columns)).toContain('antigravity')
    expect(tableLine(lines[1]!, columns)).toContain('$25,477.82')
    expect(tableLine(lines[1]!, columns)).toMatch(/Opus 4\.6 \+2/)
    expect(tableLine(lines[1]!, columnsFor(lines, 222))).toContain('Opus 4.6, Sonnet 4.6, Haiku 4.5')
  })

  const of = (sessionId: string, day: string, more: Partial<SessionRow> = {}) => row({ sessionId, title: sessionId, startedAt: `2026-07-${day}T10:00:00.000Z`, ...more })
  const family = [
    of('starter', '01'), of('newest', '20'), of('one run', '19'),
    of('run a', '02', { startedBy: 'starter', cost: 700 }), of('run b', '03', { startedBy: 'starter', cost: 800.5, isEstimated: true }), of('run c', '19', { startedBy: 'one run' }),
  ]
  const shown = (open: string[], unfolded?: boolean) => linesOf(family, new Set(open), unfolded).map(({ row: { title }, folded, at }) => [folded ? folded.length : title, at])

  it('folds two or more sub sessions into one line, and counts every session', () => {
    expect(shown([])).toEqual([['newest', 1], ['one run', 2], ['run c', 3], ['starter', 4], [2, 6]])
    expect(shown(['starter'])).toEqual([['newest', 1], ['one run', 2], ['run c', 3], ['starter', 4], ['run b', 5], ['run a', 6]])
  })

  it('folds nothing while somebody searches', () => {
    expect(shown([], true)).toEqual(shown(['starter']))
    expect(linesOf(family, new Set(), true).some(line => line.group)).toBe(false)
  })

  it('shows what folded sub sessions cost together', () => {
    const folded = linesOf(family, new Set()), text = tableLine(folded.at(-1)!, columnsFor(folded, 160))
    expect(text).toContain('↳ +2 sub sessions')
    expect(text).toContain('~$1,500.50')
    expect(text).toMatch(/ 6 +2$/)
    expect(tableLine(folded.at(-1)!, columnsFor([...folded, ...lines], 60))).toContain('↳ +2 more ')
  })
})
