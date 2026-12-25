import { describe, expect, it } from 'vitest'

import { aggregateByBranch, aggregateSessions, attributeSessionPrSpend, foldSubagentRows, helperSessions, renderJson, renderTable, sessionCacheHitPercent, underStarter } from '../src/sessions-report.js'
import { textWidth } from '../src/terminal/draw/text.js'
import { workUnitSessionKey } from '../src/work-units.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

function makeProject(): ProjectSummary {
  const turn: ClassifiedTurn = {
    userMessage: 'build it',
    timestamp: '2026-07-10T10:00:00.000Z',
    sessionId: 'session-1',
    category: 'feature',
    retries: 0,
    hasEdits: true,
    assistantCalls: [{
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheCreationInputTokens: 30,
        cacheReadInputTokens: 400,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        webSearchRequests: 0,
      },
      costUSD: 0.12,
      costBasis: 'calculated',
      tools: [],
      mcpTools: [],
      skills: [],
      subagentTypes: [],
      hasAgentSpawn: false,
      hasPlanMode: false,
      speed: 'standard',
      timestamp: '2026-07-10T10:01:00.000Z',
      bashCommands: [],
      deduplicationKey: 'call-1',
    }],
  }
  const session: SessionSummary = {
    sessionId: 'session-1',
    project: 'codeburn',
    firstTimestamp: '2026-07-10T10:00:00.000Z',
    lastTimestamp: '2026-07-10T10:05:00.000Z',
    totalCostUSD: 0.12,
    totalSavingsUSD: 0.03,
    totalInputTokens: 100,
    totalOutputTokens: 20,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 400,
    totalCacheWriteTokens: 30,
    apiCalls: 1,
    turns: [turn],
    modelBreakdown: {
      'claude-sonnet-4-5': { calls: 1, costUSD: 0.12, tokens: turn.assistantCalls[0]!.usage, savingsUSD: 0.03 },
    },
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {},
    subagentBreakdown: {},
  }
  return {
    project: 'codeburn',
    projectPath: '/tmp/codeburn',
    sessions: [session],
    totalCostUSD: 0.12,
    totalSavingsUSD: 0.03,
    totalApiCalls: 1,
    totalProxiedCostUSD: 0,
  }
}

