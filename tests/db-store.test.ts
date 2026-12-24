import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { fillStore, loadStoreNames, storeReady, storeStamp } from '../src/db/store.js'
import { emptyCache, emptyModelStats } from '../src/daily-cache.js'
import { setAsideSessions, syncDailyHistory, writeParsedProjects } from '../src/db-writer.js'
import { CACHE_SCHEMA_VERSION, getModelCosts, loadPricing, modelRowKey, setPriceOverrides } from '../src/models.js'
import { clearSessionCache, refreshDbSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import type { ParsedApiCall, ProjectSummary } from '../src/types.js'
import seed from './fixtures/served/amp.js'

let home: string
let file: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-store-'))
  file = join(home, 'amp', 'threads', 'T-a.json')
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  clearSessionCache()
})

afterEach(async () => {
  clearSessionCache()
  closeDbWriter()
  setPriceOverrides({})
  rmSync(home, { recursive: true, force: true })
  await loadPricing()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const TABLES = {
  session_day: 'day, session_id, record, project_id, model_id, git_branch, route, category, skill, billing, turn_kind',
  day_totals: 'day, provider_id, project_id, model_id, route, category, agent, billing, turn_kind',
  turn_parts: 'day, turn_id, model_id', model_labels: 'provider_id, model_id, route', model_names: 'name',
}
const dump = (db: DatabaseSync) => Object.fromEntries(Object.entries(TABLES).map(([table, key]) =>
  [table, db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all()]))

type Line = Record<string, unknown>
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Line[]

/// Whole numbers and text equal; sums of money within the float addition order.
function expectSame(actual: Line[], expected: Line[]) {
  expect(actual.length).toBe(expected.length)
  for (const [i, row] of expected.entries()) {
    for (const [column, value] of Object.entries(row)) {
      const got = actual[i]![column]
      if (typeof value === 'number' && !Number.isInteger(value)) {
        expect(Math.abs(Number(got) - value), `${column} of row ${i}`).toBeLessThanOrEqual(1e-9 * Math.abs(value))
      } else expect(got, `${column} of row ${i}`).toEqual(value)
    }
  }
}

const WEIGHT = 'CASE WHEN c.supplementary = 1 THEN 0 WHEN c.request_count > 0 THEN c.request_count ELSE 1 END'

function expectInvariants(db: DatabaseSync) {
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  // session_day holds every counted call once, at its finest grouping and so at every coarser one
  const key = 'day, session_id, record, project_id, model_id, git_branch, route, category, skill, billing'
  expectSame(
    all(db, `SELECT ${key}, sum(calls) calls, sum(requests) requests, sum(input_tokens) i, sum(output_tokens) o, sum(reasoning_tokens) r,
      sum(cache_write_tokens) cw, sum(cache_read_tokens) cr, sum(cached_input_tokens) ci, sum(cache_read_shown) shown, sum(web_search_requests) ws,
      min(first_call_id) first_call, min(first_ts) first_ts, max(last_ts) last_ts, sum(cost_usd) cost, sum(savings_usd) savings,
      sum(cost_estimated_usd) estimated, sum(cost_recorded_usd + cost_calculated_usd + cost_estimated_usd + cost_included_usd + cost_unpriced_usd) by_source
      FROM session_day GROUP BY ${key} ORDER BY ${key}`),
    all(db, `SELECT c.day, c.session_id, t.record, t.project_id, c.model_id, coalesce(t.git_branch, '') git_branch, coalesce(c.route, '') route,
      coalesce(t.category, '') category, coalesce(t.sub_category, '') skill, coalesce(c.billing, '') billing,
      sum(${WEIGHT}) calls, sum(c.request_count) requests, sum(c.input_tokens) i, sum(c.output_tokens) o, sum(c.reasoning_tokens) r,
      sum(c.cache_write_tokens) cw, sum(c.cache_read_tokens) cr, sum(c.cached_input_tokens) ci, sum(max(c.cache_read_tokens, c.cached_input_tokens)) shown,
      sum(c.web_search_requests) ws, min(c.id) first_call, min(c.ts) first_ts, max(c.ts) last_ts, sum(c.cost_usd) cost, sum(c.savings_usd) savings,
      sum(c.estimated_cost_usd) estimated, sum(c.cost_usd) by_source
      FROM calls c JOIN turns t ON t.id = c.turn_id WHERE c.counted = 1 GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 ORDER BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`),
  )
  // day_totals is session_day summed again
  const columns = (all(db, `SELECT name FROM pragma_table_info('day_totals')`) as Array<{ name: string }>).map(c => c.name)
  const how: Record<string, string> = { first_ts: 'min', first_call_id: 'min', last_ts: 'max', baseline_model_id: 'max', credits_unrated: 'max' }
  const totalsKey = TABLES.day_totals.split(', ')
  expectSame(
    all(db, `SELECT * FROM day_totals ORDER BY ${TABLES.day_totals}`),
    all(db, `SELECT ${columns.map(c => c === 'agent' ? `coalesce(r.agent_type, '') agent` : totalsKey.includes(c) ? `d.${c}` : `${how[c] ?? 'sum'}(d.${c}) ${c}`).join(', ')}
      FROM session_day d LEFT JOIN session_records r ON r.session_id = d.session_id AND r.record = d.record GROUP BY ${totalsKey.map(c => c === 'agent' ? `coalesce(r.agent_type, '')` : `d.${c}`).join(', ')}
      ORDER BY ${totalsKey.map((_, i) => i + 1).join(', ')}`),
  )
  // plain turns and odd turns are all turns, none twice
  const turns = db.prepare(`SELECT count(*) n, coalesce(sum(has_edits), 0) edits FROM turns t
    WHERE EXISTS (SELECT 1 FROM calls c WHERE c.turn_id = t.id AND c.counted = 1)`).get()!
  const plain = db.prepare(`SELECT coalesce(sum(turns + continued_turns), 0) n, coalesce(sum(edit_turns), 0) edits, coalesce(sum(turn_cost_usd), 0) cost,
    coalesce(sum(CASE WHEN turn_kind = 2 THEN turns + continued_turns + edit_turns END), 0) on_odd_rows FROM session_day`).get()!
  const odd = db.prepare(`SELECT count(DISTINCT turn_id) n, count(DISTINCT CASE WHEN has_edits = 1 THEN turn_id END) edits FROM turn_parts WHERE odd = 1`).get()!
  expect(Number(plain.n) + Number(odd.n)).toBe(turns.n)
  expect(Number(plain.edits) + Number(odd.edits)).toBe(turns.edits)
  expect(plain.on_odd_rows).toBe(0)
  expect(db.prepare('SELECT count(*) n FROM (SELECT 1 FROM turn_parts GROUP BY day, turn_id HAVING sum(anchor) <> 1)').get()!.n).toBe(0)
  expect(db.prepare(`SELECT count(DISTINCT turn_id) n FROM turn_parts WHERE has_edits = 1`).get()!.n).toBe(turns.edits)
  const cost = Number(db.prepare('SELECT coalesce(sum(cost_usd), 0) cost FROM calls WHERE counted = 1').get()!.cost)
  const oddCost = Number(db.prepare('SELECT coalesce(sum(cost_usd), 0) cost FROM odd_turns').get()!.cost)
  expect(Math.abs(Number(plain.cost) + oddCost - cost)).toBeLessThanOrEqual(1e-9 * cost)
  // every row has its label, and no label is left without a row
  expect(all(db, 'SELECT provider_id, model_id, route FROM model_labels ORDER BY 1, 2, 3'))
    .toEqual(all(db, 'SELECT DISTINCT provider_id, model_id, route FROM session_day ORDER BY 1, 2, 3'))
  expect(all(db, 'SELECT name FROM model_names ORDER BY 1')).toEqual(all(db, 'SELECT DISTINCT coalesce(display_name, name) name FROM models ORDER BY 1'))
}

/// What the writer left must be what a fill from nothing gives, and must hold the invariants.
async function expectRight() {
  const db = database()
  expect(storeReady(db)).toBe(true)
  expectInvariants(db)
  const kept = dump(db)
  const names = await loadStoreNames(db)
  db.exec('BEGIN')
  try {
    fillStore(db, names)
    expect(kept).toEqual(dump(db))
  } finally {
    db.exec('ROLLBACK')
  }
  return kept
}

const context = { allTime: true, walked: ['amp'], failed: [], sections: {}, discovered: [] }
const write = (project: ProjectSummary) => writeParsedProjects([project], context, true)
const local = (day: number, hour: number, minute: number) => new Date(2026, 8, day, hour, minute).toISOString()
const dayOf = (day: number) => 20260900 + day
const callLike = (call: ParsedApiCall, key: string, timestamp: string, more: Partial<ParsedApiCall> = {}): ParsedApiCall =>
  ({ ...call, usage: { ...call.usage }, deduplicationKey: key, timestamp, ...more })

/// The fixture's two sessions in one project, as the parser hands them to the writer, and written once
/// the way the tests write them, so that the next write changes only what the test changed.
async function parsed() {
  const projects = await refreshDbSessions('amp')
  const project = projects[0]!
  const [a, b] = projects.flatMap(p => p.sessions)
  project.sessions = [a!, b!]
  await write(project)
  await expectRight()
  return { project, a: a!, b: b! }
}

function appendTurn(timestamp = '2026-09-22T13:00:00Z') {
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  const last = thread.messages.at(-1)
  thread.messages.push(thread.messages[0], { ...last, messageId: 3, usage: { ...last.usage, timestamp } })
  writeFileSync(file, JSON.stringify(thread))
}

it('fills the store in the first write, and a steady write changes nothing', async () => {
  expect(storeReady(database())).toBe(false)
  await refreshDbSessions('amp')
  const kept = await expectRight()
  expect(kept['session_day']).toHaveLength(3)
  expect(kept['day_totals']).toHaveLength(2)
  const db = database()
  const changes = db.prepare('SELECT total_changes() n')
  const before = changes.get()
  await refreshDbSessions('amp')
  expect(changes.get()).toEqual(before)
})

it('follows a session that gains calls and is rewritten, and keeps it when its log is gone', async () => {
  await refreshDbSessions('amp')
  const db = database()
  const calls = () => db.prepare('SELECT sum(calls) n, count(DISTINCT session_id) sessions, count(DISTINCT day) days FROM session_day').get()
  // a call on a new day leaves the stored rows of the earlier days alone
  db.exec(`CREATE TEMP TRIGGER other_rows BEFORE INSERT ON session_day WHEN new.day <> 20260922 BEGIN SELECT RAISE(ABORT, 'wrote an old row'); END;
    CREATE TEMP TRIGGER other_days BEFORE DELETE ON day_totals WHEN old.day <> 20260922 BEGIN SELECT RAISE(ABORT, 'summed an old day'); END`)
  appendTurn()
  await refreshDbSessions('amp')
  db.exec('DROP TRIGGER other_rows; DROP TRIGGER other_days')
  await expectRight()
  expect(calls()).toEqual({ n: 4, sessions: 2, days: 3 })
  expect(db.prepare('SELECT sum(calls) n FROM day_totals WHERE day = 20260922').get()?.n).toBe(1)

  const thread = JSON.parse(readFileSync(file, 'utf8'))
  thread.messages[1].usage.inputTokens = 123
  writeFileSync(file, JSON.stringify(thread))
  await refreshDbSessions('amp')
  await expectRight()
  expect(db.prepare('SELECT sum(input_tokens) n FROM day_totals').get()?.n).toBe(170)

  unlinkSync(join(home, 'amp', 'threads', 'T-b.json'))
  clearSessionCache()
  await refreshDbSessions('amp')
  const whole = await expectRight()
  expect(calls()).toEqual({ n: 4, sessions: 2, days: 3 })

  unlinkSync(file)
  clearSessionCache()
  await refreshDbSessions('amp')
  expect(await expectRight()).toEqual(whole)
})

it('keeps edit turns, a second model and a turn that goes on after midnight', async () => {
  const { project, a } = await parsed()
  const db = database()
  const turn = a.turns[1]!
  const first = turn.assistantCalls[0]!
  turn.timestamp = local(21, 23, 40)
  first.timestamp = local(21, 23, 45)
  turn.hasEdits = true
  turn.retries = 2
  turn.assistantCalls.push(callLike(first, 'second-model', local(21, 23, 50), { model: 'claude-haiku-4-5', tools: ['Edit', 'TodoWrite'] }))
  await write(project)
  await expectRight()
  expect(all(db, 'SELECT odd, anchor, has_edits, one_shot, retries, planned, tools FROM turn_parts ORDER BY anchor DESC')).toEqual([
    { odd: 0, anchor: 1, has_edits: 1, one_shot: 0, retries: 2, planned: 0, tools: 0 },
    { odd: 0, anchor: 0, has_edits: 1, one_shot: 0, retries: 2, planned: 1, tools: 2 },
  ])
  expect(db.prepare('SELECT sum(turns) turns, sum(edit_turns) edits, sum(retries) retries, sum(plan_turns) plans, sum(tools) tools FROM day_totals WHERE day = ?')
    .get(dayOf(21))).toEqual({ turns: 2, edits: 1, retries: 2, plans: 1, tools: 2 })

  // the same turn answers once more on the next day: it leaves the plain counts of its day and is read from odd_turns
  turn.assistantCalls.push(callLike(first, 'after-midnight', local(22, 0, 10)))
  await write(project)
  await expectRight()
  expect(all(db, 'SELECT day, message_day, first_day, last_day, calls, has_edits FROM odd_turns ORDER BY day')).toEqual([
    { day: dayOf(21), message_day: dayOf(21), first_day: dayOf(21), last_day: dayOf(22), calls: 2, has_edits: 1 },
    { day: dayOf(22), message_day: dayOf(21), first_day: dayOf(21), last_day: dayOf(22), calls: 1, has_edits: 1 },
  ])
  expect(db.prepare('SELECT sum(turns) turns, sum(edit_turns) edits, sum(calls) calls FROM day_totals WHERE day = ?').get(dayOf(21)))
    .toEqual({ turns: 1, edits: 0, calls: 3 })
  expect(db.prepare('SELECT sum(turns) turns, sum(calls) calls, min(turn_kind) kind FROM day_totals WHERE day = ?').get(dayOf(22)))
    .toEqual({ turns: 0, calls: 1, kind: 2 })

  // and stops counting as an exchange
  turn.projectContinuation = true
  await write(project)
  await expectRight()
  expect(db.prepare('SELECT DISTINCT counted FROM odd_turns').all()).toEqual([{ counted: 0 }])
})

it('sums a late agent type into every day of the session', async () => {
  const { project, a } = await parsed()
  const db = database()
  const agents = () => all(db, `SELECT d.day, d.agent, sum(d.calls) calls FROM day_totals d GROUP BY d.day, d.agent ORDER BY d.day, d.agent`)
  const days = all(db, 'SELECT day, sum(calls) calls FROM day_totals GROUP BY day ORDER BY day') as Array<{ day: number; calls: number }>
  expect(days).toHaveLength(2)
  expect(agents()).toEqual(days.map(d => ({ ...d, agent: '' })))
  const rows = dump(db)['session_day']
  // the session's own rows stay: only its line in the sessions table changes
  db.exec("CREATE TEMP TRIGGER no_rewrite BEFORE DELETE ON calls BEGIN SELECT RAISE(ABORT, 'deleted old call'); END")
  a.agentType = 'Explore'
  await write(project)
  const kept = await expectRight()
  expect(kept['session_day']).toEqual(rows)
  expect(agents()).toEqual([
    { day: days[0]!.day, agent: 'Explore', calls: 1 },
    { day: days[1]!.day, agent: '', calls: 1 }, { day: days[1]!.day, agent: 'Explore', calls: 1 },
  ])
  delete a.agentType
  await write(project)
  await expectRight()
  expect(agents()).toEqual(days.map(d => ({ ...d, agent: '' })))
})

it('keys the label of a routed model with its route', async () => {
  const { project, a } = await parsed()
  const db = database()
  const turn = a.turns[0]!
  turn.assistantCalls.push(callLike(turn.assistantCalls[0]!, 'through-bedrock', turn.assistantCalls[0]!.timestamp, { route: 'bedrock' }))
  await write(project)
  await expectRight()
  expect(all(db, `SELECT l.route, l.route_id, l.row_key, l.report_name, l.plain_name, l.route_billing FROM model_labels l ORDER BY l.route`)).toEqual([
    { route: '', route_id: null, row_key: modelRowKey('claude-opus-4-6'), report_name: 'Opus 4.6', plain_name: 'Opus 4.6', route_billing: null },
    { route: 'bedrock', route_id: 'bedrock', row_key: modelRowKey('claude-opus-4-6', 'bedrock'), report_name: 'Opus 4.6 (Bedrock)', plain_name: 'Opus 4.6', route_billing: 'metered' },
  ])
  expect(modelRowKey('claude-opus-4-6', 'bedrock')).not.toBe(modelRowKey('claude-opus-4-6'))
  expect(db.prepare("SELECT sum(calls) n FROM day_totals WHERE route = 'bedrock'").get()?.n).toBe(1)
  // the routed call leaves, and its label with it
  turn.assistantCalls.pop()
  await write(project)
  await expectRight()
  expect(db.prepare('SELECT count(*) n FROM model_labels').get()?.n).toBe(1)
})

it('keeps the rows of a session that is refused later, and follows it once it is stored again', async () => {
  const { project, a } = await parsed()
  const db = database()
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const held = () => db.prepare('SELECT count(DISTINCT session_id) sessions, sum(calls) calls FROM session_day').get()
  expect(held()).toEqual({ sessions: 2, calls: 3 })
  // half a web search: no table takes it, so the writer leaves the session as it is stored
  a.turns[0]!.assistantCalls[0]!.usage.webSearchRequests = 0.5
  await write(project)
  expect(setAsideSessions(db).size).toBe(1)
  await expectRight()
  expect(held()).toEqual({ sessions: 2, calls: 3 })
  a.turns[0]!.assistantCalls[0]!.usage.webSearchRequests = 0
  a.turns[0]!.assistantCalls[0]!.usage.inputTokens = 11
  await write(project)
  expect(setAsideSessions(db).size).toBe(0)
  await expectRight()
  expect(held()).toEqual({ sessions: 2, calls: 3 })
})

it('stores the shown name of a model that only saved history names, in the write that brings it', async () => {
  await refreshDbSessions('amp')
  const db = database()
  const names = () => db.prepare("SELECT count(*) n FROM model_names WHERE name LIKE 'never-in-a-session%'").get()?.n
  const day = (model: string) => ({
    ...emptyModelStats(), date: '2026-08-01', cost: 1, calls: 1, sessions: 1, editTurns: 0, oneShotTurns: 0,
    models: { [model]: { ...emptyModelStats(), calls: 1, cost: 1 } }, categories: {}, providers: { amp: { calls: 1, cost: 1, savingsUSD: 0 } },
  })
  await syncDailyHistory({ ...emptyCache(), complete: true, days: [day('never-in-a-session')] }, 'test')
  expect(names()).toBe(1)
  await expectRight()
  // a store that is not ready is left alone: the next write fills it whole
  setPriceOverrides({ 'claude-opus-4-6': { input: 1, output: 2 } })
  await syncDailyHistory({ ...emptyCache(), complete: true, days: [day('never-in-a-session-2')] }, 'test')
  expect(storeReady(db)).toBe(false)
  expect(names()).toBe(1)
  await refreshDbSessions('amp')
  await expectRight()
  expect(names()).toBe(2)
})

it.each([[0, 1], [1, 0]])('gives the same store whichever of two changed sessions comes first (%i, %i)', async (first, second) => {
  const { project, a, b } = await parsed()
  const db = database()
  const sessions = [a, b]
  for (const [i, session] of sessions.entries()) {
    const turn = session.turns[0]!
    turn.hasEdits = true
    turn.assistantCalls.push(callLike(turn.assistantCalls[0]!, `more-${i}`, local(23, 10 + i, 0), { model: 'claude-haiku-4-5' }))
  }
  project.sessions = [sessions[first]!, sessions[second]!]
  await write(project)
  await expectRight()
  expect(all(db, 'SELECT day, sum(calls) calls, sum(turns) turns, count(DISTINCT model_id) models FROM day_totals GROUP BY day ORDER BY day')).toEqual([
    { day: 20260920, calls: 1, turns: 0, models: 1 }, { day: 20260921, calls: 2, turns: 1, models: 1 }, { day: dayOf(23), calls: 2, turns: 0, models: 1 },
  ])
  expect(db.prepare('SELECT count(DISTINCT turn_id) n FROM turn_parts WHERE odd = 1').get()?.n).toBe(2)

  // one is rewritten while the other leaves, so the ids the store keyed its rows on are used again
  const stays = sessions[first]!
  stays.turns[0]!.assistantCalls.pop()
  stays.turns.push({ ...stays.turns[0]!, timestamp: local(24, 9, 0), assistantCalls: [callLike(stays.turns[0]!.assistantCalls[0]!, 'new-turn', local(24, 9, 1))] })
  project.sessions = [stays]
  await write(project)
  await expectRight()
  expect(db.prepare('SELECT count(DISTINCT session_id) sessions, sum(calls) calls FROM session_day').get())
    .toEqual({ sessions: 1, calls: stays.turns.reduce((n, t) => n + t.assistantCalls.length, 0) })
})

it('is not ready under other prices or another override, and the next write fills it again', async () => {
  await refreshDbSessions('amp')
  const db = database()
  const stamp = storeStamp(db)
  const stored = () => db.prepare("SELECT value FROM state WHERE key = 'store:stamp'").get()?.value
  const label = () => db.prepare(`SELECT l.input_per_token rate, l.price_key, l.rates_json FROM model_labels l JOIN models m ON m.id = l.model_id
    WHERE m.name = 'claude-opus-4-6'`).get()!
  const cost = () => Number(db.prepare('SELECT sum(cost_usd) cost FROM day_totals').get()!.cost)
  const audit = () => Number(db.prepare('SELECT sum(audit_input_usd) usd FROM day_totals').get()!.usd)
  expect(stored()).toBe(stamp)
  const before = { label: label(), cost: cost(), audit: audit() }
  const rates = getModelCosts('claude-opus-4-6')!
  expect(before.label.rate).toBe(rates.inputCostPerToken)

  // the price list brings another price for the model
  writeFileSync(join(home, 'cache', 'litellm-pricing.json'), JSON.stringify({
    version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { 'claude-opus-4-6': { ...rates, inputCostPerToken: rates.inputCostPerToken * 2 } },
  }))
  await loadPricing()
  expect(storeStamp(db)).not.toBe(stamp)
  expect(storeReady(db)).toBe(false)
  clearSessionCache()
  await refreshDbSessions('amp')
  await expectRight()
  expect(stored()).toBe(storeStamp(db))
  expect(label().rate).toBe(rates.inputCostPerToken * 2)
  expect(label().price_key).not.toBe(before.label.price_key)
  expect(audit()).toBeCloseTo(before.audit * 2, 12)
  expect(cost()).toBeGreaterThan(before.cost)

  // the user sets a price of their own: the price list is the same, the stamp is not
  const listed = storeStamp(db)
  setPriceOverrides({ 'claude-opus-4-6': { input: 1, output: 2 } })
  expect(storeStamp(db)).not.toBe(listed)
  expect(storeReady(db)).toBe(false)
  await refreshDbSessions('amp')
  await expectRight()
  expect(label().rate).toBe(1e-6)
  expect(JSON.parse(String(label().rates_json)).outputCostPerToken).toBe(2e-6)
  expect(cost()).toBeLessThan(before.cost)

  // the machine moves to another time zone, where days are cut elsewhere
  const here = storeStamp(db)
  vi.stubEnv('TZ', 'Pacific/Kiritimati')
  expect(storeStamp(db)).not.toBe(here)
  expect(storeReady(db)).toBe(false)
  clearSessionCache()
  await refreshDbSessions('amp')
  await expectRight()
  expect(stored()).toBe(storeStamp(db))
})
