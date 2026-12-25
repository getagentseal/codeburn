import { describe, expect, it } from 'vitest'

import type { SessionRow } from '../src/sessions-report.js'
import { columnsFor, tableLine } from '../src/sessions-tui.js'
import { textWidth } from '../src/terminal/draw/text.js'

const row = (more: Partial<SessionRow>): SessionRow => ({
  sessionId: 'one', project: 'tide-api', provider: 'claude', models: ['claude-opus-4-6'], title: 'Fix the login', startedAt: '2026-07-10T10:00:00.000Z',
  cost: 1.5, calls: 3, turns: 1, cacheHitPercent: 90, isEstimated: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, savingsUSD: 0, ...more,
} as SessionRow)

const crowded = [
  row({ title: 'Review the change of the map page and list what is wrong with it, the worst first, with file and line', project: 'a-project-with-a-long-name', provider: 'antigravity' }),
  row({ models: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'], cost: 25477.82 }),
]
const widths = (rows: SessionRow[], width: number) => Object.fromEntries(columnsFor(rows, width).map(column => [column.key, column.width]))

describe('sessions list', () => {
  it('leaves most of a small window to the names of the sessions', () => {
    const { session, project, models } = widths(crowded, 122)
    expect(session).toBeGreaterThan(project!)
    expect(session).toBeGreaterThanOrEqual(30)
    expect([project, models]).toEqual([18, 14])
  })

  it('fits every window and uses all of a wide one', () => {
    for (const width of [60, 72, 80, 92, 100, 122, 150, 222]) {
      const columns = columnsFor(crowded, width)
      for (const one of crowded) expect(textWidth(tableLine(one, false, columns))).toBeLessThanOrEqual(width - 4)
    }
    expect(textWidth(tableLine(crowded[0]!, false, columnsFor(crowded, 222)))).toBe(218)
  })

  it('never cuts a tool or an amount, and says how many models it leaves out', () => {
    const columns = columnsFor(crowded, 122)
    expect(tableLine(crowded[0]!, false, columns)).toContain('antigravity')
    expect(tableLine(crowded[1]!, false, columns)).toContain('$25,477.82')
    expect(tableLine(crowded[1]!, false, columns)).toMatch(/Opus 4\.6 \+2/)
    expect(tableLine(crowded[1]!, false, columnsFor(crowded, 222))).toContain('Opus 4.6, Sonnet 4.6, Haiku 4.5')
  })
})
