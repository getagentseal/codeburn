import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeEach, expect, it, vi } from 'vitest'

import { computeLines, formatLines, linesRange } from '../src/lines.js'
import { computeYield } from '../src/yield.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'

vi.setConfig({ testTimeout: 120_000 })

const { sessions } = vi.hoisted(() => ({ sessions: vi.fn() }))
vi.mock('../src/parser.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/parser.js')>(),
  parseAllSessions: (_: unknown, provider: string) => sessions(provider),
}))

const root = mkdtempSync(join(tmpdir(), 'codeburn-lines-test-'))
process.env['HOME'] = join(root, 'home')
process.env['GIT_CONFIG_GLOBAL'] = join(root, 'home', 'gitconfig')
process.env['GIT_CONFIG_NOSYSTEM'] = '1'
mkdirSync(process.env['HOME'], { recursive: true })
writeFileSync(process.env['GIT_CONFIG_GLOBAL'], '[user]\nname = T\nemail = t@example.com\n[init]\ndefaultBranch = main\n')
afterAll(() => rmSync(root, { recursive: true, force: true }))

let made = 0
beforeEach(() => {
  process.env['CODEBURN_CACHE_DIR'] = join(root, `cache${made++}`)
})

const NOW = new Date(2026, 5, 20, 12)
const git = (dir: string, args: string[], at = '') => execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {}) } }).trim()
const repo = (name = `r${made++}`): string => {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, ['init', '-q'])
  return dir
}
const commit = (dir: string, day: string, files: Record<string, number>, branch = 'main') => {
  if (git(dir, ['symbolic-ref', '--short', 'HEAD']) !== branch) git(dir, ['switch', '-q', ...(git(dir, ['branch', '--list', branch]) ? [] : ['-c']), branch])
  for (const [name, count] of Object.entries(files)) writeFileSync(join(dir, name), Array.from({ length: count }, (_, i) => `${name} ${i}\n`).join(''))
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '--allow-empty', '-m', `work of ${day}`], `${day}T10:30:00Z`)
  return git(dir, ['rev-parse', 'HEAD'])
}
/** A session that ran for the hour around the commit of that day. */
const session = (id: string, day: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id, project: 'app', firstTimestamp: `${day}T10:00:00.000Z`, lastTimestamp: `${day}T11:00:00.000Z`,
  totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1,
  turns: [{ userMessage: '', timestamp: `${day}T10:00:00.000Z`, sessionId: id, category: 'coding', retries: 0, hasEdits: true, assistantCalls: [{ provider: 'claude', timestamp: `${day}T10:00:00.000Z`, toolSequence: [] }] }] as unknown as SessionSummary['turns'],
  modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {}, ...extra,
})
/** One that edited a file in a folder that is no longer there. */
const elsewhere = (id: string, day: string, extra: Partial<SessionSummary> = {}) => session(id, day, {
  turns: [{ userMessage: '', timestamp: `${day}T10:00:00.000Z`, sessionId: id, category: 'coding', retries: 0, hasEdits: true, assistantCalls: [{ provider: 'claude', timestamp: `${day}T10:00:00.000Z`, toolSequence: [[{ tool: 'Edit', file: join(root, 'no-such-folder', 'x', 'a.ts') }]] }] }] as unknown as SessionSummary['turns'], ...extra,
})
const use = (projects: Array<[path: string, SessionSummary[]]>) => sessions.mockResolvedValue(projects.map(([projectPath, list]) => ({ project: projectPath.split('/').pop()!, projectPath, sessions: list })) as unknown as ProjectSummary[])
const lines = (...rest: [provider?: string, include?: string[], exclude?: string[]]) => computeLines(linesRange(NOW), rest[0], rest[1], rest[2], NOW)

it('covers twelve calendar months and reads main at the end of each and now', async () => {
  use([])
  const report = await lines()
  expect(report.months.map(month => month.month)).toEqual(['2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'])
  expect(report.points).toEqual(['2025-07-31', '2025-08-31', '2025-09-30', '2025-10-31', '2025-11-30', '2025-12-31', '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-20'])
  expect(formatLines(report)).toContain('No commit of a session was found on main in this time.')
})

