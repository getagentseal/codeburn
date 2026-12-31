// Warp's cost ladder (src/providers/warp.ts conversationCostUsd) derives real
// dollars from Warp's own billing blob. Warp was absent from the reported-cost
// pass-through in parser.ts providerCallToCachedCall, and since every non-
// Claude/Codex provider's parsed calls reach a report ONLY through
// CachedCall -> cachedCallToApiCall, that dropped the billing figure on the
// cold run too, not just the warm one: every read re-priced Warp from the
// token floor against the aliased LiteLLM model.
//
// Own file because the warp provider resolves its database path from env at
// parse time and these runs must never touch the real group container.

import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { createRequire } from 'node:module'

import { isSqliteAvailable } from '../src/sqlite.js'

const requireForTest = createRequire(import.meta.url)

const testRoot = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/warp-billing-cost-${process.pid}-${Date.now()}`
  process.env['HOME'] = `${root}/home`
  process.env['USERPROFILE'] = `${root}/home`
  return root
})

const CACHE_DIR = join(testRoot, 'cache')
const DB_PATH = join(testRoot, 'warp', 'warp.sqlite')

// 50,000 input tokens of claude-haiku-4-5 at $1/M = $0.05: the token floor
// every conversation below would be priced at without its billing blob.
const TOKEN_FLOOR = 0.05
const CREDIT_USD_RATE = 20 / 1500
const CREDITS = 30
const CREDIT_COST = CREDITS * CREDIT_USD_RATE // $0.40
const PROVIDER_COST = 0.77 // 77 cents, server-authoritative

function tokenUsage() {
  return [{
    model_id: 'Claude Haiku 4.5',
    warp_tokens: 50000,
    byok_tokens: 0,
    warp_token_usage_by_category: { primary_agent: 50000 },
    byok_token_usage_by_category: {},
  }]
}

function writeWarpDb(startTs: string): void {
  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)

  const conversations: [string, unknown][] = [
    ['conv-credits', { credits_spent: CREDITS, token_usage: tokenUsage() }],
    ['conv-provider', { total_provider_cost_in_cents: 77, credits_spent: 0, token_usage: tokenUsage() }],
    ['conv-floor', { token_usage: tokenUsage() }],
  ]
  for (const [id, meta] of conversations) {
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
      .run(id, JSON.stringify({ conversation_usage_metadata: meta }), startTs)
    db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id, planning_model_id, coding_model_id) VALUES (?,?,?,?,?,?,?,'','')`)
      .run(`ex-${id}`, id, startTs, JSON.stringify([{ Query: { text: 'do the thing' } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  }
  db.close()
}

beforeEach(async () => {
  process.env['HOME'] = join(testRoot, 'home')
  process.env['USERPROFILE'] = join(testRoot, 'home')
  process.env['CODEBURN_CACHE_DIR'] = CACHE_DIR
  process.env['WARP_DB_PATH'] = DB_PATH
  await rm(join(testRoot, 'warp'), { recursive: true, force: true })
  await rm(CACHE_DIR, { recursive: true, force: true })
  await mkdir(join(testRoot, 'warp'), { recursive: true })
  await mkdir(CACHE_DIR, { recursive: true })
})

afterAll(async () => {
  delete process.env['WARP_DB_PATH']
  await rm(testRoot, { recursive: true, force: true })
})

const itUnlessNoSqlite = isSqliteAvailable() ? it : it.skip

itUnlessNoSqlite('prices a billing-backed Warp conversation the same cold and warm', async () => {
  writeWarpDb('2026-08-16 10:00:00.000000')

  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')

  clearSessionCache()
  const cold = await parseAllSessions(undefined, 'warp')
  const coldCost = cold.reduce((sum, p) => sum + p.totalCostUSD, 0)

  // Drop the in-memory cache only: the shard on disk now serves the unchanged
  // database, so this run's cost comes out of cachedCallToApiCall.
  clearSessionCache()
  const warm = await parseAllSessions(undefined, 'warp')
  const warmCost = warm.reduce((sum, p) => sum + p.totalCostUSD, 0)

  // Billing rungs (a) and (d) plus the token floor for the conversation that
  // has no billing blob. Before the fix both runs reported 3 x TOKEN_FLOOR.
  expect(coldCost).toBeCloseTo(CREDIT_COST + PROVIDER_COST + TOKEN_FLOOR, 10)
  expect(warmCost).toBeCloseTo(coldCost, 10)
  expect(coldCost).not.toBeCloseTo(3 * TOKEN_FLOOR, 4)
})

itUnlessNoSqlite('persists only the billing-derived cost, leaving the token floor re-priceable', async () => {
  writeWarpDb('2026-08-16 10:00:00.000000')

  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')

  clearSessionCache()
  await parseAllSessions(undefined, 'warp')

  const cache = await loadCache()
  const costByKey = new Map<string, number | undefined>()
  for (const file of Object.values(cache.providers['warp']?.files ?? {})) {
    for (const turn of file.turns) {
      for (const call of turn.calls) costByKey.set(call.deduplicationKey, call.costUSD)
    }
  }

  // Cost stored => frozen at the billed amount, never re-priced from tokens.
  expect(costByKey.get('warp:conv-credits:ex-conv-credits')).toBeCloseTo(CREDIT_COST, 10)
  expect(costByKey.get('warp:conv-provider:ex-conv-provider')).toBeCloseTo(PROVIDER_COST, 10)
  // No cost stored => cachedCallToApiCall re-prices it from the cached tokens
  // on every read, so a LiteLLM price update still reaches this call.
  expect(costByKey.has('warp:conv-floor:ex-conv-floor')).toBe(true)
  expect(costByKey.get('warp:conv-floor:ex-conv-floor')).toBeUndefined()
})

itUnlessNoSqlite('puts a conversation\'s later spend on the new exchange, not back on earlier days', async () => {
  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)
  const conversation = (credits: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: credits, token_usage: tokenUsage() } })
  const exchange = (id: string, startTs: string, text: string) => db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, 'conv', startTs, JSON.stringify([{ Query: { text } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run('conv', conversation(750), '2026-08-16 10:00:00')
  exchange('a', '2026-08-16 10:00:00.000000', 'x'.repeat(400))
  exchange('b', '2026-08-16 11:00:00.000000', 'x'.repeat(400))

  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')
  const cachedCosts = async () => {
    const out = new Map<string, number | undefined>()
    for (const file of Object.values((await loadCache()).providers['warp']?.files ?? {})) {
      for (const turn of file.turns) for (const call of turn.calls) out.set(call.deduplicationKey, call.costUSD)
    }
    return out
  }
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')
  const day1 = await cachedCosts()

  // Next day: a short prompt that costs 375 more credits.
  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(conversation(1125), 'conv')
  exchange('c', '2026-08-17 10:00:00.000000', 'x'.repeat(40))
  db.close()
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')
  const day2 = await cachedCosts()

  expect(day2.get('warp:conv:a')).toBeCloseTo(day1.get('warp:conv:a')!, 10)
  expect(day2.get('warp:conv:b')).toBeCloseTo(day1.get('warp:conv:b')!, 10)
  expect(day2.get('warp:conv:c')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)
})

itUnlessNoSqlite('keeps each conversation\'s growth on its own new exchanges', async () => {
  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)
  const data = (credits: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: credits, token_usage: tokenUsage() } })
  const setCredits = (id: string, credits: number) => db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(data(credits), id)
  const exchange = (conv: string, id: string, startTs: string) => db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, conv, startTs, JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  for (const conv of ['grows', 'flat']) {
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run(conv, data(750), '2026-08-16 10:00:00')
    exchange(conv, `${conv}-a`, '2026-08-16 10:00:00.000000')
  }

  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')
  const cachedCosts = async () => {
    const out = new Map<string, number | undefined>()
    for (const file of Object.values((await loadCache()).providers['warp']?.files ?? {})) {
      for (const turn of file.turns) for (const call of turn.calls) out.set(call.deduplicationKey, call.costUSD)
    }
    return out
  }
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')

  // Both gain an exchange the next day; only 'grows' gained billed credits.
  setCredits('grows', 1125)
  exchange('grows', 'grows-b', '2026-08-17 10:00:00.000000')
  exchange('flat', 'flat-b', '2026-08-17 10:00:00.000000')
  db.close()
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')
  const costs = await cachedCosts()

  expect(costs.get('warp:grows:grows-a')).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
  expect(costs.get('warp:grows:grows-b')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)
  expect(costs.get('warp:flat:flat-a')).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
  expect(costs.get('warp:flat:flat-b')).toBeCloseTo(0, 10)
})

