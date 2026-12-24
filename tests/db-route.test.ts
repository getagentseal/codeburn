// The way of a request of the resident server to the database. Every answer must be what the logs say, wherever it comes from, and every
// reason to ask the logs is one word of the list.
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import { DAILY_CACHE_VERSION } from '../src/daily-cache.js'
import { currentUsageSnapshot, withUsageSnapshot, type UsageSnapshot } from '../src/db/context.js'
import { wait, worker } from './db-resident.js'
import { both, claude, CLOCK, codex, copilot, world, type Server } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

const models = ['models', '--format', 'json', '--min-cost', '0']
const pair = ['--model-a', 'claude-opus-4-6', '--model-b', 'claude-sonnet-4-5']
const week = [...models, '--period', 'week']
const plans = ['status', '--format', 'json', '--period', 'today']

let w: ReturnType<typeof world>
let mine: Server
let logs: Server
const changed = (sql: string) => {
  const db = new DatabaseSync(w.file)
  db.exec(sql)
  db.close()
}
const state = (key: string, value: string) => changed(`INSERT OR REPLACE INTO state(key, value) VALUES ('${key}', '${value}')`)
const kept = () => w.file + '.kept'
function back() {
  for (const end of ['-wal', '-shm', '']) rmSync(w.file + end, { force: true })
  copyFileSync(kept(), w.file)
  w.note()
}

beforeAll(async () => {
  w = world()
  const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11 })
  for (const [d, day] of ['2026-09-20', '2026-09-21', '2026-09-22'].entries()) claude(w.home, 's' + d, [
    { id: 'a' + d, at: `${day}T08:00:00.000Z`, usage: usage(3 * d + 1), model: 'claude-opus-4-6', edit: true },
    { id: 'b' + d, at: `${day}T09:00:00.000Z`, usage: usage(3 * d + 2), ask: 'explain how the reader works' },
    { id: 'c' + d, at: `${day}T10:00:00.000Z`, usage: usage(3 * d + 3), edit: true },
  ])
  codex(join(w.home, '.codex'), 'x', ['2026-09-20T10:00:00.000Z', '2026-09-21T10:00:00.000Z'])
  copilot(w.home, ['2026-09-21T12:00:00.000Z', '2026-09-22T12:00:00.000Z'])
  w.config({ plans: { claude: { id: 'claude-max', monthlyUsd: 200, resetDay: 15 }, codex: { id: 'custom', monthlyUsd: 20 } } })
  w.refresh()
  const db = new DatabaseSync(w.file)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  copyFileSync(w.file, kept())
  mine = w.server()
  logs = w.logs()
}, 120_000)
afterAll(() => w.end(), 60_000)
afterEach(back)

it('answers Models, Audit, Compare and Plans from the database', async () => {
  w.note()
  for (const range of [['--period', 'today'], ['--period', 'week'], ['--period', '30days'], ['--period', 'all'], ['--from', '2026-09-20', '--to', '2026-09-21']]) {
    for (const command of [models, [...models, '--provider', 'claude'], [...models, '--by-task'], [...models, '--by-agent'], ['audit', '--format', 'json'],
      ['compare', '--format', 'json'], ['compare', '--format', 'json', ...pair]]) {
      expect(await both(mine, logs, [...command, ...range]), [...command, ...range].join(' ')).toBe('database')
    }
  }
  expect(await both(mine, logs, plans)).toBe('database')
}, 60_000)

it('names no reason for a screen that never asks the database', async () => {
  w.note()
  for (const args of [['status', '--format', 'menubar-json', '--period', 'today']]) {
    expect(await mine.ask(args)).toMatchObject({ ok: true, source: 'logs' })
    expect((await mine.ask(args)).reason).toBeUndefined()
  }
}, 60_000)

it('gives a time before every line the answer lacks', async () => {
  // Ten seconds before the last look, or before the worker heard of the first change that waits: on a busy machine that takes seconds.
  w.note({}, 4000)
  expect((await mine.ask(week)).asOf).toBe('2026-09-22T12:59:46.000Z')
  w.note({ claude: 7000 }, 1000)
  expect((await mine.ask(week)).asOf).toBe('2026-09-22T12:59:43.000Z')
  w.note({ claude: 7000, copilot: 300_000 }, 1000)
  expect((await mine.ask(week)).asOf).toBe('2026-09-22T12:54:50.000Z')
  expect((await mine.ask([...week, '--provider', 'claude'])).asOf).toBe('2026-09-22T12:59:43.000Z')
})

