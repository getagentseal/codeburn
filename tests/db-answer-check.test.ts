// The check of the answers in a test build: each answer of the database is worked out from the logs too, after the reply. What cannot be
// compared fairly is counted as skipped, with the reason, and never as equal or different.
import { appendFileSync, chmodSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import { readCounts, shaped } from '../src/db/counts.js'
import { anyChanged, checksAnswers, firstDifference } from '../src/db/sample.js'
import { wait } from './db-resident.js'
import { claude, codex, world, type Server } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

const models = ['models', '--format', 'json', '--min-cost', '0']
const week = [...models, '--period', 'week']
const HOUR = 3_600_000
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString()

let w: ReturnType<typeof world>
let mine: Server
const log = (session: string) => join(w.home, '.claude', 'projects', '-work-app', session + '.jsonl')

/** What was found once `n` answers are done with. */
async function found(n: number) {
  process.env.CODEBURN_DB_PATH = w.file
  for (const until = Date.now() + 40_000; Date.now() < until; await wait(100)) {
    const counts = readCounts()[pkg.version]
    const { compared, different, skipped } = shaped(counts?.counts ?? {}).check
    if (compared + skipped.logs + skipped.kept + skipped.other >= n) return { compared, different, ...skipped, differences: counts!.differences }
  }
  throw new Error('The check did not come')
}
const asks = async (args: string[]) => { w.note(); expect((await mine.ask(args)).source, args.join(' ')).toBe('database') }

beforeEach(async () => {
  w = world('real')
  for (const [i, hours] of [3, 27, 51].entries()) claude(w.home, 's' + i, [
    { id: 'a' + i, at: ago(hours), usage: { input_tokens: 1000 + i }, edit: true }, { id: 'b' + i, at: ago(hours - 1), model: 'claude-opus-4-6', ask: 'explain it', usage: { input_tokens: 5000 - i } }])
  codex(join(w.home, '.codex'), 'x', [ago(28), ago(27)])
  w.config({ plans: { claude: { id: 'claude-max', monthlyUsd: 200, resetDay: 15 } } })
  w.refresh()
  mine = w.server({ CODEBURN_DB_CHECK: 'on' })
}, 60_000)
afterEach(() => w.end(), 60_000)

it('finds every screen equal, and says so', async () => {
  const questions = [week, [...week, '--by-task'], [...week, '--by-agent'], ['audit', '--format', 'json', '--period', '30days'], ['compare', '--format', 'json', '--period', 'week'],
    ['status', '--format', 'json', '--period', 'today']]
  for (const args of questions) await asks(args)
  expect(await found(questions.length)).toEqual({ compared: questions.length, different: 0, logs: 0, kept: 0, other: 0, differences: undefined })
}, 90_000)

it('finds the Overview equal, and checks it once in a while however often it is asked', async () => {
  const overview = ['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize', '--no-timeline', '--no-pull-requests']
  for (let i = 0; i < 3; i++) await asks(overview)
  await asks([...overview, '--provider', 'claude'])
  expect(await found(2)).toEqual({ compared: 2, different: 0, logs: 0, kept: 0, other: 0, differences: undefined })
  await wait(2500)
  expect(await found(2)).toMatchObject({ compared: 2 })
}, 90_000)

it('skips an answer when a log was written in between', async () => {
  await asks(week)
  appendFileSync(log('s0'), jsonl({ sessionId: 's0', cwd: '/work/app', type: 'assistant', timestamp: ago(0.5), message: { id: 'late', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 9000, output_tokens: 900 } } }))
  expect(await found(1)).toMatchObject({ compared: 0, different: 0, logs: 1, kept: 0, other: 0 })
}, 60_000)

