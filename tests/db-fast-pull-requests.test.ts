// The pull requests of the status payload from the database: every answer must be the one the logs give.
import { appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { statusSelection } from '../src/cli-date.js'
import { wordsThatCount } from '../src/db/fast/pr-commands.js'
import { fastPullRequests } from '../src/db/fast/pull-requests.js'
import { ghPrCommands, isCommit, prNumbersIn, pushes, readPrNumbers, readsCode } from '../src/pr-signals.js'
import { alike, both, CLOCK, world, type Server } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

let w: ReturnType<typeof world>
let logs: Server
let db: DatabaseSync

const url = (n: number, repo = 'acme/app') => `https://github.com/${repo}/pull/${n}`
let n = 0
/** The lines of a Claude log. No two replies cost the same. */
class Log {
  rows: unknown[] = []
  constructor(readonly session: string, public cwd: string, readonly more: Record<string, unknown> = {}) {}
  say(at: string, type: string, content: unknown, extra = {}) {
    this.rows.push({ type, sessionId: this.session, cwd: this.cwd, gitBranch: 'main', timestamp: at, message: content, ...this.more, ...extra })
    return this
  }
  ask(at: string, text: string) { return this.say(at, 'user', { role: 'user', content: text }) }
  run(at: string, command?: string, model = 'claude-sonnet-4-5', tool: Record<string, unknown> = { name: 'Bash', input: { command } }) {
    const id = 'm' + ++n
    return this.say(at, 'assistant', { id, type: 'message', role: 'assistant', model, content: command === undefined && !('id' in tool) ? [{ type: 'text', text: 'ok' }] : [{ type: 'tool_use', id: 'tu-' + n, ...tool }],
      usage: { input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11 } })
  }
  /** Launches an agent. `named`: the reply says which agent it was. */
  launch(at: string, agent: string, named = true) {
    this.run(at, undefined, 'claude-opus-4-6', { id: 'launch-' + agent, name: 'Agent', input: { subagent_type: 'Explore', description: agent, prompt: agent } })
    if (named) this.say(at, 'user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'launch-' + agent, content: 'ok' }] }, { toolUseResult: { status: 'completed', agentId: agent } })
    return this
  }
  link(at: string, number: number, repo?: string) { this.rows.push({ type: 'pr-link', sessionId: this.session, cwd: this.cwd, timestamp: at, prNumber: number, prUrl: url(number, repo), prRepository: repo ?? 'acme/app' }); return this }
  in(cwd: string) { this.cwd = cwd; return this }
  save(home: string, folder = this.cwd) { write(join(home, '.claude', 'projects', folder.replaceAll('/', '-'), this.session + '.jsonl'), jsonl(...this.rows)); return this }
  agent(home: string, folder: string, agent: string, description: string) {
    const file = join(home, '.claude', 'projects', folder.replaceAll('/', '-'), this.session, 'subagents', `agent-${agent}`)
    write(file + '.jsonl', jsonl(...this.rows))
    write(file + '.meta.json', JSON.stringify({ agentType: 'Explore', description, toolUseId: 'launch-' + agent }))
  }
}
const agentLog = (parent: string, agent: string, cwd = '/work/app') => new Log(parent, cwd, { isSidechain: true, agentId: agent })
function codexLog(home: string, id: string, at: string, end: string, prompt: string, cwd: string, command?: string) {
  const usage = { input_tokens: 500 * ++n, cached_input_tokens: 0, output_tokens: 90 * n, reasoning_output_tokens: 0, total_tokens: 590 * n }
  write(join(home, '.codex', 'sessions', '2026', '09', '20', `rollout-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: at, payload: { id, timestamp: at, cwd, originator: 'codex_cli_rs', cli_version: '0.144.0' } },
    { type: 'turn_context', timestamp: at, payload: { turn_id: `t-${id}`, model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    ...(command ? [{ type: 'response_item', timestamp: at, payload: { type: 'function_call', name: 'exec_command', call_id: 'c-' + id, arguments: JSON.stringify({ cmd: command }) } }] : []),
    { type: 'event_msg', timestamp: end, payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } }))
}

/** A Codex log of several turns: when, what was asked and what was run. `parent`: the session whose sub-agent it is. */
function codexTurns(home: string, id: string, turns: Array<[at: string, prompt: string, command?: string]>, parent?: string) {
  const at = turns[0]![0]
  let total = 0
  write(join(home, '.codex', 'sessions', '2026', '09', '18', `rollout-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: at, payload: { id, timestamp: at, cwd: '/work/codex', originator: 'codex_cli_rs', cli_version: '0.144.0',
      ...(parent && { source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_nickname: 'Ada', agent_role: 'worker' } } } }) } },
    ...turns.flatMap(([time, prompt, command], i) => {
      const input = 700 * ++n
      total += input + 90
      return [
        { type: 'turn_context', timestamp: time, payload: { turn_id: `${id}-${i}`, model: 'gpt-5.4', cwd: '/work/codex' } },
        { type: 'response_item', timestamp: time, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
        ...(command ? [{ type: 'response_item', timestamp: time, payload: { type: 'function_call', name: 'exec_command', call_id: `c-${id}-${i}`, arguments: JSON.stringify({ cmd: command }) } }] : []),
        { type: 'event_msg', timestamp: time, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: input + 90 },
          total_token_usage: { input_tokens: total - 90 * (i + 1), cached_input_tokens: 0, output_tokens: 90 * (i + 1), reasoning_output_tokens: 0, total_tokens: total } } } },
      ]
    })))
}

