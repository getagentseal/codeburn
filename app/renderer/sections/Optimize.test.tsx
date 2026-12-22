// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { MenubarPayload, OptimizeBlock, OptimizeSnapshot, OptimizeJsonReport, YieldJsonReport } from '../lib/types'
import { Optimize, OptimizeContent } from './Optimize'

const { getOverview, getOptimizeReport, getOptimizeSnapshot, getYield, stopYield, telemetryTrack } = vi.hoisted(() => ({
  getOverview: vi.fn(),
  getOptimizeReport: vi.fn(),
  getOptimizeSnapshot: vi.fn<(...args: unknown[]) => Promise<OptimizeSnapshot>>(),
  getYield: vi.fn(),
  stopYield: vi.fn<() => Promise<void>>(async () => {}),
  telemetryTrack: vi.fn<(name: string, props?: Record<string, unknown>) => Promise<boolean>>(),
}))
vi.mock('../lib/ipc', async orig => {
  const actual = await orig<typeof import('../lib/ipc')>()
  return { ...actual, codeburn: { getOverview, getOptimizeReport, getOptimizeSnapshot, getYield, stopYield, telemetryTrack } }
})

/** Open a yield tab and press the button, as the page asks for yield only then. */
async function askYield(): Promise<void> {
  fireEvent.click(await screen.findByRole('tab', { name: 'Reverts —' }))
  fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
  await screen.findByRole('tab', { name: /^Reverts \$/ })
}

/** The tab labels and the Fixes list read the stored daily scan, not the
 *  (now --no-optimize) overview poll. */
function snapshot(optimize: OptimizeBlock): OptimizeSnapshot {
  return { scope: 'test', computedAt: new Date().toISOString(), appVersion: '0.0.0', optimize }
}

function makePayload(): MenubarPayload {
  return {
    generated: '2026-07-10T19:00:00.000Z',
    current: {
      label: 'Last 30 days', cost: 612.48, calls: 1220, sessions: 88, oneShotRate: null,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      cacheHitPercent: 0, codexCredits: 0, topActivities: [], topModels: [],
      localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] },
      providers: {}, topProjects: [], modelEfficiency: [], topSessions: [],
      retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] },
      routingWaste: { totalSavingsUSD: 0, baselineModel: '', baselineCostPerEdit: 0, byModel: [] },
      tools: [], skills: [], subagents: [], mcpServers: [],
    },
    optimize: {
      findingCount: 3,
      savingsUSD: 94.4,
      topFindings: [
        { title: 'Opus is doing your small talk', impact: 'high', savingsUSD: 9.1 },
        { title: 'Cache hit is low in agentseal-dash', impact: 'medium', savingsUSD: 8.7 },
        { title: 'Batch tiny requests', impact: 'low', savingsUSD: 2.4 },
      ],
    },
    history: { daily: [] },
  }
}

function makeOptimizeReport(): OptimizeJsonReport {
  return {
    period: { label: 'Last 30 days', start: '2026-06-11', end: '2026-07-10' },
    summary: {
      healthScore: 72, healthGrade: 'C', findingCount: 3, periodCostUSD: 612.48,
      sessions: 88, calls: 1220, potentialSavingsTokens: 184_000,
      potentialSavingsCostUSD: 94.4, potentialSavingsPercent: 15.4, costRateUSD: 0.0005,
      measuredSavingsUSD: 27.8,
      byClass: {
        fix: { tokensSaved: 18_200, savingsUSD: 9.1, count: 1 },
        nudge: { tokensSaved: 17_400, savingsUSD: 8.7, count: 1 },
        keep: { tokensSaved: 4_800, savingsUSD: 2.4, count: 1 },
      },
    },
    findings: [
      {
        id: 'unused-mcp', title: 'Opus is doing your small talk',
        explanation: 'Small conversational requests are running on an expensive model.',
        severity: 'high', trend: 'active', tokensSaved: 18_200, estimatedSavingsUSD: 9.1,
        class: 'fix', basis: 'estimated',
        fix: { type: 'paste', label: 'Paste into CLAUDE.md', text: 'Use Sonnet for routine questions.', destination: 'claude-md' },
      },
      {
        id: 'cost-outliers', title: 'Cache hit is low in agentseal-dash',
        explanation: 'Repeated context is not being served from cache.', severity: 'medium',
        trend: null, tokensSaved: 17_400, estimatedSavingsUSD: 8.7, class: 'nudge', basis: 'measured',
        fix: { type: 'command', label: 'Run this command', text: 'codeburn cache inspect' },
      },
      {
        id: 'context-heavy-sessions', title: 'Batch tiny requests', explanation: 'Many short sessions repeat setup work.',
        severity: 'low', trend: 'improving', tokensSaved: 4_800, estimatedSavingsUSD: 2.4,
        class: 'keep', basis: 'measured',
        fix: { type: 'file-content', label: 'Create configuration', path: '~/.codeburn/config.json', content: '{"batch":true}' },
      },
    ],
  }
}