describe('sessions JSON emitter', () => {
  it('flattens SessionSummary fields into the exact JSON row shape', () => {
    const rows = aggregateSessions([makeProject()])
    const parsed = JSON.parse(renderJson(rows))

    expect(parsed).toEqual([{
      sessionId: 'session-1',
      title: '',
      project: 'codeburn',
      provider: 'claude',
      models: ['claude-sonnet-4-5'],
      cost: 0.12,
      savingsUSD: 0.03,
      calls: 1,
      turns: 1,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 400,
      cacheWriteTokens: 30,
      cacheHitPercent: 400 / 530 * 100,
      startedAt: '2026-07-10T10:00:00.000Z',
      endedAt: '2026-07-10T10:05:00.000Z',
      durationMs: 300_000,
      estimatedCost: 0,
      isEstimated: false,
      costBasis: { calculated: 1 },
    }])
  })

  it('weights a folded parent costBasis by each member cost', () => {
    const [parent] = aggregateSessions([makeProject()])
    const child = { ...parent!, sessionId: 'child-1', cost: 0.36, costBasis: { recorded: 0.5, estimated: 0.5 } }
    const [folded] = foldSubagentRows([parent!, child], {
      units: [{ workUnitId: 'u', rootSessionId: 'session-1', childSessionIds: ['child-1'], roles: { 'session-1': 'root', 'child-1': 'child' } }],
      bySession: new Map([[workUnitSessionKey('claude', 'session-1'), 'u'], [workUnitSessionKey('claude', 'child-1'), 'u']]),
    })

    expect(folded!.costBasis!.calculated).toBeCloseTo(0.25)
    expect(folded!.costBasis!.recorded).toBeCloseTo(0.375)
    expect(folded!.costBasis!.estimated).toBeCloseTo(0.375)
    expect(folded!.subagents![0]!.costBasis).toEqual({ recorded: 0.5, estimated: 0.5 })
  })

  it('counts only the estimated part of a partly estimated call in the costBasis', () => {
    const project = makeProject()
    Object.assign(project.sessions[0]!.turns[0]!.assistantCalls[0]!, { costBasis: 'estimated', isEstimated: true, estimatedCostUSD: 0.03 })
    const [row] = aggregateSessions([project])
    expect(row!.costBasis!.estimated).toBeCloseTo(0.25)
    expect(row!.costBasis!.calculated).toBeCloseTo(0.75)
  })

  it('marks an estimated session row and explains the marker under the table', () => {
    const project = makeProject()
    project.sessions[0]!.totalEstimatedCostUSD = 0.12
    const rows = aggregateSessions([project])
    expect(rows[0]).toMatchObject({ cost: 0.12, estimatedCost: 0.12, isEstimated: true })
    const output = renderTable(rows, { terminalWidth: 120 })
    expect(output).toContain('~$0.12')
    expect(output.split('\n').at(-1)).toBe('~ estimated cost (priced from estimated tokens)')
    expect(renderTable(aggregateSessions([makeProject()]), { terminalWidth: 120 })).not.toContain('estimated')
  })

  it('carries the retained marker into JSON rows and the table', () => {
    const project = makeProject()
    project.sessions[0]!.retained = { since: '2026-09-25' }
    const rows = aggregateSessions([project])
    expect(JSON.parse(renderJson(rows))[0].retained).toEqual({ since: '2026-09-25' })
    const output = renderTable(rows, { terminalWidth: 120 })
    expect(output).toContain('2026-07-10 10:00*')
    expect(output.split('\n').at(-1)).toBe('* kept from the cache after the tool removed its transcript')
    expect(renderTable(aggregateSessions([makeProject()]), { terminalWidth: 120 })).not.toContain('*')
  })

  it('does not mark a fully estimated session whose cost prints as $0.00', () => {
    const project = makeProject()
    project.sessions[0]!.totalCostUSD = 0.0003
    project.sessions[0]!.totalEstimatedCostUSD = 0.0003
    const rows = aggregateSessions([project])
    expect(rows[0]).toMatchObject({ estimatedCost: 0.0003, isEstimated: false })
    const output = renderTable(rows, { terminalWidth: 120 })
    expect(output).toContain('$0.00')
    expect(output).not.toContain('~')
  })

  it('renders a simple table', () => {
    const output = renderTable(aggregateSessions([makeProject()]), { terminalWidth: 120 })
    expect(output).toContain('Session')
    expect(output).toContain('session-1')
    expect(output).toContain('Sonnet 4.5')
    expect(output).toContain('1 sessions')
  })

  it('shows each session cache hit rate, and a dash when cache use is unmeasured', () => {
    const rows = aggregateSessions([makeProject()])
    const unmeasured = { ...rows[0]!, sessionId: 'no-cache', cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitPercent: null }
    const lines = renderTable([rows[0]!, unmeasured], { terminalWidth: 140 }).split('\n')

    expect(lines[1]).toMatch(/│ +Cache │/)
    expect(lines.find(line => line.includes('session-1'))).toMatch(/│ +75% │/)
    expect(lines.find(line => line.includes('no-cache'))).toMatch(/│ +— │/)
  })

  it('computes the cache hit rate as reads over the whole prompt', () => {
    expect(sessionCacheHitPercent(100, 400, 30)).toBeCloseTo(75.47, 2)
    expect(sessionCacheHitPercent(100, 300, 0)).toBe(75)
    expect(sessionCacheHitPercent(500, 0, 0)).toBeNull()
  })

  it('hides home-directory slugs and renders compact agent/worktree names', () => {
    const rows = aggregateSessions([makeProject()])
    rows[0]!.sessionId = 'agent-a72cc958e305e4957'
    rows[0]!.project = '-Users-devuser-Projects-eywa-eywa--claude-worktrees-issue-131'
    const output = renderTable(rows, { terminalWidth: 160 })

    expect(output).toContain('Agent a72cc958')
    expect(output).toContain('eywa · issue-131')
    expect(output).not.toContain('Users-devuser')
  })

  it('normalizes Claude dot-worktree slugs without exposing the home directory', () => {
    const rows = aggregateSessions([makeProject()])
    rows[0]!.project = 'Users-devuser-codeburn-.claude-worktrees-agent-a213f7c77871f483f'
    const output = renderTable(rows, { terminalWidth: 120 })

    expect(output).toContain('codeburn · agent a213f7c7')
    expect(output).not.toContain('Users-devuser')
    expect(output).not.toContain('.claude-worktrees')
  })

  it('uses captured titles, sorts newest first, and fits the requested width', () => {
    const rows = aggregateSessions([makeProject()])
    const older = { ...rows[0]!, sessionId: 'old', title: 'Older task', startedAt: '2026-07-01T10:00:00.000Z' }
    const newer = {
      ...rows[0]!,
      sessionId: 'new',
      title: 'Review the authentication migration without exposing filesystem details',
      project: '-Users-private-Projects-codeburn',
      startedAt: '2026-07-20T10:00:00.000Z',
    }
    const output = renderTable([older, newer], { terminalWidth: 80 })
    const lines = output.split('\n')

    expect(output.indexOf('Review the')).toBeLessThan(output.indexOf('Older task'))
    expect(output).not.toContain('Users-private')
    expect(Math.max(...lines.slice(0, -1).map(line => line.length))).toBeLessThanOrEqual(80)
  })

  it('calls a session without a title by its first prompt, and its project as the Overview does', () => {
    const [row] = aggregateSessions([makeProject()])
    const output = renderTable([{ ...row!, title: '', opening: 'fix the login', project: '-home-sam-tide-api', place: { key: '/home/sam/tide-api', name: 'tide-api' } }], { terminalWidth: 140 })
    expect(output).toContain('│ fix the login ')
    expect(output).toContain('│ tide-api ')
    expect(output).not.toContain('home-sam')
  })

  it('shows when a session started in the time of the reader', () => {
    const [row] = aggregateSessions([makeProject()])
    const at = new Date(2026, 6, 10, 0, 5)
    expect(renderTable([{ ...row!, startedAt: at.toISOString() }], { terminalWidth: 140 })).toContain('│ 2026-07-10 00:05 │')
  })

  it('puts a session another one started right under that one, each with its own cost', () => {
    const [row] = aggregateSessions([makeProject()])
    const one = (sessionId: string, day: string, more: object = {}) => ({ ...row!, sessionId, title: sessionId, startedAt: `2026-07-${day}T10:00:00.000Z`, ...more })
    const rows = [one('first', '01'), one('newest', '20'), one('run a', '02', { startedBy: 'first' }), one('run b', '03', { startedBy: 'first' }), one('alone', '10', { startedBy: 'not here' })]
    expect(underStarter(rows).map(({ row: { title }, started }) => [title, started])).toEqual([['newest', false], ['alone', false], ['first', false], ['run b', true], ['run a', true]])
    const output = renderTable(rows, { terminalWidth: 140 })
    expect(output).toContain('│   ↳ run b ')
    expect(output).toContain('5 sessions  •  $0.60 total')
    expect(output).toContain('↳ started by the session above it')
    expect(renderTable([rows[0]!], { terminalWidth: 140 })).not.toContain('↳')
  })

  it('keeps the frame straight around names in wide letters', () => {
    const [row] = aggregateSessions([makeProject()])
    const lines = renderTable([{ ...row!, title: '修复登录流程并添加测试以便所有人都能再次登录系统' }, { ...row!, title: 'plain' }], { terminalWidth: 100 }).split('\n').slice(0, -1)
    expect(new Set(lines.map(line => textWidth(line))).size).toBe(1)
  })

  it('knows which sessions are helpers of another one that is there', () => {
    const [{ sessions: [session] }] = [makeProject()], project = makeProject()
    const helper = (sessionId: string, parentSessionId: string) => ({ ...session!, sessionId, lineage: { role: 'child' as const, parentSessionId, evidence: 'provider-recorded' as const } })
    project.sessions = [session!, helper('mine', 'session-1'), helper('lost', 'gone')]
    expect([...helperSessions([project])].map(one => one.sessionId)).toEqual(['mine'])
  })
})