const review = `Review ${'every change of this branch and say in plain words what is wrong with it '.repeat(3)}`.trim()

function logsOf(home: string) {
  // A long session in two folders that opens one pull request, goes on with a second and starts agents, over several weeks.
  new Log('main', '/work/app')
    .ask('2026-09-02T08:00:00.000Z', 'start the work').run('2026-09-02T08:01:00.000Z')
    .ask('2026-09-02T09:00:00.000Z', 'open it').run('2026-09-02T09:01:00.000Z', 'git push -u origin feat/a && gh pr create --draft --head feat/a --title "A" --body "x"').link('2026-09-02T09:01:30.000Z', 7)
    .ask('2026-09-02T09:30:00.000Z', 'let someone look').launch('2026-09-02T09:31:00.000Z', 'early')
    .ask('2026-09-20T10:00:00.000Z', `go on with ${url(8)}`).run('2026-09-20T10:01:00.000Z', 'git commit -m x && git push origin feat/a').link('2026-09-20T10:02:00.000Z', 8)
    .ask('2026-09-20T10:10:00.000Z', 'let them review').launch('2026-09-20T10:11:00.000Z', 'reader').launch('2026-09-20T10:12:00.000Z', 'pusher')
    .run('2026-09-20T10:14:00.000Z', `codex exec "${review}"`)
    .ask('2026-09-20T23:50:00.000Z', 'late work').run('2026-09-20T23:52:00.000Z', 'gh pr ready 7', 'claude-opus-4-6').run('2026-09-21T00:12:00.000Z', 'gh pr review 8 --approve')
    .in('/work/tool').ask('2026-09-21T09:00:00.000Z', 'the tool, too').run('2026-09-21T09:02:00.000Z', 'git push origin feat/a').link('2026-09-21T09:03:00.000Z', 12, 'acme/tool')
    .in('/work/app').ask('2026-09-21T12:00:00.000Z', 'merge').run('2026-09-21T12:01:00.000Z', 'gh pr merge 7 --squash').launch('2026-09-21T12:02:00.000Z', 'lost', false)
    .ask('2026-09-22T08:00:00.000Z', 'and now').run('2026-09-22T08:01:00.000Z')
    .save(home, '/work/app')
  agentLog('main', 'early').ask('2026-09-02T09:32:00.000Z', 'look').run('2026-09-02T09:33:00.000Z', 'git diff main').run('2026-09-02T09:35:00.000Z', undefined, 'claude-haiku-4-5').agent(home, '/work/app', 'early', 'Look at PR 7')
  agentLog('main', 'reader').ask('2026-09-20T10:11:10.000Z', 'read').run('2026-09-20T10:12:00.000Z', 'gh pr view 8 && gh pr diff 8').run('2026-09-20T10:13:00.000Z', undefined, 'claude-haiku-4-5').agent(home, '/work/app', 'reader', 'Read it')
  agentLog('main', 'pusher').ask('2026-09-20T10:12:10.000Z', 'push').run('2026-09-20T10:15:00.000Z', 'git push origin HEAD:feat/a').run('2026-09-21T10:30:00.000Z', 'git commit -m y; git push').agent(home, '/work/app', 'pusher', 'Fix the build')
  agentLog('main', 'lost').ask('2026-09-21T12:03:00Z', 'x').run('2026-09-21T12:04:00Z', 'gh api repos/acme/app/pulls/8').run('2026-09-21T12:04:30.5Z').agent(home, '/work/app', 'lost', 'Compare PR 7 and PR 8')
  // Its agent outlived it, and it went on only after that.
  new Log('anchor', '/work/far').ask('2026-08-28T08:00:00.000Z', 'x').run('2026-08-28T08:01:00.000Z').link('2026-08-28T08:02:00.000Z', 9).ask('2026-08-28T08:10:00.000Z', 'y').launch('2026-08-28T08:11:00.000Z', 'slow')
    .ask('2026-08-28T08:20:00.000Z', 'z').launch('2026-08-28T08:21:00.000Z', 'unnamed', false).ask('2026-09-22T09:00:00.000Z', 'again').run('2026-09-22T09:01:00.000Z').save(home)
  agentLog('anchor', 'slow', '/work/far').ask('2026-09-12T08:00:00.000Z', 'x').run('2026-09-12T08:01:00.000Z').agent(home, '/work/far', 'slow', 'Slow work')
  agentLog('anchor', 'unnamed', '/work/far').ask('2026-09-13T08:00:00.000Z', 'x').run('2026-09-13T08:01:00.000Z').agent(home, '/work/far', 'unnamed', 'More slow work')
  // One that left the folder of its log before the first reply, and is over before its agent works.
  new Log('away', '/work/empty').ask('2026-09-15T08:00:00.000Z', 'x').in('/work/two').run('2026-09-15T08:01:00.000Z').link('2026-09-15T08:02:00.000Z', 16).ask('2026-09-15T08:10:00.000Z', 'y').launch('2026-09-15T08:11:00.000Z', 'after')
    .save(home, '/work/empty')
  agentLog('away', 'after', '/work/two').ask('2026-09-16T08:00:00.000Z', 'x').run('2026-09-16T08:01:00.000Z').agent(home, '/work/empty', 'after', 'Work on')
  // Turns that go on in another folder after midnight: one that names a pull request itself, and one that gets its link after the move.
  new Log('moves', '/work/one').ask('2026-09-06T23:50:00.000Z', `look at ${url(14)}`).run('2026-09-06T23:55:00.000Z').in('/work/two').run('2026-09-07T00:05:00.000Z', 'gh pr view 14')
    .ask('2026-09-07T23:40:00.000Z', 'the next').run('2026-09-07T23:45:00.000Z').in('/work/one').run('2026-09-08T00:10:00.000Z', 'gh pr create --title "b"').link('2026-09-08T00:11:00.000Z', 15).run('2026-09-08T00:15:00.000Z', 'git push')
    .ask('2026-09-09T08:00:00.000Z', 'on').run('2026-09-09T08:01:00.000Z').save(home, '/work/one')
  // One pull request in a folder of its own: other sessions there belong to it.
  new Log('lib', '/work/lib').ask('2026-09-21T15:00:00.000Z', 'fix the library').run('2026-09-21T15:01:00.000Z', 'gh pr create --title "no head"').link('2026-09-21T15:02:00.000Z', 11).save(home)
  new Log('beside', '/work/lib').ask('2026-09-21T17:00:00.000Z', 'something else').run('2026-09-21T17:01:00.000Z').ask('2026-09-22T06:00:00.000Z', 'more').run('2026-09-22T06:01:00.000Z', 'gh pr close 11').save(home)
  // One of that folder whose turn began too early to belong to it and went on elsewhere: only what it did later belongs to it.
  new Log('early', '/work/lib').ask('2026-09-21T08:30:00.000Z', 'look at both').run('2026-09-21T08:35:00.000Z').in('/work/none').run('2026-09-21T09:30:00.000Z').save(home)
  new Log('none', '/work/none').ask('2026-09-21T17:00:00.000Z', 'no pull request').run('2026-09-21T17:01:00.000Z', 'git push').save(home)
  // A tool that writes its times without milliseconds.
  codexLog(home, 'seconds', '2026-09-21T14:00:00Z', '2026-09-21T15:30:00Z', 'help there', '/work/lib', 'git push')
  // Another tool's session goes on with a pull request it named on an earlier day, and names the next one later. So does its sub-agent.
  codexTurns(home, 'thread', [['2026-09-17T08:00:00.000Z', `begin ${url(21)}`, 'git push'], ['2026-09-18T08:00:00.000Z', 'go on', 'gh pr view 21'], ['2026-09-18T09:00:00.000Z', `now ${url(22)}`], ['2026-09-19T08:00:00.000Z', 'and on', 'gh pr merge 22']])
  codexTurns(home, 'helper', [['2026-09-17T08:10:00.000Z', `help with ${url(21)}`], ['2026-09-18T08:10:00.000Z', 'more'], ['2026-09-18T09:10:00.000Z', `help with ${url(22)}`, 'git push'], ['2026-09-19T08:10:00.000Z', 'the rest']], 'thread')
  codexLog(home, 'reviewer', '2026-09-20T10:15:00.000Z', '2026-09-20T10:20:00.000Z', review, '/work/elsewhere', 'git diff main')
  codexLog(home, 'late', '2026-09-20T10:45:00.000Z', '2026-09-20T10:50:00.000Z', review, '/work/elsewhere2')
  codexLog(home, 'reference', '2026-09-19T10:00:00.000Z', '2026-09-19T10:05:00.000Z', `Please finish ${url(5, 'other/repo')} today`, '/work/other')
}