it('asks the logs while a change of an asked tool is not in the database', async () => {
  const ask = async (waiting: Record<string, number>, ...args: string[]) => { w.note(waiting); return both(mine, logs, [...week, ...args]) }
  // A line of Claude or Codex may be up to ten seconds late, one of another tool as long as a pass over all logs lets it wait.
  expect(await ask({ claude: 9000, codex: 1000 })).toBe('database')
  expect(await ask({ claude: 10_001 })).toBe('waiting')
  expect(await ask({ copilot: 12 * 60_000 })).toBe('database')
  expect(await ask({ copilot: 12 * 60_000 + 1 })).toBe('waiting')
  expect(await ask({ copilot: 12 * 60_000 + 1 }, '--provider', 'claude')).toBe('database')
  expect(await ask({ copilot: 12 * 60_000 + 1 }, '--provider', 'copilot')).toBe('waiting')
  expect(await ask({ '*': 0 }, '--provider', 'claude')).toBe('updating')
  // A setting or a new price list names every tool as well, and an update of all that has to wait says why in words.
  expect(await ask({ copilot: 0, '*': 0 })).toBe('updating')
  expect(await ask({ 'settings, prices, parser version or an unfinished write': 0 }, '--provider', 'claude')).toBe('updating')
  w.note({ copilot: 12 * 60_000 + 1 })
  expect(await both(mine, logs, [...plans, '--provider', 'claude'])).toBe('waiting')
  // A folder that moved changes only what is put in the order of the folders.
  w.note({ folders: 0 })
  expect(await both(mine, logs, week)).toBe('database')
}, 60_000)

it('asks the logs when no worker has looked for ten seconds', async () => {
  w.note({}, 10_000)
  expect(await both(mine, logs, week)).toBe('database')
  w.note({}, 10_001)
  expect(await both(mine, logs, week)).toBe('stopped')
  // It has just started, and nothing is known until its first update is done.
  w.note({}, Date.parse(CLOCK))
  expect(await both(mine, logs, week)).toBe('updating')
  // Its note says that nothing waits, but it is dead.
  w.note({}, 0, spawnSync(process.execPath, ['-e', '']).pid)
  expect(await both(mine, logs, week)).toBe('stopped')
  write(w.file + '.worker.json', '{"pid":')
  expect(await both(mine, logs, week)).toBe('stopped')
  rmSync(w.file + '.worker.json')
  expect(await both(mine, logs, week)).toBe('stopped')
}, 60_000)

it.each<[string, string, () => void]>([
  ['filling', 'has not published anything yet', () => changed("DELETE FROM state WHERE key = 'snapshot:ready'")],
  ['filling', 'is not there', () => rmSync(w.file)],
  ['filling', 'is empty', () => write(w.file, '')],
  ['closed', 'is not a database', () => write(w.file, 'this is not a database\n'.repeat(1000))],
  ['newer', 'has a later form', () => changed('CREATE TABLE future(x); PRAGMA user_version = 99')],
  ['newer', 'belongs to a newer CodeBurn', () => state('app:version', '99.0.0')],
  ['closed', 'has another form', () => changed('CREATE TABLE stranger(x)')],
  ['updating', 'was made on another day', () => state('snapshot:day', '2026-09-21')],
  ['updating', 'was made under other prices', () => state('snapshot:ready', 'other')],
  ['updating', 'has sums of other settings', () => state('store:stamp', 'other')],
  ['folders', 'was filled from other log folders', () => state('snapshot:folders', 'other')],
  ['session', 'lacks a session', () => state('setaside:claude\\0s9', '1')],
  ['fault', 'holds a number that cannot be read', () => changed('UPDATE day_totals SET calls = 9007199254740993, last_ts = 9007199254740993')],
])('asks the logs, reason %s, when the file %s', async (reason, _, change) => {
  change()
  for (const args of [week, [...models, '--by-task', '--period', 'week'], ['audit', '--format', 'json', '--period', 'week'], ['compare', '--format', 'json', '--period', 'week'], plans]) {
    expect(await both(mine, logs, args), args.join(' ')).toBe(reason)
  }
}, 60_000)