it('says that it could not read when there is no folder for its files', async () => {
  const dir = repo()
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  use([[dir, [session('one', '2026-04-10')]]])
  vi.stubEnv('TMPDIR', join(root, 'nowhere'))
  vi.stubEnv('TEMP', join(root, 'nowhere'))
  const report = await lines()
  vi.unstubAllEnvs()
  expect([report.added, report.leftOut.commits.unreadable]).toEqual([0, 1])
})

it('finds a pull request on top of one that the report has already found', async () => {
  const dir = repo()
  commit(dir, '2026-04-01', { 'o.ts': 1 })
  commit(dir, '2026-04-10', { 'a.ts': 10 }, 'one')
  commit(dir, '2026-04-11', { 'b.ts': 6 }, 'two')
  commit(dir, '2026-04-12', { 'c.ts': 5 }, 'two')
  commit(dir, '2026-04-13', { 'x.ts': 1 })
  for (const branch of ['one', 'two']) {
    git(dir, ['merge', '-q', '--squash', branch])
    git(dir, ['commit', '-q', '-m', `Ship ${branch}`], '2026-04-14T09:00:00Z')
  }
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-11'), session('three', '2026-04-12')]]])
  expect(await lines()).toMatchObject({ added: 21, present: 21, commits: 3, notOnMain: { commits: 0 } })
  // The released report keeps its own, narrower answer.
  expect((await computeYield(linesRange(NOW))).details.map(detail => [detail.sessionId, detail.category])).toEqual([['one', 'productive'], ['two', 'abandoned'], ['three', 'abandoned']])
})

it('sorts the lines by the month they were written and follows them month by month', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  commit(dir, '2026-05-10', { 'a.ts': 6, 'b.ts': 20 })
  commit(dir, '2026-06-10', { 'b.ts': 15 })
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-05-10')]]])
  const report = await lines()
  expect(report.months.slice(-3)).toEqual([
    { month: '2026-04', commits: 1, added: 10, present: [0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 6, 6] },
    { month: '2026-05', commits: 1, added: 20, present: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 15] },
    { month: '2026-06', commits: 0, added: 0, present: Array(12).fill(0) },
  ])
  expect(report).toMatchObject({ added: 30, present: 21, commits: 2, repositories: 1, notOnMain: { commits: 0, added: 0 }, leftOut: { lines: 0, sessions: 0 } })
  expect(report.byEvidence['time-window']).toEqual({ commits: 2, added: 30 })
  const text = formatLines(report)
  expect(text).toMatch(/2026-04 +1 +10 +6 +60%/)
  expect(text).toMatch(/Total +2 +30 +21 +70%/)
  expect(text).toContain('100% of the lines are from commits matched only by the time a session ran.')
  expect(text).not.toContain('Not counted')
})

it('keeps what an earlier run found when the tool deletes its old sessions', async () => {
  const dir = repo()
  commit(dir, '2026-01-10', { 'old.ts': 5 })
  const sha = commit(dir, '2026-04-10', { 'a.ts': 10 })
  const branch = commit(dir, '2026-04-20', { 'c.ts': 4 }, 'feat')
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-20')]]])
  expect(await lines()).toMatchObject({ added: 10, notOnMain: { commits: 1, added: 4 } })
  const file = join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v1.json')
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file, 'utf-8')).map((credit: { sha: string }) => credit.sha)).toEqual([branch, sha])

  use([])
  git(dir, ['switch', '-q', 'main'])
  git(dir, ['merge', '-q', '--squash', 'feat'])
  git(dir, ['commit', '-q', '-m', 'Ship feat'], '2026-05-10T10:00:00Z')
  expect(await lines()).toMatchObject({ added: 14, present: 14, commits: 2, notOnMain: { commits: 0 } })
  // Filters hold for them as for any session.
  expect(await lines('codex')).toMatchObject({ added: 0 })
  expect(await lines('claude')).toMatchObject({ added: 14 })
  expect(await lines('all', [], [dir.split('/').pop()!])).toMatchObject({ added: 0 })
  expect(await lines('all', [dir])).toMatchObject({ added: 14 })

  // A session that is still there is judged anew, whatever was saved.
  use([[dir, [session('one', '2026-04-12')]]])
  expect(await lines()).toMatchObject({ added: 4 })
  use([])
  expect(await lines()).toMatchObject({ added: 4 })

  renameSync(dir, `${dir}-moved`)
  const gone = await lines()
  expect(gone).toMatchObject({ added: 0, leftOut: { commits: { gone: 1 } } })
  expect(formatLines(gone)).toContain('1 commit whose repository or commit is no longer there')

  writeFileSync(file, '[{"sha":"--output=x","repo":"/","at":1},null,{"sha":1}]')
  expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { gone: 0 } } })
})

