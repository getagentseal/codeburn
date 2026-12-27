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
    expect(formatYieldSummary(summary)).toMatch(/Untracked: +\$4\.00 \(50%\) - 2 sessions that could not be judged/)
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
    expect(text).toMatch(/- 3 sessions shipped to main, of which 1 session through their family\n/)
    expect(text).toMatch(/that could not be judged\n +\$1\.00 - 1 session: ran git commit, but no matching commit was found\n +\$2\.00 - 1 session: used no edit or write tool \(shell commands are not inspected\)\n\n/)
  })

  it('counts helpers apart from the sessions that started them', () => {
    const none = { cost: 0, sessions: 0 }
    const text = formatYieldSummary({
      productive: { cost: 6, sessions: 5, helpers: 3 }, reverted: { cost: 1, sessions: 1, helpers: 1 }, abandoned: none, ambiguous: none,
      untracked: { cost: 1, sessions: 1 }, total: { cost: 8, sessions: 7, helpers: 4 }, details: [],
    })
    expect(text).toContain('- 2 sessions and 3 helpers shipped to main')
    expect(text).toContain('- 1 helper reverted')
    expect(text).toContain('- 1 session that could not be judged')
    expect(text).toMatch(/Total: +\$8\.00 +- 3 sessions and 4 helpers\n/)
  })

  it('splits unshipped work into not merged yet and no commit, in the JSON and the text report', () => {
    const none = { cost: 0, sessions: 0 }
    const summary: YieldSummary = {
      productive: { cost: 4, sessions: 1, byFamily: none },
      reverted: { ...none, byFamily: none },
      abandoned: { cost: 5, sessions: 3, byFamily: { cost: 1, sessions: 1 }, unmerged: { cost: 3, sessions: 2 }, noCommit: { cost: 2, sessions: 1 } },
      ambiguous: none,
      untracked: { cost: 1, sessions: 1 },
      total: { cost: 10, sessions: 5 },
      details: [
        { sessionId: 'a', project: 'app', cost: 2, category: 'abandoned', commitCount: 1, basis: 'own', state: 'unmerged' },
        { sessionId: 'b', project: 'app', cost: 2, category: 'abandoned', commitCount: 0, basis: 'own', state: 'no-commit' },
      ],
    }
    const report = buildYieldJsonReport(summary, 'Today', { start: new Date('2026-06-14T00:00:00.000Z'), end: new Date('2026-06-14T23:59:59.999Z') })

    expect(report.summary.abandoned).toEqual({
      costUSD: 5, sessions: 3, costPercent: 50, sessionPercent: 60,
      byFamily: { costUSD: 1, sessions: 1, costPercent: 10, sessionPercent: 20 },
      unmerged: { costUSD: 3, sessions: 2, costPercent: 30, sessionPercent: 40 },
      noCommit: { costUSD: 2, sessions: 1, costPercent: 20, sessionPercent: 20 },
    })
    expect(report.summary.abandoned.unmerged!.costUSD + report.summary.abandoned.noCommit!.costUSD).toBe(report.summary.abandoned.costUSD)
    expect(report.details.map(d => d.state)).toEqual(['unmerged', 'no-commit'])

    const text = formatYieldSummary(summary)
    expect(text).toMatch(/Not merged yet: +\$3\.00 \(30%\) - 2 sessions with commits not on main yet, of which 1 session through their family\n/)
    expect(text).toMatch(/No commit: +\$2\.00 \(20%\) - 1 session with no commit in their time window\n/)
    expect(text).not.toMatch(/abandon/i)

    const quiet = formatYieldSummary({ ...summary, abandoned: { cost: 2, sessions: 1, unmerged: none, noCommit: { cost: 2, sessions: 1 } } })
    expect(quiet).not.toMatch(/Not merged yet/)
    expect(quiet).toMatch(/No commit:/)
  })

  it('totals shipped, reverted and unshipped spend by evidence, and prints shipped as proven, matched and inferred', () => {
    const none = { cost: 0, sessions: 0 }
    const byEvidence = (parts: Partial<Record<string, { cost: number; sessions: number }>>) => ({
      recorded: none, confirmed: none, 'commit-call': none, 'edited-files': none, 'time-window': none, family: none, none, ...parts,
    })
    const summary: YieldSummary = {
      productive: { cost: 10, sessions: 5, byFamily: { cost: 1, sessions: 1 }, byEvidence: byEvidence({ recorded: { cost: 4, sessions: 2 }, confirmed: { cost: 2, sessions: 1 }, 'edited-files': { cost: 1, sessions: 1 }, family: { cost: 1, sessions: 1 }, none: { cost: 2, sessions: 0 } }) },
      reverted: { ...none, byFamily: none, byEvidence: byEvidence({}) },
      abandoned: { cost: 3, sessions: 2, byFamily: none, byEvidence: byEvidence({ 'time-window': { cost: 1, sessions: 1 }, none: { cost: 2, sessions: 1 } }), unmerged: { cost: 1, sessions: 1 }, noCommit: { cost: 2, sessions: 1 } },
      ambiguous: none,
      untracked: none,
      total: { cost: 13, sessions: 7 },
      details: [],
    }
    const report = buildYieldJsonReport(summary, 'Today', { start: new Date('2026-06-14T00:00:00.000Z'), end: new Date('2026-06-14T23:59:59.999Z') })

    for (const category of ['productive', 'reverted', 'abandoned'] as const) {
      const bucket = report.summary[category]
      const parts = Object.values(bucket.byEvidence!)
      expect(Object.keys(bucket.byEvidence!)).toEqual(['recorded', 'confirmed', 'commit-call', 'edited-files', 'time-window', 'family', 'none'])
      expect(parts.reduce((sum, part) => sum + part.costUSD, 0)).toBe(bucket.costUSD)
    }
    expect(report.summary.productive.byEvidence!.recorded).toEqual({ costUSD: 4, sessions: 2, costPercent: 30.8, sessionPercent: 28.6 })

    const text = formatYieldSummary(summary)
    expect(text).toMatch(/shipped to main, of which 1 session through their family\n +\$4\.00 proven, \$3\.00 matched, \$3\.00 inferred\n/)
    expect(formatYieldSummary({ ...summary, productive: { cost: 10, sessions: 5 } })).not.toMatch(/proven/)
    expect(text).toMatch(/\nEvidence, strongest first: commits git reported, commit calls and edits matched to commits, then family and timing\n/)
  })

  it('never prints a negative zero for the inferred part of shipped spend', () => {
    const none = { cost: 0, sessions: 0 }
    const cent = { cost: 0.01, sessions: 1 }
    const byEvidence = { recorded: cent, confirmed: none, 'commit-call': cent, 'edited-files': cent, 'time-window': none, family: none, none }
    const productive = { cost: 0.01 + 0.01 + 0.01, sessions: 3, byEvidence }
    const text = formatYieldSummary({ productive, reverted: none, abandoned: none, ambiguous: none, untracked: none, total: { cost: productive.cost, sessions: 3 }, details: [] })

    expect(text).toMatch(/\$0\.01 proven, \$0\.02 matched, \$0\.00 inferred\n/)
    expect(text).not.toMatch(/-0\.00/)
  })

  it('keeps large amounts readable and below each other', () => {
    const none = { cost: 0, sessions: 0 }, large = { cost: 25477.82, sessions: 3 }
    const lines = formatYieldSummary({ productive: large, reverted: none, abandoned: none, ambiguous: none, untracked: none, total: large, details: [] }).split('\n')
    const ends = ['Productive:', 'Reverted:', 'Total:'].map(label => { const line = lines.find(one => one.startsWith(label))!; return line.search(/\.\d\d /) })
    expect(lines.find(line => line.startsWith('Total:'))).toContain('$25,477.82')
    expect(new Set(ends).size).toBe(1)
  })
})