function makeYield(): YieldJsonReport {
  return {
    period: { label: 'Last 30 days', start: '2026-06-11', end: '2026-07-10' },
    summary: {
      productive: { costUSD: 440, sessions: 19, costPercent: 72, sessionPercent: 70 },
      reverted: { costUSD: 107, sessions: 4, costPercent: 17, sessionPercent: 15 },
      abandoned: { costUSD: 65.4, sessions: 3, costPercent: 11, sessionPercent: 15 },
      total: { costUSD: 612.4, sessions: 26 }, productiveToRevertedCostRatio: 4.1,
    },
    details: [
      { sessionId: 'rev-1', project: 'codeburn', category: 'reverted', commitCount: 2, costUSD: 55 },
      { sessionId: 'rev-2', project: 'agentseal-dash', category: 'reverted', commitCount: 1, costUSD: 52 },
      { sessionId: 'abn-1', project: 'sandbox-spike', category: 'abandoned', commitCount: 0, costUSD: 65.4 },
      { sessionId: 'prod-1', project: 'desktop-app', category: 'productive', commitCount: 5, costUSD: 440 },
    ],
  }
}

function emptyPayload(): MenubarPayload {
  const payload = makePayload()
  payload.optimize = { findingCount: 0, savingsUSD: 0, topFindings: [] }
  return payload
}

function emptyOptimizeReport(): OptimizeJsonReport {
  const report = makeOptimizeReport()
  report.summary = { ...report.summary, findingCount: 0, potentialSavingsTokens: 0, potentialSavingsCostUSD: 0, potentialSavingsPercent: 0 }
  report.findings = []
  return report
}

function emptyYield(): YieldJsonReport {
  const report = makeYield()
  report.summary.reverted = { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 }
  report.summary.abandoned = { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 }
  report.details = []
  return report
}