it('counts one commit once when two copies of the project have it, from the one where it is on main', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  git(dir, ['switch', '-q', '-c', 'feat'])
  commit(dir, '2026-04-10', { 'a.ts': 10 }, 'feat')
  const copy = join(root, `copy${made++}`)
  git(root, ['clone', '-q', '--branch', 'feat', dir, copy])
  git(copy, ['branch', '-q', '-f', 'main', 'feat'])
  use([[dir, [session('one', '2026-04-10')]], [copy, [session('two', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10, present: 10, commits: 1, repositories: 1, notOnMain: { commits: 0 } })
})

it('takes the work trees and the projects of one repository together', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  const tree = join(root, `tree${made++}`)
  git(dir, ['worktree', 'add', '-q', '-b', 'feat', tree])
  mkdirSync(join(dir, 'web'))
  mkdirSync(join(dir, 'api'))
  commit(tree, '2026-04-10', { 'a.ts': 10 }, 'feat')
  git(dir, ['merge', '-q', '--ff-only', 'feat'])
  commit(dir, '2026-05-10', { 'web/b.ts': 6, 'api/c.ts': 4 })
  use([[tree, [session('one', '2026-04-10')]], [join(dir, 'web'), [session('two', '2026-05-10')]], [join(dir, 'api'), [session('three', '2026-05-10')]]])
  expect(await lines()).toMatchObject({ added: 20, present: 20, commits: 2, repositories: 1, leftOut: { sessions: 0 } })
})

it('reads a submodule as the repository it is', async () => {
  const part = repo()
  commit(part, '2026-03-10', { 'old.ts': 5 })
  const dir = repo()
  git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', part, 'sub'])
  commit(dir, '2026-03-11', { 'main.ts': 3 })
  commit(join(dir, 'sub'), '2026-04-10', { 'a.ts': 10 })
  use([[join(dir, 'sub'), [session('one', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10, present: 10, commits: 1, repositories: 1 })
})

it('counts work once when the history of one copy was rewritten, by the copy that moved last', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  const copy = join(root, `copy${made++}`)
  git(root, ['clone', '-q', dir, copy])
  // The same change under a new id, and work after it.
  git(copy, ['checkout', '-q', '--orphan', 'fresh', 'main~1'])
  git(copy, ['commit', '-q', '-m', 'start'], '2026-03-10T11:00:00Z')
  git(copy, ['cherry-pick', 'main'], '2026-04-10T10:30:00Z')
  git(copy, ['branch', '-q', '-M', 'main'])
  git(copy, ['remote', 'remove', 'origin'])
  commit(copy, '2026-05-10', { 'a.ts': 7 })
  use([[dir, [session('one', '2026-04-10')]], [copy, [session('two', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10, present: 7, commits: 1, repositories: 1 })
})

it('counts work once in a copy that shares no commit with the first', async () => {
  const [dir, copy] = [repo(), repo()]
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(copy, '2026-03-10', { 'old.ts': 6 })
  for (const each of [dir, copy]) commit(each, '2026-04-10', { 'a.ts': 10 })
  commit(copy, '2026-05-10', { 'a.ts': 7 })
  use([[dir, [session('one', '2026-04-10')]], [copy, [session('two', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10, present: 7, commits: 1, repositories: 1 })
})

it('says what it could not count, and counts none of it as removed', async () => {
  const main = repo()
  commit(main, '2026-03-10', { 'old.ts': 5 })
  commit(main, '2026-04-10', { 'a.ts': 10, 'yarn.lock': 100 })
  const waiting = commit(main, '2026-04-11', { 'b.ts': 7 }, 'feat')
  // The same work on a second branch waits once.
  git(main, ['switch', '-q', '-c', 'copy', 'main'])
  git(main, ['cherry-pick', waiting], '2026-04-11T10:45:00Z')
  // Gone from every branch: dropped, not waiting.
  commit(main, '2026-04-12', { 'c.ts': 3 }, 'gone')
  git(main, ['switch', '-q', 'main'])
  git(main, ['branch', '-q', '-D', 'gone'])

  const other = repo()
  commit(other, '2026-04-10', { 'a.ts': 11 }, 'trunk')
  const partial = repo()
  commit(partial, '2026-04-10', { 'a.ts': 12 })
  git(partial, ['config', 'remote.origin.promisor', 'true'])

  use([
    [main, [session('one', '2026-04-10'), session('two', '2026-04-11'), session('three', '2026-04-12')]],
    [other, [session('four', '2026-04-10')]],
    [partial, [session('five', '2026-04-10')]],
    [join(root, 'no-such-folder'), [elsewhere('six', '2026-04-10')]],
  ])
  const report = await lines()
  expect(report).toMatchObject({
    added: 10, present: 10, commits: 1, repositories: 1,
    notOnMain: { commits: 1, added: 7 },
    leftOut: { lines: 100, sessions: 1, commits: { others: 0, dropped: 1, 'no-main': 1, 'partial-clone': 1, gone: 0, unreadable: 0, unclear: 0, time: 0 } },
  })
  const text = formatLines(report)
  for (const line of ['1 commit not on main yet, with 7 lines', '1 commit that no branch has any more and that were not found on main', '1 commit in repositories with no main branch', '1 commit in partial clones', '100 lines in lock, copied-in, generated and very large files', '1 session that changed files']) expect(text).toContain(line)
})

it('leaves out what someone else made while a session ran, unless more than the time ties it to the session', async () => {
  const dir = repo()
  const by = (name: string, day: string, file: string, count: number, email = `${name}@example.com`) => {
    writeFileSync(join(dir, file), `${file}\n`.repeat(count))
    git(dir, ['add', '-A'])
    git(dir, ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '-m', `work of ${day}`], `${day}T10:30:00Z`)
    return git(dir, ['rev-parse', 'HEAD'])
  }
  commit(dir, '2026-04-10', { 'mine.ts': 10 })
  by('colleague', '2026-04-11', 'theirs.ts', 100)
  // The same person under GitHub's address for them, and under another name.
  by('T', '2026-04-12', 'web.ts', 3, '1+t@users.noreply.github.com')
  by('other name', '2026-04-13', 'old.ts', 4, 'T@example.com')
  // No setting has this one, but a commit the session is known to have made does.
  const recorded = by('helper', '2026-04-14', 'h1.ts', 5)
  by('helper', '2026-04-15', 'h2.ts', 5)
  const made = session('five', '2026-04-14')
  Object.assign(made.turns[0]!.assistantCalls[0]!, { toolSequence: [[{ tool: 'Bash', command: 'git commit', commits: [recorded] }]], timestamp: '2026-04-14T10:29:59.000Z' })
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-11'), session('three', '2026-04-12'), session('four', '2026-04-13'), made, session('six', '2026-04-15')]]])
  const report = await lines()
  expect(report.byEvidence).toMatchObject({ recorded: { commits: 1 }, 'time-window': { commits: 4 } })
  expect(report).toMatchObject({ added: 27, commits: 5, leftOut: { commits: { others: 1 } } })
  expect(formatLines(report)).toContain('1 commit that someone else made while a session ran')
})

it('takes helpers for a part of the session that started them', async () => {
  const dir = repo(), gone = join(root, 'no-such-folder')
  const helper = (id: string, of: string) => elsewhere(id, '2026-04-10', { lineage: { role: 'child', parentSessionId: of, evidence: 'provider-recorded' } })
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  use([[dir, [session('one', '2026-04-10')]], [gone, [elsewhere('six', '2026-04-10'), helper('agent-1', 'six'), helper('agent-2', 'agent-1'), helper('agent-3', 'one')]]])
  expect((await computeYield(linesRange(NOW))).details.filter(detail => detail.category === 'untracked')).toHaveLength(4)
  expect(await lines()).toMatchObject({ added: 10, commits: 1, leftOut: { sessions: 1 } })
  use([[gone, [elsewhere('six', '2026-04-10'), elsewhere('seven', '2026-04-10')]]])
  expect((await lines()).leftOut.sessions).toBe(2)
})

it('does not list a commit that was amended, since the new one counts for it', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  use([[dir, [session('one', '2026-04-10')]]])
  await lines()
  writeFileSync(join(dir, 'a.ts'), 'other\n')
  execFileSync('git', ['commit', '-q', '-a', '--amend', '-m', 'better'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: '2026-04-10T10:45:00Z' } })
  const report = await lines()
  expect(report).toMatchObject({ added: 1, commits: 1, leftOut: { commits: { dropped: 0, gone: 0 } } })
})

it('finds a squash made long after the period that was asked for', async () => {
  const dir = repo()
  commit(dir, '2026-01-10', { 'old.ts': 5 })
  commit(dir, '2026-02-10', { 'a.ts': 10 }, 'feat')
  commit(dir, '2026-02-11', { 'b.ts': 4 }, 'feat')
  commit(dir, '2026-02-12', { 'old.ts': 6 })
  git(dir, ['merge', '-q', '--squash', 'feat'])
  git(dir, ['commit', '-q', '-m', 'Ship feat'], '2026-05-12T10:00:00Z')
  git(dir, ['branch', '-q', '-D', 'feat'])
  use([[dir, [session('one', '2026-02-10'), session('two', '2026-02-11')]]])
  const february = { start: new Date(2026, 1, 1), end: new Date(2026, 1, 28, 23, 59, 59) }
  const report = await computeLines(february, 'all', [], [], NOW)
  expect(report).toMatchObject({ added: 14, present: 14, commits: 2, notOnMain: { commits: 0 } })
  expect(report.months[0]!.present).toEqual([0, 0, 0, 14, 14])
})

it('keeps what it knows of a project whose folder is away for a while', async () => {
  const dir = repo()
  commit(dir, '2026-03-10', { 'old.ts': 5 })
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  use([[dir, [session('one', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10 })
  renameSync(dir, `${dir}-away`)
  expect(await lines()).toMatchObject({ added: 0 })
  renameSync(`${dir}-away`, dir)
  use([])
  expect(await lines()).toMatchObject({ added: 10 })
})

it('clears away the folder of a run that was killed days ago, not one in use', async () => {
  const [old, fresh] = ['old', 'fresh'].map(name => mkdtempSync(join(tmpdir(), `codeburn-lines-${name}-`)))
  utimesSync(old!, new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000))
  use([])
  await lines()
  expect([old, fresh].map(dir => existsSync(dir!))).toEqual([false, true])
  rmSync(fresh!, { recursive: true })
})

it('leaves out the projects it had no time for, as a whole', async () => {
  const dir = repo()
  commit(dir, '2026-04-10', { 'a.ts': 10 })
  use([[dir, [session('one', '2026-04-10')]]])
  const report = await computeLines(linesRange(NOW), 'all', [], [], NOW, 0)
  expect(report).toMatchObject({ added: 0, commits: 0, leftOut: { commits: { time: 1 } } })
  expect(existsSync(join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v1.json'))).toBe(true)
})