for (const [label, credits] of [['an unchanged total', 225], ['a smaller total', 150]] as const) {
  itUnlessNoSqlite(`splits ${label} fresh when a cached exchange disappears`, async () => {
    const { DatabaseSync } = requireForTest('node:sqlite')
    const db = new DatabaseSync(DB_PATH)
    db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
    db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
    db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)
    const data = (c: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: c, token_usage: tokenUsage() } })
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run('conv', data(225), '2026-08-16 10:00:00')
    for (const id of ['a', 'b', 'c']) {
      db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
        .run(id, 'conv', `2026-08-16 1${['a', 'b', 'c'].indexOf(id)}:00:00.000000`, JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
    }

    const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
    const { loadCache } = await import('../src/session-cache.js')
    const cachedCosts = async () => {
      const out = new Map<string, number | undefined>()
      for (const file of Object.values((await loadCache()).providers['warp']?.files ?? {})) {
        for (const turn of file.turns) for (const call of turn.calls) out.set(call.deduplicationKey, call.costUSD)
      }
      return out
    }
    clearSessionCache()
    await parseAllSessions(undefined, 'warp')
    expect((await cachedCosts()).get('warp:conv:a')).toBeCloseTo(75 * CREDIT_USD_RATE, 10)

    db.prepare("DELETE FROM ai_queries WHERE exchange_id = 'c'").run()
    db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(data(credits), 'conv')
    db.close()
    clearSessionCache()
    await parseAllSessions(undefined, 'warp')
    const costs = await cachedCosts()
    expect(costs.get('warp:conv:a')).toBeCloseTo((credits / 2) * CREDIT_USD_RATE, 10)
    expect(costs.get('warp:conv:b')).toBeCloseTo((credits / 2) * CREDIT_USD_RATE, 10)
    expect(costs.has('warp:conv:c')).toBe(false)
  })
}