// A copilot serve set pairs some calls with an already-counted per-turn call
// (shutdown rollups, residuals, store rows). Their tokens and cost are real and
// must survive into every spend surface, but they carry no behavioral weight, so
// no user-visible calls/turns counter may count them.
function copilotCall(overrides: Partial<ParsedApiCall> & { deduplicationKey: string }): ParsedApiCall {
  return { ...makeProject().sessions[0]!.turns[0]!.assistantCalls[0]!, provider: 'copilot', ...overrides }
}

function makeSupplementaryProject(): ProjectSummary {
  const project = makeProject()
  const session = project.sessions[0]!
  const mixed = session.turns[0]!
  mixed.gitBranch = 'feat/copilot'
  mixed.assistantCalls = [
    copilotCall({ deduplicationKey: 'behavioral-1', costUSD: 0.10 }),
    copilotCall({ deduplicationKey: 'supp-1', costUSD: 0.02, supplementaryAccounting: true }),
  ]
  session.turns.push({
    ...mixed,
    gitBranch: undefined,
    timestamp: '2026-07-10T10:02:00.000Z',
    assistantCalls: [copilotCall({ deduplicationKey: 'supp-2', costUSD: 0.05, supplementaryAccounting: true })],
  })
  session.apiCalls = 1
  session.totalCostUSD = 0.17
  return project
}

describe('supplementary accounting weight', () => {
  it('counts only turns with a behavioral call in the session rows', () => {
    const rows = aggregateSessions([makeSupplementaryProject()])
    expect(rows[0]!.turns).toBe(1)
    expect(rows[0]!.calls).toBe(1)
    expect(rows[0]!.cost).toBeCloseTo(0.17)
  })

  it('attributes supplementary spend to a PR while counting only behavioral calls', () => {
    const url = 'https://github.com/acme/app/pull/7'
    const { perUrl } = attributeSessionPrSpend({
      turns: [
        { prRefs: [url], assistantCalls: [{ costUSD: 0.10 }, { costUSD: 0.02, supplementaryAccounting: true }] },
        // Supplementary-only turn: no calls, but its cost still belongs to the PR.
        { assistantCalls: [{ costUSD: 0.05, supplementaryAccounting: true }] },
      ],
      totalCostUSD: 0.17,
      apiCalls: 1,
      totalSavingsUSD: 0,
    })

    const pr = perUrl.get(url)!
    expect(pr.calls).toBe(1)
    expect(pr.cost).toBeCloseTo(0.17)
  })

  it('attributes supplementary spend to a branch while counting only behavioral calls', () => {
    const rows = aggregateByBranch([makeSupplementaryProject()])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.branch).toBe('feat/copilot')
    expect(rows[0]!.calls).toBe(1)
    expect(rows[0]!.cost).toBeCloseTo(0.17)
  })
})
