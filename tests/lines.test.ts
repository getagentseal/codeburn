import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
/** Git as it was before it could try a merge without a work tree. */
const older = () => {
  const dir = join(root, `bin${made++}`)
  mkdirSync(dir)
  const real = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim()
  writeFileSync(join(dir, 'git'), `#!/bin/sh\nfor arg; do [ "$arg" = merge-tree ] && exit 129; done\nexec '${real}' "$@"\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${dir}:${process.env['PATH']}`)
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
  const file = join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v2.json')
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
  vi.unstubAllEnvs()
  // What was the person's when it was found stays so when the address changes.
  use([[dir, [session('two', '2026-04-10')]]])
  expect(await lines()).toMatchObject({ added: 10 })
  git(dir, ['config', 'user.email', 'new@example.com'])
  expect(await lines()).toMatchObject({ added: 10, leftOut: { commits: { others: 0 } } })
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

  it.each([['new'], ['older']])('gives the person only the lines that are theirs, and lists the others once (%s git)', async which => {
    if (which === 'older') older()
    const dir = shared()
    squash(dir, 'feat', '2026-04-12')
    use([[dir, [session('one', '2026-04-10'), session('two', '2026-04-12')]]])
    expect(await lines()).toMatchObject({ added: 5, present: 5, commits: 1, leftOut: { commits: { others: 1 } } })
    // The branch commit of the person is no session's: the squash that a session ran beside has its lines.
    use([[dir, [session('two', '2026-04-12')]]])
    expect(await lines()).toMatchObject({ added: 5, present: 5, commits: 1, leftOut: { commits: { others: 1 } } })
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

  it.each([['new'], ['older']])('counts nothing of a branch that is somebody else\'s, though the person squashed it after main had moved (%s git)', async which => {
    if (which === 'older') older()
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
    use([[dir, [session('two', '2026-04-12')]]])
    const report = await lines()
    expect(report).toMatchObject({ added, leftOut: { commits: { mixed, others: 0 } } })
    if (mixed) expect(formatLines(report)).toContain('1 commit that several people wrote')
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
  expect(existsSync(join(process.env['CODEBURN_CACHE_DIR']!, 'line-credits.v2.json'))).toBe(true)
})