beforeAll(async () => {
  w = world()
  logsOf(w.home)
  w.refresh()
  db = new DatabaseSync(w.file, { readOnly: true })
  logs = w.logs()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(CLOCK) })
}, 120_000)
afterAll(async () => {
  vi.useRealTimers()
  db?.close()
  await w.end()
})

type Asked = { period?: string; from?: string; to?: string; provider?: string }
const mine = (args: Asked) => fastPullRequests(db, { period: args.period ?? 'week', range: statusSelection(args).periodInfo.range, provider: args.provider })
async function same(args: Asked) {
  const old = await logs.ask(['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline', ...Object.entries(args).flatMap(([name, value]) => ['--' + name, value])])
  expect(old.ok, old.error).toBe(true)
  const right = JSON.parse(old.output).current.pullRequests
  const got = mine(args)
  expect(got, JSON.stringify(args)).toBeDefined()
  alike(JSON.parse(JSON.stringify(got)), right ?? null, JSON.stringify(args))
  return right
}

it('are the ones the logs give', async () => {
  for (const period of ['today', 'week', '30days', 'month', 'all', 'lifetime']) await same({ period })
  const all = await same({ period: 'lifetime' })
  // The world is worth its name: opened, pushed again, reviewed and merged pull requests, runs of agents and another tool's review.
  const row = (number: number) => all.rows.find((r: { url: string }) => r.url.endsWith('/' + number))
  expect(all.rows.map((r: { label: string }) => r.label).sort()).toEqual(['acme/app#11', 'acme/app#14', 'acme/app#15', 'acme/app#16', 'acme/app#21', 'acme/app#22', 'acme/app#7', 'acme/app#8', 'acme/app#9', 'acme/tool#12', 'other/repo#5'])
  expect(row(7)).toMatchObject({ state: 'merged', linkEvidence: 'explicit', openedAt: '2026-09-02T09:01:00.000Z' })
  expect(row(7).followUpPushes).toBeGreaterThan(1)
  expect(row(8).reviewRuns.map((r: { kind: string }) => r.kind).sort()).toEqual(['agent', 'you'])
  expect(row(8).models).toContain('GPT-5.4')
  expect(row(11)).toMatchObject({ sessions: 4, state: 'closed' })
  expect(all.subagentSessions).toBe(7)
  expect(db.prepare('SELECT count(DISTINCT session_id) n FROM calls WHERE ts_text IS NOT NULL').get()!.n).toBe(2)
}, 120_000)

