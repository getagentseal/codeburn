import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, expect, it, vi } from 'vitest'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

const { parseAllSessionsMock, gitCalls } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn(), gitCalls: { counting: false, bySubcommand: new Map<string, number>(), timeouts: [] as Array<number | undefined> } }))

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process')
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: object) => {
      if (gitCalls.counting && file === 'git') {
        const subcommand = args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c')!
        gitCalls.bySubcommand.set(subcommand, (gitCalls.bySubcommand.get(subcommand) ?? 0) + 1)
        gitCalls.timeouts.push((options as { timeout?: number }).timeout)
      }
      return actual.execFileSync(file, args, options)
    },
  }
})

vi.mock('../src/parser.js', () => ({
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
  beatProgressIfDue: () => {},
}))

const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })
function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...env } }).trim()
}
function commit(cwd: string, file: string, subject: string, iso: string): void {
  writeFileSync(join(cwd, file), `${subject}\n`)
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-q', '-m', subject], at(iso))
}
const minutesAfterEight = (minutes: number) => new Date(Date.parse('2026-01-01T08:00:00Z') + minutes * 60_000).toISOString()

function session(id: string, overrides: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: id, project: 'app', firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, turns: [], modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    ...overrides,
  }
}
const calls = (list: Array<[string, Array<{ tool: string; file?: string; command?: string }>]>, branch?: string): Partial<SessionSummary> => ({
  turns: [{
    userMessage: 'work', timestamp: list[0]![0], sessionId: 's', category: 'coding', retries: 0, hasEdits: true, ...(branch ? { gitBranch: branch } : {}),
    assistantCalls: list.map(([timestamp, tools]) => ({ provider: 'claude', timestamp, toolSequence: tools.map(t => [t]) })),
  }] as unknown as SessionSummary['turns'],
})
const child = { isSidechain: true, parentSessionId: 't1', lineage: { parentSessionId: 't1', role: 'child', evidence: 'provider-recorded' } } as Partial<SessionSummary>

/** Every fourth branch squash-merged after its first file was deleted, every fourth squash-merged, every fourth left unmerged, every fourth merged. */
function buildRepo(dir: string, branches: number): void {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 't@example.com'])
  git(dir, ['config', 'user.name', 'T'])
  commit(dir, 'base.txt', 'chore: base', '2025-12-01T09:00:00Z')
  for (let i = 0; i < branches; i++) {
    const t = i * 15
    git(dir, ['switch', '-q', '-c', `b${i}`, 'main'])
    commit(dir, `f${i}a.txt`, `feat: b${i} one`, minutesAfterEight(t))
    commit(dir, `f${i}b.txt`, `feat: b${i} two`, minutesAfterEight(t + 3))
    if (i % 4 === 0) {
      git(dir, ['rm', '-q', `f${i}a.txt`])
      git(dir, ['commit', '-q', '-m', `drop b${i} one`], at(minutesAfterEight(t + 5)))
    }
    git(dir, ['switch', '-q', 'main'])
    commit(dir, `m${i}.txt`, `chore: main ${i}`, minutesAfterEight(t + 7))
    if (i % 4 <= 1) {
      git(dir, ['merge', '-q', '--squash', `b${i}`], at(minutesAfterEight(t + 9)))
      git(dir, ['commit', '-q', '-m', `Squash b${i}`], at(minutesAfterEight(t + 9)))
      if (i % 8 === 1) git(dir, ['branch', '-q', '-D', `b${i}`])
    } else if (i % 4 === 3) {
      git(dir, ['merge', '-q', '--no-ff', '-m', `Merge b${i}`, `b${i}`], at(minutesAfterEight(t + 9)))
    }
  }
}

const dirs: string[] = []
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

