import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

const { parseAllSessionsMock } = vi.hoisted(() => ({
  parseAllSessionsMock: vi.fn(),
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, existsSync: vi.fn(actual.existsSync) }
})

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

function initRepo(dir: string): void {
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
}

function commitAt(dir: string, message: string, iso: string): void {
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', message], {
    GIT_AUTHOR_DATE: iso,
    GIT_COMMITTER_DATE: iso,
  })
}

function withoutEvidenceTotals<T extends { productive: object; reverted: object; abandoned: object }>(summary: T): T {
  const strip = <B extends object>(bucket: B) => { const { byEvidence: _, ...rest } = bucket as B & { byEvidence?: unknown }; return rest }
  return { ...summary, productive: strip(summary.productive), reverted: strip(summary.reverted), abandoned: strip(summary.abandoned) }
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

const range = {
  start: new Date('2026-01-01T00:00:00.000Z'),
  end: new Date('2026-01-02T00:00:00.000Z'),
}

// Tighter window (span 1.5h): 10:15 -> 10:45 (+1h = 11:45). Wins any commit it shares.
const tightWindow = {
  firstTimestamp: '2026-01-01T10:15:00.000Z',
  lastTimestamp: '2026-01-01T10:45:00.000Z',
}
// Broader window (span 2h): 10:00 -> 11:00 (+1h = 12:00). Loses the shared commit.
const broadWindow = {
  firstTimestamp: '2026-01-01T10:00:00.000Z',
  lastTimestamp: '2026-01-01T11:00:00.000Z',
}

describe('yield repo grouping by canonical repository identity (issue #713)', () => {
  it('groups path casing variants on case-insensitive filesystems', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-path-case-'))
    try {
      initRepo(repoDir)
      await writeFile(join(repoDir, 'file.txt'), 'hello\n')
      commitAt(repoDir, 'feat: shipped once', '2026-01-01T10:30:00Z')

      const caseAlteredRepoDir = join(repoDir, '..', repoDir.split('/').pop()!.toUpperCase())
      if (!existsSync(caseAlteredRepoDir)) return

      const sessionOriginal = makeSession({ sessionId: 'case-original', project: 'app', ...tightWindow, totalCostUSD: 5 })
      const sessionAltered = makeSession({ sessionId: 'case-altered', project: 'app', ...broadWindow, totalCostUSD: 3 })

      parseAllSessionsMock.mockResolvedValue([
        { project: 'app', projectPath: repoDir, sessions: [sessionOriginal] } as ProjectSummary,
        { project: 'app', projectPath: caseAlteredRepoDir, sessions: [sessionAltered] } as ProjectSummary,
      ])

      const summary = await computeYield(range)

      const productive = summary.details.filter(d => d.category === 'productive')
      expect(productive.map(d => d.sessionId)).toEqual(['case-original'])
      expect(productive[0]!.commitCount).toBe(1)

      const detailAltered = summary.details.find(d => d.sessionId === 'case-altered')!
      expect(detailAltered.category).toBe('ambiguous')
      expect(detailAltered.commitCount).toBe(0)
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('credits one commit once across two monorepo subdirectory sessions', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-monorepo-'))
    try {
      initRepo(repoDir)
      // Two package subdirectories of ONE repo. `git rev-parse --is-inside-work-tree`
      // is true in both, and `git log --all` returns the same repo-wide commit
      // list from either, so keying groups by the raw subdir path double-credits.
      await writeFile(join(repoDir, 'a.txt'), 'a\n')
      await writeFile(join(repoDir, 'b.txt'), 'b\n')
      commitAt(repoDir, 'feat: shipped once', '2026-01-01T10:30:00Z')

      const subA = join(repoDir, 'packages', 'a')
      const subB = join(repoDir, 'packages', 'b')
      await mkdir(subA, { recursive: true })
      await mkdir(subB, { recursive: true })

      const sessionA = makeSession({ sessionId: 'sub-a', project: 'pkg-a', ...tightWindow, totalCostUSD: 5 })
      const sessionB = makeSession({ sessionId: 'sub-b', project: 'pkg-b', ...broadWindow, totalCostUSD: 3 })

      parseAllSessionsMock.mockResolvedValue([
        { project: 'pkg-a', projectPath: subA, sessions: [sessionA] } as ProjectSummary,
        { project: 'pkg-b', projectPath: subB, sessions: [sessionB] } as ProjectSummary,
      ])

      const summary = await computeYield(range)

      const productive = summary.details.filter(d => d.category === 'productive')
      expect(productive.map(d => d.sessionId)).toEqual(['sub-a'])
      expect(productive[0]!.commitCount).toBe(1)

      const detailB = summary.details.find(d => d.sessionId === 'sub-b')!
      expect(detailB.category).toBe('ambiguous')
      expect(detailB.commitCount).toBe(0)
      expect(summary.ambiguous).toEqual({ cost: 3, sessions: 1 })
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('credits one commit once across two worktrees of one repo', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-worktree-'))
    let wtDir = ''
    try {
      initRepo(repoDir)
      await writeFile(join(repoDir, 'file.txt'), 'hello\n')
      commitAt(repoDir, 'feat: shipped once', '2026-01-01T10:30:00Z')

      // Linked worktree on a different branch, sharing the same object store.
      wtDir = join(repoDir, '..', `${basename(repoDir)}-wt`)
      git(repoDir, ['worktree', 'add', wtDir, '-b', 'feature'])

      const sessionMain = makeSession({ sessionId: 'wt-main', project: 'app', ...tightWindow, totalCostUSD: 5 })
      const sessionLinked = makeSession({ sessionId: 'wt-linked', project: 'app', ...broadWindow, totalCostUSD: 3 })

      parseAllSessionsMock.mockResolvedValue([
        { project: 'app', projectPath: repoDir, sessions: [sessionMain] } as ProjectSummary,
        { project: 'app', projectPath: wtDir, sessions: [sessionLinked] } as ProjectSummary,
      ])

      const summary = await computeYield(range)

      const productive = summary.details.filter(d => d.category === 'productive')
      expect(productive.map(d => d.sessionId)).toEqual(['wt-main'])
      expect(productive[0]!.commitCount).toBe(1)

      const detailLinked = summary.details.find(d => d.sessionId === 'wt-linked')!
      expect(detailLinked.category).toBe('ambiguous')
      expect(detailLinked.commitCount).toBe(0)
    } finally {
      if (wtDir) await rm(wtDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('keeps two genuinely separate repos as independent groups (no over-merge)', async () => {
    const repo1 = await mkdtemp(join(tmpdir(), 'codeburn-yield-sep1-'))
    const repo2 = await mkdtemp(join(tmpdir(), 'codeburn-yield-sep2-'))
    try {
      for (const [dir, name] of [[repo1, 'first'], [repo2, 'second']] as const) {
        initRepo(dir)
        await writeFile(join(dir, 'file.txt'), `${name}\n`)
        commitAt(dir, `feat: ${name}`, '2026-01-01T10:30:00Z')
      }

      // Identical overlapping windows: only correct because the repos are distinct.
      const session1 = makeSession({ sessionId: 'repo1-session', project: 'r1', ...broadWindow, totalCostUSD: 4 })
      const session2 = makeSession({ sessionId: 'repo2-session', project: 'r2', ...broadWindow, totalCostUSD: 4 })

      parseAllSessionsMock.mockResolvedValue([
        { project: 'r1', projectPath: repo1, sessions: [session1] } as ProjectSummary,
        { project: 'r2', projectPath: repo2, sessions: [session2] } as ProjectSummary,
      ])

      const summary = await computeYield(range)

      const productive = summary.details.filter(d => d.category === 'productive')
      expect(productive.map(d => d.sessionId).sort()).toEqual(['repo1-session', 'repo2-session'])
      expect(productive.every(d => d.commitCount === 1)).toBe(true)
      expect(summary.ambiguous).toEqual({ cost: 0, sessions: 0 })
    } finally {
      await rm(repo1, { recursive: true, force: true })
      await rm(repo2, { recursive: true, force: true })
    }
  })
})

describe('yield sessions with no git repository to check', () => {
  it('reports no repository and a repository with no commits as untracked, keeps old history abandoned, and sums to the total', async () => {
    const plainDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-plain-'))
    const cwdDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-cwd-'))
    const emptyRepo = await mkdtemp(join(tmpdir(), 'codeburn-yield-empty-'))
    const oldRepo = await mkdtemp(join(tmpdir(), 'codeburn-yield-old-'))
    try {
      initRepo(emptyRepo)
      initRepo(oldRepo)
      await writeFile(join(oldRepo, 'file.txt'), 'old\n')
      commitAt(oldRepo, 'chore: long before the session', '2025-06-01T10:00:00Z')

      parseAllSessionsMock.mockResolvedValue([
        { project: 'notes', projectPath: plainDir, sessions: [makeSession({ sessionId: 'plain', totalCostUSD: 4 })] },
        { project: 'gone', projectPath: join(plainDir, 'deleted'), sessions: [makeSession({ sessionId: 'gone', totalCostUSD: 2 })] },
        { project: 'app', projectPath: emptyRepo, sessions: [makeSession({ sessionId: 'empty-repo', totalCostUSD: 3 })] },
        { project: 'old', projectPath: oldRepo, sessions: [makeSession({ sessionId: 'old-repo', totalCostUSD: 5 })] },
      ] as ProjectSummary[])

      const summary = await computeYield(range)
      const category = (id: string) => summary.details.find(d => d.sessionId === id)!.category

      expect(category('plain')).toBe('untracked')
      expect(category('gone')).toBe('untracked')
      expect(category('empty-repo')).toBe('untracked')
      expect(category('old-repo')).toBe('abandoned')
      expect(summary.untracked).toMatchObject({ cost: 9, sessions: 3 })
      expect(summary.abandoned).toMatchObject({ cost: 5, sessions: 1 })

      const buckets = [summary.productive, summary.reverted, summary.abandoned, summary.ambiguous, summary.untracked]
      expect(buckets.reduce((sum, b) => sum + b.cost, 0)).toBe(summary.total.cost)
      expect(buckets.reduce((sum, b) => sum + b.sessions, 0)).toBe(summary.total.sessions)
      expect(summary.total).toEqual({ cost: 14, sessions: 4 })
    } finally {
      for (const dir of [plainDir, cwdDir, emptyRepo, oldRepo]) await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('yield git listings', () => {
  it('reads a main branch whose commit list is larger than 1 MB', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-long-'))
    try {
      initRepo(repoDir)
      // 30,000 commits: `git log --format=%H` alone prints about 1.2 MB.
      const start = Date.parse('2024-01-01T00:00:00Z') / 1000
      const stream = Array.from({ length: 30_000 }, (_, i) =>
        `commit refs/heads/main\ncommitter T <t@example.com> ${start + i * 60} +0000\ndata 1\nx\n`).join('')
      execFileSync('git', ['fast-import', '--quiet'], { cwd: repoDir, input: stream })
      git(repoDir, ['reset', '-q', '--hard', 'main'])
      git(repoDir, ['switch', '-q', '-c', 'feature'])
      await writeFile(join(repoDir, 'feature.txt'), 'feature\n')
      commitAt(repoDir, 'feat: before the window', '2025-12-20T10:00:00Z')
      git(repoDir, ['switch', '-q', 'main'])
      // The session's only commit is a merge: no patch of its own, so only
      // the ancestor list can show it is on main.
      git(repoDir, ['merge', '--no-ff', '-q', '-m', 'merge feature', 'feature'], {
        GIT_AUTHOR_DATE: '2026-01-01T10:30:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T10:30:00Z',
      })

      parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repoDir, sessions: [makeSession({ sessionId: 'merger' })] } as ProjectSummary])
      const summary = await computeYield(range)
      expect(summary.details[0]).toMatchObject({ sessionId: 'merger', category: 'productive', commitCount: 1 })
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  }, 60_000)

  /**
   * A blobless clone whose remote is an ext:: script that leaves a marker:
   * any fetch git attempts runs it. `promisor` replaces the clone's own
   * partial-clone settings; `wrapper` puts a git first on PATH that drops
   * GIT_NO_LAZY_FETCH (as older git ignores it) and, with `hideConfig`, hides
   * every `git config` answer, so only the transport block stands in the way.
   */
  async function partialClone(opts: { promisor?: string; wrapper?: boolean; hideConfig?: boolean } = {}): Promise<{ category: string; transportRan: boolean }> {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-partial-'))
    const path = process.env.PATH
    try {
      const source = join(root, 'source')
      const clone = join(root, 'clone')
      const marker = join(root, 'transport-ran')
      await mkdir(source)
      initRepo(source)
      git(source, ['config', 'uploadpack.allowFilter', 'true'])
      await writeFile(join(source, 'f.txt'), 'one\n')
      commitAt(source, 'chore: base', '2025-06-01T10:00:00Z')
      git(source, ['switch', '-q', '-c', 'topic'])
      await writeFile(join(source, 'f.txt'), 'two on a branch\n')
      commitAt(source, 'feat: same subject', '2026-01-01T10:20:00Z')
      git(source, ['switch', '-q', 'main'])
      await writeFile(join(source, 'f.txt'), 'two\n')
      commitAt(source, 'feat: same subject', '2026-01-01T10:30:00Z')
      await writeFile(join(source, 'f.txt'), 'three\n')
      commitAt(source, 'chore: later', '2026-01-01T10:40:00Z')
      git(root, ['clone', '-q', '--filter=blob:none', `file://${source}`, clone])
      const transport = join(root, 'transport.sh')
      await writeFile(transport, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 })
      git(clone, ['config', 'protocol.ext.allow', 'always'])
      git(clone, ['config', 'remote.origin.url', `ext::${transport}`])
      if (opts.promisor) {
        for (const key of ['extensions.partialclone', 'remote.origin.partialclonefilter']) {
          if (git(clone, ['config', '--list']).includes(`${key}=`)) git(clone, ['config', '--unset', key])
        }
        git(clone, ['config', 'remote.origin.promisor', opts.promisor])
      }
      await rm(source, { recursive: true, force: true })
      if (opts.wrapper) {
        const bin = join(root, 'bin')
        await mkdir(bin)
        const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim()
        const hide = opts.hideConfig ? 'for a in "$@"; do [ "$a" = config ] && exit 1; done\n' : ''
        await writeFile(join(bin, 'git'), `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\n${hide}exec '${realGit}' "$@"\n`, { mode: 0o755 })
        process.env.PATH = `${bin}:${path}`
      }

      parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: clone, sessions: [makeSession({ sessionId: 'partial' })] } as ProjectSummary])
      const summary = await computeYield(range)
      return { category: summary.details[0]!.category, transportRan: existsSync(marker) }
    } finally {
      process.env.PATH = path
      await rm(root, { recursive: true, force: true })
    }
  }

  it('never fetches into a partial clone whose remote is gone, and still judges a commit on main', async () => {
    expect(await partialClone()).toEqual({ category: 'productive', transportRan: false })
  })

  it('knows a partial clone by any true promisor value, even where git ignores GIT_NO_LAZY_FETCH', async () => {
    expect(await partialClone({ promisor: 'yes', wrapper: true })).toEqual({ category: 'productive', transportRan: false })
    expect(await partialClone({ promisor: '1', wrapper: true })).toEqual({ category: 'productive', transportRan: false })
  })

  it('runs no transport even when a partial clone goes unrecognised and git ignores GIT_NO_LAZY_FETCH', async () => {
    expect((await partialClone({ wrapper: true, hideConfig: true })).transportRan).toBe(false)
  })

  it('reports a session untracked, not productive or abandoned, when git cannot list the history', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-broken-'))
    try {
      initRepo(repoDir)
      for (const iso of ['2025-06-01T09:00:00Z', '2025-06-02T09:00:00Z', '2026-01-01T10:30:00Z']) {
        await writeFile(join(repoDir, 'file.txt'), `${iso}\n`)
        commitAt(repoDir, iso, iso)
      }
      // A missing old object: the tip still resolves, a full history walk fails.
      const root = git(repoDir, ['rev-list', '--max-parents=0', 'HEAD'])
      await rm(join(repoDir, '.git', 'objects', root.slice(0, 2), root.slice(2)))

      parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repoDir, sessions: [makeSession({ sessionId: 'unreadable' })] } as ProjectSummary])
      const summary = await computeYield(range)
      expect(summary.details[0]).toMatchObject({ sessionId: 'unreadable', category: 'untracked' })
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })
})

describe('yield R6: a session whose own folder has no history is judged where it worked', () => {
  const dirs: string[] = []
  type Tool = { tool: string; file?: string; command?: string; commits?: string[]; printed?: string[] }
  const worked = (calls: Array<[string, Tool[]]>): Partial<SessionSummary> => ({
    turns: [{
      userMessage: 'work', timestamp: calls[0]![0], sessionId: 's', category: 'coding', retries: 0, hasEdits: true,
      assistantCalls: calls.map(([timestamp, tools]) => ({ provider: 'claude', timestamp, toolSequence: tools.map(t => [t]) })),
    }] as unknown as SessionSummary['turns'],
  })
  const commitCmd = (dir: string, subject: string) => `git -C ${dir} add -A && git -C ${dir} commit -m "${subject}"`
  const heredocCmd = (dir: string, subject: string) => `cd ${dir} && git commit -m "$(cat <<'EOF'\n${subject}\n\nBody line.\nEOF\n)"`

  async function setup(): Promise<{ start: string; target: string }> {
    const start = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-start-'))
    const target = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-target-'))
    dirs.push(start, target)
    initRepo(start)
    initRepo(target)
    await writeFile(join(target, 'base.txt'), 'base\n')
    commitAt(target, 'chore: base', '2025-06-01T09:00:00Z')
    return { start, target }
  }
  async function commitIn(dir: string, file: string, subject: string, iso: string): Promise<void> {
    await writeFile(join(dir, file), `${subject}\n`)
    commitAt(dir, subject, iso)
  }
  async function run(projects: Array<{ projectPath: string | undefined; sessions: SessionSummary[] }>) {
    parseAllSessionsMock.mockResolvedValue(projects.map(p => ({ project: 'app', ...p })) as unknown as ProjectSummary[])
    const summary = await computeYield(range)
    return { summary, category: (id: string) => summary.details.find(d => d.sessionId === id)!.category }
  }

  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  it('(E1) credits the commit whose subject matches a git commit it ran there, -m or here-document', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'a.txt', 'feat: plain message', '2026-01-01T10:31:00Z')
    await commitIn(target, 'b.txt', 'feat: heredoc message', '2026-01-01T10:41:00Z')
    const plain = makeSession({ sessionId: 'plain', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: plain message') }]]]) })
    const heredoc = makeSession({ sessionId: 'heredoc', ...worked([['2026-01-01T10:40:30.000Z', [{ tool: 'Bash', command: heredocCmd(target, 'feat: heredoc message') }]]]) })
    const { summary, category } = await run([{ projectPath: start, sessions: [plain, heredoc] }])

    expect(category('plain')).toBe('productive')
    expect(category('heredoc')).toBe('productive')
    expect(summary.details.find(d => d.sessionId === 'plain')!.commitCount).toBe(1)
  })

  it('(E1) reads a git commit past git\'s own options, -C ones relative to earlier ones, and a --git-dir commit as one in no known folder', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'a.txt', 'feat: with config', '2026-01-01T10:31:00Z')
    await commitIn(target, 'b.txt', 'feat: chained dirs', '2026-01-01T10:41:00Z')
    const configured = makeSession({ sessionId: 'configured', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} -c commit.gpgsign=false commit -m "feat: with config"` }]]]) })
    const chained = makeSession({ sessionId: 'chained', ...worked([['2026-01-01T10:40:30.000Z', [{ tool: 'Bash', command: `git --no-pager -C ${dirname(target)} -C ${basename(target)} commit -m "feat: chained dirs"` }]]]) })
    const { summary, category } = await run([{ projectPath: start, sessions: [configured, chained] }])
    expect(category('configured')).toBe('productive')
    expect(category('chained')).toBe('productive')

    const gitDir = makeSession({ sessionId: 'git-dir', ...worked([['2026-01-01T12:00:00.000Z', [{ tool: 'Bash', command: `git --git-dir=${target}/.git commit -m "feat: never made"` }]]]) })
    const alone = await run([{ projectPath: start, sessions: [gitDir] }])
    expect(alone.summary.details[0]).toMatchObject({ category: 'untracked', reason: 'commit-not-found' })
    expect(summary.details.find(d => d.sessionId === 'chained')!.commitCount).toBe(1)
  })

  it('(E2) credits a commit in its window that changes a file it edited there', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'edited.txt', 'feat: someone committed it', '2026-01-01T10:45:00Z')
    const editor = makeSession({ sessionId: 'editor', ...worked([['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'edited.txt') }]]]) })
    const { category } = await run([{ projectPath: undefined, sessions: [editor] }])

    expect(category('editor')).toBe('productive')
  })

  it('gives a root in a plain folder the verdict of commits credited to a subagent redirected from another group', async () => {
    const { start, target } = await setup()
    const plain = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-plain-'))
    dirs.push(plain)
    await commitIn(target, 'k.txt', 'feat: credited elsewhere', '2026-01-01T10:31:00Z')
    const sub = (id: string, extra: Partial<SessionSummary>) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: 'plain-root',
      lineage: { parentSessionId: 'plain-root', role: 'child', evidence: 'provider-recorded' }, ...extra,
    })
    const root = makeSession({ sessionId: 'plain-root' })
    const worker = sub('agent-k', worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: credited elsewhere') }]]]))
    const { category } = await run([
      { projectPath: plain, sessions: [root] },
      { projectPath: start, sessions: [worker] },
    ])

    expect(category('agent-k')).toBe('productive')
    expect(category('plain-root')).toBe('productive')
  })

  it('gives a root in a plain folder the family verdict across repositories, abandoned when nothing merged, untracked with no commits', async () => {
    const { start, target } = await setup()
    const second = (await setup()).target
    const plain = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-plain-'))
    dirs.push(plain)
    await commitIn(target, 'm1.txt', 'feat: shipped in the first', '2026-01-01T10:31:00Z')
    await commitIn(second, 'm2.txt', 'feat: shipped in the second', '2026-01-01T10:41:00Z')
    git(second, ['switch', '-q', '-c', 'never-merged'])
    await commitIn(second, 'm3.txt', 'feat: parked here', '2026-01-01T10:51:00Z')
    git(second, ['switch', '-q', 'main'])
    const sub = (id: string, parent: string, tools: Array<[string, Array<{ tool: string; command?: string }>]>) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: parent,
      lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' }, ...worked(tools),
    })
    const { category } = await run([
      { projectPath: plain, sessions: [makeSession({ sessionId: 'two-repos' }), makeSession({ sessionId: 'parked-root' }), makeSession({ sessionId: 'empty-root' })] },
      { projectPath: start, sessions: [
        sub('agent-first', 'two-repos', [['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: shipped in the first') }]]]),
        sub('agent-second', 'two-repos', [['2026-01-01T10:40:30.000Z', [{ tool: 'Bash', command: commitCmd(second, 'feat: shipped in the second') }]]]),
        sub('agent-parked', 'parked-root', [['2026-01-01T10:50:30.000Z', [{ tool: 'Bash', command: commitCmd(second, 'feat: parked here') }]]]),
        sub('agent-idle', 'empty-root', [['2026-01-01T12:00:00.000Z', [{ tool: 'Bash', command: `git -C ${target} status` }]]]),
      ] },
    ])

    expect(category('agent-first')).toBe('productive')
    expect(category('agent-second')).toBe('productive')
    expect(category('two-repos')).toBe('productive')
    expect(category('agent-parked')).toBe('abandoned')
    expect(category('parked-root')).toBe('abandoned')
    expect(category('agent-idle')).toBe('untracked')
    expect(category('empty-root')).toBe('untracked')
  })

  it('(E1) takes the nearest commit after the call, and gives a commit only to the session whose call is nearest before it', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'n1.txt', 'feat: same subject', '2026-01-01T10:31:00Z')
    await commitIn(target, 'once.txt', 'feat: once', '2026-01-01T10:32:00Z')
    git(target, ['switch', '-q', '-c', 'never-merged'])
    await commitIn(target, 'n2.txt', 'feat: same subject', '2026-01-01T10:35:00Z')
    git(target, ['switch', '-q', 'main'])
    const caller = (id: string, at: string, subject: string) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command: commitCmd(target, subject) }]]]) })
    const { summary, category } = await run([{ projectPath: start, sessions: [
      caller('first', '2026-01-01T10:30:00.000Z', 'feat: same subject'),
      caller('second', '2026-01-01T10:34:00.000Z', 'feat: same subject'),
      caller('early', '2026-01-01T10:30:40.000Z', 'feat: once'),
      caller('nearest', '2026-01-01T10:31:30.000Z', 'feat: once'),
    ] }])

    expect(category('first')).toBe('productive')
    expect(category('second')).toBe('abandoned')
    expect(category('nearest')).toBe('productive')
    expect(category('early')).toBe('untracked')
    // Three commits, each credited to exactly one session.
    expect(summary.details.reduce((sum, d) => sum + d.commitCount, 0)).toBe(3)
  })

  it('(E1) is not evidence when the commit call itself failed, and is when something after it failed', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'h1.txt', 'feat: hook rejected', '2026-01-01T10:31:00Z')
    await commitIn(target, 'h2.txt', 'feat: tests failed after', '2026-01-01T10:41:00Z')
    const flagged = (id: string, at: string, command: string): SessionSummary => makeSession({
      sessionId: id,
      turns: [{
        userMessage: 'work', timestamp: at, sessionId: id, category: 'coding', retries: 0, hasEdits: false,
        assistantCalls: [{ provider: 'claude', timestamp: at, toolErrors: 1, toolSequence: [[{ tool: 'Bash', command }]] }],
      }] as unknown as SessionSummary['turns'],
    })
    const { category } = await run([{ projectPath: start, sessions: [
      flagged('rejected', '2026-01-01T10:30:30.000Z', commitCmd(target, 'feat: hook rejected')),
      flagged('tested', '2026-01-01T10:40:30.000Z', `${commitCmd(target, 'feat: tests failed after')} && npm test`),
    ] }])

    expect(category('rejected')).toBe('untracked')
    expect(category('tested')).toBe('productive')
  })

  it('(E2) gives a commit to the session that edited the largest share of its files, to no one on a tie, never one held through E1', async () => {
    const { target } = await setup()
    for (const f of ['a.txt', 'b.txt']) await writeFile(join(target, f), 'x\n')
    commitAt(target, 'feat: a and b', '2026-01-01T10:45:00Z')
    for (const f of ['c.txt', 'd.txt']) await writeFile(join(target, f), 'x\n')
    commitAt(target, 'feat: c and d', '2026-01-01T10:46:00Z')
    await commitIn(target, 'e.txt', 'feat: e', '2026-01-01T10:50:00Z')
    const editor = (id: string, files: string[]) => makeSession({ sessionId: id, ...worked([['2026-01-01T10:20:00.000Z', files.map(f => ({ tool: 'Edit', file: join(target, f) }))]]) })
    const committer = makeSession({ sessionId: 'committer', ...worked([['2026-01-01T10:49:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: e') }]]]) })
    const { summary, category } = await run([{ projectPath: undefined, sessions: [
      editor('wide', ['a.txt', 'b.txt']), editor('narrow', ['a.txt']),
      editor('tie-1', ['c.txt', 'd.txt']), editor('tie-2', ['c.txt', 'd.txt']),
      committer, editor('e-editor', ['e.txt']),
    ] }])

    expect(category('wide')).toBe('productive')
    expect(category('narrow')).toBe('untracked')
    expect(category('tie-1')).toBe('untracked')
    expect(category('tie-2')).toBe('untracked')
    expect(category('committer')).toBe('productive')
    expect(category('e-editor')).toBe('untracked')
    expect(summary.details.reduce((sum, d) => sum + d.commitCount, 0)).toBe(2)
  })

  it('looks up the repository of a folder once per run', async () => {
    const { target } = await setup()
    await mkdir(join(target, 'deep', 'er'), { recursive: true })
    const reads = Array.from({ length: 200 }, (_, i) => ({ tool: 'Edit', file: join(target, 'deep', 'er', `f${i % 3}.txt`) }))
    const counted = vi.mocked(fs.existsSync)
    counted.mockClear()
    await run([{ projectPath: undefined, sessions: [makeSession({ sessionId: 'many', ...worked([['2026-01-01T10:20:00.000Z', reads]]) })] }])

    expect(counted.mock.calls.length).toBeLessThan(20)
  })

  it('(R6a) counts files it read as votes for where it worked, never as evidence for a commit', async () => {
    const { start, target } = await setup()
    const other = (await setup()).target
    await commitIn(target, 'read-1.txt', 'feat: parent shipped', '2026-01-01T10:31:00Z')
    await commitIn(target, 'read-2.txt', 'feat: touches what was read', '2026-01-01T10:45:00Z')
    git(other, ['switch', '-q', '-c', 'never-merged'])
    await commitIn(other, 'parked.txt', 'feat: parked', '2026-01-01T10:51:00Z')
    git(other, ['switch', '-q', 'main'])
    const child = (id: string, tools: Array<[string, Tool[]]>) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: 'reader-parent',
      lineage: { parentSessionId: 'reader-parent', role: 'child', evidence: 'provider-recorded' }, ...worked(tools),
    })
    const reads = ['read-1.txt', 'read-2.txt', 'base.txt'].map(f => ({ tool: 'Read', file: join(target, f) }))
    const { category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'reader-parent', firstTimestamp: '2026-01-01T10:20:00.000Z', lastTimestamp: '2026-01-01T10:35:00.000Z' })] },
      { projectPath: start, sessions: [
        child('parker', [['2026-01-01T10:50:30.000Z', [{ tool: 'Bash', command: commitCmd(other, 'feat: parked') }]]]),
        child('reader', [['2026-01-01T10:40:00.000Z', [...reads, { tool: 'Bash', command: `git -C ${other} status` }]]]),
      ] },
      { projectPath: undefined, sessions: [makeSession({ sessionId: 'lone-reader', ...worked([['2026-01-01T10:40:00.000Z', [{ tool: 'Read', file: join(target, 'read-2.txt') }]]]) })] },
    ])

    expect(category('parker')).toBe('abandoned')
    expect(category('reader')).toBe('productive')
    expect(category('lone-reader')).toBe('untracked')
  })

  it('(R6b) ties a commit made in a folder that no longer exists to the one repository this run reads that holds it', async () => {
    const { start, target } = await setup()
    const second = (await setup()).target
    const unread = (await setup()).target
    const gone = join(start, 'removed-worktree')
    await commitIn(target, 'w1.txt', 'feat: from a removed worktree', '2026-01-01T10:31:00Z')
    await commitIn(target, 'w2.txt', 'feat: in two repositories', '2026-01-01T10:41:00Z')
    await commitIn(second, 'w3.txt', 'feat: in two repositories', '2026-01-01T10:41:00Z')
    await commitIn(unread, 'w4.txt', 'feat: only where nobody worked', '2026-01-01T10:51:00Z')
    const inGone = (id: string, at: string, subject: string) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command: `cd ${gone} && git commit -m "${subject}"` }]]]) })
    const { summary, category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: second, sessions: [makeSession({ sessionId: 'host-2', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: gone, sessions: [
        inGone('tied', '2026-01-01T10:30:30.000Z', 'feat: from a removed worktree'),
        inGone('two-repos', '2026-01-01T10:40:30.000Z', 'feat: in two repositories'),
        inGone('not-read', '2026-01-01T10:50:30.000Z', 'feat: only where nobody worked'),
      ] },
    ])

    expect(category('tied')).toBe('productive')
    expect(summary.details.find(d => d.sessionId === 'tied')!.commitCount).toBe(1)
    expect(category('two-repos')).toBe('untracked')
    expect(category('not-read')).toBe('untracked')
  })

  it('(R6c) finds a commit of a removed worktree whose branch was deleted, only where the session or its family worked', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'linked')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-branch', worktree])
    await commitIn(worktree, 'lost.txt', 'feat: made in a removed worktree', '2026-01-01T10:31:00Z')
    await commitIn(worktree, 'read.txt', 'feat: by a session that read there', '2026-01-01T10:41:00Z')
    await commitIn(worktree, 'stray.txt', 'feat: by a session with no tie there', '2026-01-01T10:51:00Z')
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-branch'])
    const inGone = (at: string, subject: string, extra: Tool[] = []) => worked([[at, [...extra, { tool: 'Bash', command: `cd ${worktree} && git commit -m "${subject}"` }]]])
    const { summary, category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: worktree, sessions: [
        makeSession({ sessionId: 'lost', isSidechain: true, parentSessionId: 'host', lineage: { parentSessionId: 'host', role: 'child', evidence: 'provider-recorded' }, ...inGone('2026-01-01T10:30:30.000Z', 'feat: made in a removed worktree') }),
        makeSession({ sessionId: 'reader', ...inGone('2026-01-01T10:40:30.000Z', 'feat: by a session that read there', [{ tool: 'Read', file: join(target, 'base.txt') }]) }),
        makeSession({ sessionId: 'stray', ...inGone('2026-01-01T10:50:30.000Z', 'feat: by a session with no tie there') }),
      ] },
    ])

    const row = (id: string) => summary.details.find(d => d.sessionId === id)!
    expect(row('lost')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
    expect(row('reader')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
    expect(row('stray')).toMatchObject({ category: 'untracked', reason: 'commit-not-found' })
  })

  it('(R6c) judges an unreachable commit productive when its patch was squash-merged to main under a new subject', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'squashed')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-squash', worktree])
    await commitIn(worktree, 'feature.txt', 'feat: work in a worktree', '2026-01-01T10:31:00Z')
    await commitIn(target, 'main-moved.txt', 'chore: main moved on', '2026-01-01T10:40:00Z')
    git(target, ['merge', '-q', '--squash', 'wt-squash'])
    git(target, ['commit', '-q', '-m', 'Ship the feature (#5)'], { GIT_AUTHOR_DATE: '2026-01-01T11:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T11:00:00Z' })
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-squash'])
    const { category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: worktree, sessions: [makeSession({ sessionId: 'squashed', isSidechain: true, parentSessionId: 'host', lineage: { parentSessionId: 'host', role: 'child', evidence: 'provider-recorded' }, ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `cd ${worktree} && git commit -m "feat: work in a worktree"` }]]]) })] },
    ])

    expect(category('squashed')).toBe('productive')
  })

  it('(R6c) finds an amended-away commit where a session worked, and judges it shipped when its patch reached main', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'amend.txt', 'feat: first wording', '2026-01-01T10:31:00Z')
    git(target, ['commit', '-q', '--amend', '-m', 'feat: second wording'], { GIT_COMMITTER_DATE: '2026-01-01T10:33:00Z' })
    git(target, ['reflog', 'expire', '--expire=now', '--all'])
    const s = makeSession({ sessionId: 'amended', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: first wording') }]]]) })
    const { category } = await run([{ projectPath: start, sessions: [s] }])

    expect(category('amended')).toBe('productive')
  })

  it('(R7) says why each untracked session could not be judged, and the reasons sum to the untracked bucket', async () => {
    const { start, target } = await setup()
    const plain = await mkdtemp(join(tmpdir(), 'codeburn-yield-r7-plain-'))
    const broken = (await setup()).target
    dirs.push(plain)
    for (const iso of ['2025-06-02T09:00:00Z', '2026-01-01T10:30:00Z']) await commitIn(broken, 'file.txt', iso, iso)
    const root = git(broken, ['rev-list', '--max-parents=0', 'HEAD'])
    await rm(join(broken, '.git', 'objects', root.slice(0, 2), root.slice(2)))
    const at = '2026-01-01T10:20:00.000Z'
    const session = (id: string, cost: number, tools: Tool[] = []) => makeSession({ sessionId: id, totalCostUSD: cost, ...(tools.length ? worked([[at, tools]]) : {}) })
    const { summary } = await run([
      { projectPath: broken, sessions: [session('unreadable', 1)] },
      { projectPath: undefined, sessions: [session('no-folder', 2)] },
      { projectPath: plain, sessions: [
        session('commit-not-found', 4, [{ tool: 'Bash', command: commitCmd(target, 'feat: never made') }]),
        session('not-committed', 8, [{ tool: 'Edit', file: join(target, 'base.txt') }]),
        session('outside-git', 16, [{ tool: 'Write', file: join(plain, 'notes.md') }]),
        session('folder-gone', 256, [{ tool: 'Write', file: join(plain, 'notes.md') }, { tool: 'Edit', file: join(plain, 'removed', 'a.ts') }]),
        session('no-edits', 32, [{ tool: 'Read', file: join(plain, 'notes.md') }]),
        session('idle', 64),
      ] },
      { projectPath: start, sessions: [session('empty-repo', 128, [{ tool: 'Edit', file: join(start, 'draft.txt') }])] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    for (const id of ['unreadable', 'no-folder', 'commit-not-found', 'not-committed', 'folder-gone', 'outside-git', 'no-edits']) {
      expect(row(id)).toMatchObject({ category: 'untracked', reason: id })
      expect(row(id)).not.toHaveProperty('basis')
    }
    expect(row('idle').reason).toBe('no-edits')
    expect(row('empty-repo').reason).toBe('outside-git')
    const reasons = Object.values(summary.untracked.reasons!)
    expect(reasons.reduce((sum, r) => sum + r.cost, 0)).toBe(summary.untracked.cost)
    expect(reasons.reduce((sum, r) => sum + r.sessions, 0)).toBe(summary.untracked.sessions)
    expect(summary.untracked.reasons!['no-edits']).toEqual({ cost: 96, sessions: 2 })
  })

  it('(R4d) judges a commit of a removed multi-commit worktree branch productive when the branch was squash-merged', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'multi')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-multi', worktree])
    await commitIn(worktree, 'one.txt', 'feat: first step', '2026-01-01T10:31:00Z')
    await commitIn(worktree, 'two.txt', 'feat: second step', '2026-01-01T10:35:00Z')
    await commitIn(target, 'main-moved.txt', 'chore: main moved on', '2026-01-01T10:40:00Z')
    git(target, ['merge', '-q', '--squash', 'wt-multi'])
    git(target, ['commit', '-q', '-m', 'Ship both steps (#6)'], { GIT_AUTHOR_DATE: '2026-01-01T11:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T11:00:00Z' })
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-multi'])
    const { category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: worktree, sessions: [makeSession({ sessionId: 'first-step', isSidechain: true, parentSessionId: 'host', lineage: { parentSessionId: 'host', role: 'child', evidence: 'provider-recorded' }, ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `cd ${worktree} && git commit -m "feat: first step"` }]]]) })] },
    ])

    expect(category('first-step')).toBe('productive')
  })

  it('(R6c) leaves a helper whose only commit is stranded untracked even when its family shipped', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'stranded')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-stranded', worktree])
    await commitIn(worktree, 'stranded.txt', 'feat: never merged', '2026-01-01T10:31:00Z')
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-stranded'])
    await commitIn(target, 'parent.txt', 'feat: parent shipped', '2026-01-01T09:10:00Z')
    const { summary, category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2026-01-01T09:00:00.000Z', lastTimestamp: '2026-01-01T09:00:00.000Z' })] },
      { projectPath: worktree, sessions: [makeSession({ sessionId: 'helper', isSidechain: true, parentSessionId: 'host', lineage: { parentSessionId: 'host', role: 'child', evidence: 'provider-recorded' }, ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `cd ${worktree} && git commit -m "feat: never merged"` }]]]) })] },
    ])

    expect(category('host')).toBe('productive')
    expect(summary.details.find(d => d.sessionId === 'helper')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
  })

  it('(R6c) makes no unreachable search in a repository that borrows objects from another', async () => {
    const { start, target } = await setup()
    const lender = (await setup()).target
    await commitIn(target, 'amend.txt', 'feat: first wording', '2026-01-01T10:31:00Z')
    git(target, ['commit', '-q', '--amend', '-m', 'feat: second wording'], { GIT_COMMITTER_DATE: '2026-01-01T10:33:00Z' })
    git(target, ['reflog', 'expire', '--expire=now', '--all'])
    await writeFile(join(target, '.git', 'objects', 'info', 'alternates'), `${join(lender, '.git', 'objects')}\n`)
    const s = makeSession({ sessionId: 'borrowing', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: first wording') }]]]) })
    const { category } = await run([{ projectPath: start, sessions: [s] }])

    expect(category('borrowing')).toBe('untracked')
  })

  it('(R7) says commit-not-found only after every repository was searched, and never for a failed commit call', async () => {
    const { target } = await setup()
    const second = (await setup()).target
    const plain = await mkdtemp(join(tmpdir(), 'codeburn-yield-r7-search-'))
    dirs.push(plain)
    await commitIn(second, 'x.txt', 'feat: made in the other repository', '2026-01-01T10:31:00Z')
    const elsewhere = makeSession({ sessionId: 'elsewhere', ...worked([['2026-01-01T10:30:30.000Z', [
      { tool: 'Edit', file: join(target, 'base.txt') }, { tool: 'Edit', file: join(target, 'more.txt') },
      { tool: 'Bash', command: commitCmd(second, 'feat: made in the other repository') },
    ]]]) })
    const failedOnly = makeSession({
      sessionId: 'failed-only',
      turns: [{
        userMessage: 'work', timestamp: '2026-01-01T10:40:00.000Z', sessionId: 'failed-only', category: 'coding', retries: 0, hasEdits: false,
        assistantCalls: [{ provider: 'claude', timestamp: '2026-01-01T10:40:00.000Z', toolErrors: 1, toolSequence: [[{ tool: 'Bash', command: commitCmd(target, 'feat: hook said no') }]] }],
      }] as unknown as SessionSummary['turns'],
    })
    const { summary } = await run([
      { projectPath: second, sessions: [makeSession({ sessionId: 'second-host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: plain, sessions: [elsewhere, failedOnly] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('elsewhere')).toMatchObject({ category: 'untracked', reason: 'not-committed' })
    expect(row('failed-only')).toMatchObject({ category: 'untracked', reason: 'no-edits' })
  })

  it('(R7) does not call a session started in the home folder no-folder when its calls name paths', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'codeburn-yield-r7-home-'))
    dirs.push(plain)
    const { summary } = await run([{ projectPath: homedir(), sessions: [makeSession({ sessionId: 'from-home', ...worked([['2026-01-01T10:30:00.000Z', [{ tool: 'Write', file: join(plain, 'notes.md') }]]]) })] }])

    expect(summary.details[0]).toMatchObject({ category: 'untracked', reason: 'outside-git' })
  })

  it('(E1) matches `git commit --amend` with no message by the subject of the previous commit call there', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'draft.txt', 'feat: draft then amend', '2026-01-01T10:31:00Z')
    await writeFile(join(target, 'draft.txt'), 'amended\n')
    git(target, ['add', '.'])
    git(target, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-01-01T10:36:00Z' })
    const s = makeSession({ sessionId: 'amender', ...worked([
      ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: draft then amend') }]],
      ['2026-01-01T10:35:30.000Z', [{ tool: 'Bash', command: `git -C ${target} add -A && git -C ${target} commit --amend --no-edit` }]],
    ]) })
    const { summary, category } = await run([{ projectPath: start, sessions: [s] }])

    expect(category('amender')).toBe('productive')
    expect(summary.details[0]!.commitCount).toBe(1)
  })

  it('(E1) gives an amend with no message the subject of the last commit call that did not fail', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'draft.txt', 'feat: kept subject', '2026-01-01T10:31:00Z')
    await writeFile(join(target, 'more.txt'), 'more\n')
    git(target, ['add', '.'])
    git(target, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-01-01T10:36:00Z' })
    const s = makeSession({ sessionId: 'amender', ...worked([
      ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: kept subject') }]],
      ['2026-01-01T10:33:00.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: hook said no') }]],
      ['2026-01-01T10:35:30.000Z', [{ tool: 'Bash', command: `git -C ${target} add -A && git -C ${target} commit --amend --no-edit` }]],
    ]) })
    s.turns[0]!.assistantCalls[1]!.toolErrors = 1
    const { category } = await run([{ projectPath: start, sessions: [s] }])

    expect(category('amender')).toBe('productive')
  })

  it('(E2) needs at least half of the commit files to be files it edited', async () => {
    const { target } = await setup()
    await writeFile(join(target, 'shared.txt'), 'shared\n')
    await writeFile(join(target, 'theirs-1.txt'), 'theirs\n')
    await writeFile(join(target, 'theirs-2.txt'), 'theirs\n')
    commitAt(target, 'feat: another session, touching a shared file', '2026-01-01T10:45:00Z')
    const editor = makeSession({ sessionId: 'shared-editor', ...worked([['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'shared.txt') }]]]) })
    const { category } = await run([{ projectPath: undefined, sessions: [editor] }])

    expect(category('shared-editor')).toBe('untracked')
  })

  it('(E2) counts a rename as its old and its new path', async () => {
    const { target } = await setup()
    await writeFile(join(target, 'kept.txt'), 'kept\n')
    await writeFile(join(target, 'old-name.txt'), 'same content\n')
    commitAt(target, 'chore: files to change', '2025-12-01T09:00:00Z')
    await writeFile(join(target, 'kept.txt'), 'kept, edited\n')
    git(target, ['mv', 'old-name.txt', 'new-name.txt'])
    commitAt(target, 'feat: edit and rename', '2026-01-01T10:45:00Z')
    const editor = makeSession({ sessionId: 'rename-editor', ...worked([['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'kept.txt') }]]]) })
    const { category } = await run([{ projectPath: undefined, sessions: [editor] }])

    // kept.txt, old-name.txt and new-name.txt: one of three is not half.
    expect(category('rename-editor')).toBe('untracked')
  })

  it('never credits on timing alone, and absence of evidence stays untracked, not abandoned', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'c.txt', 'feat: someone else', '2026-01-01T10:31:00Z')
    const s = makeSession({ sessionId: 'nearby', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: a different subject') }]]]) })
    const late = makeSession({ sessionId: 'too-late', ...worked([['2026-01-01T10:00:00.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: someone else') }]]]) })
    const { category } = await run([{ projectPath: start, sessions: [s, late] }])

    expect(category('nearby')).toBe('untracked')
    expect(category('too-late')).toBe('untracked')
  })

  it('judges a credited commit that never reached main as abandoned', async () => {
    const { start, target } = await setup()
    git(target, ['switch', '-q', '-c', 'never-merged'])
    await commitIn(target, 'd.txt', 'feat: parked', '2026-01-01T10:31:00Z')
    git(target, ['switch', '-q', 'main'])
    const s = makeSession({ sessionId: 'parked', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: parked') }]]]) })
    const { category } = await run([{ projectPath: start, sessions: [s] }])

    expect(category('parked')).toBe('abandoned')
  })

  it('gives a located member without evidence the family verdict in that repository only; an unlocated subagent stays untracked', async () => {
    const { start, target } = await setup()
    const other = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-other-'))
    dirs.push(other)
    initRepo(other)
    await commitIn(other, 'o.txt', 'chore: other repo', '2025-06-01T09:00:00Z')
    await commitIn(target, 'e.txt', 'feat: parent shipped', '2026-01-01T10:31:00Z')
    const child = (id: string, extra: Partial<SessionSummary>) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: 'parent',
      lineage: { parentSessionId: 'parent', role: 'child', evidence: 'provider-recorded' }, ...extra,
    })
    const parent = makeSession({ sessionId: 'parent', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: parent shipped') }]]]) })
    const sameRepo = child('agent-same', worked([['2026-01-01T12:00:00.000Z', [{ tool: 'Bash', command: `git -C ${target} status` }]]]))
    const otherRepo = child('agent-other', worked([['2026-01-01T12:00:00.000Z', [{ tool: 'Bash', command: `git -C ${other} status` }]]]))
    const unlocated = child('agent-nowhere', worked([['2026-01-01T12:00:00.000Z', []]]))
    const { category } = await run([{ projectPath: start, sessions: [parent, sameRepo, otherRepo, unlocated] }])

    expect(category('parent')).toBe('productive')
    expect(category('agent-same')).toBe('productive')
    expect(category('agent-other')).toBe('untracked')
    expect(category('agent-nowhere')).toBe('untracked')
  })

  it('gives an unlocated root the verdict of commits credited to its subagents', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'g.txt', 'feat: subagent shipped', '2026-01-01T10:31:00Z')
    const root = makeSession({ sessionId: 'root', ...worked([['2026-01-01T10:00:00.000Z', []]]) })
    const sub = makeSession({
      sessionId: 'agent-sub', isSidechain: true, parentSessionId: 'root',
      lineage: { parentSessionId: 'root', role: 'child', evidence: 'provider-recorded' },
      ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: subagent shipped') }]]]),
    })
    const { category } = await run([{ projectPath: start, sessions: [root, sub] }])

    expect(category('agent-sub')).toBe('productive')
    expect(category('root')).toBe('productive')
  })

  it('never redirects a session whose own folder has history, and leaves its attribution unchanged', async () => {
    const { target } = await setup()
    const own = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-own-'))
    dirs.push(own)
    initRepo(own)
    await commitIn(own, 'x.txt', 'chore: own history', '2025-06-01T09:00:00Z')
    await commitIn(target, 'f.txt', 'feat: shared', '2026-01-01T10:31:00Z')
    const tools = worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: shared') }]]])
    const inOwnRepo = makeSession({ sessionId: 'has-history', ...tools })
    // Same window in the target repo: it keeps the commit whether or not a redirected session is also credited.
    const local = makeSession({ sessionId: 'local', firstTimestamp: '2026-01-01T10:20:00.000Z', lastTimestamp: '2026-01-01T10:40:00.000Z' })
    const { start } = await setup()
    const redirected = makeSession({ sessionId: 'redirected', ...tools })
    const { category } = await run([
      { projectPath: own, sessions: [inOwnRepo] },
      { projectPath: target, sessions: [local] },
      { projectPath: start, sessions: [redirected] },
    ])

    expect(category('has-history')).toBe('abandoned')
    expect(category('local')).toBe('productive')
    expect(category('redirected')).toBe('productive')
  })

  it('names the route that credited each session, the strongest when several did, and none without a credited commit', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'call.txt', 'feat: by call', '2026-01-01T10:31:00Z')
    await commitIn(target, 'edit.txt', 'feat: by edit', '2026-01-01T10:45:00Z')
    await commitIn(target, 'other.txt', 'feat: other', '2026-01-01T10:50:00Z')
    await commitIn(target, 'both.txt', 'feat: both', '2026-01-01T12:31:00Z')
    await commitIn(target, 'owner.txt', 'feat: owner', '2026-01-01T14:30:00Z')
    const kid = makeSession({
      sessionId: 'kid', isSidechain: true, parentSessionId: 'owner', firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:10:00.000Z',
      lineage: { parentSessionId: 'owner', role: 'child', evidence: 'provider-recorded' },
    })
    const { summary } = await run([
      { projectPath: start, sessions: [
        makeSession({ sessionId: 'caller', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: by call') }]]]) }),
        makeSession({ sessionId: 'editor', ...worked([['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'edit.txt') }]]]) }),
        makeSession({ sessionId: 'both', ...worked([
          ['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'other.txt') }]],
          ['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: both') }]],
        ]) }),
        makeSession({ sessionId: 'nothing' }),
      ] },
      { projectPath: target, sessions: [
        makeSession({ sessionId: 'owner', firstTimestamp: '2026-01-01T14:20:00.000Z', lastTimestamp: '2026-01-01T14:40:00.000Z' }),
        kid,
      ] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('caller')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('editor')).toMatchObject({ category: 'productive', evidence: 'edited-files' })
    expect(row('both')).toMatchObject({ category: 'productive', evidence: 'commit-call', commitCount: 2 })
    expect(row('owner')).toMatchObject({ category: 'productive', evidence: 'time-window' })
    expect(row('kid')).toMatchObject({ category: 'productive', basis: 'family', evidence: 'family' })
    expect(row('nothing').category).toBe('untracked')
    expect('evidence' in row('nothing')).toBe(false)
  })

  it('(Recorded) credits a commit id recorded on the call, in any repository read, over every other route, failed call or not', async () => {
    const { start, target } = await setup()
    const own = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-own-'))
    dirs.push(own)
    initRepo(own)
    await commitIn(own, 'o.txt', 'chore: own history', '2025-06-01T09:00:00Z')
    await commitIn(target, 'x.txt', 'feat: recorded', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const blob = git(target, ['rev-parse', 'HEAD:x.txt'])
    await commitIn(target, 'y.txt', 'feat: from elsewhere', '2026-01-01T12:31:00Z')
    const y = git(target, ['rev-parse', 'HEAD'])
    const recording = (id: string, at: string, commits: string[], extra: Partial<SessionSummary> = {}) => makeSession({
      sessionId: id,
      turns: [{
        userMessage: 'work', timestamp: at, sessionId: id, category: 'coding', retries: 0, hasEdits: false,
        assistantCalls: [{ provider: 'claude', timestamp: at, toolErrors: 1, toolSequence: [[{ tool: 'Bash', command: 'git commit -F msg.txt', commits }]] }],
      }] as unknown as SessionSummary['turns'],
      ...extra,
    })
    const { summary } = await run([
      { projectPath: start, sessions: [
        recording('twin-early', '2026-01-01T10:30:00.000Z', [x.slice(0, 7)]),
        recording('recorder', '2026-01-01T10:30:30.000Z', [x.slice(0, 7), 'deadbeefcafe', blob]),
        makeSession({ sessionId: 'caller', ...worked([['2026-01-01T10:30:40.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: recorded') }]]]) }),
        recording('too-late', '2026-01-01T10:40:00.000Z', [x]),
      ] },
      { projectPath: target, sessions: [makeSession({ sessionId: 'window', firstTimestamp: '2026-01-01T10:20:00.000Z', lastTimestamp: '2026-01-01T10:40:00.000Z' })] },
      { projectPath: own, sessions: [recording('history-rec', '2026-01-01T12:30:30.000Z', [y], { firstTimestamp: '2026-01-01T12:00:00.000Z', lastTimestamp: '2026-01-01T12:40:00.000Z' })] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('recorder')).toMatchObject({ category: 'productive', evidence: 'recorded', commitCount: 1 })
    expect(row('history-rec')).toMatchObject({ category: 'productive', evidence: 'recorded', commitCount: 1 })
    expect(row('window')).toMatchObject({ category: 'abandoned', state: 'no-commit' })
    expect(row('caller').category).toBe('untracked')
    expect(row('twin-early').category).toBe('untracked')
    expect(row('too-late').category).toBe('untracked')
    expect(summary.details.reduce((sum, d) => sum + d.commitCount, 0)).toBe(2)
  })

  it('counts a commit made in the same second as the call as made after it, by recorded id and by commit call', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'r.txt', 'feat: recorded same second', '2026-01-01T10:50:07Z')
    const r = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'c.txt', 'feat: called same second', '2026-01-01T11:50:07Z')
    const { category } = await run([{ projectPath: start, sessions: [
      makeSession({ sessionId: 'recorder', ...worked([['2026-01-01T10:50:07.400Z', [{ tool: 'Bash', command: `git -C ${target} commit -F msg.txt`, commits: [r] }]]]) }),
      makeSession({ sessionId: 'caller', ...worked([['2026-01-01T11:50:07.400Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: called same second') }]]]) }),
    ] }])

    expect(category('recorder')).toBe('productive')
    expect(category('caller')).toBe('productive')
  })

  it('(Recorded) credits an id once, in the first repository that has it, even when two clones hold the commit', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'x.txt', 'feat: recorded', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const clone = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-clone-'))
    dirs.push(clone)
    git(clone, ['clone', '-q', target, '.'])
    git(target, ['remote', 'add', 'origin', 'https://github.com/o/r.git'])
    git(clone, ['remote', 'set-url', 'origin', 'https://github.com/o/r.git'])
    const host = (id: string) => makeSession({ sessionId: id, firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })
    const { summary } = await run([
      { projectPath: target, sessions: [host('host-a')] },
      { projectPath: clone, sessions: [host('host-b')] },
      { projectPath: start, sessions: [makeSession({ sessionId: 'recorder', ...worked([
        ['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'x.txt') }]],
        ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [x.slice(0, 7)] }]],
      ]) })] },
    ])

    expect(summary.details.find(d => d.sessionId === 'recorder')).toMatchObject({ category: 'productive', commitCount: 1 })
  })

  it('(Recorded) leaves a session whose id is held by another exactly as a run without the id', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'x.txt', 'feat: recorded', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const loser = (commits?: string[]) => makeSession({ sessionId: 'loser', ...worked([['2026-01-01T10:30:00.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: nowhere'), commits }]]]) })
    const recorder = makeSession({ sessionId: 'recorder', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [x] }]]]) })
    const row = async (commits?: string[]) => (await run([{ projectPath: start, sessions: [loser(commits), recorder] }])).summary.details.find(d => d.sessionId === 'loser')

    const without = await row()
    expect(without).toMatchObject({ category: 'untracked', reason: 'commit-not-found' })
    expect(await row([x])).toEqual(without)
  })

  it('(Recorded) names the route of the commits that decide the verdict', async () => {
    const { target } = await setup()
    await commitIn(target, 'm.txt', 'feat: on main', '2026-01-01T14:30:00Z')
    git(target, ['switch', '-q', '-c', 'parked'])
    await commitIn(target, 'p.txt', 'feat: parked', '2026-01-01T14:35:00Z')
    const parked = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    const mixed = makeSession({
      sessionId: 'mixed', firstTimestamp: '2026-01-01T14:20:00.000Z', lastTimestamp: '2026-01-01T14:40:00.000Z',
      ...worked([['2026-01-01T14:34:50.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [parked] }]]]),
    })
    const { summary } = await run([{ projectPath: target, sessions: [mixed] }])

    expect(summary.details.find(d => d.sessionId === 'mixed')).toMatchObject({ category: 'productive', evidence: 'time-window' })
  })

  it('(Recorded) needs the commit authored by the call too: a copy of older work is no credit, an amend of a commit just made is', async () => {
    const { start, target } = await setup()
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'f.txt', 'feat: original', '2026-01-01T10:31:00Z')
    const original = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    git(target, ['cherry-pick', original], { GIT_COMMITTER_DATE: '2026-01-01T12:31:00Z' })
    const copy = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'a.txt', 'feat: amend me', '2026-01-01T14:40:02Z')
    git(target, ['commit', '-q', '--amend', '-m', 'feat: amended'], { GIT_COMMITTER_DATE: '2026-01-01T14:40:05Z' })
    const amended = git(target, ['rev-parse', 'HEAD'])
    const recording = (id: string, at: string, sha: string) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [sha] }]]]) })
    const { category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: start, sessions: [recording('picker', '2026-01-01T12:30:30.000Z', copy), recording('amender', '2026-01-01T14:40:00.000Z', amended)] },
    ])

    expect(category('picker')).toBe('untracked')
    expect(category('amender')).toBe('productive')
  })

  it('(Recorded) gives the repository a call names no trust: its unpushed local main is no proof', async () => {
    const { target } = await setup()
    const clone = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-stale-'))
    dirs.push(clone)
    git(clone, ['clone', '-q', target, '.'])
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'x.txt', 'feat: on main in the other clone', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    git(clone, ['fetch', '-q', 'origin'])
    git(target, ['switch', '-q', 'main'])
    git(target, ['merge', '-q', '--ff-only', 'feature'])
    const row = (await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: clone, sessions: [makeSession({ sessionId: 'rec', firstTimestamp: '2025-12-31T11:00:00.000Z', lastTimestamp: '2025-12-31T11:00:00.000Z', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -F msg.txt`, commits: [x] }]]]) })] },
    ])).summary.details.find(d => d.sessionId === 'rec')

    expect(row).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })

  it('(Recorded) takes another clone as proof of main only through its remote-tracking main, unless it is the only one with the commit', async () => {
    const { target } = await setup()
    const clone = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-local-'))
    const fork = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-fork-'))
    dirs.push(clone, fork)
    git(clone, ['clone', '-q', target, '.'])
    git(fork, ['clone', '-q', target, '.'])
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'x.txt', 'feat: on a feature branch', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    git(clone, ['fetch', '-q', 'origin'])
    git(clone, ['merge', '-q', '--ff-only', 'origin/feature'])
    git(fork, ['fetch', '-q', 'origin'])
    git(fork, ['update-ref', 'refs/remotes/origin/main', x])
    git(target, ['remote', 'add', 'origin', 'https://github.com/up/r.git'])
    git(clone, ['remote', 'set-url', 'origin', 'https://github.com/up/r.git'])
    git(fork, ['remote', 'set-url', 'origin', 'https://github.com/fork/r.git'])
    const rec = makeSession({ sessionId: 'rec', firstTimestamp: '2025-12-31T11:00:00.000Z', lastTimestamp: '2025-12-31T11:00:00.000Z', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -m "feat: on a feature branch"`, commits: [x] }]]]) })
    const idle = (id: string) => makeSession({ sessionId: id, firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })
    const row = async (other: string) => (await run([{ projectPath: target, sessions: [rec] }, { projectPath: other, sessions: [idle(`idle-${other}`)] }])).summary.details.find(d => d.sessionId === 'rec')

    expect(await row(clone)).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
    expect(await row(fork)).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
    git(clone, ['update-ref', 'refs/remotes/origin/main', x])
    expect(await row(clone)).toMatchObject({ category: 'productive', evidence: 'recorded' })
  })

  it('(Recorded) from outside any repository, an unpushed commit on main ships only while no other clone holds it', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'x.txt', 'feat: placed', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const copy = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-copy-'))
    dirs.push(copy)
    initRepo(copy)
    await commitIn(copy, 'c.txt', 'chore: copy history', '2025-06-01T09:00:00Z')
    const placed = makeSession({ sessionId: 'placed', ...worked([
      ['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'x.txt') }]],
      ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: placed"', commits: [x] }]],
    ]) })
    const row = async () => (await run([
      { projectPath: start, sessions: [placed] },
      { projectPath: copy, sessions: [makeSession({ sessionId: 'idle', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
    ])).summary.details.find(d => d.sessionId === 'placed')

    expect(await row()).toMatchObject({ category: 'productive', evidence: 'recorded' })
    git(copy, ['fetch', '-q', target, 'main'])
    expect(await row()).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })

  it('(Recorded) never lets the place, found by votes, lend its own local main', async () => {
    const { start, target } = await setup()
    const placeRepo = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-place-'))
    dirs.push(placeRepo)
    git(placeRepo, ['clone', '-q', target, '.'])
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'x.txt', 'feat: x', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    git(placeRepo, ['fetch', '-q', 'origin'])
    git(placeRepo, ['merge', '-q', '--ff-only', 'origin/feature'])
    const reader = makeSession({ sessionId: 'reader', ...worked([
      ['2026-01-01T10:20:00.000Z', [{ tool: 'Read', file: join(placeRepo, 'base.txt') }]],
      ['2026-01-01T10:25:00.000Z', [{ tool: 'Read', file: join(placeRepo, 'x.txt') }]],
      ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -m "feat: x"`, commits: [x] }]],
    ]) })
    const { summary } = await run([{ projectPath: start, sessions: [reader] }])

    expect(summary.details.find(d => d.sessionId === 'reader')).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })

  /** x on a feature branch of the target; a clone fetched it onto its own unpushed main. */
  async function unpushedElsewhere(): Promise<{ target: string; other: string; x: string }> {
    const { target } = await setup()
    const other = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-other-'))
    dirs.push(other)
    git(other, ['clone', '-q', target, '.'])
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'x.txt', 'feat: x', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    git(other, ['fetch', '-q', 'origin'])
    git(other, ['merge', '-q', '--ff-only', 'origin/feature'])
    return { target, other, x }
  }
  const recIn = async (target: string, calls: Array<[string, Tool[]]>) => (await run([{ projectPath: target, sessions: [makeSession({ sessionId: 'rec', firstTimestamp: '2025-12-31T11:00:00.000Z', lastTimestamp: '2025-12-31T11:00:00.000Z', ...worked(calls) })] }])).summary.details.find(d => d.sessionId === 'rec')

  it('(Recorded) trusts only the repository of the call that made the commit', async () => {
    const { target, other, x } = await unpushedElsewhere()
    git(other, ['config', 'user.email', 'test@example.com'])
    git(other, ['config', 'user.name', 'Test'])
    git(other, ['switch', '-q', '-c', 'side'])
    await commitIn(other, 'y.txt', 'feat: y', '2026-01-01T10:41:00Z')
    const y = git(other, ['rev-parse', 'HEAD'])
    git(other, ['switch', '-q', 'main'])
    const xCall: [string, Tool[]] = ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -m "feat: x"`, commits: [x] }]]
    const yCall: [string, Tool[]] = ['2026-01-01T10:40:30.000Z', [{ tool: 'Bash', command: `git -C ${other} commit -m "feat: y"`, commits: [y] }]]

    expect(await recIn(target, [xCall])).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
    expect(await recIn(target, [xCall, yCall])).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })

  it('reads no folder from quoted text, except a quoted path given straight to cd or -C', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'e.txt', 'feat: echoed', '2026-01-01T10:31:00Z')
    const parent = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-spaced-'))
    dirs.push(parent)
    const spaced = join(parent, 'with space')
    await mkdir(spaced)
    initRepo(spaced)
    await commitIn(spaced, 'base.txt', 'chore: base', '2025-06-01T09:00:00Z')
    await commitIn(spaced, 'c.txt', 'feat: cd quoted', '2026-01-01T11:31:00Z')
    await commitIn(spaced, 'g.txt', 'feat: dash C quoted', '2026-01-01T12:31:00Z')
    const session = (id: string, at: string, command: string) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command }]]]) })
    const { summary } = await run([{ projectPath: start, sessions: [
      session('echoed', '2026-01-01T10:30:30.000Z', `echo "see: cd ${target}" && git commit -m "feat: echoed"`),
      session('unclosed', '2026-01-01T10:30:30.000Z', `git commit -m "feat: echoed && cd ${target} && git commit -m x`),
      session('plain', '2026-01-01T10:30:30.000Z', 'git commit -m "feat: echoed"'),
      session('cd-quoted', '2026-01-01T11:30:30.000Z', `cd "${spaced}" && git commit -m "feat: cd quoted"`),
      session('c-quoted', '2026-01-01T12:30:30.000Z', `git -C "${spaced}" commit -m "feat: dash C quoted"`),
    ] }])
    const row = (id: string) => { const { sessionId: _, ...rest } = summary.details.find(d => d.sessionId === id)!; return rest }

    expect(row('echoed')).toEqual(row('plain'))
    expect(row('unclosed')).toEqual(row('plain'))
    expect(row('plain').category).toBe('untracked')
    expect(row('cd-quoted').category).toBe('productive')
    expect(row('c-quoted').category).toBe('productive')
  })

  it('never takes a folder named inside any -m value of a commit command', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'w.txt', 'wip: note', '2026-01-01T10:31:00Z')
    const command = `git commit -m "wip: note" -m "see: cd ${target} && git -C ${target} status"`
    const { category } = await run([{ projectPath: start, sessions: [makeSession({ sessionId: 'two-m', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command }]]]) })] }])

    expect(category('two-m')).toBe('untracked')
  })

  it('never takes a folder named inside a commit message as where the call ran', async () => {
    const { target, other, x } = await unpushedElsewhere()
    const command = `git -C ${target} commit -m "feat: x\n\nTo redo: cd ${other} && git commit --amend"`

    expect(await recIn(target, [['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command, commits: [x] }]]])).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })

  it('(Recorded) also looks the id up in the repository the commit call ran in, when no other session worked there', async () => {
    const { target } = await setup()
    const clone = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-stale-'))
    dirs.push(clone)
    git(clone, ['clone', '-q', target, '.'])
    git(target, ['switch', '-q', '-c', 'feature'])
    await commitIn(target, 'x.txt', 'feat: on main where the call ran', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    git(target, ['merge', '-q', '--ff-only', 'feature'])
    const { summary } = await run([
      { projectPath: clone, sessions: [makeSession({ sessionId: 'rec', firstTimestamp: '2025-12-31T11:00:00.000Z', lastTimestamp: '2025-12-31T11:00:00.000Z', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -m "feat: on main where the call ran"`, commits: [x] }]]]) })] },
    ])

    expect(summary.details.find(d => d.sessionId === 'rec')).toMatchObject({ category: 'productive', evidence: 'recorded' })
  })

  it('(Recorded) puts a held commit in the family pool of the repository it lives in', async () => {
    const { target } = await setup()
    const own = await mkdtemp(join(tmpdir(), 'codeburn-yield-rec-pool-'))
    dirs.push(own)
    initRepo(own)
    await commitIn(own, 'o.txt', 'chore: own history', '2025-06-01T09:00:00Z')
    await commitIn(target, 'x.txt', 'feat: elsewhere', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const kid = makeSession({
      sessionId: 'kid', isSidechain: true, parentSessionId: 'holder', firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:10:00.000Z',
      lineage: { parentSessionId: 'holder', role: 'child', evidence: 'provider-recorded' },
    })
    const kidRow = async (commits?: string[]) => (await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: own, sessions: [makeSession({ sessionId: 'holder', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -F msg.txt`, commits }]]]) }), kid] },
    ])).summary.details.find(d => d.sessionId === 'kid')

    const without = await kidRow()
    expect(without).toMatchObject({ category: 'abandoned', state: 'no-commit' })
    expect(await kidRow([x])).toEqual(without)
  })

  it('(Recorded) ignores ids that are not well-formed before anything reaches git', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'x.txt', 'feat: recorded', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const { category } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: start, sessions: [makeSession({ sessionId: 'bogus', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [`zz\n${x}`, ''] }]]]) })] },
    ])

    expect(category('bogus')).toBe('untracked')
  })

  it('(Recorded) judges a recorded commit nothing reaches: productive when its patch reached main, otherwise untracked commit-unreachable', async () => {
    const { start, target } = await setup()
    const lostTree = join(start, 'lost')
    const shipTree = join(start, 'ship')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-lost', lostTree])
    await commitIn(lostTree, 'lost.txt', 'feat: never shipped', '2026-01-01T10:31:00Z')
    const lost = git(lostTree, ['rev-parse', 'HEAD'])
    git(target, ['worktree', 'add', '-q', '-b', 'wt-ship', shipTree])
    await commitIn(shipTree, 'ship.txt', 'feat: shipped by squash', '2026-01-01T10:41:00Z')
    const shipped = git(shipTree, ['rev-parse', 'HEAD'])
    git(target, ['merge', '-q', '--squash', 'wt-ship'])
    git(target, ['commit', '-q', '-m', 'Ship it (#6)'], { GIT_AUTHOR_DATE: '2026-01-01T11:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T11:00:00Z' })
    for (const [tree, branch] of [[lostTree, 'wt-lost'], [shipTree, 'wt-ship']] as const) {
      git(target, ['worktree', 'remove', '--force', tree])
      git(target, ['branch', '-q', '-D', branch])
    }
    const recording = (id: string, at: string, sha: string) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [sha] }]]]) })
    const { summary } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: lostTree, sessions: [recording('lost-rec', '2026-01-01T10:30:30.000Z', lost.slice(0, 9))] },
      { projectPath: shipTree, sessions: [recording('ship-rec', '2026-01-01T10:40:30.000Z', shipped)] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('lost-rec')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
    expect('evidence' in row('lost-rec')).toBe(false)
    expect(row('ship-rec')).toMatchObject({ category: 'productive', evidence: 'recorded' })
  })
  // The shortest prefix git could print that the reader keeps: 7 to 12 characters with a letter.
  const shortId = (sha: string) => sha.slice(0, Math.max(7, sha.search(/[a-f]/) + 1))
  type Layout = (printed: (ids: string[]) => { printed?: string[] }) => Array<{ projectPath: string; sessions: SessionSummary[] }>
  // Runs a layout without and with the calls' printed ids: only `confirmed` in place of `commit-call` may differ.
  const withAndWithout = async (layout: Layout) => {
    const without = (await run(layout(() => ({})))).summary
    const printed = (await run(layout(ids => ({ printed: ids })))).summary
    expect(without.details.some(d => d.evidence === 'confirmed')).toBe(false)
    expect(withoutEvidenceTotals({ ...printed, details: printed.details.map(d => d.evidence === 'confirmed' ? { ...d, evidence: 'commit-call' } : d) })).toEqual(withoutEvidenceTotals(without))
    return (id: string) => printed.details.find(d => d.sessionId === id)!
  }

  it('(Confirmed) changes nothing but the label when the call printed the id of a commit other than the one its message matched', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'k.txt', 'fix', '2026-01-01T10:30:40Z')
    git(target, ['switch', '-q', '-c', 'other'])
    await commitIn(target, 'c.txt', 'fix', '2026-01-01T10:31:00Z')
    const c = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    const row = await withAndWithout(printed => [{ projectPath: start, sessions: [
      makeSession({ sessionId: 'b', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -m "fix" && git -C ${target} log --oneline -1 other`, ...printed([shortId(c)]) }]]]) }),
    ] }])

    expect(row('b')).toMatchObject({ category: 'productive', evidence: 'commit-call', commitCount: 1 })
  })

  it('(Confirmed) changes nothing but the label for two sessions with one subject, or a failed call', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'c1.txt', 'feat: same words', '2026-01-01T10:20:30Z')
    const c1 = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'c2.txt', 'feat: same words', '2026-01-01T10:20:40Z')
    const c2 = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'f.txt', 'feat: failed', '2026-01-01T12:30:40Z')
    const f = git(target, ['rev-parse', 'HEAD'])
    const row = await withAndWithout(printed => [{ projectPath: start, sessions: [
      makeSession({ sessionId: 's1', ...worked([['2026-01-01T10:20:00.000Z', [{ tool: 'Bash', command: `cd ${target} && git commit -m "feat: same words"`, ...printed([shortId(c1)]) }]]]) }),
      makeSession({ sessionId: 's2', ...worked([['2026-01-01T10:20:10.000Z', [{ tool: 'Bash', command: `cd ${target} && git commit -m "feat: same words"`, ...printed([shortId(c2)]) }]]]) }),
      makeSession({
        sessionId: 'failed',
        turns: [{
          userMessage: 'work', timestamp: '2026-01-01T12:30:30.000Z', sessionId: 'failed', category: 'coding', retries: 0, hasEdits: true,
          assistantCalls: [{ provider: 'claude', timestamp: '2026-01-01T12:30:30.000Z', toolErrors: 1, toolSequence: [[{ tool: 'Bash', command: commitCmd(target, 'feat: failed'), ...printed([shortId(f)]) }]] }],
        }] as unknown as SessionSummary['turns'],
      }),
    ] }])

    expect(row('s2')).toMatchObject({ category: 'productive', evidence: 'commit-call', commitCount: 1 })
    expect(row('s1').category).toBe('untracked')
  })

  it('(Confirmed) changes nothing but the label on the place\'s unpushed local main while another clone holds the commit', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'x.txt', 'feat: placed', '2026-01-01T10:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    const copy = await mkdtemp(join(tmpdir(), 'codeburn-yield-conf-copy-'))
    dirs.push(copy)
    initRepo(copy)
    await commitIn(copy, 'c.txt', 'chore: copy history', '2025-06-01T09:00:00Z')
    git(copy, ['fetch', '-q', target, 'main'])
    const row = await withAndWithout(printed => [
      { projectPath: start, sessions: [makeSession({ sessionId: 'placed', ...worked([
        ['2026-01-01T10:20:00.000Z', [{ tool: 'Edit', file: join(target, 'x.txt') }]],
        ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: placed'), ...printed([shortId(x)]) }]],
      ]) })] },
      { projectPath: copy, sessions: [makeSession({ sessionId: 'idle', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
    ])

    expect(row('placed')).toMatchObject({ category: 'productive', evidence: 'confirmed' })
  })

  it('(Confirmed) labels a commit-call commit whose id the same call printed and freshly authored, ranked after recorded', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'p.txt', 'feat: printed', '2026-01-01T10:31:00Z')
    const p = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'o.txt', 'feat: old work', '2026-01-01T09:00:00Z')
    git(target, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-01-01T12:31:00Z' })
    const old = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'r.txt', 'feat: recorded', '2026-01-01T14:31:00Z')
    const r = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'b.txt', 'feat: beside it', '2026-01-01T14:41:00Z')
    const b = git(target, ['rev-parse', 'HEAD'])
    const row = await withAndWithout(printed => [{ projectPath: start, sessions: [
      makeSession({ sessionId: 'labelled', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: printed'), ...printed([shortId(p)]) }]]]) }),
      makeSession({ sessionId: 'old', ...worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit --amend -m "feat: old work"`, ...printed([shortId(old)]) }]]]) }),
      makeSession({ sessionId: 'both', ...worked([
        ['2026-01-01T14:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -F msg.txt`, commits: [r] }]],
        ['2026-01-01T14:40:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: beside it'), ...printed([shortId(b)]) }]],
      ]) }),
    ] }])

    expect(row('labelled')).toMatchObject({ category: 'productive', evidence: 'confirmed' })
    expect(row('old')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('both')).toMatchObject({ category: 'productive', evidence: 'recorded', commitCount: 2 })
  })

  const span = (id: string, from: string, to: string) => ({ sessionId: id, firstTimestamp: `2026-01-01T${from}:00.000Z`, lastTimestamp: `2026-01-01T${to}:00.000Z` })
  // Runs a layout without and with the own-repository sessions' calls: only their label may rise from `time-window`.
  const ownLabelOnly = async (layout: (own: typeof worked) => Array<{ projectPath: string; sessions: SessionSummary[] }>) => {
    const without = (await run(layout(() => ({})))).summary
    const labelled = (await run(layout(worked))).summary
    const raised = ['confirmed', 'commit-call', 'edited-files']
    expect(withoutEvidenceTotals({ ...labelled, details: labelled.details.map(d => raised.includes(d.evidence ?? '') && without.details.find(w => w.sessionId === d.sessionId)?.evidence === 'time-window' ? { ...d, evidence: 'time-window' } : d) })).toEqual(withoutEvidenceTotals(without))
    return (id: string) => labelled.details.find(d => d.sessionId === id)!
  }

  it('(Own) labels a commit a session in its own repository holds by its call, its printed id or its edits', async () => {
    const { target } = await setup()
    await commitIn(target, 'c.txt', 'feat: own call', '2026-01-01T10:31:00Z')
    await commitIn(target, 'k.txt', 'feat: own confirmed', '2026-01-01T12:31:00Z')
    const k = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'e.txt', 'feat: own edit', '2026-01-01T14:45:00Z')
    const row = await ownLabelOnly(own => [{ projectPath: target, sessions: [
      makeSession({ ...span('caller', '10:20', '10:40'), ...own([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git add -A && git commit -m "feat: own call"' }]]]) }),
      makeSession({ ...span('confirmer', '12:20', '12:40'), ...own([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `cd ${target} && git commit -m "feat: own confirmed"`, printed: [shortId(k)] }]]]) }),
      makeSession({ ...span('editor', '14:20', '14:40'), ...own([['2026-01-01T14:30:00.000Z', [{ tool: 'Edit', file: join(target, 'e.txt') }]]]) }),
    ] }])

    expect(row('caller')).toMatchObject({ category: 'productive', basis: 'own', evidence: 'commit-call', commitCount: 1 })
    expect(row('confirmer')).toMatchObject({ category: 'productive', basis: 'own', evidence: 'confirmed', commitCount: 1 })
    expect(row('editor')).toMatchObject({ category: 'productive', basis: 'own', evidence: 'edited-files', commitCount: 1 })
  })

  it('(Own) keeps time-window on a commit another session is credited with', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'f.txt', 'feat: free', '2026-01-01T10:31:00Z')
    await commitIn(target, 't.txt', 'feat: taken', '2026-01-01T12:31:00Z')
    const row = await ownLabelOnly(own => [
      { projectPath: target, sessions: [
        makeSession({ ...span('free', '10:20', '10:40'), ...own([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: free"' }]]]) }),
        makeSession({ ...span('blocked', '12:20', '12:40'), ...own([
          ['2026-01-01T12:25:00.000Z', [{ tool: 'Edit', file: join(target, 't.txt') }]],
          ['2026-01-01T12:30:50.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: taken"' }]],
        ]) }),
      ] },
      { projectPath: start, sessions: [makeSession({ sessionId: 'outside', ...worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: taken') }]]]) })] },
    ])

    expect(row('free')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('blocked')).toMatchObject({ category: 'productive', evidence: 'time-window' })
    expect(row('outside')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
  })

  it('(Own) gives the label to the nearest call among sessions in their own repository, and to no one on a tie', async () => {
    const { target } = await setup()
    await commitIn(target, 'n.txt', 'feat: nearest', '2026-01-01T10:31:00Z')
    await commitIn(target, 't.txt', 'feat: tied', '2026-01-01T14:31:00Z')
    const call = (at: string, subject: string): [string, Array<{ tool: string; command: string }>] => [`2026-01-01T${at}.000Z`, [{ tool: 'Bash', command: `git commit -m "${subject}"` }]]
    const row = await ownLabelOnly(own => [{ projectPath: target, sessions: [
      makeSession({ ...span('close', '10:25', '10:35'), ...own([call('10:30:50', 'feat: nearest')]) }),
      makeSession({ ...span('distant', '10:00', '10:50'), ...own([call('10:30:10', 'feat: nearest')]) }),
      makeSession({ ...span('holder', '14:25', '14:35'), ...own([call('14:30:30', 'feat: tied')]) }),
      makeSession({ ...span('rival', '14:00', '14:50'), ...own([call('14:30:30', 'feat: tied')]) }),
    ] }])

    expect(row('close')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('distant')).toMatchObject({ category: 'ambiguous', commitCount: 0 })
    expect(row('holder')).toMatchObject({ category: 'productive', evidence: 'time-window' })
    expect(row('rival')).toMatchObject({ category: 'ambiguous', commitCount: 0 })
  })

  async function twoClones(): Promise<{ a: string; b: string }> {
    const { target: a } = await setup()
    await commitIn(a, 'x.txt', 'feat: in both clones', '2026-01-01T10:31:00Z')
    const b = await mkdtemp(join(tmpdir(), 'codeburn-yield-own-clone-'))
    dirs.push(b)
    git(b, ['clone', '-q', a, '.'])
    return { a, b }
  }
  const plainCommit: [string, Array<{ tool: string; command: string }>] = ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: in both clones"' }]]

  it('(Own) counts a plain git commit as run in its own repository, even when a clone holds the commit too', async () => {
    const { a, b } = await twoClones()
    const row = await ownLabelOnly(own => [
      { projectPath: a, sessions: [makeSession({ ...span('maker', '10:20', '10:40'), ...own([plainCommit]) })] },
      { projectPath: b, sessions: [makeSession({ ...span('reader', '10:20', '10:40') })] },
    ])

    expect(row('maker')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('reader')).toMatchObject({ category: 'productive', evidence: 'time-window' })
  })

  it('(Own) gives one commit id a strong label in one clone only: the single commit call keeps it', async () => {
    const { a, b } = await twoClones()
    const row = await ownLabelOnly(own => [
      { projectPath: a, sessions: [makeSession({ ...span('caller', '10:20', '10:40'), ...own([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `cd ${a} && git commit -m "feat: in both clones"` }]]]) })] },
      { projectPath: b, sessions: [makeSession({ ...span('editor', '10:20', '10:40'), ...own([['2026-01-01T10:25:00.000Z', [{ tool: 'Edit', file: join(b, 'x.txt') }]]]) })] },
    ])

    expect(row('caller')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('editor')).toMatchObject({ category: 'productive', evidence: 'time-window' })
  })

  it('(Own) labels no one when sessions in two clones only edited the same commit', async () => {
    const { a, b } = await twoClones()
    const editor = (id: string, dir: string, own: typeof worked) => makeSession({ ...span(id, '10:20', '10:40'), ...own([['2026-01-01T10:25:00.000Z', [{ tool: 'Edit', file: join(dir, 'x.txt') }]]]) })
    const row = await ownLabelOnly(own => [
      { projectPath: a, sessions: [editor('edit-a', a, own)] },
      { projectPath: b, sessions: [editor('edit-b', b, own)] },
    ])

    expect(row('edit-a')).toMatchObject({ category: 'productive', evidence: 'time-window' })
    expect(row('edit-b')).toMatchObject({ category: 'productive', evidence: 'time-window' })
  })

  it('(Own) counts a commit call in a removed folder as run in its own repository only when no other repository read holds a match', async () => {
    const { target } = await setup()
    const { target: other } = await setup()
    const gone = join(tmpdir(), `codeburn-yield-gone-${basename(target)}`)
    await commitIn(target, 'c.txt', 'feat: gone call', '2026-01-01T10:31:00Z')
    await commitIn(target, 'k.txt', 'feat: gone printed', '2026-01-01T12:31:00Z')
    const k = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 't.txt', 'feat: gone twice', '2026-01-01T14:31:00Z')
    await commitIn(other, 't.txt', 'feat: gone twice', '2026-01-01T14:32:00Z')
    const goneCall = (at: string, subject: string, printed?: string[]): [string, Array<{ tool: string; command: string; printed?: string[] }>] =>
      [`2026-01-01T${at}.000Z`, [{ tool: 'Bash', command: `cd ${gone} && git commit -m "${subject}"`, printed }]]
    const row = await ownLabelOnly(own => [
      { projectPath: target, sessions: [
        makeSession({ ...span('helper', '10:20', '10:40'), ...own([goneCall('10:30:30', 'feat: gone call')]) }),
        makeSession({ ...span('printer', '12:20', '12:40'), ...own([goneCall('12:30:30', 'feat: gone printed', [shortId(k)])]) }),
        makeSession({ ...span('twice', '14:20', '14:40'), ...own([goneCall('14:30:30', 'feat: gone twice')]) }),
      ] },
      { projectPath: other, sessions: [makeSession({ ...span('other-host', '20:00', '20:10') })] },
    ])

    expect(row('helper')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('printer')).toMatchObject({ category: 'productive', evidence: 'confirmed' })
    expect(row('twice')).toMatchObject({ category: 'productive', evidence: 'time-window' })
  })

  it('(R6c) searches a chain of 20,000 unreachable commits left by a deleted branch', async () => {
    const { start, target } = await setup()
    const base = Date.parse('2025-06-02T00:00:00Z') / 1000
    const last = Date.parse('2026-01-01T10:31:00Z') / 1000
    const stream = Array.from({ length: 20_000 }, (_, i) => {
      const subject = i === 19_999 ? 'feat: tip of a long branch' : `step ${i}`
      const when = i === 19_999 ? last : base + i
      return `commit refs/heads/long\ncommitter T <t@example.com> ${when} +0000\ndata ${subject.length}\n${subject}\n`
    }).join('')
    execFileSync('git', ['fast-import', '--quiet'], { cwd: target, input: stream })
    git(target, ['branch', '-q', '-D', 'long'])
    git(target, ['reflog', 'expire', '--expire=now', '--all'])
    const s = makeSession({ sessionId: 'long', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: tip of a long branch') }]]]) })
    const { summary } = await run([{ projectPath: start, sessions: [s] }])

    expect(summary.details[0]).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
  }, 60_000)

  it('gives a member started in a repository with no commit of its own the verdict of a family member that worked there from outside any repository', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'p.txt', 'feat: by the parent', '2026-01-01T10:31:00Z')
    await commitIn(target, 'r.txt', 'feat: recorded by the parent', '2026-01-01T11:31:00Z')
    const x = git(target, ['rev-parse', 'HEAD'])
    await commitIn(target, 'h.txt', 'feat: by the helper', '2026-01-01T12:31:00Z')
    const quiet = { firstTimestamp: '2026-01-01T20:00:00.000Z', lastTimestamp: '2026-01-01T20:10:00.000Z' }
    const childOf = (id: string, parent: string, extra: Partial<SessionSummary>) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: parent,
      lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' }, ...extra,
    })
    const { summary } = await run([
      { projectPath: start, sessions: [
        makeSession({ sessionId: 'calling-parent', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: by the parent') }]]]) }),
        makeSession({ sessionId: 'recording-parent', ...worked([['2026-01-01T11:30:30.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [x] }]]]) }),
        childOf('outside-helper', 'idle-parent', worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: by the helper') }]]])),
      ] },
      { projectPath: target, sessions: [
        childOf('helper-of-caller', 'calling-parent', quiet),
        childOf('helper-of-recorder', 'recording-parent', quiet),
        makeSession({ sessionId: 'idle-parent', ...quiet }),
      ] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    for (const id of ['helper-of-caller', 'helper-of-recorder', 'idle-parent']) expect(row(id)).toMatchObject({ category: 'productive', basis: 'family' })
  })

  it('(E1) reads a here-document body as message text whatever quotes it holds, and the commands after it as commands', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'q.txt', 'Fix "foo" bug', '2026-01-01T10:31:00Z')
    await commitIn(target, 'q2.txt', 'feat: second', '2026-01-01T10:32:00Z')
    await commitIn(target, 'p.txt', 'Fix foo bug', '2026-01-01T12:31:00Z')
    await commitIn(target, 'p2.txt', 'feat: second again', '2026-01-01T12:32:00Z')
    const command = (subject: string, second: string) => `cd ${target} && git commit -m "$(cat <<'EOF'\n${subject}\n\nBody with \`ticks\` and $(date).\nEOF\n)" && git -C ${target} commit -m "${second}"`
    const { summary } = await run([{ projectPath: start, sessions: [
      makeSession({ sessionId: 'quoted', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: command('Fix "foo" bug', 'feat: second') }]]]) }),
      makeSession({ sessionId: 'plain', ...worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: command('Fix foo bug', 'feat: second again') }]]]) }),
    ] }])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('plain')).toMatchObject({ category: 'productive', commitCount: 2 })
    expect(row('quoted')).toMatchObject({ category: 'productive', commitCount: 2 })
  })

  it('(E1) reads only the commit invocation\'s own message, never one of a command after it', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'draft.txt', 'feat: draft then tag', '2026-01-01T10:31:00Z')
    await writeFile(join(target, 'draft.txt'), 'amended\n')
    git(target, ['add', '.'])
    git(target, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-01-01T10:36:00Z' })
    await commitIn(target, 'release.txt', 'Release v2', '2026-01-01T12:31:00Z')
    const { summary } = await run([{ projectPath: start, sessions: [
      makeSession({ sessionId: 'amend-then-tag', ...worked([
        ['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: draft then tag') }]],
        ['2026-01-01T10:35:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit --amend --no-edit && git -C ${target} tag -a v1 -m "Release v1"` }]],
      ]) }),
      makeSession({ sessionId: 'file-then-tag', ...worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `git -C ${target} commit -F msg.txt && git -C ${target} tag -a v2 -m "Release v2"` }]]]) }),
    ] }])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('amend-then-tag')).toMatchObject({ category: 'productive', commitCount: 1 })
    expect(row('file-then-tag').category).toBe('untracked')
  })

  it('(E1) treats one folder as one however it is written when an amend takes the last subject there', async () => {
    const { start, target } = await setup()
    const variants: Array<[string, string, string]> = [
      ['10', `git -C ${target}/ commit -m "feat: slash"`, `git -C ${target} commit --amend --no-edit`],
      ['12', `git -C ${target}/. commit -m "feat: dot"`, `git -C ${target}/sub/.. commit --amend --no-edit`],
      ['14', `cd ${target} && git commit -m "feat: cd"`, `cd ${target} && git -C . commit --amend --no-edit`],
    ]
    for (const [hour, first] of variants) {
      const subject = /"(.*)"/.exec(first)![1]!
      await commitIn(target, `${hour}.txt`, subject, `2026-01-01T${hour}:31:00Z`)
      await writeFile(join(target, `${hour}.txt`), 'amended\n')
      git(target, ['add', '.'])
      git(target, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: `2026-01-01T${hour}:36:00Z` })
    }
    const { summary } = await run([{ projectPath: start, sessions: variants.map(([hour, first, amend]) => makeSession({ sessionId: hour, ...worked([
      [`2026-01-01T${hour}:30:30.000Z`, [{ tool: 'Bash', command: first }]],
      [`2026-01-01T${hour}:35:30.000Z`, [{ tool: 'Bash', command: amend }]],
    ]) })) }])

    for (const [hour] of variants) expect(summary.details.find(d => d.sessionId === hour)).toMatchObject({ category: 'productive', commitCount: 1 })
  })

  it('reads no command from a comment line, and a # inside a message is message text', async () => {
    const { start, target } = await setup()
    const other = (await setup()).target
    await commitIn(target, 'c.txt', 'feat: commented', '2026-01-01T10:31:00Z')
    await commitIn(target, 'h.txt', 'feat: closes #12', '2026-01-01T12:31:00Z')
    const { summary } = await run([{ projectPath: start, sessions: [
      makeSession({ sessionId: 'commented', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: `cd ${target}\n  # don't cd ${other}\ngit commit -m "feat: commented"` }]]]) }),
      makeSession({ sessionId: 'hash', ...worked([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `cd ${target} && git commit -m "feat: closes #12"` }]]]) }),
    ] }])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('commented')).toMatchObject({ category: 'productive', commitCount: 1 })
    expect(row('hash')).toMatchObject({ category: 'productive', commitCount: 1 })
  })

  it('(R6c) leaves a helper whose only commit nothing reaches untracked however its parent was placed', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'helpers')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-helpers', worktree])
    await commitIn(worktree, 'a.txt', 'feat: helper A lost', '2026-01-01T10:31:00Z')
    await commitIn(worktree, 'b.txt', 'feat: helper B lost', '2026-01-01T10:41:00Z')
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-helpers'])
    await commitIn(target, 'pa.txt', 'feat: parent A shipped', '2026-01-01T10:01:00Z')
    await commitIn(target, 'pb.txt', 'feat: parent B shipped', '2026-01-01T10:11:00Z')
    const gone = join(start, 'removed')
    const helper = (id: string, parent: string, at: string, subject: string) => makeSession({
      sessionId: id, isSidechain: true, parentSessionId: parent,
      lineage: { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' },
      ...worked([[at, [{ tool: 'Bash', command: `git commit -m "${subject}"` }]]]),
    })
    const { summary } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: start, sessions: [
        makeSession({ sessionId: 'parent-a', ...worked([['2026-01-01T10:00:30.000Z', [{ tool: 'Bash', command: commitCmd(target, 'feat: parent A shipped') }]]]) }),
        makeSession({ sessionId: 'parent-b', ...worked([['2026-01-01T10:10:30.000Z', [{ tool: 'Bash', command: `cd ${gone} && git commit -m "feat: parent B shipped"` }]]]) }),
      ] },
      { projectPath: worktree, sessions: [
        helper('helper-a', 'parent-a', '2026-01-01T10:30:30.000Z', 'feat: helper A lost'),
        helper('helper-b', 'parent-b', '2026-01-01T10:40:30.000Z', 'feat: helper B lost'),
      ] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('parent-a')).toMatchObject({ category: 'productive' })
    expect(row('parent-b')).toMatchObject({ category: 'productive' })
    expect(row('helper-a')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
    expect(row('helper-b')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
  })

  it('(R6c) leaves a helper whose only commit nothing reaches untracked when its parent is credited only by a recorded id', async () => {
    const { start, target } = await setup()
    const worktree = join(start, 'helper-wt')
    git(target, ['worktree', 'add', '-q', '-b', 'wt-helper', worktree])
    await commitIn(worktree, 's.txt', 'feat: s', '2026-01-01T10:41:00Z')
    git(target, ['worktree', 'remove', '--force', worktree])
    git(target, ['branch', '-q', '-D', 'wt-helper'])
    await commitIn(target, 'p.txt', 'feat: p', '2026-01-01T10:31:00Z')
    const p = git(target, ['rev-parse', 'HEAD'])
    const plainP = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-plain-p-'))
    const plainS = await mkdtemp(join(tmpdir(), 'codeburn-yield-r6-plain-s-'))
    dirs.push(plainP, plainS)
    const { summary } = await run([
      { projectPath: target, sessions: [makeSession({ sessionId: 'host', firstTimestamp: '2025-12-31T10:00:00.000Z', lastTimestamp: '2025-12-31T10:00:00.000Z' })] },
      { projectPath: plainP, sessions: [makeSession({ sessionId: 'parent', ...worked([['2026-01-01T10:30:30.000Z', [{ tool: 'Bash', command: 'git commit -F msg.txt', commits: [p] }]]]) })] },
      { projectPath: plainS, sessions: [makeSession({
        sessionId: 'helper', isSidechain: true, parentSessionId: 'parent',
        lineage: { parentSessionId: 'parent', role: 'child', evidence: 'provider-recorded' },
        ...worked([['2026-01-01T10:40:30.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: s"' }]]]),
      })] },
    ])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('parent')).toMatchObject({ category: 'productive', basis: 'own', evidence: 'recorded', commitCount: 1 })
    expect(row('helper')).toMatchObject({ category: 'untracked', reason: 'commit-unreachable', commitCount: 0 })
  })

  it('judges a commit that lands just after the period ended like one inside it', async () => {
    const { start, target } = await setup()
    await commitIn(target, 'm.txt', 'feat: late on main', '2026-01-02T00:02:00Z')
    git(target, ['switch', '-q', '-c', 'open'])
    await commitIn(target, 'b.txt', 'feat: late on a branch', '2026-01-02T00:03:00Z')
    await commitIn(target, 'r.txt', 'feat: late and recorded', '2026-01-02T00:04:00Z')
    const r = git(target, ['rev-parse', 'HEAD'])
    git(target, ['switch', '-q', 'main'])
    const caller = (id: string, at: string, command: string, commits?: string[]) => makeSession({ sessionId: id, ...worked([[at, [{ tool: 'Bash', command, commits }]]]) })
    const { summary } = await run([{ projectPath: start, sessions: [
      caller('on-main', '2026-01-01T23:55:30.000Z', commitCmd(target, 'feat: late on main')),
      caller('branch-call', '2026-01-01T23:56:30.000Z', commitCmd(target, 'feat: late on a branch')),
      caller('branch-recorded', '2026-01-01T23:57:30.000Z', `git -C ${target} commit -F msg.txt`, [r]),
    ] }])
    const row = (id: string) => summary.details.find(d => d.sessionId === id)!

    expect(row('on-main')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(row('branch-call')).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'commit-call' })
    expect(row('branch-recorded')).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })
  })
})

describe('yield default branch', () => {
  it('judges against master when no main exists, whatever other branch names contain', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'codeburn-yield-master-'))
    try {
      git(repoDir, ['init', '-q', '-b', 'master'])
      git(repoDir, ['config', 'user.email', 'test@example.com'])
      git(repoDir, ['config', 'user.name', 'Test'])
      await writeFile(join(repoDir, 'file.txt'), 'hello\n')
      commitAt(repoDir, 'feat: shipped on master', '2026-01-01T10:30:00Z')
      for (const branch of ['maintenance', 'domain', 'feature/main-page']) git(repoDir, ['branch', branch])
      parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repoDir, sessions: [makeSession({ sessionId: 'on-master' })] } as ProjectSummary])

      const summary = await computeYield(range)

      expect(summary.details[0]).toMatchObject({ sessionId: 'on-master', category: 'productive', commitCount: 1 })
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })
})
