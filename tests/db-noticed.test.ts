// Changes the short update has to notice although no log says so: prices, sums made by another version, a log that could not be
// read, and two logs that name their replies alike. After every step the database is held against the old way.
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { allowWriting, useDatabase } from '../src/db/home.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { storeReady } from '../src/db/store.js'
import { calculateCost, loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import devin from './fixtures/served/devin.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'db-noticed-'))
  // Some readers look for their folder once, when they are loaded.
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex') })
  return home
})
const now = new Date('2026-12-02T13:00:00Z')
const cache = join(home, 'cache')
useDatabase()

afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  for (const [k, v] of Object.entries({ HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '', TZ: 'UTC' })) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now })
  restart()
})
afterEach(() => { restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }
async function update() {
  restart()
  await loadPricing({ localOnly: true })
  const result = await refreshUsageDatabase()
  return { pass: result.pass, why: 'why' in result ? result.why.join() : '' }
}
const stored = () => ({ ...database().prepare('SELECT count(*) AS calls, coalesce(sum(output_tokens), 0) AS output, round(coalesce(sum(cost_usd), 0), 6) AS cost FROM calls WHERE counted = 1').get() })
/** The old way with saved files of its own, as somebody without a database has them. */
async function fromLogs() {
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'old'))
  const writesAgain = allowWriting(() => false)
  restart()
  try {
    await loadPricing({ localOnly: true })
    const calls = (await parseAllSessions(undefined, 'all')).flatMap(project => project.sessions.flatMap(session => session.turns.flatMap(turn => turn.assistantCalls)))
    return { calls: calls.length, output: calls.reduce((n, call) => n + call.usage.outputTokens, 0), cost: Number(calls.reduce((n, call) => n + call.costUSD, 0).toFixed(6)) }
  } finally { writesAgain(); vi.stubEnv('CODEBURN_CACHE_DIR', cache); restart() }
}

const version = Number(/const CACHE_SCHEMA_VERSION = (\d+)/.exec(readFileSync('src/models.ts', 'utf8'))![1])
/** The saved list of both ways. */
function prices(perToken: number, ageMs = 0) {
  const costs = { inputCostPerToken: perToken, outputCostPerToken: perToken, cacheWriteCostPerToken: perToken, cacheReadCostPerToken: perToken, webSearchCostPerRequest: 0.01, fastMultiplier: 1 }
  for (const folder of [cache, join(home, 'old')]) write(join(folder, 'litellm-pricing.json'), JSON.stringify({ version, timestamp: Date.now() - ageMs, data: { 'claude-sonnet-4-6': costs, 'claude-sonnet-4-5': costs } }))
}

