// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { periodSample } from '../compare/sample'
import { samplePayload, sampleBlock } from '../overview/sample'
import { quality, numbers, type Report } from '../../../../src/sharing/sync-types'
import { comparisonOf, mergeReport, modelsOf, periodsOf, resultsOf } from './reports'

const peer: Report = {
  id: 'm1',
  name: 'Desk',
  categories: ['usage', 'models', 'tools', 'pulls'],
  local: false,
  saved: 1,
  days: [
    {
      date: '2026-12-15',
      rows: [
        { kind: 'usage', name: 'total', ...numbers({ cost: 50, calls: 500 }) },
        { kind: 'models', name: 'Opus', ...numbers({ cost: 50, calls: 500 }) },
        { kind: 'tools', name: 'claude', ...numbers({ cost: 50, calls: 500 }) },
        { kind: 'pulls', name: 'demo/repo#42', ...numbers({ cost: 10, calls: 100 }) },
      ],
    },
  ],
}
it('compares periods with shared days and recomputes normalized costs', () => {
  const local = periodSample()
  const combined = periodsOf(local, [peer])
  expect(combined.totals.A).toEqual(local.totals.A)
  expect(combined.totals.B).toMatchObject({ cost: 210, calls: 3000 })
  expect(combined.normalized.perDay.b).toBe(30)
  expect(combined.normalized.per100Calls.b).toBe(7)
  expect(combined.models[0]).toMatchObject({ key: 'Opus', costB: 210, diff: 110 })
  expect(combined.daily.B[0].cost).toBeCloseTo(local.daily.B[0].cost + 50)
  expect(modelsOf([], [peer], local.rangeB)).toMatchObject([{ model: 'Opus', cost: 50 }])
})
it('includes permitted tools and PRs in results without inventing review signals', () => {
  const local = { used: false, months: null, firstDay: null, pullRequests: null }
  const combined = resultsOf(local, [peer])
  expect(combined.months).toEqual([['2026-12', 'claude', 50, 0]])
  expect(combined.pullRequests?.rows[0]).toMatchObject({ url: 'https://github.com/demo/repo/pull/42', cost: 10, approx: true })
  expect(combined.pullRequests?.rows[0].mergedAt).toBeUndefined()
  expect(resultsOf(local, [{ ...peer, categories: [] }])).toEqual(local)
})

it('merges source hours, estimated amounts and quality even when both models are remote', () => {
  const range = { from: '2026-12-15', to: '2026-12-21' }
  const full = structuredClone(peer)
  full.categories.push('quality', 'hours', 'tasks')
  const q = quality({ totalTurns: 5, retries: 2, editTurns: 4, oneShotTurns: 3, selfCorrections: 1, plans: 2, promptCost: 50 })
  full.days[0].rows.push(
    { kind: 'hours', name: '13', estimated: 7, ...numbers({ cost: 40, calls: 450 }) },
    { kind: 'quality', name: 'Opus', quality: q, tasks: { coding: q }, ...numbers({}) },
    { kind: 'models', name: 'Other', ...numbers({ calls: 10, cost: 10 }) },
    { kind: 'quality', name: 'Other', quality: quality({ totalTurns: 2, editTurns: 2, oneShotTurns: 1 }), ...numbers({}) },
  )
  const block = sampleBlock({ hours: { ...range, days: [range.from], cells: [[0, 13, 6]], missing: 1 } })
  const merged = mergeReport(samplePayload(block), [full], range).overview!
  expect(merged.hours.cells).toEqual([[0, 13, 46, 7]])
  expect(merged.hours.missing).toBe(11)
  const [a, b] = modelsOf([], [full], range)
  const comparison = comparisonOf(null, a, b, [full], range)
  expect(comparison.metrics.find((r) => r.label === 'One-shot rate')).toMatchObject({ valueA: 75, valueB: 50, winner: 'a' })
  expect(comparison.metrics.find((r) => r.label === 'Retry rate')?.valueA).toBe(0.5)
  expect(comparison.metrics.find((r) => r.label === 'Self-correction')?.valueA).toBe(20)
  expect(comparison.workingStyle.find((r) => r.label === 'Planning rate')?.valueA).toBe(40)
  expect(comparison.categories[0].oneShotRateA).toBe(75)
})

