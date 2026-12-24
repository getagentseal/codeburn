// A saved total of Claude and the empty copy of a message found nowhere else in the log: only the totals that may include
// the message are left out (the cases of tests/parser-claude-background-calls.test.ts). The database says what the old way
// says, read at once, as the log grows, and from the end of a long log.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { RecentLogs } from '../src/db/file-pass.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import * as tail from '../src/db/tail.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo, PROVIDER_PARSE_VERSIONS } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { forgetInputs } from './db-forget-inputs.js'
import { report } from './db-provider-roundtrip.js'
import { jsonl, write } from './fixtures/served/index.js'

/** Before that rule one such copy left a session without any Background. */
const before = vi.hoisted(() => ({ thatRule: false }))
vi.mock('../src/claude-background.js', async original => {
  const real = await original<typeof import('../src/claude-background.js')>()
  return { ...real, backgroundCalls: (...asked: Parameters<typeof real.backgroundCalls>) => before.thatRule ? new Map() : real.backgroundCalls(...asked) }
})

let home: string
const rules = PROVIDER_PARSE_VERSIONS['claude']!

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-background-copies-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T13:00:00Z') })
  restart()
})
afterEach(() => {
  PROVIDER_PARSE_VERSIONS['claude'] = rules
  before.thatRule = false
  restart()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function restart() {
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
}

const OPUS = 'claude-opus-4-8', HAIKU = 'claude-haiku-4-5-20251001'
type Used = { in?: number; out?: number; read?: number; write?: number }
const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
const ask = (at: string, session = 'one') => ({ type: 'user', sessionId: session, cwd: '/work/app', timestamp: at, message: { role: 'user', content: 'go on' } })
const reply = (id: string, at: string, u: Used, session = 'one') => ({ type: 'assistant', sessionId: session, cwd: '/work/app', timestamp: at, message: {
  id, type: 'message', role: 'assistant', model: OPUS, content: [{ type: 'text', text: 'done' }],
  usage: { input_tokens: u.in ?? 0, output_tokens: u.out ?? 0, cache_read_input_tokens: u.read ?? 0, cache_creation_input_tokens: u.write ?? 0,
    cache_creation: { ephemeral_1h_input_tokens: u.write ?? 0, ephemeral_5m_input_tokens: 0 } } } })
const total = (models: Record<string, Used>, session = 'one') => ({ type: 'cost-state', sessionId: session, startTime: 1, modelUsage: Object.fromEntries(Object.entries(models).map(([model, u]) =>
  [model, { inputTokens: u.in ?? 0, outputTokens: u.out ?? 0, cacheReadInputTokens: u.read ?? 0, cacheCreationInputTokens: u.write ?? 0, webSearchRequests: 0 }])) })
/** What auto-compact writes: its mark, then a copy with the time of its message and no tokens. */
const compact = (at: string, copyOf: string, sentAt: string) => {
  const copy = reply(copyOf, sentAt, {})
  copy.message.usage.cache_creation.ephemeral_1h_input_tokens = 300
  return [{ type: 'system', subtype: 'compact_boundary', sessionId: 'one', timestamp: at }, copy]
}
const FIRST = { in: 100, out: 50, read: 1000, write: 200 }
const ONE = [ask('2026-09-20T10:00:00.000Z'), reply('m1', '2026-09-20T10:00:05.000Z', FIRST)]
const NEXT_DAY = [ask('2026-09-21T10:00:00.000Z'), ...compact('2026-09-21T10:05:00.000Z', 'mx', '2026-09-21T10:00:05.000Z')]
const REAL = { in: 120, out: 480, read: 294_000, write: 300 }
const UNTIL_THEN = { [OPUS]: { in: 220, out: 530, read: 295_000, write: 500 } }

/** The Background input of each model in the database, and that the days and the reports say the same as the logs. */
async function background() {
  const rows = database().prepare(`SELECT m.name AS model, sum(c.input_tokens) AS n FROM calls c JOIN models m ON m.id = c.model_id
    WHERE c.counted = 1 AND CAST(c.dedup_key AS TEXT) LIKE 'claude-background:%' GROUP BY 1 ORDER BY 1`).all()
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
  const stored = plain(report(readProjects(database(), undefined, 'all', true), emptyCache()))
  const sums = database().prepare('SELECT sum(cost_usd) AS cost, sum(input_tokens) AS input FROM calls WHERE counted = 1').get()!
  const days = database().prepare('SELECT sum(cost_usd) AS cost, sum(input_tokens) AS input FROM day_totals').get()!
  expect(days['input']).toBe(sums['input'])
  expect(Number(days['cost'])).toBeCloseTo(Number(sums['cost']), 9)
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  // The old way reads once with a cache of its own from the time before, and once from nothing.
  for (const folder of ['old-way', `from-nothing-${Math.random()}`]) {
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, folder))
    vi.stubEnv('CODEBURN_DB_PATH', undefined)
    clearSessionCache()
    clearLoadCacheMemo()
    try { expect(stored).toEqual(plain(report(await parseAllSessions(undefined, 'all', { includeAggregateOnly: true }), emptyCache()))) } finally {
      vi.stubEnv('CODEBURN_CACHE_DIR', cache)
      vi.stubEnv('CODEBURN_DB_PATH', path)
      clearSessionCache()
      clearLoadCacheMemo()
    }
  }
  return Object.fromEntries(rows.map(({ model, n }) => [String(model), Number(n)]))
}

