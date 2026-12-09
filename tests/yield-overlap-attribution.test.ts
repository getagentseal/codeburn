import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

const { parseAllSessionsMock } = vi.hoisted(() => ({
  parseAllSessionsMock: vi.fn(),
}))

vi.mock('../src/parser.js', () => ({
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
}))

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  }).trim()
}

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: 'session',
    project: 'app',
    firstTimestamp: '2026-01-01T10:00:00.000Z',
    lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1,
    totalSavingsUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 1,
    turns: [],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {},
    subagentBreakdown: {},
    ...overrides,
  }
}

describe('yield attribution for overlapping sessions (issue #641)', () => {
  let repoDir: string

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-overlap-'))
    git(repoDir, ['init', '-b', 'main'])
    git(repoDir, ['config', 'user.email', 'test@example.com'])
    git(repoDir, ['config', 'user.name', 'Test'])
    await writeFile(join(repoDir, 'file.txt'), 'hello\n')
    git(repoDir, ['add', '.'])
    // One commit on main at 10:30, inside both sessions' time windows.
    git(repoDir, ['commit', '-m', 'feat: shipped by session A'], {
      GIT_AUTHOR_DATE: '2026-01-01T10:30:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T10:30:00Z',
    })
  })

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true })
  })

  it('does not credit a session that made no commits with an overlapping session\'s commit', async () => {
    // Session A ran 10:15-10:45 and made the 10:30 commit.
    // Session B ran 10:00-11:00 in the same repo and shipped nothing.
    const sessionA = makeSession({
      sessionId: 'session-a',
      firstTimestamp: '2026-01-01T10:15:00.000Z',
      lastTimestamp: '2026-01-01T10:45:00.000Z',
      totalCostUSD: 5,
    })
    const sessionB = makeSession({
      sessionId: 'session-b',
      firstTimestamp: '2026-01-01T10:00:00.000Z',
      lastTimestamp: '2026-01-01T11:00:00.000Z',
      totalCostUSD: 3,
    })

    const project: Partial<ProjectSummary> = {
      project: 'app',
      projectPath: repoDir,
      // Keep the broader session first so attribution must use window span,
      // not project/session order.
      sessions: [sessionB, sessionA],
    }
    parseAllSessionsMock.mockResolvedValue([project as ProjectSummary])

    const summary = await computeYield(
      {
        start: new Date('2026-01-01T00:00:00.000Z'),
        end: new Date('2026-01-02T00:00:00.000Z'),
      },
    )

    const detailB = summary.details.find(d => d.sessionId === 'session-b')
    expect(detailB).toBeDefined()

    // Session B shipped nothing: it must not land in the "productive" bucket
    // on the strength of session A's commit.
    expect(detailB!.category).toBe('ambiguous')
    expect(detailB!.category).not.toBe('productive')
    expect(detailB!.commitCount).toBe(0)

    // The single commit should be credited to exactly one session.
    const productiveSessions = summary.details.filter(d => d.category === 'productive')
    expect(productiveSessions.map(d => d.sessionId)).toEqual(['session-a'])
    expect(summary.ambiguous).toEqual({ cost: 3, sessions: 1 })
  })

  it('classifies a lone session with its commit as productive (single-session pin)', async () => {
    const session = makeSession({
      sessionId: 'solo',
      firstTimestamp: '2026-01-01T10:15:00.000Z',
      lastTimestamp: '2026-01-01T10:45:00.000Z',
      totalCostUSD: 2,
    })
    parseAllSessionsMock.mockResolvedValue([
      { project: 'app', projectPath: repoDir, sessions: [session] } as ProjectSummary,
    ])

    const summary = await computeYield(
      { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') },
    )

    expect(summary.details).toHaveLength(1)
    expect(summary.details[0]).toMatchObject({ sessionId: 'solo', category: 'productive', commitCount: 1 })
    expect(summary.productive).toEqual({ cost: 2, sessions: 1 })
    expect(summary.ambiguous).toEqual({ cost: 0, sessions: 0 })
  })

  it('breaks equal-window ties deterministically by sessionId, not array order', async () => {
    const windowFields = {
      firstTimestamp: '2026-01-01T10:15:00.000Z',
      lastTimestamp: '2026-01-01T10:45:00.000Z',
    }
    const first = makeSession({ sessionId: 'aaa-session', ...windowFields, totalCostUSD: 1 })
    const second = makeSession({ sessionId: 'zzz-session', ...windowFields, totalCostUSD: 1 })

    for (const order of [[first, second], [second, first]]) {
      parseAllSessionsMock.mockResolvedValue([
        { project: 'app', projectPath: repoDir, sessions: order } as ProjectSummary,
      ])
      const summary = await computeYield(
        { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') },
      )
      const productive = summary.details.filter(d => d.category === 'productive')
      expect(productive.map(d => d.sessionId)).toEqual(['aaa-session'])
      expect(summary.details.find(d => d.sessionId === 'zzz-session')!.category).toBe('ambiguous')
    }
  })

  it('holds the single-owner invariant across project entries sharing one repository path', async () => {
    // Two project entries whose own path is the same repository share one
    // commit list; the commit must still be credited once.
    const sessionX = makeSession({
      sessionId: 'proj1-session',
      project: 'proj1',
      firstTimestamp: '2026-01-01T10:15:00.000Z',
      lastTimestamp: '2026-01-01T10:45:00.000Z',
      totalCostUSD: 1,
    })
    const sessionY = makeSession({
      sessionId: 'proj2-session',
      project: 'proj2',
      firstTimestamp: '2026-01-01T10:00:00.000Z',
      lastTimestamp: '2026-01-01T11:00:00.000Z',
      totalCostUSD: 1,
    })
    parseAllSessionsMock.mockResolvedValue([
      { project: 'proj1', projectPath: repoDir, sessions: [sessionX] } as unknown as ProjectSummary,
      { project: 'proj2', projectPath: repoDir, sessions: [sessionY] } as unknown as ProjectSummary,
    ])

    const summary = await computeYield(
      { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') },
    )

    const productive = summary.details.filter(d => d.category === 'productive')
    expect(productive.map(d => d.sessionId)).toEqual(['proj1-session'])
    expect(productive[0]!.commitCount).toBe(1)
    expect(summary.details.find(d => d.sessionId === 'proj2-session')!.category).toBe('ambiguous')
  })

  it('never judges a session with no repository of its own against the folder yield runs from', async () => {
    // The process runs inside a git checkout; sessions with no recorded path,
    // or a path that is not a repository, must not borrow it.
    const outside = await mkdtemp(join(tmpdir(), 'codeburn-yield-norepo-'))
    try {
      const noPath = makeSession({ sessionId: 'no-path', firstTimestamp: '2026-01-01T10:15:00.000Z', lastTimestamp: '2026-01-01T10:45:00.000Z' })
      const emptyPath = makeSession({ sessionId: 'empty-path', firstTimestamp: '2026-01-01T10:15:00.000Z', lastTimestamp: '2026-01-01T10:45:00.000Z' })
      const plain = makeSession({ sessionId: 'plain-dir', firstTimestamp: '2026-01-01T10:15:00.000Z', lastTimestamp: '2026-01-01T10:45:00.000Z' })
      parseAllSessionsMock.mockResolvedValue([
        { project: 'a', projectPath: undefined, sessions: [noPath] } as unknown as ProjectSummary,
        { project: 'b', projectPath: '', sessions: [emptyPath] } as unknown as ProjectSummary,
        { project: 'c', projectPath: outside, sessions: [plain] } as unknown as ProjectSummary,
      ])

      const summary = await computeYield(
        { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') },
      )

      expect(summary.details.map(d => [d.sessionId, d.category, d.commitCount])).toEqual([
        ['no-path', 'untracked', 0],
        ['empty-path', 'untracked', 0],
        ['plain-dir', 'untracked', 0],
      ])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('yield: a subagent takes the verdict of its family', () => {
  const range = { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') }
  const dirs: string[] = []
  const child = (sessionId: string, parent: string, overrides: Partial<SessionSummary> = {}) => makeSession({
    sessionId,
    isSidechain: true,
    parentSessionId: parent,
    lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' },
    ...overrides,
  })

  async function repoWithCommitAt(iso: string): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-family-'))
    dirs.push(repo)
    git(repo, ['init', '-b', 'main'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'Test'])
    await writeFile(join(repo, 'file.txt'), 'work\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'feat: family work'], { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })
    return repo
  }

  async function run(projects: Array<{ projectPath: string | undefined; sessions: SessionSummary[] }>) {
    parseAllSessionsMock.mockResolvedValue(projects.map(p => ({ project: 'app', ...p }) as unknown as ProjectSummary))
    const summary = await computeYield(range)
    return { summary, category: (id: string) => summary.details.find(d => d.sessionId === id)!.category }
  }

  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  it('gives every member the productive verdict when one member committed, costs stay per session', async () => {
    const repo = await repoWithCommitAt('2026-01-01T10:30:00Z')
    const parent = makeSession({ sessionId: 'parent', totalCostUSD: 5, lineage: { role: 'root', evidence: 'provider-recorded' } })
    // Tighter window than the parent: wins the commit; its sibling loses it.
    const winner = child('agent-a', 'parent', { firstTimestamp: '2026-01-01T10:20:00.000Z', lastTimestamp: '2026-01-01T10:40:00.000Z', totalCostUSD: 2 })
    const sibling = child('agent-b', 'parent', { firstTimestamp: '2026-01-01T10:25:00.000Z', lastTimestamp: '2026-01-01T10:50:00.000Z', totalCostUSD: 1 })
    // Outside any commit's window: alone it would be abandoned.
    const late = child('agent-c', 'parent', { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:30:00.000Z', totalCostUSD: 3 })
    const { summary, category } = await run([{ projectPath: repo, sessions: [parent, winner, sibling, late] }])

    for (const id of ['parent', 'agent-a', 'agent-b', 'agent-c']) expect(category(id)).toBe('productive')
    expect(summary.productive).toEqual({ cost: 11, sessions: 4 })
    expect(summary.total).toEqual({ cost: 11, sessions: 4 })
    expect(summary.details.find(d => d.sessionId === 'agent-a')!.commitCount).toBe(1)
    expect(summary.details.find(d => d.sessionId === 'agent-c')!.commitCount).toBe(0)
  })

  it('joins siblings into one family when their parent has no row in the period', async () => {
    const repo = await repoWithCommitAt('2026-01-01T10:30:00Z')
    const worker = child('agent-w', 'absent-parent', { firstTimestamp: '2026-01-01T10:20:00.000Z', lastTimestamp: '2026-01-01T10:40:00.000Z' })
    const idle = child('agent-i', 'absent-parent', { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:30:00.000Z' })
    const orphan = child('agent-o', 'other-absent-parent', { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:30:00.000Z' })
    const { category } = await run([{ projectPath: repo, sessions: [worker, idle, orphan] }])

    expect(category('agent-w')).toBe('productive')
    expect(category('agent-i')).toBe('productive')
    // No parent and no sibling anywhere in the data: judged alone.
    expect(category('agent-o')).toBe('abandoned')
  })

  it('is untracked only when no member has a repository with history', async () => {
    const repo = await repoWithCommitAt('2025-06-01T10:30:00Z')
    const parentInRepo = makeSession({ sessionId: 'p1' })
    const childNoRepo = child('agent-x', 'p1')
    const parentNoRepo = makeSession({ sessionId: 'p2' })
    const childNoRepoToo = child('agent-y', 'p2')
    const { category } = await run([
      { projectPath: repo, sessions: [parentInRepo] },
      { projectPath: undefined, sessions: [childNoRepo, parentNoRepo, childNoRepoToo] },
    ])

    expect(category('p1')).toBe('abandoned')
    expect(category('agent-x')).toBe('abandoned')
    expect(category('p2')).toBe('untracked')
    expect(category('agent-y')).toBe('untracked')
  })
})