const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`
const ask = (session: string, minute: number) => ({ type: 'user', sessionId: session, cwd: '/work/app', timestamp: at(minute), message: { role: 'user', content: 'fix it' } })
const reply = (session: string, id: string | undefined, minute: number, output = 20) => ({ type: 'assistant', sessionId: session, cwd: '/work/app', timestamp: at(minute),
  message: { ...id ? { id } : {}, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: output } } })

it('prices by the saved list whatever its age, and reads it again only when it is another one', async () => {
  const cost = () => calculateCost('claude-sonnet-4-5', 1, 0, 0, 0, 0)
  prices(0.5, 30 * 86_400_000)
  await loadPricing({ localOnly: true })
  expect(cost()).toBe(0.5)
  // The same stamp: nothing is read. A new list is.
  const path = join(cache, 'litellm-pricing.json')
  prices(0.25)
  await loadPricing({ localOnly: true })
  expect(cost()).toBe(0.25)
  rmSync(path)
  await loadPricing({ localOnly: true })
  expect(cost()).toBeLessThan(0.01)
  // From outside the variable means what it always did.
  prices(0.5, 30 * 86_400_000)
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '1')
  await loadPricing({ localOnly: true })
  expect(cost()).toBeLessThan(0.01)
  // And what another call loaded meanwhile is not taken for the saved list.
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '')
  await loadPricing({ localOnly: true })
  expect(cost()).toBe(0.5)
})

it('takes in a new price of a Devin call, which is stored under the shown name of its model', async () => {
  devin(home)
  prices(0.001)
  await update()
  const before = stored()
  expect(before.calls).toBe(3)
  expect(await fromLogs()).toEqual(before)
  prices(0.002)
  expect(await update()).toMatchObject({ pass: 'all', why: expect.stringContaining('prices') })
  expect(stored().cost).toBeCloseTo(2 * Number(before.cost), 5)
  expect(stored()).toEqual(await fromLogs())
  expect(await update()).toEqual({ pass: 'none', why: '' })
})

it('makes the sums of another version again without a pass over every log', async () => {
  write(log('a'), jsonl(ask('a', 0), reply('a', 'a1', 1)))
  await update()
  const sums = () => JSON.stringify(['session_day', 'day_totals', 'turn_parts'].map(table => database().prepare(`SELECT * FROM ${table}`).all()))
  const right = sums()
  database().exec("UPDATE state SET value = 'another version' WHERE key LIKE '%store%'; UPDATE day_totals SET calls = 99")
  expect(storeReady(database())).toBe(false)
  expect(await update()).toEqual({ pass: 'files', why: 'stored sums' })
  expect(storeReady(database())).toBe(true)
  expect(sums()).toBe(right)
  expect((await update()).pass).toBe('none')
})

/** Each call with its session, project, day and price, as the database and as the old way have it. The old way goes on from its saved files. */
const inDatabase = () => database().prepare(`SELECT s.native_id AS session, p.path_key AS project, c.dedup_key AS key, c.day, c.output_tokens AS output, round(c.cost_usd, 9) AS cost
  FROM calls c JOIN sessions s ON s.id = c.session_id JOIN turns t ON t.id = c.turn_id JOIN projects p ON p.id = t.project_id WHERE c.counted = 1`).all().map(row => Object.values(row).join(' ')).sort()
async function inLogs() {
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'old'))
  const writesAgain = allowWriting(() => false)
  restart()
  try {
    await loadPricing({ localOnly: true })
    return (await parseAllSessions(undefined, 'all')).flatMap(project => project.sessions.flatMap(session => session.turns.flatMap(turn => turn.assistantCalls.map(call =>
      [session.sessionId, project.projectPath, call.deduplicationKey, Number(call.timestamp.slice(0, 10).replaceAll('-', '')), call.usage.outputTokens, Number(call.costUSD.toFixed(9))].join(' '))))).sort()
  } finally { writesAgain(); vi.stubEnv('CODEBURN_CACHE_DIR', cache); restart() }
}
async function fromNothing() {
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'new'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'new', 'usage.sqlite'))
  rmSync(join(home, 'new'), { recursive: true, force: true })
  try { await update(); return inDatabase() } finally { restart(); vi.stubEnv('CODEBURN_CACHE_DIR', cache); vi.stubEnv('CODEBURN_DB_PATH', undefined) }
}

// A reply without an id is named by its time alone, so the key of one stands in both logs.
const pairs: Record<string, [string, string]> = { 'two sessions': [log('first'), log('second')], 'a session and its copy in another folder': [log('first'), log('first').replace('-work-app', '-work-lib')] }
it.each(Object.keys(pairs).flatMap(kind => [[0, 1], [1, 0], [2, 2]].map(([a, b]) => [kind, a!, b!] as const)))('gives every reply of %s to its own, whichever log comes first (%s, %s)', async (kind, ...order) => {
  const logs = [...pairs[kind]!]
  const session = kind === 'two sessions' ? ['first', 'second'] : ['first', 'first']
  const put = (n: number) => write(logs[n]!, jsonl(ask(session[n]!, 0), reply(session[n]!, undefined, 1), ask(session[n]!, 2), reply(session[n]!, undefined, 3, n && kind === 'two sessions' ? 30 : 20), ...n ? [ask(session[n]!, 5), reply(session[n]!, undefined, 6, 40)] : []))
  const same = async () => {
    await update()
    const calls = inDatabase()
    expect(calls).toEqual(await inLogs())
    expect(calls).toEqual(await fromNothing())
    expect(database().prepare("SELECT count(*) AS n FROM state WHERE key LIKE 'setaside:%'").get()!['n']).toBe(0)
    return calls
  }
  for (const n of order[0] === 2 ? [2] : order) {
    for (const each of n === 2 ? [0, 1] : [n]) put(each)
    await same()
  }
  for (const n of [0, 1]) {
    appendFileSync(logs[n]!, jsonl(ask(session[n]!, 10 + 10 * n), reply(session[n]!, undefined, 11 + 10 * n, 50)))
    await same()
  }
  // Each moves to another folder, one after the other: no call is kept for the place it had.
  for (const n of [0, 1]) {
    const to = join(home, '.claude', 'projects', '-work-moved' + n, logs[n]!.split('/').at(-1)!)
    mkdirSync(join(to, '..'), { recursive: true })
    renameSync(logs[n]!, to)
    logs[n] = to
    await same()
    expect(database().prepare('SELECT count(*) AS n FROM sessions WHERE retained_since IS NOT NULL').get()!['n']).toBe(0)
  }
  const before = inDatabase()
  expect(before).toHaveLength(7)
  // Nothing goes with a log, and what is left is still what the logs say of it.
  unlinkSync(logs[order[0] === 1 ? 1 : 0]!)
  await update()
  expect(inDatabase()).toEqual(before)
  const left = [...before]
  for (const call of await inLogs()) expect(left.splice(left.indexOf(call), 1)).toEqual([call])
  expect((await update()).pass).toBe('none')
}, 60_000)

it('does not read every log again for one that only has another time, and does when other numbers of the same length are in it', async () => {
  const later = (path: string) => { const { atimeMs, mtimeMs } = statSync(path); utimesSync(path, atimeMs / 1000, mtimeMs / 1000 + 60) }
  write(log('one'), jsonl(ask('one', 0), reply('one', 'm1', 1)))
  write(log('two'), jsonl(ask('two', 0), reply('two', 'm2', 1)))
  await update()
  later(log('one'))
  expect(await update()).toMatchObject({ pass: 'files' })
  expect(await update()).toEqual({ pass: 'none', why: '' })
  expect(stored()).toEqual(await fromLogs())
  // It goes on where it was read up to.
  appendFileSync(log('one'), jsonl(ask('one', 2), reply('one', 'm3', 3, 30)))
  expect(await update()).toMatchObject({ pass: 'files' })
  expect(stored()).toMatchObject({ calls: 3, output: 70 })
  // The same length, and not what was read.
  writeFileSync(log('one'), readFileSync(log('one'), 'utf8').replace('"output_tokens":20', '"output_tokens":90'))
  later(log('one'))
  expect(await update()).toMatchObject({ pass: 'all', why: expect.stringContaining('written anew') })
  expect(stored()).toMatchObject({ calls: 3, output: 140 })
  appendFileSync(log('one'), jsonl(ask('one', 4), reply('one', 'm4', 5)))
  later(log('one'))
  expect(await update()).toMatchObject({ pass: 'files' })
  // Its own saved files are from before the numbers changed, and it would take the log for one that grew.
  rmSync(join(home, 'old'), { recursive: true })
  expect(stored()).toEqual(await fromLogs())
  expect(stored()).toMatchObject({ calls: 4, output: 160 })
  // And in a log that is as long as when every log was read last.
  writeFileSync(log('two'), readFileSync(log('two'), 'utf8').replace('"output_tokens":20', '"output_tokens":50'))
  later(log('two'))
  expect(await update()).toMatchObject({ pass: 'all', why: expect.stringContaining('written anew') })
  appendFileSync(log('two'), jsonl(ask('two', 4), reply('two', 'm5', 5)))
  expect(await update()).toMatchObject({ pass: 'files' })
  expect(stored()).toMatchObject({ calls: 5, output: 210 })
})

it('tries a Claude log its reader failed on again once a day, although nothing in it changed', async () => {
  for (let i = 0; i < 30; i++) write(log(`other-${i}`), jsonl(ask(`other-${i}`, 0), reply(`other-${i}`, `o${i}`, 1)))
  const bad = JSON.parse(jsonl(reply('a', 'a1', 1)))
  bad.message.content = [{ type: 'tool_use', id: 'toolu_1', input: {} }]
  write(log('a'), jsonl(ask('a', 0), bad))
  await update()
  expect(stored().calls).toBe(30)
  const failed = () => database().prepare("SELECT failed_at FROM sources WHERE state = 'failed'").all().map(row => Number(row['failed_at']))
  expect(failed()).toEqual([now.getTime()])
  expect((await update()).pass).toBe('none')
  // Tried once after a day, and not with every update from then on.
  vi.setSystemTime(now.getTime() + 25 * 3_600_000)
  expect((await update()).why).toContain('a file to try again')
  expect(failed()).toEqual([now.getTime() + 25 * 3_600_000])
  expect((await update()).pass).toBe('none')
})