describe('Optimize', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>()

  beforeEach(() => {
    getOverview.mockReset().mockResolvedValue(makePayload())
    getOptimizeSnapshot.mockReset().mockResolvedValue(snapshot(makePayload().optimize))
    getOptimizeReport.mockReset().mockResolvedValue(makeOptimizeReport())
    getYield.mockReset().mockResolvedValue(makeYield())
    stopYield.mockClear()
    writeText.mockReset().mockResolvedValue(undefined)
    telemetryTrack.mockReset().mockResolvedValue(true)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  })

  it('lists applied fixes with a glyph per verdict and the undo hint', async () => {
    const report = makeOptimizeReport()
    report.appliedFixes = [
      { id: 'a1', kind: 'archive-skill', findingId: 'unused-skills', appliedAt: '2026-07-06T00:00:00.000Z', verdict: 'worked', estimatedTokens: 300_000, realizedTokens: 280_000, undoCommand: 'codeburn act undo a1' },
      { id: 'b2', kind: 'defer-threshold', findingId: 'mcp-defer-threshold', appliedAt: '2026-07-07T00:00:00.000Z', verdict: 'partial', estimatedTokens: 600_000, realizedTokens: 420_000, undoCommand: 'codeburn act undo b2' },
      { id: 'c3', kind: 'shell-config', findingId: 'bash-output-cap', appliedAt: '2026-07-05T00:00:00.000Z', verdict: 'no-effect', estimatedTokens: 41_000, realizedTokens: 0, undoCommand: 'codeburn act undo c3' },
      { id: 'd4', kind: 'mcp-remove', findingId: null, appliedAt: '2026-07-09T00:00:00.000Z', verdict: 'pending', estimatedTokens: 0, realizedTokens: 0, undoCommand: 'codeburn act undo d4' },
    ]
    getOptimizeReport.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)

    await screen.findByText('Applied fixes')
    const rows = [...document.querySelectorAll('.opt-applied-row')]
    expect(rows.map(r => r.className.split(' ')[1])).toEqual([
      'opt-applied-worked', 'opt-applied-partial', 'opt-applied-no-effect', 'opt-applied-pending',
    ])
    expect(rows[0]!.textContent).toContain('unused-skills')
    expect(rows[0]!.textContent).toContain('est. 300K \u2192 280K')
    expect(rows[3]!.textContent).toContain('mcp-remove')
    expect(screen.getByText('codeburn act undo c3')).toBeTruthy()
  })

  it('omits the applied-fixes list when nothing is applied', async () => {
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    expect(document.querySelector('.opt-applied')).toBeNull()
  })

  it('groups Waste findings under the fix / habits / FYI headers in order', async () => {
    render(<Optimize period="30days" provider="all" />)

    await screen.findByText('Opus is doing your small talk')
    const groups = document.querySelectorAll('.opt-group')
    expect([...groups].map(g => g.textContent)).toEqual([
      'Fix now (apply-able) · 18.2K tokens · $9.10 · 1 finding',
      'Habits · 17.4K tokens · $8.70 · 1 finding',
      'FYI · 4.8K tokens · $2.40 · 1 finding',
    ])
  })

  it('drops the figure from a group header only when the group has none', async () => {
    const report = makeOptimizeReport()
    report.summary.byClass.keep = { tokensSaved: 0, savingsUSD: 0, count: 1 }
    getOptimizeReport.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)

    await screen.findByText('Opus is doing your small talk')
    const groups = [...document.querySelectorAll('.opt-group')].map(g => g.textContent)
    expect(groups[0]).toBe('Fix now (apply-able) · 18.2K tokens · $9.10 · 1 finding')
    expect(groups[2]).toBe('FYI · 1 finding')
  })

  it('reports taking a fix as a name-only optimize_apply event', async () => {
    render(<Optimize period="30days" provider="all" />)
    fireEvent.click(await screen.findByRole('button', { name: /Opus is doing your small talk/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

    await waitFor(() => expect(telemetryTrack).toHaveBeenCalledWith('optimize_apply', { kind: 'unused-mcp', fixType: 'paste' }))
    // The finding's own text never travels with it.
    const props = JSON.stringify(telemetryTrack.mock.calls[0]![1])
    expect(props).not.toContain('Use Sonnet')
    expect(props).not.toContain('small talk')
  })

  it('renders tabs and actionable Waste findings with impact, savings, explanation, and copy-paste fix', async () => {
    render(<Optimize period="30days" provider="all" />)

    expect(await screen.findByText('Opus is doing your small talk')).toBeInTheDocument()
    expect(screen.getByText('3 findings · $94.40 potential · health 72/100')).toBeInTheDocument()
    expect(screen.getByText('High')).toHaveClass('opt-impact-high')
    expect(screen.getByText('Medium')).toHaveClass('opt-impact-medium')
    expect(screen.getByText('Low')).toHaveClass('opt-impact-low')
    expect(screen.getByText('$9.10')).toHaveClass('opt-finding-savings')
    expect(screen.getByText('18.2K tokens · estimated')).toBeInTheDocument()
    expect(await screen.findByRole('tab', { name: 'Waste $94.40' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Reverts —' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Not shipped —' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Fixes 3' })).toBeInTheDocument()
    expect(getYield).not.toHaveBeenCalled()

    const row = screen.getByRole('button', { name: /Opus is doing your small talk/ })
    expect(row).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(row)
    expect(row).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Small conversational requests are running on an expensive model.')).toBeInTheDocument()
    expect(screen.getByText('Use Sonnet for routine questions.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Use Sonnet for routine questions.'))
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument()
  })

  it('omits the figures of a finding without savings and keeps them on the rest', async () => {
    const report = makeOptimizeReport()
    report.findings.push({
      id: 'idle-compaction-blocked', title: 'Auto-compact window blocks idle compaction', explanation: 'why',
      severity: 'low', trend: null, tokensSaved: 0, estimatedSavingsUSD: 0, class: 'nudge', basis: 'estimated',
      fix: { type: 'paste', label: 'Lower the threshold', text: 'x', destination: 'manual' },
    })
    getOptimizeReport.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)

    const row = await screen.findByRole('button', { name: /Auto-compact window blocks idle compaction/ })
    expect(row.querySelector('.opt-finding-savings')).toBeEmptyDOMElement()
    expect(row.querySelector('.opt-finding-tokens')).toBeEmptyDOMElement()
    expect(screen.getByText('$9.10')).toHaveClass('opt-finding-savings')
    expect(screen.getByText('18.2K tokens · estimated')).toBeInTheDocument()
  })

  it('keeps only one finding expanded and renders file-content path and content', async () => {
    render(<Optimize period="30days" provider="all" />)
    const first = await screen.findByRole('button', { name: /Opus is doing your small talk/ })
    fireEvent.click(first)
    fireEvent.click(screen.getByRole('button', { name: /Batch tiny requests/ }))

    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Small conversational requests are running on an expensive model.')).not.toBeInTheDocument()
    expect(screen.getByText('~/.codeburn/config.json')).toBeInTheDocument()
    expect(screen.getByText('{"batch":true}')).toBeInTheDocument()
  })

  it('renders and copies connector guidance as a manual action', async () => {
    const report = makeOptimizeReport()
    report.findings.push({
      id: 'mcp-low-coverage', title: 'Underused claude.ai connector',
      explanation: 'The connector loads unused tools.', severity: 'medium',
      trend: null, tokensSaved: 2_000, estimatedSavingsUSD: 1,
      // Connector-only: no appliable plan, so the finding is a nudge.
      class: 'nudge', basis: 'estimated',
      fix: {
        type: 'paste', destination: 'manual', label: 'Manage the connector where it loads:',
        text: 'Open /mcp and disable claude.ai Google Calendar.',
      },
    })
    report.summary.byClass.nudge = { tokensSaved: 19_400, savingsUSD: 9.7, count: 2 }
    getOptimizeReport.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)
    const row = await screen.findByRole('button', { name: /Underused claude.ai connector/ })
    fireEvent.click(row)

    expect(screen.getByText('Manage the connector where it loads:')).toBeInTheDocument()
    expect(screen.getByText('Open /mcp and disable claude.ai Google Calendar.')).toBeInTheDocument()
    expect(row.parentElement?.querySelector('.opt-fix')).toHaveClass('opt-fix-paste')
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Open /mcp and disable claude.ai Google Calendar.'))
  })

  it('switches to Reverts and Abandoned and shows only the matching yield details', async () => {
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()

    fireEvent.click(screen.getByRole('tab', { name: 'Reverts $107.00' }))
    expect(screen.getByText('codeburn')).toBeInTheDocument()
    expect(screen.getByText('2 commits · rev-1')).toBeInTheDocument()
    expect(screen.queryByText('sandbox-spike')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Not shipped $65.40' }))
    expect(screen.getByText('sandbox-spike')).toBeInTheDocument()
    expect(screen.getByText('0 commits · abn-1')).toBeInTheDocument()
    expect(screen.getByText('$65.40')).toHaveClass('val')
    expect(screen.queryByText('codeburn')).not.toBeInTheDocument()
    expect(screen.queryByText('desktop-app')).not.toBeInTheDocument()
  })

  it('labels each unshipped row not merged yet or no commit when the CLI gives the split', async () => {
    const report = makeYield()
    report.summary.abandoned = {
      ...report.summary.abandoned,
      unmerged: { costUSD: 50, sessions: 2, costPercent: 8, sessionPercent: 8 },
      noCommit: { costUSD: 15.4, sessions: 1, costPercent: 3, sessionPercent: 4 },
    }
    report.details = [
      { sessionId: 'abn-1', project: 'sandbox-spike', category: 'abandoned', commitCount: 0, costUSD: 15.4, state: 'no-commit' },
      { sessionId: 'abn-2', project: 'open-branch', category: 'abandoned', commitCount: 1, costUSD: 50, state: 'unmerged' },
    ]
    getYield.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()

    fireEvent.click(await screen.findByRole('tab', { name: 'Not shipped $65.40' }))
    expect(screen.getByText('No commit · 0 commits · abn-1')).toBeInTheDocument()
    expect(screen.getByText('Not merged yet · 1 commit · abn-2')).toBeInTheDocument()
  })

  it('labels each row with its evidence group, the exact meaning as its title, and lists sessions that could not be judged', async () => {
    const report = makeYield()
    report.summary.untracked = { costUSD: 12, sessions: 2, costPercent: 2, sessionPercent: 8 }
    report.details = [
      { sessionId: 'rev-1', project: 'codeburn', category: 'reverted', commitCount: 2, costUSD: 55, evidence: 'recorded' },
      { sessionId: 'rev-2', project: 'agentseal-dash', category: 'reverted', commitCount: 1, costUSD: 52, evidence: 'edited-files' },
      { sessionId: 'abn-2', project: 'open-branch', category: 'abandoned', commitCount: 1, costUSD: 50, state: 'unmerged', evidence: 'time-window' },
      { sessionId: 'unt-1', project: 'notes', category: 'untracked', commitCount: 0, costUSD: 7, reason: 'not-committed' },
      { sessionId: 'unt-2', project: 'scratch', category: 'untracked', commitCount: 0, costUSD: 5 },
    ]
    getYield.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()

    fireEvent.click(await screen.findByRole('tab', { name: 'Reverts $107.00' }))
    expect(screen.getByText('proven')).toHaveAttribute('title', 'The tool recorded this commit when the session made it')
    expect(screen.getByText('proven').parentElement).toHaveTextContent(/^2 commits, proven · rev-1$/)
    expect(screen.getByText('matched')).toHaveAttribute('title', 'It edited at least half of the files this commit changed')

    fireEvent.click(screen.getByRole('tab', { name: 'Not shipped $65.40' }))
    expect(screen.getByText('inferred').parentElement).toHaveTextContent(/^Not merged yet · 1 commit, inferred · abn-2$/)

    fireEvent.click(screen.getByRole('tab', { name: 'Could not judge $12.00' }))
    expect(screen.getByText('Edited files in a repository, never committed · unt-1')).toBeInTheDocument()
    expect(screen.getByText('unt-2')).toBeInTheDocument()
    expect(screen.queryByText('codeburn')).not.toBeInTheDocument()
  })

  it('shows no evidence label and no could-not-judge tab for a CLI that sends neither', async () => {
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()
    fireEvent.click(await screen.findByRole('tab', { name: 'Reverts $107.00' }))
    expect(screen.getByText('2 commits · rev-1')).toBeInTheDocument()
    expect(screen.queryByText(/proven|matched|inferred/)).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /Could not judge/ })).not.toBeInTheDocument()
  })

  it('lists could-not-judge sessions without a reason when the CLI sends none', async () => {
    const report = makeYield()
    report.summary.untracked = { costUSD: 7, sessions: 1, costPercent: 1, sessionPercent: 4 }
    report.details.push({ sessionId: 'unt-1', project: 'notes', category: 'untracked', commitCount: 0, costUSD: 7 })
    getYield.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)
    await askYield()
    fireEvent.click(await screen.findByRole('tab', { name: 'Could not judge $7.00' }))
    expect(screen.getByText('unt-1')).toBeInTheDocument()
  })

  it('shows nothing for a reason, evidence or state value a newer CLI sends', async () => {
    const report = makeYield()
    report.summary.untracked = { costUSD: 7, sessions: 1, costPercent: 1, sessionPercent: 4 }
    report.details = [
      { sessionId: 'rev-1', project: 'codeburn', category: 'reverted', commitCount: 2, costUSD: 55, evidence: 'future-route' as never },
      { sessionId: 'abn-1', project: 'open-branch', category: 'abandoned', commitCount: 1, costUSD: 50, state: 'future-state' as never },
      { sessionId: 'unt-1', project: 'notes', category: 'untracked', commitCount: 0, costUSD: 7, reason: 'future-reason' as never },
    ]
    getYield.mockResolvedValue(report)
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()

    fireEvent.click(await screen.findByRole('tab', { name: 'Reverts $107.00' }))
    expect(screen.getByText('2 commits · rev-1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Not shipped $65.40' }))
    expect(screen.getByText('1 commit · abn-1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Could not judge $7.00' }))
    expect(screen.getByText('unt-1')).toBeInTheDocument()
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument()
  })

  it('leaves the could-not-judge tab for one that exists when an older CLI\'s data loads', async () => {
    const report = makeYield()
    report.summary.untracked = { costUSD: 7, sessions: 1, costPercent: 1, sessionPercent: 4 }
    report.details.push({ sessionId: 'unt-1', project: 'notes', category: 'untracked', commitCount: 0, costUSD: 7 })
    getYield.mockReset().mockResolvedValueOnce(report).mockResolvedValue(makeYield())
    const overview = { data: makePayload(), error: null, loading: false, switching: false, lastSuccessAt: Date.now(), refresh: vi.fn() }
    render(<OptimizeContent period="30days" overview={overview} refreshToken={0} />)
    await askYield()

    fireEvent.click(await screen.findByRole('tab', { name: 'Could not judge $7.00' }))
    expect(screen.getByText('unt-1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Work it out again' }))
    await waitFor(() => expect(screen.queryByRole('tab', { name: /Could not judge/ })).not.toBeInTheDocument())
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(/^Waste/)
    expect(await screen.findByText('Opus is doing your small talk')).toBeInTheDocument()
  })

  it('renders honest placeholders for unavailable yield totals and tab bodies', async () => {
    getYield.mockReset().mockRejectedValue(new Error('yield failed'))
    render(<Optimize period="30days" provider="all" />)

    expect(await screen.findByRole('tab', { name: 'Reverts —' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Not shipped —' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Reverts —' }))
    fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
    expect(await screen.findByText('Yield data is unavailable right now.')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Reverts —' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Work it out' })).toBeInTheDocument()
  })

  it('keeps the Fixes tab populated and preserves all four empty tab states', async () => {
    const { rerender } = render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    fireEvent.click(await screen.findByRole('tab', { name: 'Fixes 3' }))
    expect(screen.getByText('Opus is doing your small talk')).toBeInTheDocument()

    getOverview.mockResolvedValue(emptyPayload())
    getOptimizeSnapshot.mockResolvedValue(snapshot(emptyPayload().optimize))
    getOptimizeReport.mockResolvedValue(emptyOptimizeReport())
    getYield.mockResolvedValue(emptyYield())
    rerender(<Optimize period="week" provider="all" />)

    expect(await screen.findByText('No fixes in this range yet.')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Fixes 0' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Waste $0.00' }))
    expect(screen.getByText('No waste findings in this range yet.')).toBeInTheDocument()
    await askYield()
    fireEvent.click(screen.getByRole('tab', { name: 'Reverts $0.00' }))
    expect(screen.getByText('No reverted sessions in this range yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Not shipped $0.00' }))
    expect(screen.getByText('No unmerged or uncommitted sessions in this range yet.')).toBeInTheDocument()
  })

  it('labels the Fixes tab with the rendered list length, not the menubar-wide findingCount', async () => {
    // The scan counts 25 findings, but the Fixes tab only renders topFindings.
    getOptimizeSnapshot.mockResolvedValue(snapshot({
      findingCount: 25,
      savingsUSD: 94.4,
      topFindings: [
        { title: 'A', impact: 'high', savingsUSD: 1 },
        { title: 'B', impact: 'low', savingsUSD: 1 },
      ],
    }))

    render(<Optimize period="30days" provider="all" />)

    expect(await screen.findByRole('tab', { name: 'Fixes 2' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Fixes 25' })).not.toBeInTheDocument()
  })

  it('passes provider and custom range to the optimize report and yield bridges', async () => {
    render(<Optimize period="30days" provider="claude" range={{ from: '2026-07-01', to: '2026-07-11' }} />)
    await screen.findByText('Opus is doing your small talk')
    await askYield()
    expect(getOptimizeReport).toHaveBeenCalledWith('30days', 'claude', { from: '2026-07-01', to: '2026-07-11' })
    expect(getYield).toHaveBeenCalledWith('30days', 'claude', { from: '2026-07-01', to: '2026-07-11' })
  })

  it('keeps the held answer on a manual refresh and asks nothing', async () => {
    const overview = { data: makePayload(), error: null, loading: false, switching: false, lastSuccessAt: Date.now(), refresh: vi.fn() }
    const { rerender } = render(<OptimizeContent period="30days" overview={overview} refreshToken={0} />)
    await askYield()

    expect(screen.getByText('codeburn')).toBeInTheDocument()
    rerender(<OptimizeContent period="30days" overview={overview} refreshToken={1} />)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(getYield).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('tab', { name: 'Reverts $107.00' })).toBeInTheDocument()
    expect(screen.getByText('codeburn')).toBeInTheDocument()
  })

  it('asks for yield only when pressed, shows progress with Stop, and Stop ends it', async () => {
    let release: (value: YieldJsonReport) => void = () => {}
    getYield.mockImplementation(() => new Promise<YieldJsonReport>(resolve => { release = resolve }))
    render(<Optimize period="30days" provider="all" />)
    await screen.findByText('Opus is doing your small talk')
    expect(getYield).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: 'Reverts —' }))
    expect(screen.getByText(/can take a while on large repositories/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
    expect(getYield).toHaveBeenCalledTimes(1)
    expect(getYield).toHaveBeenCalledWith('30days', 'all')
    expect(screen.getByText('Checking your sessions against git…')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(stopYield).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Work it out' })).toBeInTheDocument()
    await act(async () => { release(makeYield()) })
    expect(screen.queryByText('codeburn')).not.toBeInTheDocument()
  })

  it('shows the button for a new period and the held answer on coming back, without asking again', async () => {
    const overview = { data: makePayload(), error: null, loading: false, switching: false, lastSuccessAt: Date.now(), refresh: vi.fn() }
    const { rerender } = render(<OptimizeContent period="30days" overview={overview} />)
    await askYield()
    expect(screen.getByText('codeburn')).toBeInTheDocument()

    rerender(<OptimizeContent period="week" overview={overview} />)
    expect(screen.getByRole('button', { name: 'Work it out' })).toBeInTheDocument()
    expect(screen.queryByText('codeburn')).not.toBeInTheDocument()

    rerender(<OptimizeContent period="30days" overview={overview} />)
    expect(screen.getByText('codeburn')).toBeInTheDocument()
    expect(getYield).toHaveBeenCalledTimes(1)
  })
})