it('skips an answer that lacks a line which a later update took in', async () => {
  const before = Date.now()
  appendFileSync(log('s0'), jsonl({ sessionId: 's0', cwd: '/work/app', type: 'assistant', timestamp: ago(0.5), message: { id: 'late', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 9000, output_tokens: 900 } } }))
  // The worker hears of it a moment later, and has it in the database only after the answer.
  await wait(300)
  write(w.file + '.worker.json', JSON.stringify({ pid: process.pid, waiting: { claude: Date.now() } }))
  const answer = await mine.ask(week)
  expect(answer.source).toBe('database')
  expect(JSON.parse(answer.output).reduce((n: number, row: { calls: number }) => n + row.calls, 0)).toBe(8)
  expect(Date.parse(answer.asOf!)).toBeLessThan(before)
  w.refresh()
  expect(await found(1)).toMatchObject({ compared: 0, different: 0, logs: 1, differences: undefined })
}, 60_000)

it('takes no notice of a log of another tool', async () => {
  await asks([...week, '--provider', 'codex'])
  appendFileSync(log('s0'), '\n')
  expect(await found(1)).toMatchObject({ compared: 1, different: 0, logs: 0 })
}, 60_000)

it('finds a cost that was changed by hand', async () => {
  const db = new DatabaseSync(w.file)
  for (const sums of ['session_day', 'day_totals']) expect(db.prepare(`UPDATE ${sums} SET cost_usd = cost_usd + 1 WHERE cost_usd = (SELECT max(cost_usd) FROM ${sums})`).run().changes).toBe(1)
  db.close()
  await asks(week)
  const { differences, ...counts } = await found(1)
  expect(counts).toEqual({ compared: 1, different: 1, logs: 0, kept: 0, other: 0 })
  expect(differences).toHaveLength(1)
  expect(differences![0]).toMatchObject({ args: week, where: expect.stringContaining('ost') })
  expect(Number(differences![0]!.database) - Number(differences![0]!.logs)).toBeCloseTo(1, 6)
}, 60_000)

it('skips a range with a session whose log is gone, and compares one without', async () => {
  rmSync(log('s2'))
  w.refresh()
  await asks(week)
  expect(await found(1)).toMatchObject({ compared: 0, different: 0, kept: 1 })
  await asks([...models, '--period', 'today'])
  await asks([...week, '--provider', 'codex'])
  expect(await found(3)).toMatchObject({ compared: 2, different: 0, kept: 1 })
}, 60_000)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('takes a tool that is shut after it was read as one whose logs are gone, until it can be read again', async () => {
  const folder = join(w.home, '.codex', 'sessions')
  const calls = async (server: Server, tool: string) => JSON.parse((await server.ask([...week, '--provider', tool])).output).reduce((n: number, row: { calls: number }) => n + row.calls, 0)
  const total = await calls(mine, 'all')
  chmodSync(folder, 0)
  try {
    w.refresh()
    await asks(week)
    // Not one of the wrong answers a test build reports. The database goes on showing what it has, and the logs cannot.
    expect(await found(1)).toMatchObject({ compared: 0, different: 0, kept: 1 })
    expect([await calls(mine, 'all'), await calls(mine, 'codex'), await calls(w.logs(), 'codex')]).toEqual([total, 2, 0])
    await asks([...week, '--provider', 'claude'])
    expect((await found(4)).different).toBe(0)
  } finally { chmodSync(folder, 0o700) }
  w.refresh()
  await asks([...week, '--provider', 'codex'])
  expect(await calls(w.logs(), 'codex')).toBe(2)
  const db = new DatabaseSync(w.file, { readOnly: true })
  expect(db.prepare('SELECT count(retained_since) AS kept FROM sessions').get()!['kept']).toBe(0)
  db.close()
}, 60_000)

it('compares nothing once a setting is another one', async () => {
  await asks(['status', '--format', 'json', '--period', 'today'])
  // The plan costs a quarter now, so the logs would give another percentage.
  w.config({ plans: { claude: { id: 'claude-max', monthlyUsd: 50, resetDay: 15 } } })
  expect(await found(1)).toMatchObject({ compared: 0, different: 0, logs: 0, kept: 0, other: 1 })
}, 60_000)