it('does not say that the database is being filled when nobody fills it', async () => {
  const health = w.file + '.health.json'
  const states: Array<[string, () => void]> = [
    ['is not there', () => rmSync(w.file)], ['is empty', () => write(w.file, '')], ['has not published anything yet', () => changed("DELETE FROM state WHERE key = 'snapshot:ready'")]]
  try {
    for (const [what, change] of states) {
      back()
      change()
      // Its worker is at work on the first update.
      w.note({ '*': 0 }, Date.parse(CLOCK))
      expect((await mine.ask(week)).reason, what).toBe('filling')
      write(health, JSON.stringify({ version: pkg.version, deaths: 3, passes: 0 }))
      expect((await mine.ask(week)).reason, what + ', given up').toBe('stopped')
      rmSync(health)
      rmSync(w.file + '.worker.json')
      // Before its first worker a new install has no file either.
      expect((await mine.ask(week)).reason, what + ', no worker').toBe(what === 'is not there' ? 'filling' : 'stopped')
    }
  } finally { rmSync(health, { force: true }) }
}, 60_000)

it('does not wait for a program that holds the file for good', async () => {
  changed('PRAGMA journal_mode = DELETE')
  const holder = new DatabaseSync(w.file)
  holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
  await logs.ask(week)
  await mine.ask(week)
  const start = Date.now()
  expect(await both(mine, logs, week)).toBe('closed')
  expect(Date.now() - start).toBeLessThan(2000)
  holder.close()
})

it('asks the logs for what the stored sums do not hold', async () => {
  w.note()
  expect(await both(mine, logs, [...week, '--project', 'app'])).toBe('filter')
  // So that a filter nothing answers to is told as today.
  expect(await both(mine, logs, [...week, '--project', 'no-such-project'])).toBe('filter')
  expect(await both(mine, logs, [...plans, '--exclude', 'app'])).toBe('filter')
  expect(await both(mine, logs, [...models, '--to', '2026-09-21'])).toBe('days')
}, 60_000)

it('asks the logs when it is switched off, reads other folders or has a gateway key', async () => {
  const servers = { folders: { CODEX_HOME: join(w.home, 'other') }, gateway: { AI_GATEWAY_API_KEY: 'made-up' } }
  for (const [reason, env] of Object.entries(servers)) {
    expect(await both(w.server(env), w.logs(env), week)).toBe(reason)
  }
  // This build uses the database only when told to: without that no answer names a source.
  const silent = await w.server({ CODEBURN_DB: 'off' }).ask(week)
  expect([silent.ok, 'source' in silent, 'reason' in silent, 'asOf' in silent]).toEqual([true, false, false, false])
}, 60_000)

it('gives work that outlives its question the logs', async () => {
  const snapshot = {} as UsageSnapshot
  let go = () => {}
  let late: Promise<unknown> | undefined
  await withUsageSnapshot(snapshot, async () => {
    expect(currentUsageSnapshot()).toBe(snapshot)
    late = new Promise<void>(resolve => { go = resolve }).then(() => currentUsageSnapshot())
  })
  snapshot.closed = true
  go()
  expect(await late).toBeUndefined()
})

it('follows the settings without a new start', async () => {
  const other = world()
  try {
    claude(other.home, 's', [{ id: 'm1', at: '2026-09-21T10:00:00.000Z', usage: { input_tokens: 1_000_000 } }])
    other.refresh()
    other.note()
    const [mine, logs] = [other.server(), other.logs()]
    expect(await both(mine, logs, week)).toBe('database')
    other.config({ priceOverrides: { 'claude-sonnet-4-5': { input: 5, output: 5 } } })
    expect(await both(mine, logs, week)).toBe('updating')
    other.refresh()
    expect(await both(mine, logs, week)).toBe('database')
    other.config({ usageDatabase: false })
    expect(await both(mine, logs, week)).toBe('off')
  } finally { await other.end() }
}, 60_000)