itUnlessNoSqlite('allocates two conversations in one database independently', async () => {
  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)
  const usd = (dollars: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: dollars / CREDIT_USD_RATE, token_usage: tokenUsage() } })
  const exchange = (conv: string, id: string, startTs: string) => db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, conv, startTs, JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  for (const conv of ['A', 'B']) {
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run(conv, usd(7.5), '2026-08-16 10:00:00')
    exchange(conv, `${conv}1`, '2026-08-16 10:00:00.000000')
  }

  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')

  // A gains $3.75 and an exchange; B gains an exchange that spent nothing.
  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(usd(11.25), 'A')
  exchange('A', 'A2', '2026-08-17 10:00:00.000000')
  exchange('B', 'B2', '2026-08-17 10:00:00.000000')
  db.close()
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')

  const files = (await loadCache()).providers['warp']!.files
  expect(Object.keys(files).sort()).toEqual([`${DB_PATH}:A`, `${DB_PATH}:B`])
  const costs = new Map(Object.values(files).flatMap(f => f.turns.flatMap(t => t.calls)).map(c => [c.deduplicationKey, c.costUSD]))
  expect(costs.get('warp:A:A1')).toBeCloseTo(7.5, 10)
  expect(costs.get('warp:A:A2')).toBeCloseTo(3.75, 10)
  expect(costs.get('warp:B:B1')).toBeCloseTo(7.5, 10)
  expect(costs.get('warp:B:B2')).toBeCloseTo(0, 10)
})

