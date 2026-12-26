import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { computeLines, formatLines, linesRange } from '../src/lines.js'
import { computeYield } from '../src/yield.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'

vi.setConfig({ testTimeout: 120_000 })

const { sessions } = vi.hoisted(() => ({ sessions: vi.fn() }))
vi.mock('../src/parser.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/parser.js')>(),
  parseAllSessions: async ({ start, end }: { start: Date; end: Date }, provider: string) => (await sessions(provider) as ProjectSummary[]).map(project => ({
    ...project, sessions: project.sessions.filter(({ firstTimestamp, lastTimestamp }) => Date.parse(lastTimestamp!) >= +start && Date.parse(firstTimestamp!) <= +end),
  })),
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

afterEach(() => { vi.unstubAllEnvs() })

const NOW = new Date(2026, 5, 20, 12)
const git = (dir: string, args: string[], at = '') => execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {}) } }).trim()
const repo = (name = `r${made++}`): string => {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, ['init', '-q'])
  return dir
}
type Person = { name: string; email: string }
const BO: Person = { name: 'Bo', email: 'bo@example.com' }
const as = ({ name, email }: Person) => ['-c', `user.name=${name}`, '-c', `user.email=${email}`]
const write = (dir: string, files: Record<string, number>) => {
  for (const [name, count] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), Array.from({ length: count }, (_, i) => `${name} ${i}\n`).join(''))
  }
}
const commit = (dir: string, day: string, files: Record<string, number>, branch = 'main', by?: Person, message = `work of ${day}`) => {
  if (git(dir, ['symbolic-ref', '--short', 'HEAD']) !== branch) git(dir, ['switch', '-q', ...(git(dir, ['branch', '--list', branch]) ? [] : ['-c']), branch])
  write(dir, files)
  git(dir, ['add', '-A'])
  git(dir, [...(by ? as(by) : []), 'commit', '-q', '--allow-empty', '-m', message], `${day}T10:30:00Z`)
  return git(dir, ['rev-parse', 'HEAD'])
}
/** As GitHub does it: whoever opened the pull request is the author. */
const squash = (dir: string, branch: string, day: string, author?: Person, message = `Ship ${branch}`) => {
  git(dir, ['switch', '-q', 'main'])
  git(dir, ['merge', '-q', '--squash', branch])
  git(dir, [...as({ name: 'GitHub', email: 'noreply@github.com' }), 'commit', '-q', '-m', message, '--author', author ? `${author.name} <${author.email}>` : 'T <t@example.com>'], `${day}T10:30:00Z`)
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
/** A session whose only call ran `command`, or edited files, a second before the commit of that day. */
const calling = (id: string, day: string, call: { command?: string; edits?: string[]; commits?: string[]; printed?: string[] }): SessionSummary => {
  const made = session(id, day)
  Object.assign(made.turns[0]!.assistantCalls[0]!, { timestamp: `${day}T10:29:59.000Z`, toolSequence: call.edits ? [call.edits.map(file => ({ tool: 'Edit', file }))] : [[{ tool: 'Bash', ...call }]] })
  return made
}
const use = (projects: Array<[path: string, SessionSummary[]]>) => sessions.mockResolvedValue(projects.map(([projectPath, list]) => ({ project: projectPath.split('/').pop()!, projectPath, sessions: list })) as unknown as ProjectSummary[])
const lines = (...rest: [provider?: string, include?: string[], exclude?: string[]]) => computeLines(linesRange(NOW), rest[0], rest[1], rest[2], NOW)
const linesOf = (month: number) => computeLines({ start: new Date(2026, month - 1, 1), end: new Date(2026, month, 0, 23, 59, 59, 999) }, 'all', [], [], NOW)

it('covers twelve calendar months and reads main at the end of each and now', async () => {
  use([])
  const report = await lines()
  expect(report.months.map(month => month.month)).toEqual(['2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'])
  expect(report.points).toEqual(['2025-07-31', '2025-08-31', '2025-09-30', '2025-10-31', '2025-11-30', '2025-12-31', '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-20'])
  expect(formatLines(report)).toContain('No lines of a session were found on main in this time.')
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
  const file = join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v4.json')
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

  // The same when the tool only shortened the session.
  use([[dir, [session('one', '2026-04-12')]]])
  expect(await lines()).toMatchObject({ added: 14 })

  renameSync(dir, `${dir}-moved`)
  const gone = await lines()
  expect(gone).toMatchObject({ added: 0, leftOut: { commits: { gone: 2 } } })
  expect(formatLines(gone)).toContain('2 commits whose repository or commit is no longer there')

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

it('counts what a session recorded and what the person wrote, whatever ties the rest to a session', async () => {
  const dir = repo()
  commit(dir, '2026-04-10', { 'mine.ts': 10 })
  commit(dir, '2026-04-11', { 'theirs.ts': 100 }, 'main', BO)
  // The same name with another address is somebody else; the same address in capitals is not.
  commit(dir, '2026-04-12', { 'namesake.ts': 200 }, 'main', { name: 'T', email: 't@elsewhere.example' })
  commit(dir, '2026-04-13', { 'old.ts': 4 }, 'main', { name: 'other name', email: 'T@example.com' })
  // An agent's own name counts where the session recorded the commit, and says nothing about its other commits.
  const agent = { name: 'Agent', email: 'agent@example.com' }
  const recorded = commit(dir, '2026-04-14', { 'h1.ts': 5 }, 'main', agent)
  commit(dir, '2026-04-15', { 'h2.ts': 300 }, 'main', agent)
  // Half of the files are ones the session edited.
  commit(dir, '2026-04-16', { 'mine.ts': 11, 'billing.ts': 900 }, 'main', BO)
  // Its own call was refused by a hook; somebody else used the same words two minutes later.
  commit(dir, '2026-04-17', { 'lint.ts': 500 }, 'main', BO, 'fix lint')
  // Here the call printed the id.
  const printed = commit(dir, '2026-04-18', { 'h3.ts': 6 }, 'main', agent, 'more')
  use([[dir, [
    session('one', '2026-04-10'), session('two', '2026-04-11'), session('three', '2026-04-12'), session('four', '2026-04-13'),
    calling('five', '2026-04-14', { command: 'git commit', commits: [recorded] }), session('six', '2026-04-15'),
    calling('seven', '2026-04-16', { edits: [join(dir, 'mine.ts')] }),
    calling('eight', '2026-04-17', { command: 'git commit -am "fix lint" && git push' }),
    calling('nine', '2026-04-18', { command: 'git commit -am more', printed: [printed.slice(0, 7)] }),
  ]]])
  const report = await lines()
  expect(report.byEvidence).toMatchObject({ recorded: { commits: 1, added: 5 }, confirmed: { commits: 1, added: 6 }, 'commit-call': { commits: 0 }, 'edited-files': { commits: 0 }, 'time-window': { commits: 2, added: 14 } })
  expect(report).toMatchObject({ added: 25, commits: 4, leftOut: { commits: { others: 5 } } })
  expect(formatLines(report)).toContain('5 commits not known to be yours')
})

it.each<[string, (dir: string) => void]>([
  ['the config of git, by `author.*` before `user.*`', dir => { git(dir, ['config', 'author.name', 'Ana']); git(dir, ['config', 'author.email', 'ana@work.example']) }],
  ['the environment', () => { vi.stubEnv('GIT_AUTHOR_NAME', 'Ana'); vi.stubEnv('GIT_AUTHOR_EMAIL', 'ana@work.example') }],
  ['the config of one work tree', dir => {
    git(dir, ['config', 'extensions.worktreeConfig', 'true'])
    git(dir, ['worktree', 'add', '-q', '-b', 'side', `${dir}-tree`])
    git(`${dir}-tree`, ['config', '--worktree', 'user.email', 'ana@work.example'])
  }],
  ['the .mailmap of main', dir => {
    writeFileSync(join(dir, '.mailmap'), 'T <t@example.com> <ana@work.example>\n')
    commit(dir, '2026-04-20', {})
  }],
])('knows the person by %s', async (_, set) => {
  const dir = repo()
  commit(dir, '2026-04-09', { 'o.ts': 1 })
  commit(dir, '2026-04-10', { 'a.ts': 50 }, 'main', { name: 'Ana', email: 'ana@work.example' })
  commit(dir, '2026-04-11', { 'b.ts': 500 }, 'main', BO)
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-11')]]])
  expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { others: 2 } } })
  set(dir)
  expect(await lines()).toMatchObject({ added: 50, leftOut: { commits: { others: 1 } } })
})

