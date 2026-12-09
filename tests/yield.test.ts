import { describe, expect, it } from 'vitest'

import { buildYieldJsonReport, formatYieldSummary, type YieldSummary } from '../src/yield.js'

describe('buildYieldJsonReport', () => {
  it('serializes yield buckets, ratios, and session details', () => {
    const summary: YieldSummary = {
      productive: { cost: 8, sessions: 2 },
      reverted: { cost: 2, sessions: 1 },
      abandoned: { cost: 10, sessions: 1 },
      ambiguous: { cost: 0, sessions: 0 },
      untracked: { cost: 0, sessions: 0 },
      total: { cost: 20, sessions: 4 },
      details: [
        { sessionId: 's1', project: 'app', cost: 8, category: 'productive', commitCount: 2 },
        { sessionId: 's2', project: 'app', cost: 2, category: 'reverted', commitCount: 1 },
      ],
    }
    const report = buildYieldJsonReport(summary, '30 Days', {
      start: new Date('2026-05-01T00:00:00.000Z'),
      end: new Date('2026-05-31T23:59:59.999Z'),
    })

    expect(report.period).toEqual({
      label: '30 Days',
      start: '2026-05-01T00:00:00.000Z',
      end: '2026-05-31T23:59:59.999Z',
    })
    expect(report.summary.productive).toEqual({
      costUSD: 8,
      sessions: 2,
      costPercent: 40,
      sessionPercent: 50,
    })
    expect(report.summary.reverted.costPercent).toBe(10)
    expect(report.summary.abandoned.sessionPercent).toBe(25)
    expect(report.summary.ambiguous).toEqual({
      costUSD: 0,
      sessions: 0,
      costPercent: 0,
      sessionPercent: 0,
    })
    expect(report.summary.total).toEqual({ costUSD: 20, sessions: 4 })
    expect(report.summary.productiveToRevertedCostRatio).toBe(4)
    expect(report.methodology).toBe('timestamp-window')
    expect(report.details).toHaveLength(2)
    expect(report.details[0]).toMatchObject({ sessionId: 's1', costUSD: 8, category: 'productive' })
    expect(report.details[0]).not.toHaveProperty('cost')
  })

  it('uses null ratio when no spend was reverted', () => {
    const summary: YieldSummary = {
      productive: { cost: 1, sessions: 1 },
      reverted: { cost: 0, sessions: 0 },
      abandoned: { cost: 0, sessions: 0 },
      ambiguous: { cost: 0, sessions: 0 },
      untracked: { cost: 0, sessions: 0 },
      total: { cost: 1, sessions: 1 },
      details: [],
    }

    const report = buildYieldJsonReport(summary, 'Today', {
      start: new Date('2026-06-14T00:00:00.000Z'),
      end: new Date('2026-06-14T23:59:59.999Z'),
    })

    expect(report.summary.productiveToRevertedCostRatio).toBeNull()
  })

  it('carries sessions with no repository in their own untracked bucket', () => {
    const none = { cost: 0, sessions: 0 }
    const summary: YieldSummary = {
      productive: { cost: 3, sessions: 1 },
      reverted: none,
      abandoned: { cost: 1, sessions: 1 },
      ambiguous: none,
      untracked: { cost: 4, sessions: 2 },
      total: { cost: 8, sessions: 4 },
      details: [{ sessionId: 'u1', project: 'notes', cost: 4, category: 'untracked', commitCount: 0 }],
    }

    const report = buildYieldJsonReport(summary, 'Today', {
      start: new Date('2026-06-14T00:00:00.000Z'),
      end: new Date('2026-06-14T23:59:59.999Z'),
    })

    expect(report.summary.untracked).toEqual({ costUSD: 4, sessions: 2, costPercent: 50, sessionPercent: 50 })
    expect(report.details[0]).toMatchObject({ sessionId: 'u1', category: 'untracked' })
    expect(formatYieldSummary(summary)).toMatch(/Untracked: +\$4\.00 \(50%\) - 2 sessions with no git history to check/)
  })

  it('carries basis, reasons and the family share additively, and prints them in plain words', () => {
    const none = { cost: 0, sessions: 0 }
    const summary: YieldSummary = {
      productive: { cost: 6, sessions: 3, byFamily: { cost: 2, sessions: 1 } },
      reverted: { ...none, byFamily: none },
      abandoned: { cost: 1, sessions: 1, byFamily: none },
      ambiguous: none,
      untracked: { cost: 3, sessions: 2, reasons: {
        'unreadable': none, 'no-folder': none, 'commit-not-found': { cost: 1, sessions: 1 }, 'commit-unreachable': none,
        'not-committed': none, 'folder-gone': none, 'outside-git': none, 'no-edits': { cost: 2, sessions: 1 },
      } },
      total: { cost: 10, sessions: 6 },
      details: [
        { sessionId: 'f', project: 'app', cost: 2, category: 'productive', commitCount: 0, basis: 'family' },
        { sessionId: 'u', project: 'app', cost: 1, category: 'untracked', commitCount: 0, reason: 'commit-not-found' },
      ],
    }
    const report = buildYieldJsonReport(summary, 'Today', { start: new Date('2026-06-14T00:00:00.000Z'), end: new Date('2026-06-14T23:59:59.999Z') })

    expect(report.summary.productive).toEqual({ costUSD: 6, sessions: 3, costPercent: 60, sessionPercent: 50, byFamily: { costUSD: 2, sessions: 1, costPercent: 20, sessionPercent: 16.7 } })
    expect(report.summary.untracked.reasons!['no-edits']).toEqual({ costUSD: 2, sessions: 1, costPercent: 20, sessionPercent: 16.7 })
    expect(Object.keys(report.summary.untracked.reasons!)).toHaveLength(8)
    expect(report.details[0]).toMatchObject({ basis: 'family' })
    expect(report.details[0]).not.toHaveProperty('reason')
    expect(report.details[1]).toMatchObject({ reason: 'commit-not-found' })

    const text = formatYieldSummary(summary)
    expect(text).toMatch(/- 3 sessions shipped to main, of which 1 sessions through their family\n/)
    expect(text).toMatch(/- 1 sessions never committed\n/)
    expect(text).toMatch(/with no git history to check\n +\$1\.00 - 1 sessions: ran git commit, but no matching commit was found\n +\$2\.00 - 1 sessions: used no edit or write tool \(shell commands are not inspected\)\n\n/)
  })
})