describe('Optimize refresh tiers', () => {
  beforeEach(() => {
    getOverview.mockReset().mockResolvedValue(makePayload())
    getOptimizeSnapshot.mockReset().mockResolvedValue(snapshot(makePayload().optimize))
    getOptimizeReport.mockReset().mockResolvedValue(makeOptimizeReport())
    getYield.mockReset().mockResolvedValue(makeYield())
    telemetryTrack.mockReset().mockResolvedValue(true)
  })
  afterEach(() => { vi.useRealTimers() })

  it('never asks for yield on a timer, and dates a held answer on its own tabs', async () => {
    vi.useFakeTimers()
    try {
      render(<Optimize period="30days" provider="all" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
      expect(getYield).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('tab', { name: 'Reverts —' }))
      fireEvent.click(screen.getByRole('button', { name: 'Work it out' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(getYield).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
      expect(getYield).toHaveBeenCalledTimes(1)

      // A yield-backed tab carries yield's age, not the scan's.
      expect(screen.getByText(/^Reverts · as of /)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a failed scan instead of scanning forever', async () => {
    getOptimizeSnapshot.mockRejectedValue({ kind: 'nonzero', message: 'codeburn exited 1' })

    render(<Optimize period="30days" provider="all" />)

    // The dash on the tab label now has a reason on screen.
    expect(await screen.findByRole('tab', { name: 'Waste —' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Fixes 0' }))
    expect(await screen.findByText(/codeburn exited 1/)).toBeInTheDocument()
    expect(screen.queryByText('Scanning for waste…')).not.toBeInTheDocument()
  })

  it('re-runs a failed scan on a manual refresh', async () => {
    getOptimizeSnapshot.mockRejectedValueOnce({ kind: 'nonzero', message: 'codeburn exited 1' })
    const overview = { data: makePayload(), error: null, loading: false, switching: false, lastSuccessAt: Date.now(), refresh: vi.fn() }
    const { rerender } = render(<OptimizeContent period="30days" overview={overview} refreshToken={0} />)
    await screen.findByRole('tab', { name: 'Waste —' })

    getOptimizeSnapshot.mockResolvedValue(snapshot(makePayload().optimize))
    rerender(<OptimizeContent period="30days" overview={overview} refreshToken={1} />)

    expect(await screen.findByRole('tab', { name: 'Waste $94.40' })).toBeInTheDocument()
    expect(getOptimizeSnapshot.mock.calls.at(-1)![5]).toBe(0) // forced rescan
  })
})
