// A Codex log can say the requests of another log once more, with times of its own. They count where they were said first, however little of the
// history a view reads at the start.
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { fillInPieces } from '../src/db/first-fill.js'
import { closeDbWriter, database, withPublication } from '../src/db/connection.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions, withColdFirstPaintFloor } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { isolated, jsonl } from './fixtures/served/index.js'

// Codex takes its folder when it is loaded.
const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'codex-repeated-'))
  process.env['CODEX_HOME'] = join(home, '.codex')
  return home
})
const NOW = Date.parse('2026-09-22T18:00:00.000Z')
const DAY = 86_400_000
type Kind = 'record' | 'count'
type Log = { id: string; from?: string; at: string; again?: Array<[number, number]>; own?: Array<[string, number]>; archived?: boolean }

/** `again`: requests of another log, by number, so many seconds after the start. `own`: when, and the number. Number n has 10,000 n tokens. */
function log(kind: Kind, { id, from, at, again = [], own = [], archived }: Log): void {
  const start = Date.parse(at)
  const rows: unknown[] = [{ type: 'session_meta', timestamp: at, payload: { id, session_id: id, timestamp: at, cwd: '/work/app', originator: 'codex_cli_rs', cli_version: '0.144.0', ...(from && { forked_from_id: from }) } },
    { type: 'turn_context', timestamp: at, payload: { turn_id: `t-${id}`, model: 'gpt-5.4', cwd: '/work/app' } }]
  let last = start
  for (const [when, n] of [...again.map(([s, n]): [number, number] => [start + s * 1000, n]), ...own.map(([time, n]): [number, number] => [Date.parse(time), n])]) {
    const usage = { input_tokens: 10_000 * n, cached_input_tokens: 0, output_tokens: 1000 * n, reasoning_output_tokens: 0, total_tokens: 11_000 * n }
    const total = 11_000 * n * (n + 1) / 2
    rows.push(kind === 'record' ? { type: 'token_usage_record', timestamp: new Date(when).toISOString(), payload: { response_id: `resp-${n}`, usage } }
      : { type: 'event_msg', timestamp: new Date(when).toISOString(), payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: { ...usage, input_tokens: total, output_tokens: 0, total_tokens: total } } } })
    last = when
  }
  const name = `rollout-${at.slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`
  const file = archived ? join(home, '.codex', 'archived_sessions', name) : join(home, '.codex', 'sessions', ...at.slice(0, 10).split('-'), name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, jsonl(...rows))
  utimesSync(file, last / 1000, last / 1000)
}

const [A, B, C, D] = ['0199aaaa-0000-7000-8000-000000000001', '0199bbbb-0000-7000-8000-000000000002', '0199cccc-0000-7000-8000-000000000003', '0199dddd-0000-7000-8000-000000000004']
/** Nobody repeats it, so it is always left for later. */
const OLD: Log = { id: D, at: '2026-08-01T09:00:00.000Z', own: [['2026-08-01T09:05:00.000Z', 4]] }
const PARENT: Log = { id: A, at: '2026-09-01T16:00:00.000Z', own: [['2026-09-01T16:05:00.000Z', 1], ['2026-09-01T16:20:00.000Z', 2]] }
/** Longer than what is taken for the copy a fork begins with. */
const AGAIN: Array<[number, number]> = [[0.3, 1], [1.95, 2]]
const NEW: Array<[string, number]> = [['2026-09-22T10:05:10.000Z', 3]]
const HOMES: Record<string, Log[]> = {
  'a fork': [PARENT, { id: B, from: A, at: '2026-09-22T10:00:00.000Z', again: AGAIN, own: NEW }],
  'a second log of the thread': [PARENT, { id: A, at: '2026-09-22T10:00:00.000Z', again: AGAIN, own: NEW }],
  'a second fork, of a parent that is gone': [{ ...PARENT, id: B, from: A }, { id: C, from: A, at: '2026-09-22T10:00:00.000Z', again: AGAIN, own: NEW }],
  'a fork of a log in the archive, which is read later': [{ ...PARENT, archived: true }, { id: B, from: A, at: '2026-09-22T10:00:00.000Z', again: AGAIN, own: NEW }],
}
for (const logs of Object.values(HOMES)) logs.push(OLD)
const cases = Object.keys(HOMES).flatMap(name => (['record', 'count'] as const).map(kind => ({ name, kind })))

function use(name: string) {
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  closeDbWriter()
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, `cache-${name}`))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, `${name}.sqlite`))
}
beforeEach(() => {
  for (const [k, v] of Object.entries({ ...isolated(home), CODEBURN_ARCHIVE: 'off', CODEBURN_FX_NO_FETCH: '1', CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEX_HOME: join(home, '.codex') })) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
})
afterEach(() => {
  use('none')
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home)
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

type Said = Record<string, string[]>
/** Which requests count on which day. */
async function said(range?: { start: Date; end: Date }): Promise<Said> {
  const days: Said = {}
  for (const project of await parseAllSessions(range, 'codex')) for (const session of project.sessions) for (const turn of session.turns) for (const call of turn.assistantCalls) {
    (days[call.timestamp.slice(0, 10)] ??= []).push(`${call.usage.inputTokens}`)
  }
  for (const day of Object.values(days)) day.sort()
  return days
}

it.each(cases)('$name says requests again, $kind: a view that reads the last days first has them on the same day', async ({ name, kind }) => {
  for (const one of HOMES[name]!) log(kind, one)
  use('whole')
  const whole = await said()
  expect(Object.values(whole).flat().sort()).toEqual(['10000', '20000', '30000', '40000'])
  use('first')
  const { result, deferredFiles } = await withColdFirstPaintFloor(new Date(NOW - DAY), () => said())
  expect(deferredFiles).toBeGreaterThan(0)
  expect(result['2026-08-01']).toBeUndefined()
  expect(result['2026-09-22']).toEqual(whole['2026-09-22'])
  clearSessionCache()
  expect(await said()).toEqual(whole)
})

it.each(cases)('$name says requests again, $kind: a view of one day has them on the same day', async ({ name, kind }) => {
  for (const one of HOMES[name]!) log(kind, one)
  use('whole')
  const whole = await said()
  use('range')
  const day = await said({ start: new Date('2026-09-22T00:00:00.000Z'), end: new Date('2026-09-22T23:59:59.999Z') })
  expect(day['2026-09-22']).toEqual(whole['2026-09-22'])
  clearSessionCache()
  expect(await said()).toEqual(whole)
})

it.each(cases)('$name says requests again, $kind: a database that is filled in pieces has them on the same day', async ({ name, kind }) => {
  for (const one of HOMES[name]!) log(kind, one)
  const days = () => database().prepare('SELECT day, input_tokens, cost_usd FROM calls WHERE counted = 1 ORDER BY day, input_tokens').all()
  const update = (piece?: Parameters<typeof refreshUsageDatabase>[3]) => withPublication(undefined, () => refreshUsageDatabase('{}', undefined, undefined, piece))
  use('whole')
  await update()
  const whole = days()
  use('pieces')
  const today: unknown[] = []
  await fillInPieces(async piece => {
    const result = await update(piece)
    today.push(days().filter(row => row['day'] === 20260922))
    return result
  })
  expect(today.length).toBeGreaterThan(1)
  for (const seen of today) expect(seen).toEqual(whole.filter(row => row['day'] === 20260922))
  expect(days()).toEqual(whole)
})
