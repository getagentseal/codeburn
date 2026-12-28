import { expect, it } from 'vitest'
import { numbers, type Report } from '../../src/sharing/sync-types.js'
import { viewReports } from '../../src/sharing/sync-view.js'
import { summary } from '../../src/sharing/summary.js'
import { sanitizeAnalysis } from '../../src/sharing/analysis.js'
const day = '2026-04-04',
  window = { from: day, to: day }
const stats = numbers({ calls: 1, cost: 5, inputTokens: 3, cacheReadTokens: 11, cacheWriteTokens: 2, outputTokens: 4 })
const peer: Report = {
  local: false,
  id: 'a',
  name: 'A',
  saved: 1,
  categories: ['accounts', 'projects', 'sessions', 'usage', 'tools'],
  days: [
    {
      date: day,
      rows: [
        { kind: 'usage', name: 'total', ...stats },
        { kind: 'sessions', account: 'abc', project: 'api', projectKey: 'one', name: 's', tool: 'codex', ...stats },
      ],
    },
  ],
}
it('deduplicates across devices, includes cache and scopes accounts and project IDs', () => {
  expect(summary([peer, { ...peer, id: 'b' }], window)).toMatchObject({ calls: 1, cost: 5, tokens: 20, sessions: 1 })
  expect(summary(viewReports([peer], 'codex', 'one', 'abc'), window).calls).toBe(1)
  expect(summary(viewReports([peer], 'codex', 'one', 'def'), window).calls).toBe(0)
  expect(summary(viewReports([peer], 'codex', 'two', 'abc'), window).calls).toBe(0)
  expect(summary([peer], { from: '2026-04-05', to: '2026-04-06' }).calls).toBe(0)
})
it('only accepts numeric Git and optimization counters', () => {
  expect(sanitizeAnalysis({ added: 3, path: '/private', reverted: 2 } as any, 'git')).toEqual({ added: 3, reverted: 2 })
  expect(sanitizeAnalysis({ added: 3, score: 92 }, 'archive')).toEqual({ score: 92 })
  expect(() => sanitizeAnalysis({ added: -1 }, 'git')).toThrow()
})
import { due } from '../../src/sharing/background.js'
import type { Connection } from '../../src/sharing/sync-types.js'
it('only refreshes enabled and unpaused receivers once stale', () => {
  const receiver = { direction: 'receive', enabled: true, paused: false, saved: 100 } as Connection
  expect(due(receiver, 240099)).toBe(false)
  expect(due(receiver, 240100)).toBe(true)
  expect(due({ ...receiver, paused: true }, 240100)).toBe(false)
  expect(due({ ...receiver, enabled: false }, 240100)).toBe(false)
  expect(due({ ...receiver, direction: 'send' }, 240100)).toBe(false)
})
it('preserves each computer’s monthly report when all session rows on the same day are mirrored', () => {
  const copy = structuredClone(peer)
  copy.id = 'b'
  copy.categories.push('git')
  const monthly = {kind: 'git' as const, name: 'git', analysis: {commits: 1}, ...numbers({})}
  copy.days[0].rows.push(monthly)
  expect(viewReports([peer, copy])[1].days[0].rows).toEqual([monthly])
})