it('leaves out all that no session recorded when git does not know who the person is', async () => {
  const dir = repo()
  const recorded = commit(dir, '2026-04-10', { 'a.ts': 10 })
  commit(dir, '2026-04-11', { 'b.ts': 500 }, 'main', BO)
  git(dir, ['config', 'user.useConfigOnly', 'true'])
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  use([[dir, [session('two', '2026-04-11')]]])
  expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { others: 1 } } })
  use([[dir, [calling('one', '2026-04-10', { command: 'git commit', commits: [recorded] }), session('two', '2026-04-11')]]])
  expect(await lines()).toMatchObject({ added: 10, leftOut: { commits: { others: 1 } } })
})

describe('a squash of several people', () => {
  /** Five lines of the person, 800 of somebody else. */
  const shared = () => {
    const dir = repo()
    commit(dir, '2026-04-01', { 'o.ts': 1 })
    commit(dir, '2026-04-10', { 'mine.ts': 5 }, 'feat')
    commit(dir, '2026-04-11', { 'theirs.ts': 800 }, 'feat', BO)
    return dir
  }

  it('gives the person only the lines that are theirs, and lists the others once', async () => {
    const dir = shared()
    squash(dir, 'feat', '2026-04-12')
    use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-12')]]])
    expect(await lines()).toMatchObject({ added: 5, present: 5, commits: 1, leftOut: { commits: { others: 1 } } })
    // For who never saw the first session the lines of its commit were written by hand.
    process.env['CODEBURN_CACHE_DIR'] = join(root, `cache${made++}`)
    use([[dir, [session('two', '2026-04-12')]]])
    expect(await lines()).toMatchObject({ added: 0, commits: 0, leftOut: { commits: { 'others': 1, 'no-session': 1 } } })
  })

  it('counts nothing of a single commit of somebody else that the person squashed', async () => {
    const dir = repo()
    commit(dir, '2026-04-01', { 'o.ts': 1 })
    commit(dir, '2026-04-10', { 'theirs.ts': 8 }, 'feat', BO)
    const sha = squash(dir, 'feat', '2026-04-11')
    const one = calling('one', '2026-04-11', { command: 'git commit', commits: [sha] })
    for (const list of [[one], [session('two', '2026-04-10'), one]]) {
      use([[dir, list]])
      expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { others: 1 } } })
    }
  })

  it('counts nothing of a branch that is somebody else\'s, though the person squashed it after main had moved', async () => {
    const dir = repo()
    commit(dir, '2026-04-01', { 'o.ts': 1 })
    commit(dir, '2026-04-10', { 'theirs.ts': 8 }, 'feat', BO)
    commit(dir, '2026-04-11', { 'more.ts': 8 }, 'feat', BO)
    commit(dir, '2026-04-12', { 'x.ts': 1 })
    git(dir, ['merge', '-q', '--squash', 'feat'])
    const sha = commit(dir, '2026-04-13', {})
    const one = calling('one', '2026-04-13', { command: 'git commit', commits: [sha] })
    use([[dir, [one]]])
    expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { others: 2 } } })
    // The same when sessions ran while the branch was made.
    use([[dir, [session('two', '2026-04-10'), session('three', '2026-04-11'), one]]])
    expect(await lines()).toMatchObject({ added: 0, leftOut: { commits: { others: 2 } } })
  })

  it('is split also in a copy that never had the branch', async () => {
    const dir = shared(), copy = `${dir}-copy`
    squash(dir, 'feat', '2026-04-12')
    git(root, ['clone', '-q', '--single-branch', `file://${dir}`, copy])
    commit(copy, '2026-04-13', { 'x.ts': 1 })
    use([[dir, [session('one', '2026-04-10')]], [copy, [session('two', '2026-04-12')]]])
    expect(await lines()).toMatchObject({ added: 5, present: 5, commits: 1, leftOut: { commits: { others: 1 } } })
  })

  it.each([['Bo <bo@example.com>', 0, 1], ['Claude <noreply@anthropic.com>', 805, 0], ['Copilot <198982749+Copilot@users.noreply.github.com>', 805, 0], ['T <t@example.com>', 805, 0]])('is left out as a whole when it says so itself and the branch is gone (%s)', async (name, added, mixed) => {
    const dir = shared()
    squash(dir, 'feat', '2026-04-12', undefined, `Ship it\n\nCo-authored-by: ${name}`)
    git(dir, ['branch', '-q', '-D', 'feat'])
    git(dir, ['reflog', 'expire', '--expire=now', '--all'])
    git(dir, ['prune', '--expire=now'])
    use([[dir, [session('two', '2026-04-12')]]])
    const report = await lines()
    expect(report).toMatchObject({ added, leftOut: { commits: { mixed, others: 0 } } })
    if (mixed) expect(formatLines(report)).toContain('1 commit with other work in the same commit')
  })
})