it('waits for the server of the logs and stops when it starts, and checks the answer after it', async () => {
  const held = w.file + '.logs.json'
  // Its check takes a while.
  mine = w.server({ CODEBURN_DB_CHECK: 'on', NODE_OPTIONS: "--import=data:text/javascript,if(process.argv.includes('check-answer'))await(new%20Promise(r=>setTimeout(r,3000)))" })
  write(held, JSON.stringify({ pid: process.pid }))
  await asks(week)
  await wait(3000)
  process.env.CODEBURN_DB_PATH = w.file
  const compared = () => shaped(readCounts()[pkg.version]?.counts ?? {}).check.compared
  expect(compared()).toBe(0)
  rmSync(held)
  await wait(1500)
  write(held, JSON.stringify({ pid: process.pid }))
  await wait(4000)
  expect(compared()).toBe(0)
  rmSync(held)
  expect(await found(1)).toEqual({ compared: 1, different: 0, logs: 0, kept: 0, other: 0, differences: undefined })
}, 90_000)

it('counts what it could not get to', async () => {
  for (let i = 0; i < 3; i++) await asks(week)
  await mine.close()
  expect(await found(3)).toMatchObject({ compared: 0, different: 0, other: 3 })
}, 60_000)

it('is on in a test build and off in a release', () => {
  expect(checksAnswers()).toBe(/-rc\.\d+$/.test(pkg.version))
  process.env.CODEBURN_DB_CHECK = 'on'
  expect(checksAnswers()).toBe(true)
  process.env.CODEBURN_DB_CHECK = 'off'
  expect(checksAnswers()).toBe(false)
})

it('knows equal from different', () => {
  const row = { name: 'a', calls: 3, cost: 0.1 + 0.2 }
  expect(firstDifference([row], [{ ...row, cost: 0.3 }])).toBeUndefined()
  expect(firstDifference([row], [{ ...row, cost: 0.3 + 1e-8 }])).toMatchObject({ where: '$[0].cost' })
  expect(firstDifference([row], [{ ...row, calls: 4 }])).toEqual({ where: '$[0].calls', logs: '3', database: '4' })
  expect(firstDifference([row], [])).toEqual({ where: '$', logs: '1 rows', database: '0 rows' })
  expect(firstDifference(row, { ...row, more: 1 })).toMatchObject({ where: '$' })
  expect(firstDifference(row, null)).toMatchObject({ where: '$', database: 'null' })
  expect(firstDifference({ a: undefined }, { a: 0 })).toMatchObject({ where: '$.a', logs: 'nothing' })
})

it('asks of a changed log only what days it can hold', () => {
  const inputs = (stamp: string, more: Array<[string, string]> = []) => new Map([['claude', { about: 'a', files: new Map([[log('s0'), stamp], ...more]) }]])
  const asked = { from: Date.now() - HOUR, to: Date.now() }
  const old = { from: Date.now() - 400 * 24 * HOUR, to: Date.now() - 300 * 24 * HOUR }
  expect(readFileSync(log('s0'), 'utf8')).not.toBe('')
  expect(anyChanged(inputs('1'), inputs('1'), asked)).toBe(false)
  expect(anyChanged(inputs('1'), inputs('2'), asked)).toBe(true)
  expect(anyChanged(inputs('1'), inputs('2'), { ...asked, tools: ['codex'] })).toBe(false)
  expect(anyChanged(inputs('1'), inputs('2'), old)).toBe(false)
  // A new log can be a copy of an old one, and one that is gone says nothing about its days.
  expect(anyChanged(inputs('1'), inputs('1', [[log('new'), '1']]), old)).toBe(true)
  expect(anyChanged(inputs('1', [[log('gone'), '1']]), inputs('1'), old)).toBe(true)
  // Another update came after the answer: then the times of the logs tell.
  expect(anyChanged(inputs('1'), inputs('1'), asked, Date.now() - 600_000)).toBe(true)
  expect(anyChanged(inputs('1'), inputs('1'), asked, Date.now() + 600_000)).toBe(false)
})
