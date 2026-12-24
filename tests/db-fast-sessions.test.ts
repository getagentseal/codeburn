// The sessions list and its contributions from the database: every answer must be the one the logs give.
import { appendFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { identityLogPath, shortHash } from '../src/claude-identity.js'
import { buildHome } from './db-provider-samples.js'
import { alike, both, claude, codex, copilot, world, type Server } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

const list = ['sessions', '--format', 'json']
const drill = [...list, '--contributions']
const days = (from: string, to = from) => ['--from', from, '--to', to]
type Rows = Array<Record<string, any>>

let w: ReturnType<typeof world>
let mine: Server
let logs: Server
/** Asks both ways. The answer is the one of the logs, and it comes from the database. */
async function same(args: string[]): Promise<Rows> {
  expect(await both(mine, logs, args), args.join(' ')).toBe('database')
  return JSON.parse((await logs.ask(args)).output)
}

const url = (n: number, repo = 'acme/app') => `https://github.com/${repo}/pull/${n}`
let n = 0
/** The lines of a Claude log. No two replies cost the same. */
class Log {
  rows: unknown[] = []
  constructor(readonly session: string, public cwd: string, readonly more: Record<string, unknown> = {}) {}
  say(at: string, type: string, message: unknown, extra = {}) {
    this.rows.push({ type, sessionId: this.session, cwd: this.cwd, gitBranch: 'main', timestamp: at, message, ...this.more, ...extra })
    return this
  }
  ask(at: string, text: string) { return this.say(at, 'user', { role: 'user', content: text }) }
  run(at: string, command?: string, tool: Record<string, unknown> | undefined = command === undefined ? undefined : { name: 'Bash', input: { command } }, model = 'claude-sonnet-4-5') {
    const id = 'm' + ++n
    return this.say(at, 'assistant', { id, type: 'message', role: 'assistant', model, content: tool ? [{ type: 'tool_use', id: 'tu-' + n, ...tool }] : [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11 } })
  }
  launch(at: string, agent: string) {
    this.run(at, undefined, { id: 'launch-' + agent, name: 'Agent', input: { subagent_type: 'Explore', description: agent, prompt: agent } }, 'claude-opus-4-6')
    return this.say(at, 'user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'launch-' + agent, content: 'ok' }] }, { toolUseResult: { status: 'completed', agentId: agent } })
  }
  link(at: string, number: number) { this.rows.push({ type: 'pr-link', sessionId: this.session, cwd: this.cwd, timestamp: at, prNumber: number, prUrl: url(number), prRepository: 'acme/app' }); return this }
  in(cwd: string) { this.cwd = cwd; return this }
  save(home: string, folder = this.cwd) { write(join(home, '.claude', 'projects', folder.replaceAll('/', '-'), this.session + '.jsonl'), jsonl(...this.rows)); return this }
  agent(home: string, folder: string, agent: string, description: string) {
    const file = join(home, '.claude', 'projects', folder.replaceAll('/', '-'), this.session, 'subagents', 'agent-' + agent)
    write(file + '.jsonl', jsonl(...this.rows))
    write(file + '.meta.json', JSON.stringify({ agentType: 'Explore', description, toolUseId: 'launch-' + agent }))
  }
}
const agentLog = (parent: string, agent: string, cwd = '/work/app') => new Log(parent, cwd, { isSidechain: true, agentId: agent })
function codexLog(home: string, id: string, at: string, end: string, prompt: string, cwd: string) {
  const usage = { input_tokens: 500 * ++n, cached_input_tokens: 0, output_tokens: 90 * n, reasoning_output_tokens: 0, total_tokens: 590 * n }
  write(join(home, '.codex', 'sessions', '2026', '09', '20', `rollout-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: at, payload: { id, timestamp: at, cwd, originator: 'codex_cli_rs', cli_version: '0.144.0' } },
    { type: 'turn_context', timestamp: at, payload: { turn_id: `t-${id}`, model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    { type: 'event_msg', timestamp: end, payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } }))
}
const review = `Review ${'every change of this branch and say in plain words what is wrong with it '.repeat(3)}`.trim()

describe('sessions of every kind', () => {
  beforeAll(async () => {
    w = world()
    const { home } = w
    // A long session in two folders, with pull requests, agents, a day that ends in the middle of a turn, and another tool it launched.
    new Log('main', '/work/app')
      .ask('2026-09-02T08:00:00.000Z', 'start').run('2026-09-02T08:01:00.000Z').ask('2026-09-02T09:00:00.000Z', 'open it').run('2026-09-02T09:01:00.000Z', 'gh pr create --title A').link('2026-09-02T09:01:30.000Z', 7)
      .ask('2026-09-20T10:00:00.000Z', `go on with ${url(8)}`).run('2026-09-20T10:01:00.000Z').link('2026-09-20T10:02:00.000Z', 8)
      .ask('2026-09-20T10:10:00.000Z', 'let them review').launch('2026-09-20T10:11:00.000Z', 'reader').run('2026-09-20T10:14:00.000Z', `codex exec "${review}"`)
      .ask('2026-09-20T23:50:00.000Z', 'late work').run('2026-09-20T23:52:00.000Z').run('2026-09-21T00:12:00.000Z')
      .in('/work/tool').ask('2026-09-21T09:00:00.000Z', 'the tool, too').run('2026-09-21T09:02:00.000Z')
      .in('/work/app').ask('2026-09-22T08:00:00.000Z', 'and now').run('2026-09-22T08:01:00.000Z').save(home, '/work/app')
    agentLog('main', 'reader').ask('2026-09-20T10:11:10.000Z', 'read').run('2026-09-20T10:12:00.000Z').run('2026-09-21T10:13:00.000Z').agent(home, '/work/app', 'reader', 'Read PR 8')
    // It has no work after August, but its agent has.
    new Log('anchor', '/work/far').ask('2026-08-28T08:00:00.000Z', 'x').run('2026-08-28T08:01:00.000Z').link('2026-08-28T08:02:00.000Z', 9).ask('2026-08-28T08:10:00.000Z', 'y').launch('2026-08-28T08:11:00.000Z', 'slow').save(home)
    agentLog('anchor', 'slow', '/work/far').ask('2026-09-12T08:00:00.000Z', 'x').run('2026-09-12T08:01:00.000Z').agent(home, '/work/far', 'slow', 'Slow work')
    // One pull request in a folder: another session there belongs to it.
    new Log('lib', '/work/lib').ask('2026-09-21T15:00:00.000Z', 'fix the library').run('2026-09-21T15:01:00.000Z').link('2026-09-21T15:02:00.000Z', 11).ask('2026-09-22T07:00:00.000Z', 'more').run('2026-09-22T07:01:00.000Z').save(home)
    new Log('beside', '/work/lib').ask('2026-09-21T17:00:00.000Z', 'something else').run('2026-09-21T17:01:00.000Z').ask('2026-09-22T06:00:00.000Z', 'more').run('2026-09-22T06:01:00.000Z').save(home)
    new Log('none', '/work/none').ask('2026-09-21T17:00:00.000Z', 'no pull request').run('2026-09-21T17:01:00.000Z').run('2026-09-21T17:02:00.000Z', undefined, undefined, 'claude-haiku-4-5').save(home)
    codexLog(home, 'reviewer', '2026-09-20T10:15:00.000Z', '2026-09-20T10:20:00.000Z', review, '/work/elsewhere')
    codexLog(home, 'reference', '2026-09-19T10:00:00.000Z', '2026-09-19T10:05:00.000Z', `Please finish ${url(5, 'other/repo')} today`, '/work/other')
    codex(join(home, '.codex'), 'x', ['2026-09-20T10:00:00.000Z', '2026-09-21T10:00:00.000Z'])
    copilot(home, ['2026-09-21T12:00:00.000Z', '2026-09-22T12:00:00.000Z'])
    w.refresh()
    w.note()
    mine = w.server()
    logs = w.logs()
  }, 120_000)
  afterAll(() => w.end())

  const periods = ['today', 'week', '30days', 'month', 'all', 'lifetime'].map(period => ['--period', period])
  const day = (d: number) => `2026-09-${String(d).padStart(2, '0')}`

  it('are listed as the logs list them', async () => {
    for (const provider of ['all', 'claude', 'codex', 'copilot']) for (const range of [...periods, days(day(20)), days(day(19), day(21)), days('2026-07-01', '2026-07-31')]) {
      await same([...list, '--provider', provider, ...range])
    }
    const all = await same([...list, '--period', 'lifetime'])
    expect(all.length).toBeGreaterThan(8)
    expect(all.find(row => row.sessionId === 'main')!.subagents).toHaveLength(1)
    expect(await same([...list, ...days('2026-07-01')])).toEqual([])
  }, 120_000)

  it('have the contributions of the logs, for every day, for ranges and for one tool', async () => {
    for (let d = 1; d <= 22; d++) await same([...drill, ...days(day(d))])
    for (const [a, b] of [[1, 12], [12, 13], [19, 20], [20, 21], [21, 22], [3, 19]]) await same([...drill, ...days(day(a!), day(b!))])
    for (const provider of ['claude', 'codex', 'copilot']) for (const range of [...periods, days(day(20))]) await same([...drill, '--provider', provider, ...range])
    for (const range of periods) await same([...drill, ...range])
    const prs = (rows: Rows, id: string) => [...new Set(rows.find(row => row.sessionId.endsWith(id))!.contributions.segments.flatMap((s: { prs: string[] }) => s.prs))].sort()
    const all = await same([...drill, '--period', 'lifetime'])
    // The world is worth its name: links of its own, of the prompt that launched it, of its folder and of its parent.
    expect(prs(all, 'main')).toEqual([url(7), url(8)])
    expect(prs(all, 'reviewer')).toEqual([url(8)])
    expect(prs(all, 'reference')).toEqual([url(5, 'other/repo')])
    expect(prs(all, 'beside')).toEqual([url(11)])
    expect(prs(all, 'none')).toEqual([])
    // What was in force before the day still is.
    expect(prs(await same([...drill, ...days(day(22))]), 'lib')).toEqual([url(11)])
  }, 120_000)

  it('come in parts that make the whole', async () => {
    for (const range of [['--period', 'week'], ['--period', 'all']]) {
      const rows: Rows = []
      for (let i = 0; i < 8; i++) rows.push(...await same([...drill, '--part', `${i}/8`, ...range]))
      alike(rows.sort((a, b) => a.index - b.index).map(({ row }) => row), await same([...drill, ...range]))
    }
  }, 120_000)

  it('step aside for what only the logs can tell', async () => {
    for (const more of [['--project', 'app'], ['--exclude', 'app']]) for (const command of [list, drill]) expect(await both(mine, logs, [...command, '--period', 'week', ...more])).toBe('filter')
    for (const more of [['--by-pr'], ['--route', 'direct'], ['--billing', 'subscription']]) expect(await both(mine, logs, [...list, '--period', 'week', ...more])).toBeUndefined()
  }, 60_000)

  it('are read by all parts of one report from the state the first part found', async () => {
    const part = (i: number, range = 'week') => [...drill, '--part', `${i}/3`, '--period', range]
    const state = async (args: string[]) => { const frame = await mine.ask(args) as { output: string; source?: string; asOf?: string; state?: string }; expect(frame.source).toBe('database'); return frame }
    const [first, other] = [await state(part(0)), await state(part(0, 'today'))]
    expect(other.state).toBe(first.state)
    const before = JSON.parse((await state([...drill, '--period', 'week'])).output)
    // A session goes on between two parts, and the database takes it in.
    new Log('new', '/work/new').ask('2026-09-22T12:00:00.000Z', 'x').run('2026-09-22T12:01:00.000Z').save(w.home)
    w.refresh()
    w.note()
    const [second, third] = [await state(part(1)), await state(part(2))]
    expect([second.state, third.state, second.asOf, third.asOf]).toEqual([first.state, first.state, first.asOf, first.asOf])
    alike([first, second, third].flatMap(frame => JSON.parse(frame.output)).sort((a, b) => a.index - b.index).map(({ row }) => row), before)
    // The next report has the new session, and says that it is of another state. So does a part that comes too late or without the first.
    expect((await state(part(0))).state).not.toBe(first.state)
    expect((await state(part(2, 'month'))).state).not.toBe(first.state)
    expect(JSON.parse((await state([...drill, '--period', 'week'])).output)).toHaveLength(before.length + 1)
  }, 120_000)
})

describe('names and accounts', () => {
  const folder = (name: string) => { const path = join(w.home, 'work', name); mkdirSync(path, { recursive: true }); return path }
  const of = (rows: Rows, id: string) => rows.find(row => row.sessionId === id)!
  const label = "person@example.org's Organization"

  beforeAll(async () => {
    w = world()
    const configDir = join(w.home, '.claude')
    // The account is another one since the last midnight. Claude names the organisation of a person after the address.
    write(join(w.home, '.config', 'codeburn', basename(identityLogPath())), JSON.stringify({ version: 1, labels: {}, entries: [
      { configDir, accountHash: shortHash('first'), orgHash: shortHash('one'), observedAt: '2026-09-01T08:00:00.000Z', label, plan: 'Pro' },
      { configDir, accountHash: shortHash('second'), orgHash: shortHash('two'), observedAt: '2026-09-22T00:00:00.000Z', label: 'Today', plan: 'Max 5x' }] }))
    claude(w.home, 'cut', [{ id: 'c1', at: '2026-09-21T20:00:00.000Z' }, { id: 'c2', at: '2026-09-22T10:00:00.000Z' }])
    // A worktree and its repository are one folder. A day that has only the second part names it by that part.
    const [own, root, tree] = [folder('own'), folder('root'), folder('tree')]
    mkdirSync(join(root, '.git', 'worktrees', 'tree'), { recursive: true })
    write(join(tree, '.git'), `gitdir: ${join(root, '.git', 'worktrees', 'tree')}\n`)
    claude(w.home, 'tree', [{ id: 't0', at: '2026-09-18T09:00:00.000Z', cwd: own }, { id: 't1', at: '2026-09-18T23:59:00.000Z', cwd: tree }, { id: 't2', at: '2026-09-19T00:01:00.000Z', cwd: root, ask: '' }], own)
    // A log that only started agents, for a pull request, names its folder too, when the report reads it: not in September, five months later. The one of May ended
    // long before, but another log of its month went on into August.
    for (const [month, day] of [['04', '16'], ['05', '17']] as const) {
      const [start, main, side] = [folder('start' + month), folder('main' + month), folder('side' + month)]
      mkdirSync(join(main, '.git', 'worktrees', 'side'), { recursive: true })
      write(join(side, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'side')}\n`)
      new Log('early' + month, main).ask(`2026-${month}-03T09:00:00.000Z`, 'x').launch(`2026-${month}-03T09:01:00.000Z`, 'helper' + month).link(`2026-${month}-03T09:01:30.000Z`, 900).save(w.home)
      agentLog('early' + month, 'helper' + month, main).ask(`2026-${month}-03T09:02:00.000Z`, 'x').run(`2026-${month}-03T09:03:00.000Z`).agent(w.home, main, 'helper' + month, 'x')
      claude(w.home, 'visit' + month, [{ id: 'v0' + month, at: `2026-03-${day}T09:00:00.000Z`, cwd: start }, { id: 'v1' + month, at: `2026-09-${day}T10:00:00.000Z`, cwd: side }], start)
    }
    claude(w.home, 'long', [{ id: 'l0', at: '2026-05-09T09:00:00.000Z' }, { id: 'l1', at: '2026-08-20T09:00:00.000Z' }], '/work/long')
    // A folder inside another one the session also worked in, but not on the second day.
    const [a, b, sub] = [folder('a'), folder('b'), folder('b/sub')]
    claude(w.home, 'inner', [{ id: 'f0', at: '2026-09-10T09:00:00.000Z', cwd: a }, { id: 'f1', at: '2026-09-10T10:00:00.000Z', cwd: b }, { id: 'f2', at: '2026-09-11T10:00:00.000Z', cwd: sub }], a)
    for (const [i, cwd] of ['/work/one', '/work/two'].entries()) claude(w.home, 'twice', [{ id: 'd' + i, at: `2026-09-05T1${i}:00:00.000Z` }], cwd)
    for (const [i, at] of ['2026-09-14T10:00:00.000Z', '2026-09-15T10:00:00.000Z'].entries()) claude(w.home, 'gone' + i, [{ id: 'g' + i, at }], '/work/gone')
    w.refresh()
    w.note()
    mine = w.server()
    // A server that has just read every log for the first time still knows all of them. From then on a report reads those of its months.
    await w.logs().ask([...list, '--period', 'lifetime'])
    logs = w.logs()
  }, 120_000)
  afterAll(() => w.end())

  it('a session is shown under the account of its first call in the asked days', async () => {
    for (const command of [list, drill]) {
      expect(of(await same([...command, '--period', 'today']), 'cut').identity).toMatchObject({ label: 'Today', plan: 'Max 5x' })
      // The name of the account is the one the logs way shows, also when it holds an address.
      expect(of(await same([...command, ...days('2026-09-21', '2026-09-22')]), 'cut').identity).toMatchObject({ label, plan: 'Pro' })
    }
  }, 60_000)

  it('a folder takes its name from the asked days', async () => {
    for (const command of [list, drill]) for (const range of [days('2026-09-18'), days('2026-09-19'), days('2026-09-18', '2026-09-19')]) await same([...command, ...range])
  }, 60_000)

  it('a log of months ago names a folder only in the reports that read it', async () => {
    const nameOf = (rows: Rows) => rows.map(row => row.project)
    for (const command of [list, drill]) {
      const alone = await same([...command, ...days('2026-09-16')])
      expect(nameOf(alone)).not.toEqual(nameOf((await same([...command, ...days('2026-04-01', '2026-09-16')])).filter(row => row.sessionId === 'visit04')))
      expect(await both(mine, logs, [...command, ...days('2026-09-17')])).toBe('question')
      await same([...command, ...days('2026-05-01', '2026-09-17')])
    }
  }, 60_000)

  it('a folder that belongs to an outer one only on other days is left to the logs', async () => {
    for (const command of [list, drill]) {
      await same([...command, ...days('2026-09-10', '2026-09-11')])
      expect(await both(mine, logs, [...command, ...days('2026-09-11')])).toBe('question')
    }
  }, 60_000)

  it('a session whose log is gone stays as it was', async () => {
    const asked = [...drill, ...days('2026-09-14', '2026-09-15')]
    const before = await same(asked)
    rmSync(join(w.home, '.claude', 'projects', '-work-gone', 'gone0.jsonl'))
    appendFileSync(join(w.home, '.claude', 'projects', '-work-gone', 'gone1.jsonl'), '\n')
    w.refresh()
    w.note()
    const after = await mine.ask(asked)
    expect(after.source).toBe('database')
    const rows: Rows = JSON.parse(after.output)
    expect(rows.map(row => row.sessionId).sort()).toEqual(['gone0', 'gone1'])
    for (const id of ['gone0', 'gone1']) alike(of(rows, id), of(before, id))
  }, 60_000)

  it('a kept session whose other log moved to a new folder is left to the logs', async () => {
    const asked = [...list, ...days('2026-09-05')]
    expect(await both(mine, logs, asked)).toBe('database')
    rmSync(join(w.home, '.claude', 'projects', '-work-one', 'twice.jsonl'))
    w.refresh()
    rmSync(join(w.home, '.claude', 'projects', '-work-two', 'twice.jsonl'))
    write(join(w.home, '.claude', 'projects', '-work-two', 'twice.jsonl'), jsonl(...new Log('twice', '/work/new').ask('2026-09-05T11:00:00.000Z', 'x').run('2026-09-05T11:01:00.000Z').rows))
    w.refresh()
    w.note()
    expect(await mine.ask(asked)).toMatchObject({ ok: true, source: 'logs', reason: 'question' })
  }, 60_000)
})