it('are the ones the logs give for every day and for ranges', async () => {
  const day = (d: number) => `2026-09-${String(d).padStart(2, '0')}`
  for (let d = 1; d <= 22; d++) await same({ from: day(d), to: day(d) })
  for (const [a, b] of [[1, 12], [12, 13], [13, 20], [19, 20], [20, 21], [21, 22], [3, 19]]) await same({ from: day(a!), to: day(b!) })
  await same({ from: '2026-08-25', to: '2026-09-02' })
  expect((await same({ from: day(16), to: day(16) })).rows).toMatchObject([{ label: 'acme/app#16' }])
  await same({ from: '2026-07-01', to: '2026-07-31' })
  await same({ period: 'week', provider: 'claude' })
}, 120_000)

it('stand in the whole answer beside the timeline', async () => {
  w.note()
  const server = w.server()
  for (const provider of ['all', 'claude', 'codex']) for (const range of [['today'], ['week'], ['30days'], ['lifetime'], ['week', '--from', '2026-09-20', '--to', '2026-09-20'], ['week', '--from', '2026-09-01', '--to', '2026-09-13']]) {
    const args = ['status', '--format', 'menubar-json', '--no-optimize', '--provider', provider, '--period', ...range]
    let from = await both(server, logs, args)
    // The system can tell the server late of the logs written above.
    if (from === 'waiting') { w.note({}, -1); from = await both(server, logs, args) }
    expect(from, args.join(' ')).toBe('database')
  }
}, 120_000)

