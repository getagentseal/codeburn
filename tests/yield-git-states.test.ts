import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it, vi } from 'vitest'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

const { parseAllSessionsMock } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn() }))

vi.mock('../src/parser.js', () => ({
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
  beatProgressIfDue: () => {},
}))

const T = (minutes: number) => new Date(Date.parse('2026-01-01T08:00:00Z') + minutes * 60_000).toISOString()
const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })
function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...env } }).trim()
}
function commit(cwd: string, file: string, subject: string, iso: string): string {
  writeFileSync(join(cwd, file), `${subject}\n`)
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-q', '-m', subject], at(iso))
  return git(cwd, ['rev-parse', 'HEAD'])
}
function init(repo: string): void {
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.txt', 'chore: base', '2025-12-01T09:00:00Z')
}
function squash(repo: string, branch: string, iso: string): void {
  git(repo, ['merge', '-q', '--squash', branch], at(iso))
  git(repo, ['commit', '-q', '-m', `Squash ${branch}`], at(iso))
}
/** Remote-tracking copies of the given branches, as a fetch from origin leaves them. */
function tracking(repo: string, branches: string[]): void {
  for (const branch of branches) git(repo, ['update-ref', `refs/remotes/origin/${branch}`, `refs/heads/${branch}`])
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
}

