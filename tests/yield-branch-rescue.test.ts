import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ClassifiedTurn, ProjectSummary, SessionSummary } from '../src/types.js'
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

/** A real (non-empty) commit: writes `file`, commits at `date`. */
function realCommit(cwd: string, message: string, file: string, content: string, date: string): void {
  writeFileSync(join(cwd, file), content)
  git(cwd, ['add', '.'])
  git(cwd, ['commit', '-m', message], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  })
}

function makeSession(overrides: Partial<SessionSummary> & { branch?: string }): SessionSummary {
  const turns: ClassifiedTurn[] = overrides.branch
    ? [{ userMessage: 'work', assistantCalls: [], timestamp: '2026-01-01T10:10:00.000Z', sessionId: overrides.sessionId ?? 'session', category: 'other', retries: 0, hasEdits: true, gitBranch: overrides.branch }]
    : []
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
    turns,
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

function projectOf(sessions: SessionSummary[], projectPath: string): ProjectSummary[] {
  return [{
    project: 'app',
    projectPath,
    sessions,
    totalCostUSD: sessions.reduce((sum, s) => sum + s.totalCostUSD, 0),
  } as unknown as ProjectSummary]
}

const RANGE = {
  start: new Date('2026-01-01T00:00:00.000Z'),
  end: new Date('2026-01-02T00:00:00.000Z'),
}

// Windows clear of the 10:30 feature-x commit, which ships in the first test.
const laterWindow = { firstTimestamp: '2026-01-01T13:00:00.000Z', lastTimestamp: '2026-01-01T14:00:00.000Z' }
const quietWindow = { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T21:00:00.000Z' }

async function categorize(repoDir: string, session: SessionSummary): Promise<string> {
  parseAllSessionsMock.mockResolvedValue(projectOf([session], repoDir))
  const summary = await computeYield(RANGE)
  expect(summary.details).toHaveLength(1)
  for (const category of ['productive', 'reverted', 'abandoned'] as const) {
    const parts = Object.values(summary[category].byEvidence!)
    expect({ cost: parts.reduce((sum, part) => sum + part.cost, 0), sessions: parts.reduce((sum, part) => sum + part.sessions, 0) })
      .toEqual({ cost: summary[category].cost, sessions: summary[category].sessions })
  }
  return summary.details[0]!.category
}

describe('yield merged-branch rescue (issue #1442)', () => {
  let repoDir: string

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-rescue-'))
    git(repoDir, ['init', '-b', 'main'])
    git(repoDir, ['config', 'user.email', 'test@example.com'])
    git(repoDir, ['config', 'user.name', 'Test'])
    // Base commit on main, before the session window.
    realCommit(repoDir, 'chore: base', 'base.txt', 'base\n', '2025-12-01T09:00:00Z')
    // Feature branch with real work committed INSIDE the session window.
    git(repoDir, ['switch', '-c', 'feature-x'])
    realCommit(repoDir, 'feat: session work', 'feature.txt', 'shipped work\n', '2026-01-01T10:30:00Z')
    // The session ran on the branch; commits exist in the window but (for the
    // squash case) their SHAs never reach main.
  })

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true })
  })

  it('rescues an abandoned session whose branch was merged into main after the window (squash merge)', async () => {
    // Squash-merge feature-x into main after the range: one new SHA on main
    // carrying the branch tip's exact tree.
    git(repoDir, ['switch', 'main'])
    git(repoDir, ['merge', '--squash', 'feature-x'], {
      GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z',
    })
    git(repoDir, ['commit', '-m', 'feat: session work (#1)'], {
      GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z',
    })

    // The window-attributed commit is on feature-x, whose SHA is not in main:
    // pre-rescue this session read abandoned.
    const category = await categorize(repoDir, makeSession({ sessionId: 'squash-session', branch: 'feature-x' }))
    expect(category).toBe('productive')
  })

  it('keeps an abandoned session abandoned when its branch never merged', async () => {
    git(repoDir, ['switch', '-c', 'feature-unmerged'])
    realCommit(repoDir, 'feat: never ships', 'unmerged.txt', 'wip\n', '2026-01-01T13:40:00Z')
    git(repoDir, ['switch', 'main'])

    // Its own window: the 10:30 feature-x commit shipped and would count.
    const category = await categorize(repoDir, makeSession({ sessionId: 'unmerged-session', branch: 'feature-unmerged', ...laterWindow }))
    expect(category).toBe('abandoned')
  })

  it('never rescues through the main branch itself', async () => {
    // A branch-less session that shipped nothing stays abandoned; a session
    // recorded on main must not be rescued just because main is merged into main.
    const category = await categorize(repoDir, makeSession({ sessionId: 'main-session', branch: 'main', ...quietWindow }))
    expect(category).toBe('abandoned')
  })

  it('never rescues through a ref parked inside main history (review: the parked-ref trap)', async () => {
    // A branch cut from main and never advanced is an ancestor of main by
    // construction and its tip tree is an OLD main tree. It must not rescue:
    // on the reviewer's corpus, 567 of 600 first-draft rescues came from one
    // such ref ($6,705 of $6,970 mislabeled productive).
    git(repoDir, ['switch', '-c', 'feature-parked', 'main'])
    git(repoDir, ['switch', 'main'])

    const category = await categorize(repoDir, makeSession({ sessionId: 'parked-branch-session', branch: 'feature-parked', ...quietWindow }))
    expect(category).toBe('abandoned')
  })

  it('rescues on a master-based repository (main-branch resolution path)', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-master-'))
    try {
      git(repo, ['init', '-b', 'master'])
      git(repo, ['config', 'user.email', 'test@example.com'])
      git(repo, ['config', 'user.name', 'Test'])
      realCommit(repo, 'chore: base', 'base.txt', 'base\n', '2025-12-01T09:00:00Z')
      git(repo, ['switch', '-c', 'feature-m'])
      realCommit(repo, 'feat: work', 'work.txt', 'work\n', '2026-01-01T10:30:00Z')
      git(repo, ['switch', 'master'])
      git(repo, ['merge', '--no-ff', 'feature-m', '-m', 'chore: merge'], {
        GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z',
      })

      const category = await categorize(repo, makeSession({ sessionId: 'master-session', branch: 'feature-m' }))
      expect(category).toBe('productive')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('does not rescue a session whose window contains none of the branch\'s commits (review: per-session contribution)', async () => {
    git(repoDir, ['merge', '--no-ff', 'feature-x', '-m', 'chore: merge feature-x'], {
      GIT_AUTHOR_DATE: '2026-01-06T09:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-06T09:00:00Z',
    })

    // The branch shipped (its tip tree is the merge commit's tree, which is on
    // main), but this session ran 15:00-16:00 while every branch commit was
    // made at 10:30: nothing ties the session to the work, so it stays
    // abandoned — riding a shipped branch is not contributing to it.
    const lateSession = makeSession({
      sessionId: 'late-session',
      branch: 'feature-x',
      firstTimestamp: '2026-01-01T15:00:00.000Z',
      lastTimestamp: '2026-01-01T16:00:00.000Z',
    })
    const category = await categorize(repoDir, lateSession)
    expect(category).toBe('abandoned')
  })

  it('rescues a true-merge session whose window overlaps the branch\'s own commits', async () => {
    // Same repository state: the 10:00-11:00 session overlapped the 10:30
    // branch commit, and the merge left the branch tip's tree on main, so the
    // squash rule's evidence (tip tree on main + own commits + window overlap)
    // holds for true merges too.
    const worker = makeSession({ sessionId: 'worker-session', branch: 'feature-x' })
    const category = await categorize(repoDir, worker)
    expect(category).toBe('productive')
  })

  it('examines every matching ref: a stale local copy cannot hide a merged remote-tracking ref (review)', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-candidates-'))
    try {
      git(repo, ['init', '-b', 'main'])
      git(repo, ['config', 'user.email', 'test@example.com'])
      git(repo, ['config', 'user.name', 'Test'])
      realCommit(repo, 'chore: base', 'base.txt', 'base\n', '2025-12-01T09:00:00Z')
      git(repo, ['switch', '-c', 'feature-r'])
      realCommit(repo, 'feat: real work', 'work.txt', 'real\n', '2026-01-01T10:30:00Z')
      // Simulate the remote-tracking ref holding the merged work...
      const tip = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['update-ref', `refs/remotes/origin/feature-r`, tip])
      // ...while the local ref is reset back to the branch point (stale copy).
      git(repo, ['reset', '--hard', 'main'])
      git(repo, ['switch', 'main'])
      // Squash-merge the work so only the tree signature survives.
      git(repo, ['merge', '--squash', 'origin/feature-r'], {
        GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z',
      })
      git(repo, ['commit', '-m', 'feat: real work (#2)'], {
        GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z',
      })

      const category = await categorize(repo, makeSession({ sessionId: 'r-session', branch: 'feature-r' }))
      expect(category).toBe('productive')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('leaves sessions without branch metadata untouched', async () => {
    // A window with no commits of its own and no recorded branch: no rescue
    // input exists, so abandoned stands however the repo evolved around it.
    const lateNoBranch = makeSession({
      sessionId: 'no-branch-session',
      firstTimestamp: '2026-01-01T15:00:00.000Z',
      lastTimestamp: '2026-01-01T16:00:00.000Z',
    })
    const category = await categorize(repoDir, lateNoBranch)
    expect(category).toBe('abandoned')
  })
})

describe('yield: main is the local default branch or its remote-tracking ref', () => {
  let repo: string

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-stale-main-'))
    git(repo, ['init', '-b', 'main'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'Test'])
    realCommit(repo, 'chore: base', 'base.txt', 'base\n', '2025-12-01T09:00:00Z')
  })

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true })
  })

  async function categorizeIn(session: SessionSummary): Promise<string> {
    parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repo, sessions: [session] } as ProjectSummary])
    const summary = await computeYield(RANGE)
    return summary.details[0]!.category
  }

  it('counts a commit reachable only from origin/main as shipped while local main is behind', async () => {
    realCommit(repo, 'feat: pushed work', 'pushed.txt', 'pushed\n', '2026-01-01T10:30:00Z')
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    git(repo, ['reset', '--hard', 'HEAD~1'])

    expect(await categorizeIn(makeSession({ sessionId: 'pushed-session' }))).toBe('productive')
  })

  it('reads the squash-merge tree list from origin/main too', async () => {
    git(repo, ['switch', '-c', 'feature-y', 'refs/remotes/origin/main'])
    realCommit(repo, 'feat: squashed upstream', 'y.txt', 'y\n', '2026-01-01T15:30:00Z')
    git(repo, ['switch', '--detach', 'refs/remotes/origin/main'])
    git(repo, ['merge', '--squash', 'feature-y'], { GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z', GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z' })
    git(repo, ['commit', '-m', 'feat: squashed upstream (#3)'], { GIT_AUTHOR_DATE: '2026-01-05T09:00:00Z', GIT_COMMITTER_DATE: '2026-01-05T09:00:00Z' })
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    git(repo, ['switch', 'main'])

    const session = makeSession({ sessionId: 'squash-upstream', branch: 'feature-y', firstTimestamp: '2026-01-01T15:00:00.000Z', lastTimestamp: '2026-01-01T16:00:00.000Z' })
    expect(await categorizeIn(session)).toBe('productive')
  })
})