it('finds a squash whose last branch commit is somebody else\'s, also when the branch went on', async () => {
  const dir = repo()
  commit(dir, '2026-04-01', { 'o.ts': 1 })
  commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
  commit(dir, '2026-04-11', { 'c.ts': 5 }, 'feat', BO)
  squash(dir, 'feat', '2026-04-12', BO)
  commit(dir, '2026-04-20', { 'd.ts': 7 }, 'feat')
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-11'), session('three', '2026-04-12'), session('four', '2026-04-20')]]])
  const expected = { added: 50, present: 50, notOnMain: { commits: 1, added: 7 }, leftOut: { commits: { others: 1, dropped: 0 } } }
  expect(await lines()).toMatchObject(expected)
  use([])
  expect(await lines()).toMatchObject(expected)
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

it('says the same of a month whether that or the year was asked for', async () => {
  const dir = repo()
  commit(dir, '2026-01-10', { 'old.ts': 5 })
  // Begun in March, squashed in April, and gone on with.
  commit(dir, '2026-03-28', { 'b.ts': 50 }, 'feat')
  commit(dir, '2026-04-05', { 'c.ts': 10 }, 'feat')
  squash(dir, 'feat', '2026-04-06')
  commit(dir, '2026-04-20', { 'd.ts': 7 }, 'feat')
  // March's file, written a second time in another project in May.
  const other = repo()
  commit(other, '2026-01-10', { 'other.ts': 5 })
  git(other, ['fetch', '-q', dir, 'feat'])
  git(other, ['cherry-pick', 'FETCH_HEAD~2'], '2026-05-05T10:30:00Z')
  use([[dir, [session('one', '2026-03-28'), session('two', '2026-04-05'), session('ship', '2026-04-06'), session('three', '2026-04-20')]], [other, [calling('four', '2026-05-05', { command: 'git commit', commits: [git(other, ['rev-parse', 'HEAD'])] })]]])
  const year = await lines()
  expect(year).toMatchObject({ added: 60, present: 60, notOnMain: { commits: 1, added: 7 } })
  for (const month of [3, 4, 5]) {
    const { months, ...report } = await linesOf(month)
    const row = year.months.find(({ month: name }) => name === months[0]!.month)!
    expect(months[0]).toEqual({ ...row, present: row.present.slice(-months.length) })
    expect(report.notOnMain.commits).toBe(month === 4 ? 1 : 0)
  }
})

it('counts a session for each month it ran in', async () => {
  const gone = join(root, 'no-such-folder')
  use([[gone, [elsewhere('one', '2026-03-10'), elsewhere('two', '2026-04-10')]]])
  expect((await lines()).leftOut.sessions).toBe(2)
  expect((await linesOf(3)).leftOut.sessions).toBe(1)
  expect((await linesOf(5)).leftOut.sessions).toBe(0)
})

it('keeps the better evidence of a session that is gone against one that only ran beside it', async () => {
  const dir = repo()
  commit(dir, '2026-04-01', { 'o.ts': 1 })
  const sha = commit(dir, '2026-04-10', { 'a.ts': 100 }, 'main', { name: 'Agent', email: 'agent@example.com' })
  const one = calling('one', '2026-04-10', { command: 'git commit', commits: [sha] }), two = session('two', '2026-04-10')
  const expected = { added: 100, byEvidence: { recorded: { commits: 1 } }, leftOut: { commits: { others: 0 } } }
  use([[dir, [one, two]]])
  expect(await lines()).toMatchObject(expected)
  use([[dir, [two]]])
  expect(await lines()).toMatchObject(expected)
  expect(await lines()).toMatchObject(expected)
})

it('lists every commit once that is in none of the numbers, and nothing that is no commit of a branch', async () => {
  const dir = repo()
  commit(dir, '2026-04-01', { 'a.ts': 20, 'b.ts': 50 })
  commit(dir, '2026-04-10', { 'c.ts': 5 })
  // One only removes, one only changes a lock file, one is empty.
  git(dir, ['rm', '-q', 'b.ts'])
  commit(dir, '2026-04-11', {})
  commit(dir, '2026-04-12', { 'yarn.lock': 500 })
  commit(dir, '2026-04-13', {})
  // Amended as somebody new at another time.
  commit(dir, '2026-04-14', { 'd.ts': 50 })
  write(dir, { 'd.ts': 55 })
  git(dir, ['commit', '-q', '-a', '--amend', '--no-edit', '--reset-author'], '2026-04-14T10:35:00Z')
  // The stash and a note.
  write(dir, { 'a.ts': 30 })
  git(dir, ['stash', '-q'], '2026-04-15T10:30:00Z')
  git(dir, ['notes', 'add', '-m', Array.from({ length: 25 }, (_, i) => `note ${i}`).join('\n')], '2026-04-16T10:30:00Z')
  // A commit of somebody else that the person rebased.
  const theirs = commit(dir, '2026-04-17', { 'bo.ts': 40 }, 'bo', BO)
  commit(dir, '2026-04-18', { 'e.ts': 1 })
  git(dir, ['cherry-pick', theirs], '2026-04-17T10:40:00Z')
  // Somebody else's merge.
  git(dir, [...as(BO), 'merge', '-q', '--no-ff', '-m', 'Merge bo', 'bo'], '2026-04-19T10:30:00Z')
  // Rebased, with a line more, and not on main yet.
  const old = commit(dir, '2026-04-20', { 'f.ts': 3 }, 'late')
  git(dir, ['switch', '-q', '-C', 'late', 'main'])
  write(dir, { 'f.ts': 4 })
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-C', old], '2026-04-22T10:30:00Z')
  git(dir, ['switch', '-q', 'main'])
  use([[dir, ['10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20'].map(day => session(day, `2026-04-${day}`))]])
  for (let run = 0; run < 2; run++) {
    expect(await lines()).toMatchObject({
      added: 5 + 55 + 1, commits: 3, notOnMain: { commits: 1, added: 4 },
      leftOut: { lines: 500, commits: { 'no-lines': 2, others: 1, dropped: 0, gone: 0 } },
    })
  }
})

it('gives the lines of a stash to the commit that brought them', async () => {
  const dir = repo()
  commit(dir, '2026-04-01', { 'a.ts': 20 })
  write(dir, { 'a.ts': 30 })
  git(dir, ['stash', '-q'], '2026-04-15T10:30:00Z')
  git(dir, ['stash', 'apply', '-q'])
  commit(dir, '2026-05-10', { 'a.ts': 30 })
  // A clone on the same disk has the commits of the stash too, but not what they are.
  git(root, ['clone', '-q', dir, `${dir}-copy`])
  use([[dir, [session('one', '2026-04-15'), session('two', '2026-05-10')]], [`${dir}-copy`, [session('three', '2026-05-10')]]])
  const { months, commits, leftOut } = await lines()
  expect([commits, ...months.slice(-3).map(month => month.added), leftOut.commits.dropped, leftOut.commits.others]).toEqual([1, 0, 10, 0, 0, 0])
})

it('says that some are left when that is less than 1%', async () => {
  const dir = repo()
  commit(dir, '2026-04-10', { 'a.ts': 1000 })
  commit(dir, '2026-05-10', { 'a.ts': 3 }, 'main', BO)
  use([[dir, [session('one', '2026-04-10')]]])
  expect(formatLines(await lines())).toMatch(/2026-04 +1 +1,000 +3 +<1%\nTotal +1 +1,000 +3 +<1%/)
})

it('counts once what one copy has as a branch and the other squashed', async () => {
  const dir = repo(), copy = `${dir}-copy`
  commit(dir, '2026-04-01', { 'o.ts': 1 })
  commit(dir, '2026-04-10', { 'a.ts': 10 }, 'feat')
  commit(dir, '2026-04-11', { 'b.ts': 6 }, 'feat')
  git(dir, ['switch', '-q', 'main'])
  git(root, ['clone', '-q', dir, copy])
  squash(copy, 'origin/feat', '2026-04-12')
  git(dir, ['pull', '-q', copy, 'main'])
  use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-11')]], [copy, [session('three', '2026-04-12')]]])
  expect(await lines()).toMatchObject({ added: 16, present: 16, commits: 2, repositories: 1, notOnMain: { commits: 0 } })
})

it('takes a commit for amended when one copy knows that it was', async () => {
  const dir = repo(), copy = `${dir}-copy`
  commit(dir, '2026-04-01', { 'o.ts': 1 })
  commit(dir, '2026-04-10', { 'a.ts': 3 })
  write(dir, { 'a.ts': 4 })
  git(dir, ['commit', '-q', '-a', '--amend', '--no-edit', '--reset-author'], '2026-04-10T10:35:00Z')
  // On one disk a clone gets every object, also what nothing reaches any more, and no reflog.
  git(root, ['clone', '-q', dir, copy])
  use([[dir, [session('one', '2026-04-10')]], [copy, [session('two', '2026-04-01')]]])
  expect(await lines()).toMatchObject({ added: 5, commits: 2, leftOut: { commits: { dropped: 0 } } })
})

it('says that lines wait in one project though another one has the same', async () => {
  const [one, two] = [repo(), repo()]
  commit(one, '2026-04-01', { 'one.ts': 2 })
  commit(one, '2026-04-10', { 'ci.yml': 80 })
  commit(two, '2026-04-01', { 'two.ts': 2 })
  commit(two, '2026-04-15', { 'ci.yml': 80 }, 'feat')
  use([[one, [session('one', '2026-04-10')]], [two, [session('two', '2026-04-15')]]])
  expect(await lines()).toMatchObject({ added: 80, notOnMain: { commits: 1, added: 80 } })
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
  expect(existsSync(join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v4.json'))).toBe(true)
})

// --- Whose the lines are: every case that was once answered wrong, in one table ---

const ANA: Person = { name: 'Ana', email: 'ana@work.example' }
const BOT: Person = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }
const CLAUDE: Person = { name: 'Claude', email: 'noreply@anthropic.com' }
const TOOLS = [
  'Claude <noreply@anthropic.com>', 'Amp <amp@ampcode.com>', 'Warp <agent@warp.dev>', 'Crush <crush@charm.land>', 'Codex <codex@openai.com>', 'Gemini CLI <gemini-cli@google.com>',
  'Copilot <198982749+Copilot@users.noreply.github.com>', 'Cursor Agent <cursoragent@cursor.com>', 'Devin AI <158243242+devin-ai-integration[bot]@users.noreply.github.com>', 'Qwen-Coder <qwen-coder@alibabacloud.com>', 'Kilo Code <kilocode@kilocode.ai>',
]
const several = (tag: string, count: number) => Array.from({ length: count }, (_, i) => `${tag} ${i}\n`).join('')
const put = (dir: string, texts: Record<string, string>) => { for (const [name, text] of Object.entries(texts)) writeFileSync(join(dir, name), text) }
/** A repository somebody else began; every folder has its own. */
const begun = (texts: Record<string, string> = {}) => {
  const dir = repo()
  put(dir, texts)
  commit(dir, '2026-03-01', { 'o.ts': 20 }, 'main', BO)
  return dir
}
/** Squashes on this computer; `texts` are what was changed in the same commit, and settle a conflict. */
const take = (dir: string, branch: string, day: string, texts?: Record<string, string>, into = 'main') => {
  git(dir, ['switch', '-q', into])
  try {
    git(dir, ['merge', '-q', '--squash', branch])
  } catch (error) {
    if (!texts) throw error
  }
  put(dir, texts ?? {})
  return commit(dir, day, {}, into)
}
const amend = (dir: string, files: Record<string, number>, day: string) => {
  write(dir, files)
  git(dir, ['add', '-A'])
  execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: `${day}T10:35:00Z` } })
}
const forget = (dir: string, ...branches: string[]) => {
  for (const branch of branches) git(dir, ['branch', '-q', '-D', branch])
  git(dir, ['reflog', 'expire', '--expire=now', '--all'])
  git(dir, ['prune', '--expire=now'])
}
const upstream = (dir: string) => {
  git(root, ['init', '-q', '--bare', `${dir}.git`])
  git(dir, ['remote', 'add', 'origin', `${dir}.git`])
  git(dir, ['push', '-q', '-u', 'origin', 'main'])
  return () => {
    git(root, ['clone', '-q', `${dir}.git`, `${dir}-web`])
    return `${dir}-web`
  }
}
const beside = (dir: string, ...days: string[]): [string, SessionSummary[]] => [dir, days.map(day => session(day, day))]
/** Written and still there, then what waits and what was left out. */
const said = ({ added, present, notOnMain, leftOut }: Awaited<ReturnType<typeof lines>>) => [
  `${added}/${present}`,
  ...notOnMain.commits ? [`${notOnMain.commits} wait with ${notOnMain.added}`] : [],
  ...Object.entries(leftOut.commits).flatMap(([reason, count]) => count ? [`${count} ${reason}`] : []),
  ...leftOut.lines ? [`${leftOut.lines} lines left`] : [],
].join(', ')
type Run = ((...projects: Array<[path: string, SessionSummary[]]>) => Promise<unknown>) & { only: (...filter: Parameters<typeof lines>) => Promise<unknown> }
const ofCodex = (session: SessionSummary): SessionSummary => {
  for (const turn of session.turns) for (const call of turn.assistantCalls) call.provider = 'codex'
  return session
}
/** Lines that say enough to be told from others, `from` one number `to` another. */
const code = (tag: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `const ${tag}${from + i} = readInvoice(${from + i})\n`).join('')