const OWN = /^(snapshot:(generation|asOf|counts|day)|input-|checkpoint:|kept:|store:)/
const content = () => contentOf(database(), (table, row) => table === 'log_tails' || table === 'state' && OWN.test(String(row['key'])))
async function sameAsFullPass() {
  const now = content()
  restart()
  forgetInputs()
  expect((await refreshUsageDatabase()).pass).toBe('all')
  expect(differences(now, content())).toEqual({})
}

/** `taken`: a call the database holds is no longer in the log. Only a pass over every log takes that in. */
type Case = [name: string, steps: object[][], expected: Array<Record<string, number>>, taken?: true]
const early = total({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })
const CASES: Case[] = [
  ['a total saved before the message stays', [[...ONE, early], NEXT_DAY], [{ [HAIKU]: 5000 }, { [HAIKU]: 5000 }]],
  ['only the totals saved after it are left out', [[...ONE, early], NEXT_DAY, [total({ ...UNTIL_THEN, [HAIKU]: { in: 8000 } })]], [{ [HAIKU]: 5000 }, { [HAIKU]: 5000 }, { [HAIKU]: 5000 }]],
  ['a total between the message and its copy is taken back', [[...ONE, total(UNTIL_THEN)], compact('2026-09-20T10:05:00.000Z', 'mx', '2026-09-20T10:01:05.000Z')], [{ [OPUS]: 120 }, {}], true],
  ['a copy of a message the log holds takes nothing back', [[...ONE, early], compact('2026-09-20T10:05:00.000Z', 'm1', '2026-09-20T10:00:05.000Z')], [{ [HAIKU]: 5000 }, { [HAIKU]: 5000 }]],
]
const WAYS: Array<[string, () => WorkerBaseline | undefined]> = [['in a new process each time', () => undefined], ['in a running worker', () => ({ recent: new RecentLogs() })]]

it.each(CASES.flatMap(([name, steps, expected, taken]) => WAYS.map(([way, worker]) => [name, way, steps, expected, taken, worker] as const)))('%s, %s', async (_name, _way, steps, expected, taken, begin) => {
  write(log('two'), jsonl(ask('2026-09-20T09:00:00.000Z', 'two'), reply('n1', '2026-09-20T09:00:05.000Z', FIRST, 'two')))
  const worker = begin()
  for (const [i, lines] of steps.entries()) {
    if (i) appendFileSync(log('one'), jsonl(...lines)); else write(log('one'), jsonl(...lines))
    if (!worker) restart()
    const { pass } = await refreshUsageDatabase(undefined, worker)
    expect(pass).toBe(i && !taken ? 'files' : 'all')
    expect(await background()).toEqual(expected[i])
  }
  await sameAsFullPass()
  expect(await background()).toEqual(expected.at(-1))
})

it.each(CASES)('%s, read at once', async (_name, steps, expected) => {
  write(log('one'), jsonl(...steps.flat()))
  await refreshUsageDatabase()
  expect(await background()).toEqual(expected.at(-1))
})