it('hear what a session says after the last question', async () => {
  const before = await same({ period: 'lifetime' })
  const row = (all: typeof before) => all.rows.find((r: { url: string }) => r.url.endsWith('/7'))
  const more = new Log('main', '/work/app').ask('2026-09-22T09:00:00.000Z', 'once more').run('2026-09-22T09:01:00.000Z', 'git push origin feat/a')
  appendFileSync(join(w.home, '.claude', 'projects', '-work-app', 'main.jsonl'), jsonl(...more.rows))
  w.refresh()
  // The running server of the old way holds its last answer for a while.
  logs = w.logs({ CODEBURN_CACHE_DIR: join(w.home, 'cache-after') })
  expect(row(await same({ period: 'lifetime' })).followUpPushes).toBe(row(before).followUpPushes + 1)
}, 60_000)

it('find the same in the words of a command that count as in all of it', () => {
  const says = (command: string) => [pushes(command), ghPrCommands(command), isCommit(command), readsCode(command), [...prNumbersIn(command)].sort(), readPrNumbers(command)]
  for (const command of [
    'git push', 'cd x && git -C /a/b push -u origin HEAD:feat/a; echo done', 'git push origin --delete old', 'git add . && git commit -m "push it"\ngit push origin a b', 'git\npush origin x', 'echo "git push"',
    'gh pr create --head a --title "git push and #12" --body "see github.com/a/b/pull/3"', 'gh pr view 7 --repo a/b | cat && gh pr diff 8', '(gh pr review 9 --approve)', 'gh  pr merge #4',
    'gh api repos/a/b/pulls/12/files', 'curl https://github.com/a/b/pull/15#x', 'gh pr checkout https://github.com/a/b/pull/16', 'cat > a.sh <<E\ngit diff main\nE', 'legit push', 'digit commit', 'gh pr view 12a /pull/13b',
  ]) expect(says(wordsThatCount(command)), command).toEqual(says(command))
  expect(wordsThatCount(`${'x '.repeat(5000)}; git push origin a`)).toBe('git push origin a'.padStart(18))
})

it('are left to the logs when a helper was started months ago by a log that is perhaps not read', async () => {
  new Log('spring', '/work/spring').ask('2026-05-03T09:00:00.000Z', 'x').launch('2026-05-03T09:01:00.000Z', 'slow').link('2026-05-03T09:01:30.000Z', 41).save(w.home)
  agentLog('spring', 'slow', '/work/spring').ask('2026-09-17T09:02:00.000Z', 'x').run('2026-09-17T09:03:00.000Z').agent(w.home, '/work/spring', 'slow', 'x')
  new Log('other', '/work/spring').ask('2026-09-17T08:00:00.000Z', 'x').run('2026-09-17T08:01:00.000Z').link('2026-09-17T08:01:30.000Z', 42).save(w.home)
  const args = ['status', '--format', 'menubar-json', '--no-timeline', '--no-optimize', '--period', 'week', '--from', '2026-09-17', '--to', '2026-09-17']
  w.refresh()
  w.note()
  // A server that has just read every log for the first time still knows all of them. From then on a report reads those of its months.
  const cache = { CODEBURN_CACHE_DIR: join(w.home, 'cache-spring') }
  const first = w.logs(cache)
  await first.ask(['sessions', '--format', 'json', '--period', 'lifetime'])
  await first.close()
  expect(await both(w.server(), w.logs(cache), args)).toBe('database')
  // Another log of that month goes on until August, and brings the one of May along.
  new Log('long', '/work/long').ask('2026-05-09T09:00:00.000Z', 'x').run('2026-05-09T09:01:00.000Z').ask('2026-08-20T09:00:00.000Z', 'x').run('2026-08-20T09:01:00.000Z').save(w.home)
  w.refresh()
  w.note()
  const server = w.server()
  for (const more of [[], ['--no-pull-requests']]) expect((await server.ask([...args, ...more])).reason).toBe('question')
}, 120_000)

it('keep a session whose log is gone, and leave chosen days and folders to the logs', async () => {
  const before = mine({ period: 'week' })
  rmSync(join(w.home, '.claude', 'projects', '-work-lib', 'lib.jsonl'))
  w.refresh()
  expect(mine({ period: 'week' })).toEqual(before)
  const { periodInfo: { range } } = statusSelection({ period: 'week' })
  expect(fastPullRequests(db, { period: 'week', range, days: new Set(['2026-09-21']) })).toBeUndefined()
  expect(fastPullRequests(db, { period: 'week', range, project: ['tool'] })).toBeUndefined()
}, 60_000)