it('takes a saved day into Plans that another command wrote while no log changed', async () => {
  const other = world()
  try {
    claude(other.home, 's', [{ id: 'm1', at: '2026-09-20T10:00:00.000Z' }])
    // One cache folder for both, as in an install.
    const logs = () => other.logs({ CODEBURN_CACHE_DIR: join(other.home, 'cache') })
    other.refresh()
    other.note()
    const mine = other.server()
    expect(await both(mine, logs(), plans)).toBe('database')
    const file = join(other.home, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    write(file, JSON.stringify({ ...saved, days: [{ ...saved.days[0], date: '2026-09-10', carried: true }, ...saved.days] }))
    expect(await both(mine, logs(), plans)).toBe('updating')
    expect(await both(mine, logs(), week)).toBe('database')
    other.refresh()
    expect(await both(mine, logs(), plans)).toBe('database')
    expect(JSON.parse((await mine.ask(plans)).output).month.calls).toBe(2)
  } finally { await other.end() }
}, 60_000)

it('adds background usage found later to a saved day, and leaves a day saved without it to the logs', async () => {
  const other = world()
  try {
    claude(other.home, 's', [{ id: 'm1', at: '2026-09-10T10:00:00.000Z' }])
    claude(other.home, 'new', [{ id: 'm2', at: '2026-09-21T10:00:00.000Z' }])
    const logs = () => other.logs({ CODEBURN_CACHE_DIR: join(other.home, 'cache') })
    const again = () => { other.refresh(); other.note() }
    again()
    const mine = other.server()
    const overview = (period: string, tool = 'all') =>
      ['status', '--format', 'menubar-json', '--period', period, '--provider', tool, '--no-optimize', '--no-timeline', '--no-pull-requests']
    const all = [overview('lifetime'), overview('lifetime', 'claude'), plans]
    const cost = async () => JSON.parse((await mine.ask(overview('lifetime'))).output).current.cost as number
    for (const args of all) expect(await both(mine, logs(), args), args.join(' ')).toBe('database')
    const before = await cost()

    appendFileSync(join(other.home, '.claude', 'projects', '-work-app', 's.jsonl'), jsonl({ type: 'cost-state', sessionId: 's', startTime: 1, modelUsage: {
      'claude-sonnet-4-5': { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      'claude-opus-4-6': { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    } }))
    again()
    for (const args of all) expect(await both(mine, logs(), args), args.join(' ')).toBe('database')
    expect(await cost()).toBeCloseTo(before + 5, 6)

    // The file as a command left it that did not know of the background usage.
    const file = join(other.home, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const day = saved.days.find(({ date }: { date: string }) => date === '2026-09-10')
    for (const part of [day, day.providers.claude]) {
      part.cost -= 5
      part.inputTokens -= 1_000_000
      delete part.categories.background
      for (const model of Object.keys(part.models)) if (model.includes('opus')) delete part.models[model]
      for (const project of Object.values(part.projects ?? {}) as { cost: number }[]) project.cost -= 5
    }
    write(file, JSON.stringify(saved))
    again()
    for (const args of [overview('lifetime'), plans]) expect(await both(mine, logs(), args), args.join(' ')).toBe('question')
    // Of one tool the logs count wherever they show as many calls.
    expect(await both(mine, logs(), overview('lifetime', 'claude'))).toBe('database')
    expect(await cost()).toBeCloseTo(before + 5, 6)
    expect(await both(mine, logs(), overview('week'))).toBe('database')
    expect(await both(mine, logs(), week)).toBe('database')
  } finally { await other.end() }
}, 90_000)

it('has a worker take in saved days that another command wrote, although no log changes', async () => {
  const other = world('real')
  const date = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  claude(other.home, 's', [{ id: 'm1', at: date(3) }])
  other.refresh()
  const running = worker(other.home, 1200)
  try {
    const mine = other.server({ CODEBURN_DB_BACKGROUND: '0' })
    const from = async () => { const { source, reason } = await mine.ask(plans); return reason ?? source }
    await expect.poll(from, { timeout: 20_000 }).toBe('database')
    const file = join(other.home, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    write(file, JSON.stringify({ ...saved, days: [{ ...saved.days[0], date: date(5).slice(0, 10), carried: true }, ...saved.days] }))
    expect(await from()).toBe('updating')
    await expect.poll(from, { timeout: 20_000 }).toBe('database')
    expect(await both(mine, other.logs({ CODEBURN_CACHE_DIR: join(other.home, 'cache') }), plans)).toBe('database')
  } finally {
    running.child.kill('SIGKILL')
    await other.end()
  }
}, 60_000)

it('shows the first answer in the asked currency, though its rate is not on this disk yet', async () => {
  const other = world()
  try {
    claude(other.home, 's', [{ id: 'm1', at: '2026-09-21T10:00:00.000Z', usage: { input_tokens: 1_000_000 } }])
    other.config({ currency: { code: 'EUR' } })
    other.refresh()
    other.note()
    // The network, made up: one dollar is 0.9 euro.
    const online = { CODEBURN_FX_NO_FETCH: '', NODE_OPTIONS: `${other.env['NODE_OPTIONS']} --import=data:text/javascript,${encodeURIComponent(
      `const rate=async url=>{if(String(url).includes('frankfurter'))return new Response('{"rates":{"EUR":0.9}}');throw new Error('offline')};Object.defineProperty(globalThis,'fetch',{get:()=>rate,set(){}})`)}` }
    const mine = other.server(online)
    const first = await mine.ask(plans)
    expect(first).toMatchObject({ source: 'database' })
    expect(JSON.parse(first.output)).toMatchObject({ currency: 'EUR', month: { cost: 2.7 } })
    expect((await mine.ask(plans)).output).toBe(first.output)
  } finally { await other.end() }
}, 60_000)

it('says what the logs say at every moment while a worker fills, updates and dies', async () => {
  const other = world('real')
  const now = Date.now()
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString()
  claude(other.home, 's', [{ id: 'm1', at: at(3600) }, { id: 'm2', at: at(3500) }])
  copilot(other.home, [at(3400)])
  const [mine, logs] = [other.server(), other.logs()]
  const all = [...models, '--period', 'all']
  const until = async (reason: string) => {
    const seen = new Set<string>()
    for (let i = 0; i < 300; i++) {
      const got = (await both(mine, logs, all))!
      seen.add(got)
      if (got === reason) return [...seen]
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`never ${reason}, but ${[...seen]}`)
  }
  let running: ReturnType<typeof worker> | undefined
  try {
    expect(await both(mine, logs, all)).toBe('filling')
    // It looks by itself every five seconds: a Mac can keep a change to itself for minutes.
    running = worker(other.home, 5000)
    await until('database')
    // Another tool: until its line is in the file, the answer names a time before it.
    const written = Date.now()
    copilot(other.home, [at(3400), at(60)])
    for (const end = written + 30_000;; await new Promise(resolve => setTimeout(resolve, 100))) {
      const answer = await mine.ask(all)
      const calls = JSON.parse(answer.output).reduce((n: number, row: { calls: number }) => n + row.calls, 0)
      if (calls === 4 && answer.source === 'database') break
      if (calls !== 4) expect(calls).toBe(3)
      if (calls === 3 && answer.source === 'database') expect(Date.parse(answer.asOf!)).toBeLessThan(written)
      expect(Date.now()).toBeLessThan(end)
    }
    // Another reader: the first one keeps what it read until it is told of the change.
    expect(await both(mine, other.logs(), all)).toBe('database')
    running.child.kill('SIGKILL')
    await new Promise(resolve => running!.child.once('close', resolve))
    expect(await both(mine, logs, all)).toBe('stopped')
    expect(existsSync(other.file + '.worker.json')).toBe(true)
  } finally {
    running?.child.kill('SIGKILL')
    await other.end()
  }
}, 120_000)

it('gives the first answer after a start from the database, with every line written while nothing ran', async () => {
  const other = world('real')
  const now = Date.now()
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString()
  const first = [{ id: 'm1', at: at(3600) }, { id: 'm2', at: at(3500) }]
  const calls = (output: string) => JSON.parse(output).reduce((n: number, row: { calls: number }) => n + row.calls, 0)
  const all = [...models, '--period', 'all']
  const start = async () => {
    const mine = other.server({ CODEBURN_DB_BACKGROUND: '1' })
    const answer = await mine.ask(all)
    await mine.close()
    return answer
  }
  try {
    claude(other.home, 's', first)
    other.refresh()
    const made = Date.now()
    const answer = await start()
    expect([answer.source, answer.reason, calls(answer.output)]).toEqual(['database', undefined, 2])
    // Made before the worker looked, but it names the time of that look.
    expect(Date.parse(answer.asOf!)).toBeGreaterThan(made - 10_000)
    // Nobody hears of these lines. The answer that was made meanwhile lacks them, so it is not given.
    claude(other.home, 's', [...first, { id: 'm3', at: at(60) }])
    copilot(other.home, [at(50)])
    const later = await start()
    expect([later.ok, calls(later.output)]).toEqual([true, 4])
  } finally { await other.end() }
}, 120_000)

it('says what the logs say while a line, another tool, a saved day and a folder that became a repository come at once', async () => {
  const other = world('real')
  const now = Date.now()
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString()
  const cwd = join(other.home, 'work', 'app')
  mkdirSync(join(cwd, 'part'), { recursive: true })
  const replies = [{ id: 'm1', at: at(3 * 86_400), cwd }, { id: 'm2', at: at(3500), cwd: join(cwd, 'part') }]
  claude(other.home, 's', replies, cwd)
  copilot(other.home, [at(3400)])
  other.refresh()
  // It looks by itself every five seconds: a Mac can keep a change to itself for minutes.
  const running = worker(other.home, 5000)
  try {
    const all = [...models, '--period', 'all']
    const sharing = () => other.logs({ CODEBURN_CACHE_DIR: join(other.home, 'cache') })
    const [mine, logs] = [other.server(), other.logs()]
    const from = async (args: string[]) => { const { source, reason } = await mine.ask(args); return reason ?? source }
    await expect.poll(() => from(plans), { timeout: 20_000 }).toBe('database')

    const file = join(other.home, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    write(file, JSON.stringify({ ...saved, days: [{ ...saved.days[0], date: at(5 * 86_400).slice(0, 10), carried: true }, ...saved.days] }))
    const written = Date.now()
    copilot(other.home, [at(3400), at(60)])
    claude(other.home, 's', [...replies, { id: 'm3', at: at(30), cwd }], cwd)
    write(join(cwd, '.git', 'config'), '[remote "origin"]\n\turl = https://example.com/one/app.git\n')
    write(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n')

    // An answer of the database that lacks a line names a time before it. One of the logs can lack it too: their reader keeps what it read
    // until this server is told, as it did without a database.
    const sum = ({ output }: { output: string }) => JSON.parse(output).reduce((n: number, row: { calls: number }) => n + row.calls, 0) as number
    const calls = async (args: string[], whole: number) => {
      const answer = await mine.ask(args)
      const n = sum(answer)
      if (answer.source === 'database' && n < whole) expect(Date.parse(answer.asOf!)).toBeLessThan(written)
      return n
    }
    for (const until = Date.now() + 70_000; await calls([...all, '--provider', 'copilot'], 2) < 2 || await calls(all, 5) < 5 || await from(all) !== 'database' || await from(plans) !== 'database'; await wait(100)) {
      expect(Date.now()).toBeLessThan(until)
    }
    for (const args of [plans, all, ['audit', '--format', 'json', '--period', 'all']]) expect(await both(mine, sharing(), args), args.join(' ')).toBe('database')
  } finally {
    running.child.kill('SIGKILL')
    await other.end()
  }
}, 120_000)

it('names no time after a line it lacks, while a running worker takes in one line after the other', async () => {
  const other = world('real')
  const line = (n: number, at: number) => jsonl({ sessionId: 's', cwd: '/work/app', type: 'assistant', timestamp: new Date(at).toISOString(), message: { id: 'n' + n, type: 'message', role: 'assistant',
    model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } } })
  claude(other.home, 's', [{ id: 'm1', at: new Date(Date.now() - 3_600_000).toISOString() }])
  other.refresh()
  const running = worker(other.home, 60_000)
  const written: number[] = []
  const writing = setInterval(() => {
    const now = Date.now()
    appendFileSync(join(other.home, '.claude', 'projects', '-work-app', 's.jsonl'), line(written.length, now))
    written.push(now)
  }, 300)
  try {
    const mine = other.server()
    let answers = 0
    let more = 0
    for (const until = Date.now() + 60_000; (answers < 40 || more < 20) && Date.now() < until; await wait(250)) {
      const { source, output, asOf } = await mine.ask([...models, '--period', 'all'])
      if (source !== 'database') continue
      const calls = JSON.parse(output).reduce((n: number, row: { calls: number }) => n + row.calls, 0)
      expect(calls).toBeGreaterThanOrEqual(1 + written.filter(at => at <= Date.parse(asOf!)).length)
      answers++
      more = calls
    }
    expect([answers, more].map(n => n >= 20)).toEqual([true, true])
  } finally {
    clearInterval(writing)
    running.child.kill('SIGKILL')
    await other.end()
  }
}, 120_000)