function session(id: string, from: number, to: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id, project: 'app', firstTimestamp: T(from), lastTimestamp: T(to),
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, turns: [], modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    ...overrides,
  }
}
const calls = (list: Array<[number, Array<{ tool: string; file?: string; command?: string }>]>, branch?: string): Partial<SessionSummary> => ({
  turns: [{
    userMessage: 'work', timestamp: T(list[0]![0]), sessionId: 's', category: 'coding', retries: 0, hasEdits: true, ...(branch ? { gitBranch: branch } : {}),
    assistantCalls: list.map(([minute, tools]) => ({ provider: 'claude', timestamp: T(minute), toolSequence: tools.map(t => [t]) })),
  }] as unknown as SessionSummary['turns'],
})
const onBranch = (branch: string, minute: number) => calls([[minute, []]], branch)
const childOf = (parent: string) => ({ isSidechain: true, parentSessionId: parent, lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' } }) as Partial<SessionSummary>

type Project = { project: string; projectPath: string; sessions: SessionSummary[] }
type Row = [string, string, number, string | undefined, string | undefined, string | undefined]

/** Each state builds its repositories under `root` and returns the projects whose sessions are judged. */
const STATES: Array<{ name: string; build: (root: string) => Project[]; expected: Row[] }> = [
  {
    name: 'a merge commit, pushed to a remote',
    build: root => {
      const [repo, upstream] = [join(root, 'R'), join(root, 'up.git')]
      init(repo)
      git(repo, ['switch', '-q', '-c', 'feat'])
      commit(repo, 'f1.txt', 'feat: one', T(0))
      commit(repo, 'f2.txt', 'feat: two', T(3))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm.txt', 'chore: main', T(90))
      git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge feat', 'feat'], at(T(95)))
      git(root, ['init', '-q', '--bare', upstream])
      git(repo, ['remote', 'add', 'origin', upstream])
      git(repo, ['push', '-q', 'origin', 'main', 'feat'])
      git(repo, ['remote', 'set-head', 'origin', 'main'])
      return [{ project: 'R', projectPath: repo, sessions: [session('merged', -5, 5, onBranch('feat', 0)), session('main', 88, 92, onBranch('main', 90))] }]
    },
    expected: [
      ['merged', 'productive', 2, 'own', undefined, 'time-window'],
      ['main', 'productive', 2, 'own', undefined, 'time-window'],
    ],
  },
  {
    name: 'squash merges, a dropped file, a branch rescue, a parked branch and a session on main',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      for (let i = 0; i < 3; i++) {
        const t = i * 200
        git(repo, ['switch', '-q', '-c', `b${i}`, 'main'])
        commit(repo, `f${i}a.txt`, `feat: b${i} one`, T(t))
        commit(repo, `f${i}b.txt`, `feat: b${i} two`, T(t + 3))
        if (i === 1) {
          git(repo, ['rm', '-q', `f${i}a.txt`])
          git(repo, ['commit', '-q', '-m', `drop b${i} one`], at(T(t + 5)))
        }
        git(repo, ['switch', '-q', 'main'])
        commit(repo, `m${i}.txt`, `chore: main ${i}`, T(t + 90))
        squash(repo, `b${i}`, T(t + 95))
      }
      git(repo, ['switch', '-q', '-c', 'q', 'main'])
      commit(repo, 'q.txt', 'feat: q', T(600))
      git(repo, ['switch', '-q', 'main'])
      squash(repo, 'q', T(620))
      git(repo, ['switch', '-q', '-c', 'parked', 'main'])
      commit(repo, 'parked.txt', 'feat: parked', T(700))
      git(repo, ['switch', '-q', 'main'])
      tracking(repo, ['main', 'b0', 'b1', 'b2', 'q', 'parked'])
      return [{ project: 'R', projectPath: repo, sessions: [
        ...[0, 1, 2].map(i => session(`b${i}`, i * 200 - 2, i * 200 + 6, onBranch(`b${i}`, i * 200))),
        session('q1', 598, 602, onBranch('q', 598)),
        session('q2', 599, 603, onBranch('q', 599)),
        session('parked', 698, 702, onBranch('parked', 699)),
        session('on-main', 800, 820, onBranch('main', 801)),
      ] }]
    },
    expected: [
      ['b0', 'productive', 2, 'own', undefined, 'time-window'],
      ['b1', 'productive', 1, 'own', undefined, 'time-window'],
      ['b2', 'productive', 2, 'own', undefined, 'time-window'],
      ['q1', 'productive', 2, 'own', undefined, 'time-window'],
      ['q2', 'productive', 0, 'own', undefined, undefined],
      ['parked', 'abandoned', 1, 'own', 'unmerged', 'time-window'],
      ['on-main', 'abandoned', 0, 'own', 'no-commit', undefined],
    ],
  },
  {
    name: 'a rebased branch',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      git(repo, ['switch', '-q', '-c', 'r'])
      commit(repo, 'r1.txt', 'feat: r one', T(0))
      commit(repo, 'r2.txt', 'feat: r two', T(3))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm.txt', 'chore: main', T(90))
      git(repo, ['rebase', '-q', 'main', 'r'], { GIT_COMMITTER_DATE: T(95) })
      git(repo, ['switch', '-q', 'main'])
      git(repo, ['merge', '-q', '--ff-only', 'r'])
      return [{ project: 'R', projectPath: repo, sessions: [session('rebased', -5, 5, onBranch('r', 0))] }]
    },
    expected: [
      ['rebased', 'productive', 4, 'own', undefined, 'time-window'],
    ],
  },
  {
    name: 'deleted branches, one squash-merged and one never merged',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      git(repo, ['switch', '-q', '-c', 'd'])
      commit(repo, 'd1.txt', 'feat: d one', T(0))
      commit(repo, 'd2.txt', 'feat: d two', T(3))
      git(repo, ['switch', '-q', '-c', 'x', 'main'])
      commit(repo, 'x.txt', 'feat: x', T(200))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm.txt', 'chore: main', T(90))
      squash(repo, 'd', T(95))
      git(repo, ['branch', '-q', '-D', 'd', 'x'])
      return [{ project: 'R', projectPath: repo, sessions: [session('deleted-shipped', -5, 5, onBranch('d', 0)), session('deleted-dropped', 198, 202, onBranch('x', 200))] }]
    },
    expected: [
      ['deleted-shipped', 'abandoned', 2, 'own', 'unmerged', 'time-window'],
      ['deleted-dropped', 'abandoned', 1, 'own', 'unmerged', 'time-window'],
    ],
  },
  {
    name: 'removed worktrees, one squash-merged, with commits a sub-agent made there',
    build: root => {
      const [repo, plain, gone, lost] = [join(root, 'R'), join(root, 'plain'), join(root, 'gone'), join(root, 'lost')]
      init(repo)
      mkdirSync(plain)
      git(plain, ['init', '-q', '-b', 'main'])
      git(repo, ['worktree', 'add', '-q', '-b', 'gone', gone, 'main'])
      commit(gone, 'ga.txt', 'feat: gone a', T(130))
      commit(gone, 'gb.txt', 'feat: gone b', T(132))
      git(repo, ['worktree', 'add', '-q', '-b', 'lost', lost, 'main'])
      commit(lost, 'la.txt', 'feat: lost a', T(150))
      commit(repo, 'm.txt', 'chore: main moved', T(134))
      squash(repo, 'gone', T(136))
      for (const [dir, branch] of [[gone, 'gone'], [lost, 'lost']]) {
        git(repo, ['worktree', 'remove', '--force', dir!])
        git(repo, ['branch', '-q', '-D', branch!])
      }
      return [
        { project: 'R', projectPath: repo, sessions: [session('root', 720, 730)] },
        { project: 'plain', projectPath: plain, sessions: [
          session('sub-shipped', 120, 140, { ...childOf('root'), ...calls([
            [129, [{ tool: 'Bash', command: `cd ${gone} && git commit -m "feat: gone a"` }]],
            [131, [{ tool: 'Bash', command: `cd ${gone} && git commit -m "feat: gone b"` }]],
          ]) }),
          session('sub-lost', 145, 155, { ...childOf('other'), ...calls([[149, [{ tool: 'Bash', command: `cd ${lost} && git commit -m "feat: lost a"` }]]]) }),
        ] },
      ]
    },
    expected: [
      ['root', 'productive', 0, 'family', undefined, 'family'],
      ['sub-shipped', 'productive', 2, 'own', undefined, 'commit-call'],
      ['sub-lost', 'untracked', 0, 'commit-not-found', undefined, undefined],
    ],
  },
  {
    name: 'reverts of a direct commit and of a squash merge',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      const direct = commit(repo, 'd.txt', 'feat: direct', T(0))
      git(repo, ['switch', '-q', '-c', 'w'])
      commit(repo, 'w1.txt', 'feat: w one', T(200))
      commit(repo, 'w2.txt', 'feat: w two', T(203))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm.txt', 'chore: main', T(290))
      squash(repo, 'w', T(295))
      const squashed = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['revert', '--no-edit', direct], at(T(400)))
      git(repo, ['revert', '--no-edit', squashed], at(T(401)))
      return [{ project: 'R', projectPath: repo, sessions: [session('direct', -5, 5), session('squashed', 198, 206, onBranch('w', 200))] }]
    },
    expected: [
      ['direct', 'reverted', 1, 'own', undefined, 'time-window'],
      ['squashed', 'reverted', 2, 'own', undefined, 'time-window'],
    ],
  },
  {
    name: 'commits on several branches, shipped by two squashes',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      git(repo, ['switch', '-q', '-c', 'a'])
      commit(repo, 'a1.txt', 'feat: a one', T(0))
      commit(repo, 'a2.txt', 'feat: a two', T(3))
      git(repo, ['switch', '-q', '-c', 'b'])
      commit(repo, 'b3.txt', 'feat: b three', T(200))
      git(repo, ['switch', '-q', '-c', 'c', 'main'])
      commit(repo, 'c.txt', 'feat: c', T(400))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm1.txt', 'chore: main one', T(600))
      squash(repo, 'a', T(605))
      commit(repo, 'm2.txt', 'chore: main two', T(610))
      squash(repo, 'b', T(615))
      return [{ project: 'R', projectPath: repo, sessions: [
        session('on-a', -5, 5, onBranch('a', 0)),
        session('on-b', 198, 202, onBranch('b', 200)),
        session('on-c', 398, 402, onBranch('c', 400)),
      ] }]
    },
    expected: [
      ['on-a', 'productive', 2, 'own', undefined, 'time-window'],
      ['on-b', 'productive', 1, 'own', undefined, 'time-window'],
      ['on-c', 'abandoned', 1, 'own', 'unmerged', 'time-window'],
    ],
  },
  {
    name: 'a detached head, one commit picked onto main',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      git(repo, ['switch', '-q', '--detach', 'main'])
      const picked = commit(repo, 'h1.txt', 'feat: head one', T(0))
      commit(repo, 'h2.txt', 'feat: head two', T(3))
      git(repo, ['switch', '-q', 'main'])
      commit(repo, 'm.txt', 'chore: main', T(90))
      git(repo, ['cherry-pick', picked], at(T(95)))
      git(repo, ['switch', '-q', '--detach', 'HEAD~1'])
      return [{ project: 'R', projectPath: repo, sessions: [session('detached', -5, 5)] }]
    },
    expected: [
      ['detached', 'productive', 2, 'own', undefined, 'time-window'],
    ],
  },
  {
    name: 'an empty repository',
    build: root => {
      const repo = join(root, 'R')
      mkdirSync(repo)
      git(repo, ['init', '-q', '-b', 'main'])
      return [{ project: 'R', projectPath: repo, sessions: [session('empty', 0, 10, calls([[1, [{ tool: 'Edit', file: join(repo, 'a.txt') }]]]))] }]
    },
    expected: [
      ['empty', 'untracked', 0, 'outside-git', undefined, undefined],
    ],
  },
  {
    name: 'a repository with no remote',
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      commit(repo, 'a.txt', 'feat: on main', T(0))
      git(repo, ['switch', '-q', '-c', 'side'])
      commit(repo, 's.txt', 'feat: side', T(200))
      git(repo, ['switch', '-q', 'main'])
      return [{ project: 'R', projectPath: repo, sessions: [session('on-main', -5, 5), session('side', 198, 202, onBranch('side', 200))] }]
    },
    expected: [
      ['on-main', 'productive', 1, 'own', undefined, 'time-window'],
      ['side', 'abandoned', 1, 'own', 'unmerged', 'time-window'],
    ],
  },
  {
    name: 'a shallow clone',
    build: root => {
      const [upstream, clone] = [join(root, 'up'), join(root, 'clone')]
      init(upstream)
      for (let i = 0; i < 4; i++) commit(upstream, `u${i}.txt`, `chore: upstream ${i}`, `2025-12-0${i + 2}T09:00:00Z`)
      git(root, ['clone', '-q', '--depth', '1', pathToFileURL(upstream).href, clone])
      git(clone, ['config', 'user.email', 't@example.com'])
      git(clone, ['config', 'user.name', 'T'])
      git(clone, ['switch', '-q', '-c', 'sh'])
      commit(clone, 's1.txt', 'feat: shallow one', T(0))
      commit(clone, 's2.txt', 'feat: shallow two', T(3))
      git(clone, ['switch', '-q', 'main'])
      commit(clone, 'm.txt', 'chore: main', T(90))
      squash(clone, 'sh', T(95))
      return [{ project: 'clone', projectPath: clone, sessions: [session('shallow', -5, 5, onBranch('sh', 0))] }]
    },
    expected: [
      ['shallow', 'productive', 2, 'own', undefined, 'time-window'],
    ],
  },
  {
    name: 'a folder that is not a repository',
    build: root => {
      const folder = join(root, 'plain')
      mkdirSync(folder)
      return [{ project: 'plain', projectPath: folder, sessions: [session('outside', 0, 10, calls([[1, [{ tool: 'Edit', file: join(folder, 'a.txt') }]]]))] }]
    },
    expected: [
      ['outside', 'untracked', 0, 'outside-git', undefined, undefined],
    ],
  },
  {
    name: "a sub-agent's worktree, merged",
    build: root => {
      const repo = join(root, 'R')
      init(repo)
      const wt = join(repo, '.claude', 'worktrees', 'agent-1')
      writeFileSync(join(repo, '.git', 'info', 'exclude'), '.claude/\n')
      git(repo, ['worktree', 'add', '-q', '-b', 'worktree-agent-1', wt, 'main'])
      commit(wt, 'w1.txt', 'feat: agent one', T(0))
      commit(wt, 'w2.txt', 'feat: agent two', T(3))
      commit(repo, 'm.txt', 'chore: main', T(120))
      git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge agent', 'worktree-agent-1'], at(T(125)))
      return [
        { project: 'R', projectPath: repo, sessions: [session('parent', -10, 30)] },
        { project: 'agent', projectPath: wt, sessions: [session('agent', -5, 5, { ...childOf('parent'), ...calls([[0, [{ tool: 'Edit', file: join(wt, 'w1.txt') }]]], 'worktree-agent-1') })] },
      ]
    },
    expected: [
      ['parent', 'productive', 0, 'family', undefined, 'family'],
      ['agent', 'productive', 2, 'own', undefined, 'edited-files'],
    ],
  },
]

const dirs: string[] = []
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function judge(projects: Project[]): Promise<Row[]> {
  parseAllSessionsMock.mockResolvedValue(projects as unknown as ProjectSummary[])
  const summary = await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })
  return summary.details.map(d => [d.sessionId, d.category, d.commitCount, d.reason ?? d.basis, d.state, d.evidence])
}

describe('verdicts in each repository state', () => {
  for (const state of STATES) {
    it(state.name, async () => {
      const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-state-'))
      dirs.push(root)
      const projects = state.build(root)
      expect(await judge(projects)).toEqual(state.expected)
      // The second run answers from what the first saved.
      expect(await judge(projects)).toEqual(state.expected)
    }, 120_000)
  }
})