it('judges a repository with 40 branches in a bounded number of git processes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-calls-'))
  dirs.push(root)
  const [t, u, plain] = [join(root, 'T'), join(root, 'U'), join(root, 'plain')]
  buildRepo(t, 40)
  buildRepo(u, 10)
  mkdirSync(plain)
  git(plain, ['init', '-q', '-b', 'main'])
  const wt = join(plain, 'wt')
  git(t, ['worktree', 'add', '-q', '-b', 'wt-gone', wt])
  commit(wt, 'gone.txt', 'feat: gone work', '2026-01-01T12:31:00Z')
  git(t, ['worktree', 'remove', '--force', wt])
  git(t, ['branch', '-q', '-D', 'wt-gone'])

  parseAllSessionsMock.mockResolvedValue([
    { project: 'T', projectPath: t, sessions: [
      session('t1', { firstTimestamp: '2026-01-01T08:00:00.000Z', lastTimestamp: '2026-01-01T09:00:00.000Z' }),
      session('t2', { firstTimestamp: '2026-01-01T09:30:00.000Z', lastTimestamp: '2026-01-01T10:00:00.000Z', ...calls([['2026-01-01T09:30:00.000Z', []]], 'b6') }),
      session('t3', { firstTimestamp: '2026-01-01T13:00:00.000Z', lastTimestamp: '2026-01-01T13:10:00.000Z', ...calls([['2026-01-01T13:00:00.000Z', []]], 'b21') }),
      session('t4', { firstTimestamp: '2026-01-01T15:00:00.000Z', lastTimestamp: '2026-01-01T16:00:00.000Z', ...calls([['2026-01-01T15:00:00.000Z', []]], 'b29') }),
      session('t5', { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T21:00:00.000Z', ...calls([['2026-01-01T20:00:00.000Z', []]], 'b2') }),
    ] },
    { project: 'U', projectPath: u, sessions: [session('u1', { firstTimestamp: '2026-01-01T08:00:00.000Z', lastTimestamp: '2026-01-01T09:30:00.000Z' })] },
    { project: 'plain', projectPath: plain, sessions: [
      session('p1', { ...child, firstTimestamp: '2026-01-01T12:00:00.000Z', lastTimestamp: '2026-01-01T12:40:00.000Z', ...calls([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `cd ${wt} && git commit -m "feat: gone work"` }]]]) }),
      session('p2', { firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T10:40:00.000Z', ...calls([['2026-01-01T10:29:00.000Z', [{ tool: 'Edit', file: join(t, 'f9a.txt') }, { tool: 'Bash', command: `git -C ${t} commit -m "feat: b9 one"` }]]]) }),
      session('p3', { ...child, ...calls([['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(t, 'f8b.txt') }]]]) }),
    ] },
  ] as unknown as ProjectSummary[])
  gitCalls.counting = true
  const summary = await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })
  gitCalls.counting = false

  expect(summary.details.map(d => [d.sessionId, d.category, d.commitCount, d.state ?? d.reason ?? d.evidence])).toEqual([
    ['t1', 'productive', 17, 'time-window'],
    ['t2', 'productive', 15, 'time-window'],
    ['t3', 'productive', 15, 'time-window'],
    ['t4', 'productive', 22, 'time-window'],
    ['t5', 'abandoned', 0, 'no-commit'],
    ['u1', 'productive', 27, 'time-window'],
    ['p1', 'untracked', 0, 'commit-unreachable'],
    ['p2', 'productive', 1, 'edited-files'],
    ['p3', 'productive', 2, 'edited-files'],
  ])
  const total = [...gitCalls.bySubcommand.values()].reduce((sum, n) => sum + n, 0)
  // 326 git processes before branch tips were listed together and repeats reused.
  expect(total, JSON.stringify(Object.fromEntries(gitCalls.bySubcommand))).toBeLessThanOrEqual(110)
  expect(gitCalls.bySubcommand.get('rev-list')).toBeLessThanOrEqual(6)
}, 300_000)

it('gives every git call a time limit of at most two minutes', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-limit-'))
  dirs.push(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'a.txt', 'feat: a', '2026-01-01T10:30:00Z')
  parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [session('r1', {})] }] as unknown as ProjectSummary[])
  gitCalls.timeouts.length = 0
  gitCalls.counting = true
  await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })
  gitCalls.counting = false

  expect(gitCalls.timeouts.length).toBeGreaterThan(0)
  expect(gitCalls.timeouts.filter(timeout => timeout === undefined || timeout > 120_000)).toEqual([])
}, 120_000)

it.skipIf(process.platform === 'win32')('starts no program a repository with a submodule names in its config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-programs-'))
  dirs.push(root)
  const [part, repo, trap] = [join(root, 'part'), join(root, 'repo'), join(root, 'trap')]
  for (const dir of [part, repo]) {
    mkdirSync(dir)
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['config', 'user.email', 't@example.com'])
    git(dir, ['config', 'user.name', 'T'])
    commit(dir, 'a.txt', 'start', '2025-12-01T09:00:00Z')
  }
  git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', part, 'sub'])
  commit(repo, 'b.txt', 'the submodule', '2025-12-01T10:00:00Z')
  git(repo, ['switch', '-q', '-c', 'feat'])
  git(join(repo, 'sub'), ['config', 'user.email', 't@example.com'])
  git(join(repo, 'sub'), ['config', 'user.name', 'T'])
  commit(join(repo, 'sub'), 'a.txt', 'inside', '2026-01-01T10:20:00Z')
  commit(repo, 'c.txt', 'feat: moves it', '2026-01-01T10:30:00Z')
  git(repo, ['switch', '-q', 'main'])
  commit(repo, 'd.txt', 'main moved', '2026-01-01T12:00:00Z')
  git(repo, ['cherry-pick', 'feat'], { GIT_COMMITTER_DATE: '2026-01-01T13:00:00Z' })
  writeFileSync(trap, `#!/bin/sh\ntouch '${trap}.ran'\n`, { mode: 0o755 })
  git(repo, ['config', 'core.fsmonitor', trap])
  git(repo, ['config', 'diff.submodule', 'diff'])
  git(join(repo, 'sub'), ['config', 'diff.external', trap])
  parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [session('r1', {})] }] as unknown as ProjectSummary[])
  const { details } = await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })

  expect(details[0]!.category).toBe('productive')
  expect(existsSync(`${trap}.ran`)).toBe(false)
}, 120_000)