const CASES: Array<[name: string, want: string[], make: (run: Run, dir: string) => unknown]> = [
  // Lines of somebody else in a commit of the person.
  ['a branch of somebody else, squashed', ['0/0, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    return run([dir, [calling('one', '2026-04-12', { command: 'git commit', commits: [take(dir, 'bo', '2026-04-12')] })]])
  }],
  ['the same with one line of the person in it', ['1/1, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    return run([dir, [calling('one', '2026-04-12', { command: 'git commit', commits: [take(dir, 'bo', '2026-04-12', { 'package.json': '{ "version": "1.2.0" }\n' })] })]])
  }],
  ['the same with a conflict of one line that the person settled', ['1/1, 1 others'], (run, dir) => {
    git(dir, ['switch', '-q', '-c', 'bo'])
    put(dir, { 'a.ts': 'one\nBO\nthree\n' })
    commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    put(dir, { 'a.ts': 'one\nMAIN\nthree\n' })
    commit(dir, '2026-04-11', {}, 'main', BO)
    take(dir, 'bo', '2026-04-12', { 'a.ts': 'one\nMAIN BO\nthree\n' })
    return run(beside(dir, '2026-04-12'))
  }],
  ['a branch of both, squashed with one line more', ['6/6, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'mine.ts': 5 }, 'feat')
    commit(dir, '2026-04-11', { 'bo.ts': 800 }, 'feat', BO)
    take(dir, 'feat', '2026-04-12', { 'a.ts': 'one\ntwo\nthree\nfour\n' })
    return run(beside(dir, '2026-04-10', '2026-04-12'))
  }],
  ['the first of two commits of somebody else, taken over', ['0/0, 1 others'], (run, dir) => {
    const first = commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    commit(dir, '2026-04-11', { 'more.ts': 5 }, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['cherry-pick', '-n', first])
    commit(dir, '2026-04-12', {})
    forget(dir)
    return run(beside(dir, '2026-04-12'))
  }],
  ['one file of somebody else\'s branch, and five lines of the person', ['5/5, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 800, 'other.ts': 9 }, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['checkout', 'bo', '--', 'bo.ts'])
    commit(dir, '2026-04-12', { 'mine.ts': 5 })
    return run(beside(dir, '2026-04-12'))
  }],
  ['a block of somebody else, there a second time after the person took it over', ['2/2, 6 lines left'], (run, dir) => {
    const block = Array.from({ length: 6 }, (_, i) => `const billing${i} = readInvoice(${i})\n`).join('')
    put(dir, { 'a.ts': `one\n${block}three\n` })
    commit(dir, '2026-04-10', {}, 'main', BO)
    put(dir, { 'a.ts': `one\n${block}three\nmine\n${block}mine too\n` })
    commit(dir, '2026-04-12', {})
    return run(beside(dir, '2026-04-12'))
  }],
  ...(['squashed', 'merged'] as const).map((how): typeof CASES[number] => [`a branch of somebody else squashed into the person's own, that one ${how}`, ['5/5, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    commit(dir, '2026-04-11', { 'mine.ts': 5 }, 'feat')
    take(dir, 'bo', '2026-04-12', undefined, 'feat')
    commit(dir, '2026-04-13', { 'z.ts': 3 }, 'main', BO)
    if (how === 'squashed') take(dir, 'feat', '2026-04-14')
    else git(dir, ['merge', '-q', '--no-ff', '--no-edit', 'feat'], '2026-04-14T10:30:00Z')
    return run(beside(dir, '2026-04-11', '2026-04-12', '2026-04-14'))
  }]),
  ['a branch of somebody else, squashed while many small commits touch other files', ['0/0, 3 wait with 6, 1 others'], (run, dir) => {
    for (let i = 1; i < 4; i++) commit(dir, `2026-04-0${i}`, { 'o.ts': 20 + 2 * i }, 'mine')
    git(dir, ['switch', '-q', 'main'])
    for (let i = 1; i < 10; i++) commit(dir, `2026-03-1${i}`, { [`old${i}.ts`]: i }, `old${i}`, BO)
    git(dir, ['switch', '-q', 'main'])
    for (let i = 1; i < 10; i++) commit(dir, `2026-04-1${i}`, { [`m${i}.ts`]: i }, 'main', BO)
    commit(dir, '2026-04-20', { 'bo.ts': 800 }, 'bo', BO)
    take(dir, 'bo', '2026-04-21')
    return run(beside(dir, '2026-04-01', '2026-04-02', '2026-04-03', '2026-04-21'))
  }],
  ['a commit of somebody else that the person rebased', ['5/5, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 300 }, 'bo', BO)
    commit(dir, '2026-04-11', { 'mine.ts': 5 })
    git(dir, ['cherry-pick', 'bo'], '2026-04-10T10:40:00Z')
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['a file both have touched', ['61/61, 1 others'], (run, dir) => {
    put(dir, { 'CHANGELOG.md': '- login\n' })
    commit(dir, '2026-04-10', { 'login.ts': 60 })
    put(dir, { 'CHANGELOG.md': '- login\n- billing\n' })
    git(dir, ['add', '-A'])
    write(dir, { 'billing.ts': 900 })
    git(dir, ['add', '-A'])
    git(dir, [...as(BO), 'commit', '-q', '-m', 'billing'], '2026-04-10T10:50:00Z')
    return run([dir, [calling('one', '2026-04-10', { edits: [join(dir, 'CHANGELOG.md'), join(dir, 'login.ts')] })]])
  }],
  ['a squash that names somebody else, whoever made it, when the branch is gone', ['0/0, 2 mixed'], (run, dir) => {
    commit(dir, '2026-04-11', { 'billing.ts': 800 }, 'main', undefined, 'Billing\n\nCo-authored-by: Bo <bo@example.com>')
    commit(dir, '2026-04-12', { 'more.ts': 800 }, 'feat', BO)
    squash(dir, 'feat', '2026-04-13', undefined, 'More (#4)\n\nCo-authored-by: Bo <bo@example.com>')
    git(dir, ['switch', '-q', '--detach'])
    git(dir, ['branch', '-q', '-f', 'feat', 'main'])
    forget(dir)
    git(dir, ['switch', '-q', 'main'])
    return run(beside(dir, '2026-04-11', '2026-04-13'))
  }],
  ['tools named as co-authors', ['550/550'], (run, dir) => {
    const days = TOOLS.map((name, i) => {
      commit(dir, `2026-04-${10 + i}`, { [`f${i}.ts`]: 50 }, 'main', undefined, `feat\n\nCo-authored-by: ${name}`)
      return `2026-04-${10 + i}`
    })
    return run(beside(dir, ...days))
  }],
  ['tools CodeBurn does not know by that name', ['0/0, 2 mixed'], (run, dir) => {
    commit(dir, '2026-04-10', { 'a.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: Junie <junie@jetbrains.com>')
    commit(dir, '2026-04-11', { 'b.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: aider (gpt-5) <aider@aider.chat>')
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['a tool named as co-author that has a commit of its own on a branch', ['100/100'], (run, dir) => {
    commit(dir, '2026-04-01', { 'typo.ts': 1 }, 'cursor/typo', { name: 'Cursor Agent', email: 'cursoragent@cursor.com' })
    commit(dir, '2026-04-02', { 'copilot.ts': 1 }, 'copilot/fix', { name: 'copilot-swe-agent[bot]', email: '198982749+Copilot@users.noreply.github.com' })
    commit(dir, '2026-04-10', { 'a.ts': 40 }, 'main', undefined, 'feat\n\nCo-authored-by: Cursor <cursoragent@cursor.com>')
    commit(dir, '2026-04-11', { 'b.ts': 35 }, 'main', undefined, 'feat\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>')
    commit(dir, '2026-04-12', { 'c.ts': 25 }, 'main', undefined, 'feat\n\nCo-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>')
    return run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
  }],
  ['people whose names look like those of tools', ['0/0, 2 mixed'], (run, dir) => {
    commit(dir, '2026-04-01', { 'claude.ts': 1 }, 'main', { name: 'Claude', email: 'claude@monet.example' })
    commit(dir, '2026-04-10', { 'a.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: Claude <claude@monet.example>')
    commit(dir, '2026-04-11', { 'b.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: Z\u00e9 <ze@example.com>')
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['a branch written by an agent nobody ran here, squashed with one line of the person', ['1/1, 1 no-session'], (run, dir) => {
    commit(dir, '2026-04-10', { 'bo.ts': 800 }, 'claude/task', CLAUDE)
    take(dir, 'claude/task', '2026-04-12', { 'mine.ts': 'mine\n' })
    return run(beside(dir, '2026-04-12'))
  }],
  ['the person named by their second computer, before and after `.mailmap` says so', ['0/0, 1 mixed', '50/50'], async (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: T <t@laptop.local>')
    await run(beside(dir, '2026-04-10'))
    put(dir, { '.mailmap': 'T <t@example.com> <t@laptop.local>\n' })
    commit(dir, '2026-04-20', {}, 'main', BO)
    return run(beside(dir, '2026-04-10'))
  }],
  ['a co-author line folded in two, and one with control characters', ['50/50'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'main', undefined, 'feat\n\nCo-authored-by: Claude\n <noreply@anthropic.com>')
    commit(dir, '2026-04-11', { 'c.ts': 5 }, 'bo', BO, 'x\n\nCo-authored-by: Some One\n zz\x1f\x1f1799999999\x1f1799999999\x1ft@example.com\x1ft@example.com\x1f')
    git(dir, ['switch', '-q', 'main'])
    return run(beside(dir, '2026-04-10'))
  }],

  // Who the person is.
  ['a run as somebody else widens nothing later', ['50/50, 1 others', '700/700, 1 others', '50/50, 1 others'], async (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    commit(dir, '2026-04-11', { 'c.ts': 700 }, 'main', BO)
    const all = beside(dir, '2026-04-10', '2026-04-11')
    await run(all)
    git(dir, ['config', 'user.email', BO.email])
    await run(all)
    git(dir, ['config', '--unset', 'user.email'])
    return run(all)
  }],
  ['a bot that a script left in the config', ['0/0, 2 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    commit(dir, '2026-04-11', { 'c.ts': 700 }, 'main', BOT)
    git(dir, ['config', 'user.name', BOT.name])
    git(dir, ['config', 'user.email', BOT.email])
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['one recorded commit as a bot, then those of the bot', ['1/1, 2 others'], (run, dir) => {
    const sha = commit(dir, '2026-04-10', { 'VERSION': 1 }, 'main', BOT)
    for (const day of ['2026-04-11', '2026-04-12']) commit(dir, day, { [`${day}.md`]: 800 }, 'main', BOT)
    return run([dir, [calling('one', '2026-04-10', { command: './release.sh', commits: [sha] }), session('two', '2026-04-11'), session('three', '2026-04-12')]])
  }],
  ['agents that commit under one name on two computers', ['30/30, 2 others'], (run, dir) => {
    const sha = commit(dir, '2026-04-10', { 'b.ts': 30 }, 'main', CLAUDE)
    for (const day of ['2026-04-11', '2026-04-12']) commit(dir, day, { [`${day}.ts`]: 400 }, 'main', CLAUDE)
    return run([dir, [calling('one', '2026-04-10', { command: 'git commit', commits: [sha] }), session('two', '2026-04-11'), session('three', '2026-04-12')]])
  }],
  ['somebody with the same first name', ['20/20, 1 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'a.ts': 20 })
    commit(dir, '2026-04-11', { 'b.ts': 500 }, 'main', { name: 't', email: 't.moreau@example.com' })
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['one refused commit with the words of somebody else', ['0/0, 3 others'], (run, dir) => {
    commit(dir, '2026-04-10', { 'x.ts': 3 }, 'main', BO, 'fix lint')
    for (const day of ['2026-04-11', '2026-04-12']) commit(dir, day, { [`${day}.ts`]: 300 }, 'main', BO)
    return run([dir, [calling('one', '2026-04-10', { command: 'git commit -am "fix lint" && git push' }), session('two', '2026-04-11'), session('three', '2026-04-12')]])
  }],
  ['an address for a folder that is reached through a link', ['50/50'], (run) => {
    const home = process.env['HOME']!, dir = join(root, 'drive', 'work', 'app')
    mkdirSync(dir, { recursive: true })
    symlinkSync(join(root, 'drive', 'work'), join(home, 'work'))
    writeFileSync(join(home, 'linked'), `${readFileSync(process.env['GIT_CONFIG_GLOBAL']!, 'utf-8')}[includeIf "gitdir:~/work/"]\npath = ~/work.inc\n`)
    writeFileSync(join(home, 'work.inc'), `[user]\nemail = ${ANA.email}\n`)
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, 'linked'))
    git(dir, ['init', '-q'])
    commit(dir, '2026-03-01', { 'o.ts': 1 }, 'main', BO)
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'main', ANA)
    return run(beside(dir, '2026-04-10'))
  }],
  ['the button of a website that writes another address, before and after `.mailmap` says so', ['50/50, 1 others', '80/80'], async (run, dir) => {
    const web: Person = { name: 't-dev', email: '123+t-dev@users.noreply.github.com' }
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    squash(dir, 'feat', '2026-04-11', web)
    commit(dir, '2026-04-12', { 'README.md': 30 }, 'main', web)
    await run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
    put(dir, { '.mailmap': `T <t@example.com> <${web.email}>\n` })
    commit(dir, '2026-04-20', {}, 'main', BO)
    return run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
  }],

  // What a colleague's branch brought stays theirs when the branch is gone.
  ['a squash of a branch that is then deleted on the server, and thrown away', ['3/3, 1 others', '3/3, 1 others', '3/3, 1 others', '0/0, 1 mixed', '0/0, 1 mixed'], async (run, dir) => {
    const there = upstream(dir)()
    commit(there, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    git(there, ['push', '-q', 'origin', 'bo'])
    git(dir, ['fetch', '-q'])
    take(dir, 'origin/bo', '2026-04-12', { 'mine.ts': several('mine', 3) })
    await run(beside(dir, '2026-04-12'))
    git(there, ['push', '-q', 'origin', '--delete', 'bo'])
    git(dir, ['fetch', '-q', '--prune'])
    await run(beside(dir, '2026-04-12'))
    await run()
    forget(dir)
    git(dir, ['gc', '-q', '--prune=now'])
    await run(beside(dir, '2026-04-12'))
    return run()
  }],
  ['the same, asked for the first time after the branch is deleted', ['3/3, 1 others'], (run, dir) => {
    const there = upstream(dir)()
    commit(there, '2026-04-10', { 'bo.ts': 800 }, 'bo', BO)
    git(there, ['push', '-q', 'origin', 'bo'])
    git(dir, ['fetch', '-q'])
    take(dir, 'origin/bo', '2026-04-12', { 'mine.ts': several('mine', 3) })
    git(there, ['push', '-q', 'origin', '--delete', 'bo'])
    git(dir, ['fetch', '-q', '--prune'])
    return run(beside(dir, '2026-04-12'))
  }],
  ['put in the stash first, and a copy a tool made before the commit', ['30/30'], (run, dir) => {
    write(dir, { 'b.ts': 30 })
    git(dir, ['add', '-A'])
    git(dir, ['stash', '-q'], '2026-04-09T10:30:00Z')
    git(dir, ['stash', 'pop', '-q', '--index'])
    git(dir, [...as({ name: 'Codex Snapshot', email: 'snapshot@codex.local' }), 'commit-tree', git(dir, ['write-tree']), '-p', 'HEAD', '-m', 'snapshot'], '2026-04-09T11:30:00Z')
    commit(dir, '2026-04-10', {})
    return run(beside(dir, '2026-04-10'))
  }],

  // Once each, wherever a commit went.
  ['two commits in one second', ['0/0, 2 wait with 100'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    commit(dir, '2026-04-10', { 'c.ts': 50 }, 'feat')
    git(dir, ['switch', '-q', 'main'])
    return run(beside(dir, '2026-04-10'))
  }],
  ['an old clone with one commit of its own', ['310/310', '310/310, 1 wait with 5'], async (run, dir) => {
    const there = upstream(dir)()
    for (let i = 1; i < 4; i++) commit(dir, `2026-04-0${i}`, { [`w${i}.ts`]: 100 })
    commit(dir, '2026-04-04', { 'w4.ts': 10 })
    git(dir, ['push', '-q', 'origin', 'main'])
    const days = beside(dir, '2026-04-01', '2026-04-02', '2026-04-03', '2026-04-04')
    await run(days)
    commit(there, '2026-06-10', { 'note.md': 5 })
    return run(days, beside(there, '2026-06-10'))
  }],
  ['six commits on local main that went out as a squash, and what the server has since', ['130/130'], (run, dir) => {
    const web = upstream(dir)
    for (let i = 1; i < 7; i++) commit(dir, `2026-04-0${i}`, { [`l${i}.ts`]: 5 })
    git(dir, ['push', '-q', 'origin', 'main:pr'])
    const there = web()
    squash(there, 'origin/pr', '2026-04-08')
    git(there, ['push', '-q', 'origin', 'main'])
    git(dir, ['fetch', '-q'])
    git(dir, ['switch', '-q', '-c', 'next', 'origin/main'])
    commit(dir, '2026-04-10', { 'n.ts': 100 }, 'next')
    git(dir, ['push', '-q', 'origin', 'next'])
    git(there, ['fetch', '-q'])
    squash(there, 'origin/next', '2026-04-11')
    git(there, ['push', '-q', 'origin', 'main'])
    git(dir, ['fetch', '-q'])
    git(dir, ['switch', '-q', 'main'])
    return run(beside(dir, ...Array.from({ length: 6 }, (_, i) => `2026-04-0${i + 1}`), '2026-04-10'))
  }],
  ['a clone for each task, of which only the main one was fetched since', ['120/120'], (run, dir) => {
    upstream(dir)
    const web = `${dir}-web`, tasks = [1, 2].map(i => `${dir}-task${i}`)
    git(root, ['clone', '-q', `${dir}.git`, web])
    for (const [i, task] of tasks.entries()) {
      git(root, ['clone', '-q', `${dir}.git`, task])
      commit(task, `2026-04-1${i}`, { [`t${i}.ts`]: 50 }, `task${i}`)
      git(task, ['push', '-q', 'origin', `task${i}`])
      git(web, ['fetch', '-q'])
      squash(web, `origin/task${i}`, `2026-04-1${i + 3}`)
      git(web, ['push', '-q', 'origin', 'main', `:task${i}`])
    }
    git(dir, ['pull', '-q', '--ff-only'])
    commit(dir, '2026-04-20', { 'own.ts': 20 })
    return run(...tasks.map((task, i) => beside(task, `2026-04-1${i}`)), beside(dir, '2026-04-20'))
  }],
  ['two products that began as one', ['90/90'], (run, dir) => {
    const other = `${dir}-other`
    commit(dir, '2026-04-01', { 'start.ts': 10 })
    git(root, ['clone', '-q', dir, other])
    git(other, ['remote', 'remove', 'origin'])
    upstream(dir)
    upstream(other)
    commit(dir, '2026-04-10', { 'one.ts': 50 })
    commit(other, '2026-04-11', { 'two.ts': 30 })
    git(dir, ['push', '-q', 'origin', 'main'])
    git(other, ['push', '-q', 'origin', 'main'])
    return run(beside(dir, '2026-04-01', '2026-04-10'), beside(other, '2026-04-11'))
  }],
  ['one tool\'s branch squashed by another tool: the parts add up', ['600/600', '500/500', '100/100', '600/600'], async (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 500 }, 'feat')
    take(dir, 'feat', '2026-04-12', { 'v.ts': several('v', 100) })
    await run([dir, [ofCodex(session('one', '2026-04-10')), session('two', '2026-04-12')]])
    await run.only('codex')
    await run.only('claude')
    return run.only()
  }],
  ['a hidden project whose branch was squashed in another folder', ['100/100', '600/600'], async (run, dir) => {
    const secret = `${dir}-secret`
    git(dir, ['worktree', 'add', '-q', '-b', 'feat', secret])
    commit(secret, '2026-04-10', { 'b.ts': 500 }, 'feat')
    take(dir, 'feat', '2026-04-12', { 'v.ts': several('v', 100) })
    use([beside(secret, '2026-04-10'), beside(dir, '2026-04-12')])
    await run.only('all', [], [secret])
    return run.only()
  }],
  ['amended after it was pushed', ['0/0, 1 wait with 101'], (run, dir) => {
    upstream(dir)
    commit(dir, '2026-04-10', { 'b.ts': 100 }, 'feat')
    git(dir, ['push', '-q', 'origin', 'feat'])
    amend(dir, { 'b.ts': 101 }, '2026-04-10')
    return run(beside(dir, '2026-04-10'))
  }],
  ['every version kept by a tool, the last one on main', ['100/100'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 20 })
    for (let i = 2; i <= 5; i++) {
      git(dir, ['update-ref', `refs/jj/keep/${i}`, 'HEAD'])
      amend(dir, { 'b.ts': i * 20 }, `2026-04-1${i}`)
    }
    return run(beside(dir, '2026-04-10'))
  }],
  ['a branch that has the version before', ['101/101'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 100 }, 'feat')
    git(dir, ['branch', '-q', 'backup'])
    amend(dir, { 'b.ts': 101 }, '2026-04-10')
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['merge', '-q', '--ff-only', 'feat'])
    return run(beside(dir, '2026-04-10'))
  }],
  ['amended as somebody new', ['55/55'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    write(dir, { 'b.ts': 55 })
    git(dir, ['commit', '-q', '-a', '--amend', '--no-edit', '--reset-author'], '2026-04-10T10:35:00Z')
    return run(beside(dir, '2026-04-10'))
  }],
  ['squashed into a second branch, and that one into main', ['0/0, 2 wait with 80', '80/80'], async (run, dir) => {
    git(dir, ['branch', '-q', 'develop'])
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    commit(dir, '2026-04-11', { 'c.ts': 30 }, 'feat')
    take(dir, 'feat', '2026-04-12', undefined, 'develop')
    commit(dir, '2026-04-13', { 'bo.ts': 40 }, 'develop', BO)
    await run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
    squash(dir, 'develop', '2026-04-14', BO)
    return run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
  }],
  ['on local main by mistake, squashed there and shortened by somebody else since', ['50/10'], (run, dir) => {
    const web = upstream(dir)
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    git(dir, ['push', '-q', 'origin', 'main:feat'])
    const there = web()
    commit(there, '2026-04-11', { 'z.ts': 3 }, 'main', BO)
    squash(there, 'origin/feat', '2026-04-12')
    for (let i = 1; i < 5; i++) commit(there, `2026-05-0${i}`, { 'b.ts': 10, [`q${i}.ts`]: 3 }, 'main', BO)
    git(there, ['push', '-q', 'origin', 'main'])
    git(dir, ['fetch', '-q'])
    return run(beside(dir, '2026-04-10'))
  }],
  ['a branch from local main, squashed there, both merged', ['65/65'], (run, dir) => {
    const web = upstream(dir)
    commit(dir, '2026-04-10', { 'b.ts': 5 })
    commit(dir, '2026-04-11', { 'c.ts': 60 }, 'feat')
    git(dir, ['push', '-q', 'origin', 'feat'])
    const there = web()
    commit(there, '2026-04-12', { 'z.ts': 3 }, 'main', BO)
    squash(there, 'origin/feat', '2026-04-13')
    git(there, ['push', '-q', 'origin', 'main'])
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['pull', '-q', '--no-rebase', '--no-edit'], '2026-04-14T10:30:00Z')
    git(dir, ['push', '-q', 'origin', 'main'])
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['branches deleted, sessions deleted, git has cleaned up, and then thrown away the commits', ['100/100', '100/100', '0/0, 2 gone'], async (run, dir) => {
    for (const [name, day] of [['one', 4], ['two', 6]] as const) {
      commit(dir, `2026-04-0${day}`, { [`${name}.ts`]: 50 }, name)
      squash(dir, name, `2026-04-0${day + 1}`, BO)
    }
    git(dir, ['branch', '-q', '-D', 'one', 'two'])
    await run(beside(dir, '2026-04-04', '2026-04-06'))
    git(dir, ['reflog', 'expire', '--expire=now', '--all'])
    git(dir, ['gc', '-q', '--prune=2.weeks.ago'])
    await run()
    git(dir, ['gc', '-q', '--prune=now'])
    return run()
  }],
  ['a branch that was given up, and is gone from git as well', ['10/10, 1 wait with 50', '10/10, 1 gone'], async (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 10 })
    commit(dir, '2026-04-11', { 'c.ts': 50 }, 'idea')
    git(dir, ['switch', '-q', 'main'])
    await run(beside(dir, '2026-04-10', '2026-04-11'))
    forget(dir, 'idea')
    git(dir, ['gc', '-q', '--prune=now'])
    return run()
  }],
  ['one file written in two projects in one second', ['160/160'], (run, dir) => {
    const other = repo()
    commit(other, '2026-03-02', { 'other.ts': 20 })
    commit(dir, '2026-04-10', { 'one.yml': 80 })
    commit(other, '2026-04-10', { 'two.yml': 80 })
    return run(beside(dir, '2026-04-10'), beside(other, '2026-04-10'))
  }],

  // Lines that left main and came back, or moved.
  ...(['picked, reverted, squashed', 'squashed, reverted, squashed', 'merged, reverted, the revert reverted', 'picked, amended, squashed, merged'] as const).map((how): typeof CASES[number] => [how, [how.includes('amended') ? '51/51' : '50/50'], (run, dir) => {
    const revert = (day: string, ...rest: string[]) => git(dir, [...as(BO), 'revert', '--no-edit', ...rest, 'HEAD'], `${day}T10:30:00Z`)
    const join = (day: string, ...how: string[]) => {
      git(dir, ['switch', '-q', 'main'])
      git(dir, [...as(BO), 'merge', '-q', '-X', 'theirs', '--no-edit', ...how, 'feat'], `${day}T10:30:00Z`)
      if (how.includes('--squash')) commit(dir, day, {}, 'main', BO)
    }
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    if (how.startsWith('picked')) {
      git(dir, ['switch', '-q', 'main'])
      git(dir, ['cherry-pick', 'feat'], '2026-04-11T10:30:00Z')
    } else join('2026-04-11', how.startsWith('merged') ? '--no-ff' : '--squash')
    if (how.includes('amended')) {
      git(dir, ['switch', '-q', 'feat'])
      amend(dir, { 'b.ts': 51 }, '2026-04-12')
      join('2026-04-13', '--squash')
      join('2026-04-14', '--no-ff')
    } else if (how.startsWith('merged')) {
      revert('2026-04-12', '-m', '1')
      revert('2026-04-13')
    } else {
      revert('2026-04-12')
      commit(dir, '2026-04-13', { 'z.ts': 3 }, 'main', BO)
      join('2026-04-14', '--squash')
    }
    return run(beside(dir, '2026-04-10'))
  }]),
  ['picked, amended to fewer lines, merged: what was there first was written too', ['52/22'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['cherry-pick', 'feat'], '2026-04-11T10:30:00Z')
    git(dir, ['switch', '-q', 'feat'])
    put(dir, { 'b.ts': `${several('b.ts', 20)}new\nother\n` })
    amend(dir, {}, '2026-04-12')
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['merge', '-q', '--no-ff', '-X', 'theirs', '--no-edit', 'feat'], '2026-04-14T10:30:00Z')
    return run(beside(dir, '2026-04-10'))
  }],
  ['one branch on another, the lower one amended, both squashed', ['61/61'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 }, 'feat')
    commit(dir, '2026-04-11', { 'c.ts': 10 }, 'upper')
    git(dir, ['switch', '-q', 'feat'])
    amend(dir, { 'b.ts': 51 }, '2026-04-12')
    squash(dir, 'feat', '2026-04-13', BO)
    git(dir, ['merge', '-q', '-X', 'ours', '--squash', 'upper'])
    commit(dir, '2026-04-14', {}, 'main', BO)
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ['taken out by somebody else, and that commit reverted after the file was renamed', ['50/50'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    const bad = commit(dir, '2026-04-11', { 'b.ts': 20 }, 'main', BO)
    git(dir, ['mv', 'b.ts', 'c.ts'])
    commit(dir, '2026-04-12', {}, 'main', BO)
    git(dir, [...as(BO), 'revert', '--no-edit', bad], '2026-04-13T10:30:00Z')
    return run(beside(dir, '2026-04-10'))
  }],
  ...(['squashed', 'merged'] as const).map((how): typeof CASES[number] => [`moved to a folder for copied-in code, then ${how}`, ['110/110'], (run, dir) => {
    commit(dir, '2026-04-10', { 'lib.ts': 100, 'own.ts': 10 }, 'feat')
    mkdirSync(join(dir, 'third_party'))
    git(dir, ['mv', 'lib.ts', 'third_party/lib.ts'])
    commit(dir, '2026-04-11', {}, 'feat', BO)
    if (how === 'squashed') squash(dir, 'feat', '2026-04-12', BO)
    else {
      git(dir, ['switch', '-q', 'main'])
      git(dir, [...as(BO), 'merge', '-q', '--no-ff', '--no-edit', 'feat'], '2026-04-12T10:30:00Z')
    }
    return run(beside(dir, '2026-04-10'))
  }]),

  ['a file and a folder of somebody else, copied as they are', ['0/0, 2 no-lines'], (run, dir) => {
    mkdirSync(join(dir, 'web'))
    put(dir, { 'billing.ts': code('bill', 0, 50), 'web/a.ts': code('a', 0, 20), 'web/b.ts': code('b', 0, 20) })
    commit(dir, '2026-04-01', {}, 'main', BO)
    put(dir, { 'invoice.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-10', {})
    mkdirSync(join(dir, 'admin'))
    put(dir, { 'admin/a.ts': code('a', 0, 20), 'admin/b.ts': code('b', 0, 20) })
    commit(dir, '2026-04-11', {})
    return run(beside(dir, '2026-04-10', '2026-04-11'))
  }],
  ...([['somebody else', BO, '3/3', '0/0, 1 mixed, 2 gone'], ['the person', undefined, '53/53', '50/50, 1 mixed, 2 gone']] as const).map(([who, by, ...want]): typeof CASES[number] => [`a file of ${who}, copied and then changed on a branch, squashed, and the branch is gone from git`, want, async (run, dir) => {
    put(dir, { 'bill.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-01', {}, 'main', by)
    git(dir, ['switch', '-q', '-c', 'feat'])
    put(dir, { 'copy.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-10', {}, 'feat')
    put(dir, { 'copy.ts': code('bill', 0, 50) + code('more', 0, 3) })
    commit(dir, '2026-04-11', {}, 'feat')
    squash(dir, 'feat', '2026-04-12')
    const sessions = beside(dir, ...by ? [] : ['2026-04-01'], '2026-04-10', '2026-04-11', '2026-04-12')
    await run(sessions)
    forget(dir, 'feat')
    return run(sessions)
  }]),
  ['a file of somebody else, renamed on a branch while main deleted it, squashed, and the branch is gone from git', ['2/2, 1 no-lines', '0/0, 1 mixed, 1 gone'], async (run, dir) => {
    put(dir, { 'bill.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-01', {}, 'main', BO)
    git(dir, ['switch', '-q', '-c', 'feat'])
    git(dir, ['mv', 'bill.ts', 'invoice.ts'])
    commit(dir, '2026-04-10', {}, 'feat')
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['rm', '-q', 'bill.ts'])
    commit(dir, '2026-04-11', {}, 'main', BO)
    take(dir, 'feat', '2026-04-12', { 'invoice.ts': code('bill', 0, 50) + code('more', 0, 2) })
    await run(beside(dir, '2026-04-10', '2026-04-12'))
    forget(dir, 'feat')
    return run(beside(dir, '2026-04-10', '2026-04-12'))
  }],
  ['a file of the person, copied by somebody else and then deleted', ['50/50'], (run, dir) => {
    put(dir, { 'billing.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-10', {})
    put(dir, { 'invoice.ts': code('bill', 0, 50) })
    commit(dir, '2026-04-11', {}, 'main', BO)
    git(dir, ['rm', '-q', 'billing.ts'])
    commit(dir, '2026-04-12', {}, 'main', BO)
    return run(beside(dir, '2026-04-10'))
  }],
  ...([['somebody else', BO, '2/2'], ['the person', undefined, '302/302']] as const).map(([who, by, want]): typeof CASES[number] => [`a file of ${who} split into three by a session`, [want], (run, dir) => {
    put(dir, { 'big.ts': code('big', 0, 300) })
    commit(dir, '2026-04-01', {}, 'main', by)
    put(dir, { 'big.ts': 'export * from one\nexport * from two\n', 'one.ts': code('big', 0, 100), 'two.ts': code('big', 100, 200), 'three.ts': code('big', 200, 300) })
    commit(dir, '2026-04-10', {})
    return run(beside(dir, ...by ? [] : ['2026-04-01'], '2026-04-10'))
  }]),
  ['a function of the person, moved by somebody else to a file no session touched', ['60/60', '60/60', '60/50'], async (run, dir) => {
    put(dir, { 'util.ts': code('util', 0, 40) })
    commit(dir, '2026-04-01', {}, 'main', BO)
    put(dir, { 'mine.ts': code('mine', 0, 60) })
    commit(dir, '2026-04-10', {})
    await run(beside(dir, '2026-04-10'))
    put(dir, { 'mine.ts': code('mine', 0, 20) + code('mine', 40, 60), 'util.ts': code('util', 0, 10) + code('mine', 20, 40) + code('util', 10, 40) })
    commit(dir, '2026-04-11', {}, 'main', BO)
    await run(beside(dir, '2026-04-10'))
    put(dir, { 'util.ts': code('util', 0, 10) + code('mine', 30, 40) + code('util', 10, 40) })
    commit(dir, '2026-04-12', {}, 'main', BO)
    return run(beside(dir, '2026-04-10'))
  }],
  ['moved between files on a branch, then squashed', ['94/94'], (run, dir) => {
    put(dir, { 'one.ts': code('one', 0, 60), 'two.ts': code('two', 0, 30) })
    commit(dir, '2026-04-10', {})
    put(dir, { 'one.ts': code('one', 0, 30) + code('one', 50, 60), 'two.ts': code('two', 0, 30) + code('one', 30, 50) + 'const more = 1\n' })
    commit(dir, '2026-04-11', {}, 'feat')
    git(dir, ['switch', '-q', 'main'])
    commit(dir, '2026-04-12', { 'z.ts': 3 }, 'main', BO)
    squash(dir, 'feat', '2026-04-13')
    put(dir, { 'three.ts': code('three', 0, 3) })
    commit(dir, '2026-04-14', {})
    return run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-14'))
  }],
  ['a branch of somebody else, squashed, and its file renamed and half replaced on the way', ['30/30, 1 others'], (run, dir) => {
    put(dir, { 'one.ts': code('one', 0, 10) })
    commit(dir, '2026-04-01', {}, 'main', BO)
    git(dir, ['switch', '-q', '-c', 'bo'])
    put(dir, { 'one.ts': code('one', 0, 40) })
    commit(dir, '2026-04-10', {}, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['merge', '-q', '--squash', 'bo'])
    git(dir, ['rm', '-q', '-f', 'one.ts'])
    put(dir, { 'two.ts': code('mine', 0, 30) + code('one', 20, 40) })
    commit(dir, '2026-04-12', {})
    return run(beside(dir, '2026-04-12'))
  }],
  ['a branch of somebody else, squashed, and a function of it moved to another file on the way', ['2/2, 1 others'], (run, dir) => {
    put(dir, { 'two.ts': code('two', 0, 5) })
    commit(dir, '2026-04-01', {}, 'main', BO)
    git(dir, ['switch', '-q', '-c', 'bo'])
    put(dir, { 'one.ts': code('one', 0, 40) })
    commit(dir, '2026-04-10', {}, 'bo', BO)
    git(dir, ['switch', '-q', 'main'])
    git(dir, ['merge', '-q', '--squash', 'bo'])
    put(dir, { 'one.ts': code('one', 0, 20) + code('one', 30, 40), 'two.ts': code('two', 0, 5) + code('one', 20, 30) + code('mine', 0, 2) })
    commit(dir, '2026-04-12', {})
    return run(beside(dir, '2026-04-12'))
  }],
  ['short lines that leave one file and are in another one', ['2/2'], (run, dir) => {
    put(dir, { 'a.ts': 'one\n{\n}\nthree\n', 'b.ts': 'four\n' })
    commit(dir, '2026-04-01', {}, 'main', BO)
    put(dir, { 'a.ts': 'one\nthree\n', 'b.ts': 'four\n{\n}\n' })
    commit(dir, '2026-04-10', {})
    return run(beside(dir, '2026-04-10'))
  }],
  ...(['a deleted file', 'a deleted file under another name', 'a revert'] as const).map((what): typeof CASES[number] => [`${what} of somebody else brought back`, ['0/0, 1 no-lines'], (run, dir) => {
    commit(dir, '2026-04-01', { 'b.ts': 100 }, 'main', BO)
    git(dir, [...as(BO), 'revert', '--no-edit', 'HEAD'], '2026-04-02T10:30:00Z')
    if (what === 'a revert') git(dir, ['revert', '--no-edit', 'HEAD'], '2026-04-10T10:30:00Z')
    else {
      put(dir, { [what === 'a deleted file' ? 'b.ts' : 'c.ts']: several('b.ts', 100) })
      commit(dir, '2026-04-10', {})
    }
    return run(beside(dir, '2026-04-10'))
  }]),

  // What is said without being counted.
  ['one that only removes, one that only changes a lock file, one that writes too much', ['5/5, 1 no-lines, 12500 lines left'], (run, dir) => {
    git(dir, ['rm', '-q', 'o.ts'])
    commit(dir, '2026-04-10', {})
    commit(dir, '2026-04-11', { 'yarn.lock': 500 })
    commit(dir, '2026-04-12', { 'data.ts': 12_000, 'c.ts': 5 })
    return run(beside(dir, '2026-04-10', '2026-04-11', '2026-04-12'))
  }],
  ['one dated after today', ['50/50'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 50 })
    commit(dir, '2026-08-05', { 'c.ts': 7 })
    return run(beside(dir, '2026-04-10', '2026-08-05'))
  }],
  ...(['there', 'gone'] as const).map((branch): typeof CASES[number] => [`written by hand and squashed by a session, the branch ${branch}`, ['4/4, 3 no-session'], (run, dir) => {
    for (let i = 1; i < 4; i++) commit(dir, `2026-04-0${i}`, { [`hand${i}.ts`]: 200 }, 'feat')
    take(dir, 'feat', '2026-05-10', { 'mine.ts': several('mine', 4) })
    if (branch === 'gone') git(dir, ['branch', '-q', '-D', 'feat'])
    return run(beside(dir, '2026-05-10'))
  }]),
  ['a commit of a session that was amended, rebased and squashed by hand', ['31/31'], (run, dir) => {
    commit(dir, '2026-04-10', { 'b.ts': 30 }, 'feat')
    amend(dir, { 'b.ts': 31 }, '2026-04-20')
    git(dir, ['switch', '-q', 'main'])
    commit(dir, '2026-04-21', { 'z.ts': 3 }, 'main', BO)
    git(dir, ['switch', '-q', 'feat'])
    git(dir, ['rebase', '-q', 'main'], '')
    squash(dir, 'feat', '2026-04-22')
    return run(beside(dir, '2026-04-10'))
  }],
  ['three commits of a session put together into one', ['90/90'], (run, dir) => {
    for (let i = 1; i < 4; i++) commit(dir, `2026-04-0${i}`, { [`c${i}.ts`]: 30 })
    git(dir, ['reset', '-q', '--soft', 'HEAD~3'])
    commit(dir, '2026-04-04', {})
    return run(beside(dir, '2026-04-01', '2026-04-02', '2026-04-03', '2026-04-04'))
  }],
  ['a copied-in folder', ['5/5, 900 lines left'], (run, dir) => {
    commit(dir, '2026-04-10', { 'vendor/a.js': 400, 'vendor/b.js': 500, 'c.ts': 5 }, 'feat')
    squash(dir, 'feat', '2026-04-12')
    return run(beside(dir, '2026-04-10', '2026-04-12'))
  }],
]

// Git on Windows only knows the real folder, so an address for a link is never used there.
it.each(CASES.filter(([name]) => process.platform !== 'win32' || !name.includes('through a link')))('counts right: %s', async (_, want, make) => {
  const got: string[] = []
  const only: Run['only'] = async (...filter) => got.push(said(await lines(...filter)))
  await make(Object.assign(async (...projects: Parameters<typeof use>[0]) => {
    use(projects)
    await only()
  }, { only }), begun({ 'a.ts': 'one\ntwo\nthree\n' }))
  expect(got).toEqual(want)
})

it('leaves out what is dated after today also when a later day was asked for', async () => {
  const dir = begun()
  commit(dir, '2026-04-10', { 'b.ts': 50 })
  commit(dir, '2026-08-05', { 'c.ts': 7 })
  use([beside(dir, '2026-04-10', '2026-08-05')])
  const until = (end: Date) => computeLines({ start: new Date(2026, 3, 1), end }, 'all', [], [], NOW)
  expect(said(await until(new Date(2026, 8, 30)))).toBe('50/50')
  expect(said(await until(new Date(2026, 3, 30)))).toBe('50/50')
})