it('bumps the warp parse version for the per-exchange share rule', async () => {
  const { PROVIDER_PARSE_VERSIONS } = await import('../src/session-cache.js')
  expect(PROVIDER_PARSE_VERSIONS['warp']).toContain('exchange-share-v1')
})

itUnlessNoSqlite('clears a conversation whose exchanges are no longer finished', async () => {
  writeWarpDb('2026-08-16 10:00:00.000000')
  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const calls = async () => {
    clearSessionCache()
    return (await parseAllSessions(undefined, 'warp')).reduce((sum, p) => sum + p.totalApiCalls, 0)
  }
  expect(await calls()).toBe(3)

  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.prepare(`UPDATE ai_queries SET output_status = '"InProgress"' WHERE conversation_id = 'conv-credits'`).run()
  db.prepare(`UPDATE agent_conversations SET last_modified_at = ? WHERE conversation_id = 'conv-credits'`).run(new Date().toISOString().replace('T', ' ').slice(0, 19))
  db.close()
  expect(await calls()).toBe(2)
})

function writeEmptyWarpSchema() {
  const { DatabaseSync } = requireForTest('node:sqlite')
  const db = new DatabaseSync(DB_PATH)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT)`)
  return db
}

// Warp's own timestamp shape, recent enough that a running exchange is still live.
const warpNow = (offsetMs = 0) => new Date(Date.now() - offsetMs).toISOString().replace('T', ' ').slice(0, 19)

async function parseWarpCosts(): Promise<Map<string, number | undefined>> {
  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')
  const out = new Map<string, number | undefined>()
  for (const file of Object.values((await loadCache()).providers['warp']?.files ?? {})) {
    for (const turn of file.turns) for (const call of turn.calls) out.set(call.deduplicationKey, call.costUSD)
  }
  return out
}

itUnlessNoSqlite('keeps spend made while an exchange runs off the finished exchange before it', async () => {
  const db = writeEmptyWarpSchema()
  const data = (credits: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: credits, token_usage: tokenUsage() } })
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run('conv', data(750), warpNow())
  const exchange = db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
  exchange.run('a', 'conv', '2026-10-10 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  exchange.run('b', 'conv', '2026-10-11 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"InProgress"', 'auto-efficient')

  const running = await parseWarpCosts()
  expect([...running.keys()]).toEqual(['warp:conv:a'])
  expect(running.get('warp:conv:a')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)

  db.prepare(`UPDATE ai_queries SET output_status = '"Completed"' WHERE exchange_id = 'b'`).run()
  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(data(900), 'conv')
  db.close()
  const done = await parseWarpCosts()
  expect(done.get('warp:conv:a')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:b')).toBeCloseTo(525 * CREDIT_USD_RATE, 10)
})

itUnlessNoSqlite('splits fresh when the conversation cost moves to another rung', async () => {
  const db = writeEmptyWarpSchema()
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
    .run('conv', JSON.stringify({ conversation_usage_metadata: { credits_spent: 750, token_usage: tokenUsage() } }), '2026-10-10 10:00:00')
  const exchange = (id: string, startTs: string) => db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, 'conv', startTs, JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  exchange('a', '2026-10-10 10:00:00.000000')
  expect((await parseWarpCosts()).get('warp:conv:a')).toBeCloseTo(10, 10)

  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?')
    .run(JSON.stringify({ conversation_usage_metadata: { total_provider_cost_in_cents: 1100, credits_spent: 750, token_usage: tokenUsage() } }), 'conv')
  exchange('b', '2026-10-11 10:00:00.000000')
  db.close()
  const costs = await parseWarpCosts()
  expect(costs.get('warp:conv:a')).toBeCloseTo(5.5, 10)
  expect(costs.get('warp:conv:b')).toBeCloseTo(5.5, 10)
})

itUnlessNoSqlite('re-splits a held share onto the remaining exchanges when the running exchange is pruned', async () => {
  const db = writeEmptyWarpSchema()
  const data = (credits: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: credits, token_usage: tokenUsage() } })
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run('conv', data(750), warpNow())
  const exchange = db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
  exchange.run('a', 'conv', '2026-10-10 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  exchange.run('b', 'conv', '2026-10-11 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"InProgress"', 'auto-efficient')
  expect((await parseWarpCosts()).get('warp:conv:a')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)

  db.prepare(`DELETE FROM ai_queries WHERE exchange_id = 'b'`).run()
  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?').run(data(900), 'conv')
  db.close()
  const costs = await parseWarpCosts()
  expect([...costs.keys()]).toEqual(['warp:conv:a'])
  expect(costs.get('warp:conv:a')).toBeCloseTo(900 * CREDIT_USD_RATE, 10)
})

itUnlessNoSqlite('splits fresh once when a cache written before the rung was stored meets a rung change', async () => {
  const db = writeEmptyWarpSchema()
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
    .run('conv', JSON.stringify({ conversation_usage_metadata: { credits_spent: 750, token_usage: tokenUsage() } }), '2026-10-10 10:00:00')
  const exchange = (id: string, startTs: string) => db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, 'conv', startTs, JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  exchange('a', '2026-10-10 10:00:00.000000')
  expect((await parseWarpCosts()).get('warp:conv:a')).toBeCloseTo(10, 10)

  const { readCacheOnDisk, writeCacheOnDisk } = await import('./fixtures/session-cache-io.js')
  const cache = await readCacheOnDisk()
  for (const file of Object.values(cache.providers['warp']!.files)) for (const turn of file.turns) for (const call of turn.calls) delete call.costRung
  await writeCacheOnDisk(cache)

  db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?')
    .run(JSON.stringify({ conversation_usage_metadata: { total_provider_cost_in_cents: 1100, credits_spent: 750, token_usage: tokenUsage() } }), 'conv')
  exchange('b', '2026-10-11 10:00:00.000000')
  db.close()
  const costs = await parseWarpCosts()
  expect(costs.get('warp:conv:a')).toBeCloseTo(5.5, 10)
  expect(costs.get('warp:conv:b')).toBeCloseTo(5.5, 10)
})

itUnlessNoSqlite('releases a running exchange once its conversation has not been written for a day', async () => {
  const db = writeEmptyWarpSchema()
  const data = (credits: number) => JSON.stringify({ conversation_usage_metadata: { credits_spent: credits, token_usage: tokenUsage() } })
  db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)').run('conv', data(750), warpNow(25 * 3_600_000))
  const exchange = db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
  exchange.run('a', 'conv', '2026-10-10 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
  exchange.run('b', 'conv', '2026-10-11 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"InProgress"', 'auto-efficient')
  db.close()
  const costs = await parseWarpCosts()
  expect(costs.get('warp:conv:a')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)
  expect(costs.get('warp:conv:b')).toBeCloseTo(375 * CREDIT_USD_RATE, 10)
})

async function parseWarpCached(): Promise<Map<string, { costUSD: number | undefined; inputTokens: number }>> {
  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { loadCache } = await import('../src/session-cache.js')
  clearSessionCache()
  await parseAllSessions(undefined, 'warp')
  const out = new Map<string, { costUSD: number | undefined; inputTokens: number }>()
  for (const file of Object.values((await loadCache()).providers['warp']?.files ?? {})) {
    for (const turn of file.turns) {
      for (const call of turn.calls) {
        out.set(call.deduplicationKey, { costUSD: call.costUSD, inputTokens: call.usage.inputTokens })
      }
    }
  }
  return out
}

function conversationWithUsage(credits: number, tokens: number): string {
  return JSON.stringify({
    conversation_usage_metadata: {
      credits_spent: credits,
      token_usage: [{
        model_id: 'Claude Haiku 4.5',
        warp_tokens: tokens,
        byok_tokens: 0,
        warp_token_usage_by_category: { primary_agent: tokens },
        byok_token_usage_by_category: {},
      }],
    },
  })
}

itUnlessNoSqlite('keeps a cached exchange share intact when a new InProgress exchange starts', async () => {
  const db = writeEmptyWarpSchema()
  try {
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
      .run('conv', conversationWithUsage(750, 50_000), warpNow())
    const exchange = db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    exchange.run('a', 'conv', '2026-10-10 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')

    const day1 = await parseWarpCached()
    expect(day1.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
    expect(day1.get('warp:conv:a')?.inputTokens).toBe(50_000)

    // A new exchange starts running while total conversation usage grows modestly.
    db.prepare('UPDATE agent_conversations SET conversation_data = ?, last_modified_at = ? WHERE conversation_id = ?')
      .run(conversationWithUsage(900, 70_000), warpNow(), 'conv')
    exchange.run('b', 'conv', '2026-10-11 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"InProgress"', 'auto-efficient')

    const whileRunning = await parseWarpCached()
    expect([...whileRunning.keys()]).toEqual(['warp:conv:a'])
    expect(whileRunning.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
    expect(whileRunning.get('warp:conv:a')?.inputTokens).toBe(50_000)

    // Once the running exchange completes, it receives the full growth since day 1.
    db.prepare(`UPDATE ai_queries SET output_status = '"Completed"' WHERE exchange_id = 'b'`).run()
    db.prepare('UPDATE agent_conversations SET conversation_data = ? WHERE conversation_id = ?')
      .run(conversationWithUsage(1050, 80_000), 'conv')
  } finally {
    db.close()
  }

  const done = await parseWarpCached()
  expect(done.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:a')?.inputTokens).toBe(50_000)
  expect(done.get('warp:conv:b')?.costUSD).toBeCloseTo(300 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:b')?.inputTokens).toBe(30_000)
})

itUnlessNoSqlite('splits full growth between a newly finished exchange and a running exchange without double-subtracting', async () => {
  const db = writeEmptyWarpSchema()
  try {
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
      .run('conv', conversationWithUsage(750, 50_000), warpNow())
    const exchange = db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)`)
    exchange.run('a', 'conv', '2026-10-10 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')

    const day1 = await parseWarpCached()
    expect(day1.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
    expect(day1.get('warp:conv:a')?.inputTokens).toBe(50_000)

    // Next parse sees both a newly finished exchange (b) and a running exchange (c)
    // with equal weights; full delta is +600 credits and +60,000 tokens, so b
    // should receive exactly half (+300 credits, +30,000 tokens) while c holds back
    // the other half.
    db.prepare('UPDATE agent_conversations SET conversation_data = ?, last_modified_at = ? WHERE conversation_id = ?')
      .run(conversationWithUsage(1350, 110_000), warpNow(), 'conv')
    exchange.run('b', 'conv', '2026-10-11 10:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"Completed"', 'auto-efficient')
    exchange.run('c', 'conv', '2026-10-11 11:00:00.000000', JSON.stringify([{ Query: { text: 'x'.repeat(400) } }]), '/tmp/warpproj', '"InProgress"', 'auto-efficient')

    const whileRunning = await parseWarpCached()
    expect([...whileRunning.keys()].sort()).toEqual(['warp:conv:a', 'warp:conv:b'])
    expect(whileRunning.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
    expect(whileRunning.get('warp:conv:a')?.inputTokens).toBe(50_000)
    expect(whileRunning.get('warp:conv:b')?.costUSD).toBeCloseTo(300 * CREDIT_USD_RATE, 10)
    expect(whileRunning.get('warp:conv:b')?.inputTokens).toBe(30_000)

    // When c finishes with no further spend, it receives the exact held-back half.
    db.prepare(`UPDATE ai_queries SET output_status = '"Completed"' WHERE exchange_id = 'c'`).run()
  } finally {
    db.close()
  }

  const done = await parseWarpCached()
  expect(done.get('warp:conv:a')?.costUSD).toBeCloseTo(750 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:a')?.inputTokens).toBe(50_000)
  expect(done.get('warp:conv:b')?.costUSD).toBeCloseTo(300 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:b')?.inputTokens).toBe(30_000)
  expect(done.get('warp:conv:c')?.costUSD).toBeCloseTo(300 * CREDIT_USD_RATE, 10)
  expect(done.get('warp:conv:c')?.inputTokens).toBe(30_000)
})
