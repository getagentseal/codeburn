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
  beatProgressIfDue: () => {},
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
    expect(summary.productive).toMatchObject({ cost: 2, sessions: 1 })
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

describe('yield: subagent families', () => {
  const range = { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') }
  const dirs: string[] = []
  const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })
  const child = (sessionId: string, parent: string, overrides: Partial<SessionSummary> = {}) => makeSession({
    sessionId,
    isSidechain: true,
    parentSessionId: parent,
    lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' },
    ...overrides,
  })
  const win = (from: string, to: string) => ({ firstTimestamp: `2026-01-01T${from}:00.000Z`, lastTimestamp: `2026-01-01T${to}:00.000Z` })

  /** main gets a shipped commit at 10:30; `dead` holds a never-merged commit at 14:30. */
  async function repo(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-yield-family-'))
    dirs.push(dir)
    git(dir, ['init', '-b', 'main'])
    git(dir, ['config', 'user.email', 'test@example.com'])
    git(dir, ['config', 'user.name', 'Test'])
    await writeFile(join(dir, 'base.txt'), 'base\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'chore: base'], at('2025-06-01T09:00:00Z'))
    await writeFile(join(dir, 'shipped.txt'), 'shipped\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'feat: shipped'], at('2026-01-01T10:30:00Z'))
    git(dir, ['switch', '-q', '-c', 'dead'])
    await writeFile(join(dir, 'dead.txt'), 'dead\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'feat: never merged'], at('2026-01-01T14:30:00Z'))
    git(dir, ['switch', '-q', 'main'])
    return dir
  }

  async function oldRepo(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-yield-family-old-'))
    dirs.push(dir)
    git(dir, ['init', '-b', 'main'])
    git(dir, ['config', 'user.email', 'test@example.com'])
    git(dir, ['config', 'user.name', 'Test'])
    await writeFile(join(dir, 'f.txt'), 'f\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'chore: long ago'], at('2025-06-01T09:00:00Z'))
    return dir
  }

  async function run(projects: Array<{ projectPath: string | undefined; sessions: SessionSummary[] }>) {
    parseAllSessionsMock.mockResolvedValue(projects.map(p => ({ project: 'app', ...p }) as unknown as ProjectSummary))
    const summary = await computeYield(range)
    return { summary, category: (id: string) => summary.details.find(d => d.sessionId === id)!.category }
  }

  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  it('judges a member with commits on its own: a never-merged commit stays abandoned in a family that shipped', async () => {
    const dir = await repo()
    const parent = makeSession({ sessionId: 'parent', ...win('08:00', '20:00'), totalCostUSD: 5 })
    const shipper = child('agent-ship', 'parent', { ...win('10:20', '10:40'), totalCostUSD: 2 })
    const deadWorker = child('agent-dead', 'parent', { ...win('14:20', '14:40'), totalCostUSD: 3 })
    const { summary, category } = await run([{ projectPath: dir, sessions: [parent, shipper, deadWorker] }])

    expect(category('agent-ship')).toBe('productive')
    expect(category('agent-dead')).toBe('abandoned')
    // Lost both commits to members: not ambiguous, takes the same-repo family verdict.
    expect(category('parent')).toBe('productive')
    expect(summary.total).toEqual({ cost: 10, sessions: 3, helpers: 2 })
    expect(summary.abandoned).toMatchObject({ cost: 3, sessions: 1 })
    expect(summary.productive).toMatchObject({ cost: 7, sessions: 2 })
  })

  it('gives a member with no commits the verdict of family commits in its own repository', async () => {
    const dir = await repo()
    const parent = makeSession({ sessionId: 'p', ...win('10:00', '11:00') })
    const shipper = child('agent-a', 'p', win('10:20', '10:40'))
    const lateIdle = child('agent-late', 'p', win('20:00', '20:30'))
    const { category } = await run([{ projectPath: dir, sessions: [parent, shipper, lateIdle] }])

    expect(category('agent-a')).toBe('productive')
    expect(category('p')).toBe('productive')
    expect(category('agent-late')).toBe('productive')
  })

  it('uses only same-repository commits for a member with a repository; a subagent with none stays untracked', async () => {
    const shippedRepo = await repo()
    const otherRepo = await oldRepo()
    const parent = makeSession({ sessionId: 'p2', ...win('10:00', '11:00') })
    const shipper = child('agent-s', 'p2', win('10:20', '10:40'))
    const elsewhere = child('agent-other', 'p2', win('10:20', '10:40'))
    const noRepo = child('agent-norepo', 'p2', win('20:00', '20:30'))
    const { category } = await run([
      { projectPath: shippedRepo, sessions: [parent, shipper] },
      { projectPath: otherRepo, sessions: [elsewhere] },
      { projectPath: undefined, sessions: [noRepo] },
    ])

    expect(category('agent-s')).toBe('productive')
    expect(category('agent-other')).toBe('abandoned')
    expect(category('agent-norepo')).toBe('untracked')
  })

  it('gives a root session with no repository the verdict of all commits of its family', async () => {
    const shippedRepo = await repo()
    const root = makeSession({ sessionId: 'p6', ...win('10:00', '11:00') })
    const shipper = child('agent-r', 'p6', win('10:20', '10:40'))
    const { category } = await run([
      { projectPath: undefined, sessions: [root] },
      { projectPath: shippedRepo, sessions: [shipper] },
    ])

    expect(category('agent-r')).toBe('productive')
    expect(category('p6')).toBe('productive')
  })

  it('joins siblings into one family when their parent has no row in the period', async () => {
    const dir = await repo()
    const worker = child('agent-w', 'absent-parent', win('10:20', '10:40'))
    const idle = child('agent-i', 'absent-parent', win('20:00', '20:30'))
    const orphan = child('agent-o', 'other-absent-parent', win('20:00', '20:30'))
    const { category } = await run([{ projectPath: dir, sessions: [worker, idle, orphan] }])

    expect(category('agent-w')).toBe('productive')
    expect(category('agent-i')).toBe('productive')
    expect(category('agent-o')).toBe('abandoned')
  })

  it('(R7) records whether a verdict came from the session\'s own commits or its family\'s, and splits the buckets by it', async () => {
    const dir = await repo()
    const parent = makeSession({ sessionId: 'p7', ...win('08:00', '20:00'), totalCostUSD: 5 })
    const shipper = child('agent-ship7', 'p7', { ...win('10:20', '10:40'), totalCostUSD: 2 })
    const idle = child('agent-idle7', 'p7', { ...win('20:30', '20:40'), totalCostUSD: 1 })
    const loner = makeSession({ sessionId: 'loner', ...win('21:00', '21:10'), totalCostUSD: 4 })
    const outsider = makeSession({ sessionId: 'outsider7', ...win('14:20', '14:40') })
    const loser = child('agent-loser7', 'other-parent', win('14:00', '15:00'))
    const { summary } = await run([{ projectPath: dir, sessions: [parent, shipper, idle, loner, outsider, loser] }])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('agent-ship7')).toMatchObject({ category: 'productive', basis: 'own' })
    expect(row('p7')).toMatchObject({ category: 'productive', basis: 'family' })
    expect(row('agent-idle7')).toMatchObject({ category: 'productive', basis: 'family' })
    expect(row('loner')).toMatchObject({ category: 'abandoned', basis: 'own' })
    expect(row('agent-loser7')).toMatchObject({ category: 'ambiguous', basis: 'own' })
    expect(summary.details.every(d => !('reason' in d))).toBe(true)
    expect(summary.productive.byFamily).toEqual({ cost: 6, sessions: 2, helpers: 1 })
    expect(summary.abandoned.byFamily).toEqual({ cost: 0, sessions: 0 })
  })

  it('says whether unshipped work rests on a commit not on main or on no commit, and the split sums to the bucket', async () => {
    const dir = await repo()
    const quiet = await oldRepo()
    const { summary } = await run([
      { projectPath: dir, sessions: [
        makeSession({ sessionId: 'dead-owner', ...win('14:20', '14:40'), totalCostUSD: 3 }),
        child('agent-dead-late', 'dead-owner', { ...win('20:00', '20:30'), totalCostUSD: 2 }),
      ] },
      { projectPath: quiet, sessions: [makeSession({ sessionId: 'idle', ...win('10:00', '11:00'), totalCostUSD: 4 })] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('dead-owner')).toMatchObject({ category: 'abandoned', basis: 'own', state: 'unmerged' })
    expect(row('agent-dead-late')).toMatchObject({ category: 'abandoned', basis: 'family', state: 'unmerged' })
    expect(row('idle')).toMatchObject({ category: 'abandoned', basis: 'own', state: 'no-commit' })
    expect(summary.abandoned).toMatchObject({ cost: 9, sessions: 3, unmerged: { cost: 5, sessions: 2 }, noCommit: { cost: 4, sessions: 1 } })
    expect(summary.details.filter(d => d.category !== 'abandoned').every(d => !('state' in d))).toBe(true)
  })

  it('(R5a) places a subagent with nowhere to be judged in the one repository of its family', async () => {
    const shippedRepo = await repo()
    const otherRepo = await oldRepo()
    const { category } = await run([
      { projectPath: shippedRepo, sessions: [makeSession({ sessionId: 'one-repo', ...win('10:00', '11:00') }), makeSession({ sessionId: 'two-repos', ...win('10:00', '11:00') })] },
      { projectPath: otherRepo, sessions: [child('agent-elsewhere', 'two-repos', win('10:20', '10:40'))] },
      { projectPath: undefined, sessions: [
        child('agent-placed', 'one-repo', win('20:00', '20:30')),
        child('agent-split', 'two-repos', win('20:00', '20:30')),
      ] },
    ])

    expect(category('one-repo')).toBe('productive')
    expect(category('agent-placed')).toBe('productive')
    expect(category('agent-split')).toBe('untracked')
  })

  it('(R5a) never places a subagent whose own calls point somewhere else', async () => {
    const shippedRepo = await repo()
    const elsewhere = await mkdtemp(join(tmpdir(), 'codeburn-yield-elsewhere-'))
    dirs.push(elsewhere)
    await writeFile(join(elsewhere, 'notes.md'), 'n\n')
    const looked = child('agent-looked', 'rooted', {
      ...win('20:00', '20:30'),
      turns: [{
        userMessage: 'work', timestamp: '2026-01-01T20:00:00.000Z', sessionId: 'agent-looked', category: 'coding', retries: 0, hasEdits: false,
        assistantCalls: [{ provider: 'claude', timestamp: '2026-01-01T20:00:00.000Z', toolSequence: [[{ tool: 'Read', file: join(elsewhere, 'notes.md') }], [{ tool: 'Bash', command: `cd ${elsewhere} && ls` }]] }],
      }] as unknown as SessionSummary['turns'],
    })
    const { summary } = await run([
      { projectPath: shippedRepo, sessions: [makeSession({ sessionId: 'rooted', ...win('10:00', '11:00') })] },
      { projectPath: undefined, sessions: [looked] },
    ])

    expect(summary.details.find(d => d.sessionId === 'agent-looked')).toMatchObject({ category: 'untracked' })
  })

  it('(R5a) leaves a placed subagent untracked when its family has no commits there', async () => {
    const dir = await oldRepo()
    const { category } = await run([
      { projectPath: dir, sessions: [makeSession({ sessionId: 'quiet-root' })] },
      { projectPath: undefined, sessions: [child('agent-quiet', 'quiet-root')] },
    ])

    expect(category('quiet-root')).toBe('abandoned')
    expect(category('agent-quiet')).toBe('untracked')
  })

  it('judges a member alone when the family has no commits to go by', async () => {
    const dir = await oldRepo()
    const { category } = await run([
      { projectPath: dir, sessions: [makeSession({ sessionId: 'p3' })] },
      { projectPath: undefined, sessions: [child('agent-x', 'p3'), makeSession({ sessionId: 'p4' }), child('agent-y', 'p4')] },
    ])

    expect(category('p3')).toBe('abandoned')
    expect(category('agent-x')).toBe('untracked')
    expect(category('p4')).toBe('untracked')
    expect(category('agent-y')).toBe('untracked')
  })

  it('keeps ambiguity between sessions of different families', async () => {
    const dir = await repo()
    const outsider = makeSession({ sessionId: 'outsider', ...win('10:20', '10:40') })
    const loser = child('agent-loser', 'p5', win('10:00', '11:00'))
    const { category } = await run([{ projectPath: dir, sessions: [outsider, loser] }])

    expect(category('outsider')).toBe('productive')
    expect(category('agent-loser')).toBe('ambiguous')
  })
})