it.each([
  ['is followed by a row older than the one before it', (last: object, [, copy]: object[]) => [last, ask('2026-09-20T09:58:00.000Z'), copy!]],
  ['stands after the copy, before a row the clock was set back for', (last: object, copied: object[]) => [...copied, last, ask('2026-09-20T10:00:40.000Z')]],
  ['was saved at the time the message was sent', (last: object, copied: object[]) => [last, ask('2026-09-20T10:01:05.000Z'), ...copied]],
])('leaves out a total that %s', async (_why, order) => {
  write(log('one'), jsonl(...ONE, ...order(total({ [OPUS]: { ...FIRST, in: 900 } }), compact('2026-09-20T10:00:30.000Z', 'mx', '2026-09-20T10:01:05.000Z'))))
  await refreshUsageDatabase()
  expect(await background()).toEqual({})
})

it('leaves the message to the other log that holds it, also when that one came first', async () => {
  write(log('two'), jsonl(ask('2026-09-20T10:01:00.000Z', 'two'), reply('mx', '2026-09-20T10:01:05.000Z', REAL, 'two')))
  write(log('one'), jsonl(...ONE, total(UNTIL_THEN)))
  const worker: WorkerBaseline = { recent: new RecentLogs() }
  await refreshUsageDatabase(undefined, worker)
  appendFileSync(log('one'), jsonl(...compact('2026-09-20T10:05:00.000Z', 'mx', '2026-09-20T10:01:05.000Z')))
  await refreshUsageDatabase(undefined, worker)
  expect(await background()).toEqual({})
  expect(database().prepare('SELECT sum(input_tokens) AS n FROM calls WHERE counted = 1').get()!['n']).toBe(FIRST.in + REAL.in)
  await sameAsFullPass()
})

it.each(WAYS)('reads the whole of a long log for such a copy and goes on from its end after that, %s', async (_way, begin) => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(100)
  const spy = vi.spyOn(tail, 'nameRows')
  const last = () => !spy.mock.calls.filter(([file]) => file?.turns[0]?.sessionId === 'one').at(-1)![0]!.start
  const at = (minute: number) => new Date(Date.parse('2026-09-21T08:00:00Z') + minute * 60_000).toISOString()
  const turns = Array.from({ length: 80 }, (_, i) => [ask(at(2 * i)), reply(`t${i}a`, at(2 * i + 0.5), { in: 1 }), reply(`t${i}b`, at(2 * i + 1), { in: 1 })]).flat()
  write(log('one'), jsonl(...ONE, early, ...turns))
  await refreshUsageDatabase()
  const worker = begin()
  const step = async (whole: boolean, expected: Record<string, number>, ...lines: object[]) => {
    if (!worker) restart()
    appendFileSync(log('one'), jsonl(...lines))
    expect((await refreshUsageDatabase(undefined, worker)).pass).toBe('files')
    expect(last()).toBe(whole)
    expect(await background()).toEqual(expected)
  }
  await step(false, { [HAIKU]: 5000 }, ask(at(161)), reply('u1', at(162), { in: 1 }))
  // Two copies: one of a message far back in the log, one of a message it does not hold.
  await step(true, { [HAIKU]: 5000 }, ...compact(at(170), 't3a', at(6.5)), ...compact(at(170), 'mx', at(165)).slice(1))
  await step(true, { [HAIKU]: 5000 }, ask(at(171)), reply('u2', at(172), { in: 1 }))
  await step(false, { [HAIKU]: 5000 }, ask(at(173)), reply('u3', at(174), { in: 1 }))
  // A total after the copy may include that message.
  await step(true, { [HAIKU]: 5000 }, total({ [OPUS]: { in: 9000, out: 9000, read: 90_000, write: 9000 }, [HAIKU]: { in: 9000 } }))
  await step(false, { [HAIKU]: 5000 }, ask(at(175)), reply('u4', at(176), { in: 1 }))
  await sameAsFullPass()
})

it('fills again when it was filled under the rules before', async () => {
  before.thatRule = true
  PROVIDER_PARSE_VERSIONS['claude'] = rules.replace('-background-before-copy-v1', '')
  expect(PROVIDER_PARSE_VERSIONS['claude']).not.toBe(rules)
  write(log('one'), jsonl(...ONE, early, ...NEXT_DAY))
  expect((await refreshUsageDatabase()).pass).toBe('all')
  expect(await background()).toEqual({})
  before.thatRule = false
  PROVIDER_PARSE_VERSIONS['claude'] = rules
  restart()
  expect((await refreshUsageDatabase()).pass).toBe('all')
  expect(await background()).toEqual({ [HAIKU]: 5000 })
  expect(database().prepare(`SELECT DISTINCT p.version AS v FROM calls c JOIN parsers p ON p.id = c.parser_id`).all().map(row => row['v'])).toEqual([rules])
})
