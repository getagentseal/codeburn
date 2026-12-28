import { it, expect } from 'vitest'
import { alignedDaily, distinctCommits } from '../../src/sharing/combined.js'
import { numbers, type Report } from '../../src/sharing/sync-types.js'
import { viewReports } from '../../src/sharing/sync-view.js'
const date = '2026-04-04',
  range = { from: date, to: date }
function desk(id: string, keys: string[]): Report {
  const n = numbers({ calls: 1, cost: 3, inputTokens: 10, cacheReadTokens: 11 })
  return {
    id,
    local: id === 'local',
    name: id,
    saved: 123,
    categories: ['git', 'sessions', 'usage'],
    days: [
      {
        date,
        rows: [
          { kind: 'git', name: 'git', ...numbers({}), analysis: { commits: keys.length }, commitKeys: keys },
          { kind: 'usage', name: 'total', ...n },
          { kind: 'sessions', name: 'mirrored', ...n },
        ],
      },
    ],
  }
}
it('counts identical Git fingerprints once and declines partial coverage', () => {
  const reports = [desk('local', ['a', 'b']), desk('desk', ['b', 'c'])]
  expect(distinctCommits(reports)).toEqual({ unique: 3, duplicates: 1 })
  delete reports[1].days[0].rows[0].commitKeys
  expect(distinctCommits(reports)).toBeUndefined()
})
it('uses the same adjusted daily totals only for matching live observations', () => {
  const reports = [desk('local', []), desk('desk', [])]
  const live = reports.map((p) => ({
    id: p.id,
    name: p.id,
    local: p.local,
    payload: { current: numbers({ calls: 1, cost: 3, inputTokens: 10, cacheReadTokens: 11 }) },
  }))
  const unique = viewReports(reports)
  const daily = alignedDaily(reports, unique, live, range)
  expect(daily?.flat().map((x) => x.calls)).toEqual([1])
  expect(alignedDaily(reports, unique, live.slice(1), range)).toBeUndefined()
  live[1].payload.current.cacheReadTokens++
  expect(alignedDaily(reports, unique, live, range)).toBeUndefined()
})
import { overlay, quickOnly } from '../../src/sharing/quick.js'
import { historyDue } from '../../src/sharing/background.js'
it('preserves older days, monthly Git and session detail during a quick update', () => {
  const full = desk('local', ['a'])
  const recent = { date: '2026-04-05', rows: full.days[0].rows }
  full.days.push(recent)
  const quick = {
    saved: 456,
    categories: quickOnly(full.categories),
    days: [{ date: recent.date, rows: [{ kind: 'usage' as const, name: 'total', ...numbers({ calls: 4 }) }] }],
  }
  expect(quick.categories).toEqual(['usage'])
  const merged = overlay(full, quick)!
  expect(merged.days[0]).toEqual(full.days[0])
  expect(merged.days[1].rows.map((r) => r.kind)).toEqual(['usage', 'git', 'sessions'])
  expect(merged.days[1].rows[0].calls).toBe(4)
  expect(merged.fullSaved).toBe(123)
  expect(overlay({ ...full, started: 222, saved: 500 }, quick)?.days[1].rows[0].calls).toBe(4)
  expect(overlay({ ...full, started: 470, saved: 500 }, quick)?.days[1]).toEqual(recent)
})
it('does not postpone full history when fast counters are fresh', () => {
  const peer = { ...desk('local', []), direction: 'receive' as const, enabled: true, saved: 900000, fullSaved: 100 }
  expect(historyDue(peer, 900000)).toBe(true)
  expect(historyDue({ ...peer, paused: true }, 900000)).toBe(false)
})