it('includes local and remote costs and tokens in the single-day chart', () => {
  const date = '2026-12-15',
    day = { from: date, to: date }
  const raw = sampleBlock({
    bucket: 'hour',
    buckets: Array.from({ length: 24 }, (_, i) => i),
    hours: { ...day, days: [date], cells: [], missing: 0 },
  })
  raw.splits.model.cells = [[9, 0, 2, 70]]
  const report = structuredClone(peer)
  report.categories.push('hours')
  report.days[0].rows.push({ kind: 'hours', name: '9', ...numbers({ cost: 50, calls: 500, inputTokens: 30 }) })
  const result = mergeReport(samplePayload(raw), [report], day)
  expect(result.overview!.sharedHours?.[9]).toEqual({ cost: 52, tokens: 100 })
  expect(result.overview!.hours.missing).toBe(0)
})

import { samples } from './observations'
import { periodSessions } from './reports'
import { presets } from '../../../../src/sharing/sync-types'

it('uses one copy across the combined header, calendar, provider, linked prompt costs and edits', () => {
  const date = '2026-12-15',
    range = { from: date, to: date },
    at = date + 'T09:32:00Z'
  const values = numbers({ calls: 1, cost: 5, inputTokens: 10, outputTokens: 5 })
  const report: Report = {
    ...peer,
    categories: [...presets.complete],
    days: [
      {
        date,
        rows: [
          { kind: 'usage', name: 'total', ...values },
          { kind: 'tools', name: 'codex', ...values },
          { kind: 'models', name: 'LabA/Alpha', tool: 'codex', ...values },
          {
            kind: 'sessions',
            name: 'opaque',
            tool: 'codex',
            project: 'api',
            start: at,
            end: at,
            models: ['LabA/Alpha'],
            ...values,
            facts: [{ model: 'LabA/Alpha', task: 'coding', ...values }],
            promptsMeasured: [['LabA/Alpha', 'coding', 5, 0]],
            editsMeasured: [['LabA/Alpha', 'coding', 5, true, 0, 10, 5, 0, 0]],
          },
        ],
      },
    ],
  }
  const reports = [report, { ...report, id: 'm2' }]
  const raw = samplePayload(sampleBlock())
  raw.current.providers = {}
  raw.history.daily = []
  raw.combined = {
    perDevice: reports.map((p) => ({
      ...values,
      id: p.id,
      name: p.id,
      local: false,
      cacheCreateTokens: 0,
      sessions: 1,
      totalTokens: 15,
    })),
    combined: {
      deviceCount: 2,
      reachableCount: 2,
      cost: 10,
      calls: 2,
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sessions: 2,
    },
    daily: [{ date, ...numbers({ cost: 10, calls: 2, inputTokens: 20, outputTokens: 10 }), topModels: [] }],
  }
  const data = mergeReport(raw, reports, range)
  expect(data.combined?.combined).toMatchObject({ cost: 5, calls: 1, totalTokens: 15 })
  expect(data.combined?.daily?.[0].cost).toBe(5)
  expect(data.current.providers.codex).toBe(5)
  expect(periodSessions(reports, { from: '2026-01-01', to: '2026-01-01' }, range, 'model', 'LabA/Alpha')[0]).toMatchObject({
    costB: 5,
    callsB: 1,
  })
  const detail = samples(reports, range, { a: 'LabA/Alpha', b: 'other' })!
  expect(detail.prompts.kinds[0].a).toMatchObject({ prompts: 1, typical: 5 })
  expect(detail.cohort('api', 'coding').modelA.stats).toMatchObject({ observationCount: 1, costMedian: 5 })
  expect(raw.combined.combined.cost).toBe(10)
})