describe('every tool', () => {
  let env: Record<string, string> = {}
  let servers: Server[] = []
  let tools: string[]
  let dates: string[]
  const lookUp = () => {
    const db = new DatabaseSync(w.file, { readOnly: true })
    tools = db.prepare('SELECT DISTINCT p.name FROM session_day d JOIN providers p ON p.id = d.provider_id ORDER BY 1').all().map(row => String(row['name']))
    dates = db.prepare('SELECT DISTINCT day FROM session_day ORDER BY 1').all().map(row => String(row['day']).replace(/(....)(..)(..)/, '$1-$2-$3'))
    db.close()
  }
  beforeAll(async () => {
    w = world()
    for (const tool of ['claude', ...readdirSync('tests/fixtures/served').map(file => basename(file, '.ts')).filter(name => name !== 'index')]) Object.assign(env, await buildHome(tool, w.home))
    // Antigravity's status line writes into the cache folder.
    cpSync(join(w.home, 'cache'), join(w.home, 'cache-of-the-old-way'), { recursive: true })
    w.refresh(env)
    // Later than whatever the servers still hear of the files above: the clock stands still.
    w.note({}, -1)
    lookUp()
    // The logs name some folders in other words when they are read for the first time.
    const first = w.logs(env)
    await first.ask([...drill, '--period', 'lifetime'])
    servers = [first, mine = w.server(env), logs = w.logs(env)]
  }, 120_000)
  afterAll(async () => {
    // To let go of the folders of 42 tools can take a minute on macOS.
    for (const server of servers) process.kill(server.pid, 'SIGKILL')
    await w.end()
  }, 60_000)

  it('has the sessions of a tool and of a day as the logs have them', async () => {
    expect(tools.length).toBeGreaterThan(35)
    for (const tool of ['all', ...tools]) await same([...drill, '--period', 'lifetime', '--provider', tool])
    for (const date of dates) await same([...drill, ...days(date)])
  }, 120_000)

  it('follows a log that goes on in another folder', async () => {
    const folder = join(env['CODEX_HOME'] ?? join(w.home, '.codex'), 'sessions')
    const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.jsonl'))
    let moved = 0
    for (const file of files) {
      const text = readFileSync(join(folder, file), 'utf8')
      if (!text.includes('"/work/app"') || moved++) continue
      writeFileSync(join(folder, file), text.replaceAll('"/work/app"', '"/work/moved"'))
    }
    expect(moved).toBeGreaterThan(0)
    w.refresh(env)
    w.note({}, -1)
    // The server that read the logs before the move keeps some of it.
    servers.push(logs = w.logs(env))
    for (const tool of ['all', 'codex']) expect(JSON.stringify(await same([...drill, '--period', 'lifetime', '--provider', tool]))).toContain('/work/moved')
  }, 120_000)
})