describe('yield: work that shipped to main without its commit being an ancestor', () => {
  const dirs: string[] = []
  const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })

  async function newRepo(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-shipped-'))
    dirs.push(repo)
    git(repo, ['init', '-b', 'main'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'Test'])
    realCommit(repo, 'chore: base', 'base.txt', 'base\n', '2025-12-01T09:00:00Z')
    return repo
  }

  async function detailIn(repo: string, session: SessionSummary = makeSession({ sessionId: 'worker' })) {
    parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repo, sessions: [session] } as ProjectSummary])
    const summary = await computeYield(RANGE)
    return summary.details[0]!
  }

  async function categorizeIn(repo: string, session?: SessionSummary): Promise<string> {
    return (await detailIn(repo, session)).category
  }

  function squashOntoMain(repo: string, branch: string, iso: string): void {
    git(repo, ['switch', 'main'])
    git(repo, ['merge', '--squash', branch], at(iso))
    git(repo, ['commit', '-m', `squash ${branch}`], at(iso))
  }

  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  it('(a) counts a commit whose patch was cherry-picked onto main', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-a'])
    realCommit(repo, 'feat: picked', 'a.txt', 'a\n', '2026-01-01T10:30:00Z')
    const sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    git(repo, ['cherry-pick', sha], at('2026-01-03T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(a) does not count re-applying a patch that was already on main', async () => {
    const repo = await newRepo()
    realCommit(repo, 'feat: already shipped', 'r.txt', 'r\n', '2026-01-01T09:00:00Z')
    const sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['switch', '-c', 'feature-again', 'HEAD~1'])
    git(repo, ['cherry-pick', sha], at('2026-01-01T10:30:00Z'))
    git(repo, ['commit', '--amend', '--no-edit', '--reset-author'], at('2026-01-01T10:30:00Z'))
    git(repo, ['switch', 'main'])

    expect(await categorizeIn(repo)).toBe('abandoned')
  })

  it('(d) counts a commit of a several-commit branch squash-merged after main moved', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-steps'])
    realCommit(repo, 'feat: step one', 's1.txt', 's1\n', '2026-01-01T10:30:00Z')
    realCommit(repo, 'feat: step two', 's2.txt', 's2\n', '2026-01-01T15:00:00Z')
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    git(repo, ['merge', '--squash', 'feature-steps'], at('2026-01-03T09:00:00Z'))
    git(repo, ['commit', '-m', 'Steps (#7)'], at('2026-01-03T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(d) keeps a branch commit unmerged when a later branch commit deleted its file before the squash', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-exp'])
    realCommit(repo, 'feat: experiment', 'exp.txt', 'exp\n', '2026-01-01T10:30:00Z')
    realCommit(repo, 'feat: keeper', 'keep.txt', 'keep\n', '2026-01-01T15:00:00Z')
    git(repo, ['rm', '-q', 'exp.txt'])
    git(repo, ['commit', '-m', 'drop the experiment'], at('2026-01-01T16:00:00Z'))
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    squashOntoMain(repo, 'feature-exp', '2026-01-03T09:00:00Z')

    expect(await detailIn(repo)).toMatchObject({ category: 'abandoned', state: 'unmerged' })
  })

  it('(d) keeps a branch commit unmerged, not reverted, when it was reverted on the branch before the squash', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-undo'])
    realCommit(repo, 'feat: experiment', 'exp.txt', 'exp\n', '2026-01-01T10:30:00Z')
    realCommit(repo, 'feat: keeper', 'keep.txt', 'keep\n', '2026-01-01T15:00:00Z')
    git(repo, ['revert', '--no-edit', 'HEAD~1'], at('2026-01-01T16:00:00Z'))
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    squashOntoMain(repo, 'feature-undo', '2026-01-03T09:00:00Z')

    expect(await detailIn(repo)).toMatchObject({ category: 'abandoned', state: 'unmerged' })
  })

  it('(a) counts a cherry-pick committed with a fresh author date', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-fresh'])
    realCommit(repo, 'feat: picked fresh', 'f.txt', 'f\n', '2026-01-01T10:30:00Z')
    const sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    git(repo, ['cherry-pick', sha], at('2026-01-03T09:00:00Z'))
    git(repo, ['commit', '--amend', '--no-edit', '--reset-author'], at('2026-01-03T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(a) counts a rebased commit whose subject was edited', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-renamed'])
    realCommit(repo, 'feat: first wording', 'g.txt', 'g\n', '2026-01-01T10:30:00Z')
    const sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    git(repo, ['cherry-pick', sha], at('2026-01-03T09:00:00Z'))
    git(repo, ['commit', '--amend', '-m', 'feat: second wording'], at('2026-01-03T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(a) counts a manual copy with a new subject and a new date that changes the same paths', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-copied'])
    realCommit(repo, 'feat: original wording', 'h.txt', 'h\n', '2026-01-01T10:30:00Z')
    const sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')
    git(repo, ['cherry-pick', '-n', sha])
    git(repo, ['commit', '-m', 'feat: squashed pull request (#4)'], at('2026-01-03T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(b) counts a commit squash-merged onto main after its branch was deleted', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-b'])
    realCommit(repo, 'feat: squashed', 'b.txt', 'b\n', '2026-01-01T10:30:00Z')
    squashOntoMain(repo, 'feature-b', '2026-01-04T09:00:00Z')
    git(repo, ['branch', '-D', 'feature-b'])

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('(c) counts a commit whose branch tip was squash-merged later, with no branch name recorded', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-c'])
    realCommit(repo, 'feat: first half', 'c1.txt', 'c1\n', '2026-01-01T10:30:00Z')
    realCommit(repo, 'feat: second half', 'c2.txt', 'c2\n', '2026-01-01T18:00:00Z')
    squashOntoMain(repo, 'feature-c', '2026-01-04T09:00:00Z')

    expect(await categorizeIn(repo)).toBe('productive')
  })

  it('keeps a commit that only restores an older main state abandoned, with or without its branch name', async () => {
    const repo = await newRepo()
    realCommit(repo, 'feat: on main', 'm.txt', 'm\n', '2025-12-10T09:00:00Z')
    git(repo, ['switch', '-c', 'restore-old'])
    git(repo, ['rm', '-q', 'm.txt'])
    git(repo, ['commit', '-m', 'revert to the base tree'], at('2026-01-01T10:30:00Z'))
    git(repo, ['switch', 'main'])

    expect(await categorizeIn(repo)).toBe('abandoned')
    expect(await categorizeIn(repo, makeSession({ sessionId: 'named', branch: 'restore-old' }))).toBe('abandoned')
  })

  it('keeps squash-shipped work reverted when the squash commit was reverted on main', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-r'])
    realCommit(repo, 'feat: undone later', 'r.txt', 'r\n', '2026-01-01T10:30:00Z')
    squashOntoMain(repo, 'feature-r', '2026-01-04T09:00:00Z')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-05T09:00:00Z'))

    expect(await categorizeIn(repo)).toBe('reverted')
  })

  it.each([['one commit', false], ['two commits', true]])('reads work productive that was squashed, reverted and squashed again after main moved (%s)', async (_, more) => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-again'])
    realCommit(repo, 'feat: twice', 'again.txt', 'again\n', '2026-01-01T10:30:00Z')
    if (more) realCommit(repo, 'feat: more of it', 'more.txt', 'more\n', '2026-01-01T18:00:00Z')
    squashOntoMain(repo, 'feature-again', '2026-01-04T09:00:00Z')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-05T09:00:00Z'))
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-06T09:00:00Z')
    expect(await categorizeIn(repo)).toBe('reverted')
    squashOntoMain(repo, 'feature-again', '2026-01-07T09:00:00Z')
    expect(await categorizeIn(repo)).toBe('productive')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-08T09:00:00Z'))
    expect(await categorizeIn(repo)).toBe('reverted')
  })

  it.each(['main merged into the branch', 'the work taken out by hand', 'the commit reverted on the branch'])('keeps work reverted when only somebody\'s later line in the same file ships (%s)', async how => {
    const repo = await newRepo()
    const old = Array.from({ length: 20 }, (_, i) => `old ${i}\n`).join(''), work = Array.from({ length: 50 }, (_, i) => `new ${i}\n`).join('')
    realCommit(repo, 'chore: a file', 'same.txt', old, '2025-12-20T09:00:00Z')
    git(repo, ['switch', '-c', 'feature-gone'])
    realCommit(repo, 'feat: the work', 'same.txt', old + work, '2026-01-01T10:30:00Z')
    squashOntoMain(repo, 'feature-gone', '2026-01-04T09:00:00Z')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-05T09:00:00Z'))
    git(repo, ['switch', 'feature-gone'])
    if (how.startsWith('main')) git(repo, ['merge', '--no-edit', 'main'], at('2026-01-06T09:00:00Z'))
    if (how.startsWith('the commit')) git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-06T09:00:00Z'))
    realCommit(repo, 'fix: one line', 'same.txt', `small fix\n${old}`, '2026-01-07T09:00:00Z')
    squashOntoMain(repo, 'feature-gone', '2026-01-08T09:00:00Z')
    expect(git(repo, ['show', 'main:same.txt'])).not.toContain('new 1')
    expect(await categorizeIn(repo)).toBe('reverted')
  })

  it.each(['a squash', 'a commit made on main'])('goes by the last revert of %s', async what => {
    const repo = await newRepo()
    realCommit(repo, 'chore: a file', 'other.txt', 'x', '2025-12-20T09:00:00Z')
    if (what === 'a squash') git(repo, ['switch', '-c', 'feature-back'])
    realCommit(repo, 'feat: the work', 'back.txt', 'the work\n', '2026-01-01T10:30:00Z')
    if (what === 'a squash') squashOntoMain(repo, 'feature-back', '2026-01-04T09:00:00Z')
    const shipped = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['revert', '--no-edit', shipped], at('2026-01-05T09:00:00Z'))
    expect(await categorizeIn(repo)).toBe('reverted')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-06T09:00:00Z'))
    expect(await categorizeIn(repo)).toBe('productive')
    git(repo, ['revert', '--no-edit', shipped], at('2026-01-07T09:00:00Z'))
    expect(await categorizeIn(repo)).toBe('reverted')
  })

  it('reads reverted both the session holding a squashed commit and the one rescued through the branch when the squash was reverted on main', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-rv'])
    realCommit(repo, 'feat: undone later', 'rv.txt', 'rv\n', '2026-01-01T10:30:00Z')
    squashOntoMain(repo, 'feature-rv', '2026-01-04T09:00:00Z')
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-05T09:00:00Z'))
    parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repo, sessions: [
      makeSession({ sessionId: 'holder', firstTimestamp: '2026-01-01T10:15:00.000Z', lastTimestamp: '2026-01-01T10:45:00.000Z' }),
      makeSession({ sessionId: 'rider', branch: 'feature-rv' }),
    ] } as ProjectSummary])
    const summary = await computeYield(RANGE)
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('holder').category).toBe('reverted')
    expect(row('rider').category).toBe('reverted')
  })

  it('rescues through a branch whose commit was rebased after the period, and names no route for a verdict no credited commit on main carries', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'parked'])
    realCommit(repo, 'feat: parked', 'p.txt', 'p\n', '2026-01-01T10:20:00Z')
    git(repo, ['switch', '-c', 'feature-z', 'main'])
    writeFileSync(join(repo, 'z.txt'), 'z\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'feat: rebased later'], { GIT_AUTHOR_DATE: '2026-01-01T10:40:00Z', GIT_COMMITTER_DATE: '2026-01-02T10:00:00Z' })
    squashOntoMain(repo, 'feature-z', '2026-01-04T09:00:00Z')
    parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repo, sessions: [makeSession({ sessionId: 'worker', branch: 'feature-z', totalCostUSD: 3 })] } as ProjectSummary])
    const summary = await computeYield(RANGE)

    expect(summary.details[0]).toMatchObject({ category: 'productive', basis: 'own', commitCount: 1 })
    expect(summary.details[0]).not.toHaveProperty('evidence')
    expect(summary.productive.byEvidence!.none).toEqual({ cost: 3, sessions: 1 })
    expect(summary.productive.byEvidence!['time-window']).toEqual({ cost: 0, sessions: 0 })
  })

  it('counts a revert only once the revert commit is on main', async () => {
    const repo = await newRepo()
    realCommit(repo, 'feat: kept', 'k.txt', 'k\n', '2026-01-01T10:30:00Z')
    git(repo, ['switch', '-c', 'undo-it'])
    git(repo, ['revert', '--no-edit', 'HEAD'], at('2026-01-03T09:00:00Z'))
    git(repo, ['switch', 'main'])

    expect(await categorizeIn(repo)).toBe('productive')
    git(repo, ['merge', '-q', '--ff-only', 'undo-it'])
    expect(await categorizeIn(repo)).toBe('reverted')
  })

  it('keeps a commit on a never-merged branch abandoned', async () => {
    const repo = await newRepo()
    git(repo, ['switch', '-c', 'feature-dead'])
    realCommit(repo, 'feat: never ships', 'dead.txt', 'dead\n', '2026-01-01T10:30:00Z')
    git(repo, ['switch', 'main'])
    realCommit(repo, 'chore: main moved', 'other.txt', 'other\n', '2026-01-02T09:00:00Z')

    expect(await categorizeIn(repo)).toBe('abandoned')
  })
})
