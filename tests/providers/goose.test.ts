import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { calculateCost } from '../../src/models.js'
import { createGooseProvider } from '../../src/providers/goose.js'
import { isSqliteAvailable } from '../../src/sqlite.js'

const requireForTest = createRequire(import.meta.url)

let root: string
const originalRoot = process.env.GOOSE_PATH_ROOT
const originalTz = process.env.TZ

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-goose-'))
  process.env.GOOSE_PATH_ROOT = root
  process.env.TZ = 'America/Los_Angeles'
})

afterEach(async () => {
  if (originalRoot === undefined) delete process.env.GOOSE_PATH_ROOT
  else process.env.GOOSE_PATH_ROOT = originalRoot
  process.env.TZ = originalTz
  await rm(root, { recursive: true, force: true })
})

const sqliteDescribe = isSqliteAvailable() ? describe : describe.skip

sqliteDescribe('Goose timestamps', () => {
  it('reads SQLite CURRENT_TIMESTAMP text as UTC, not local time', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const { DatabaseSync } = requireForTest('node:sqlite') as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void }
    }
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 23:30:00', '2026-10-01 23:30:00', 100, 20, 'openai', '{"model_name":"gpt-5.4"}');
    `)
    db.close()

    const provider = createGooseProvider()
    const timestamps: string[] = []
    for (const source of await provider.discoverSessions()) {
      for await (const call of provider.createSessionParser(source, new Set()).parse()) timestamps.push(call.timestamp)
    }

    expect(timestamps).toEqual(['2026-10-01T23:30:00.000Z'])
  })
})

function openDb(dbPath: string) {
  const { DatabaseSync } = requireForTest('node:sqlite') as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void }
  }
  return new DatabaseSync(dbPath)
}

async function parseAll() {
  const provider = createGooseProvider()
  const calls = []
  for (const source of await provider.discoverSessions()) {
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)
  }
  return calls
}

const LEDGER_DDL = `
  CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    created_timestamp INTEGER NOT NULL,
    model TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost REAL,
    cost_source TEXT,
    is_compaction INTEGER DEFAULT 0
  );`

sqliteDescribe('Goose usage_ledger', () => {
  it('yields one call per ledger row on its own day, folds cache out of input, and prices from tokens', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-03 10:00:00', 9999, 9999, 'openai', '{"model_name":"gpt-5.4"}');
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, 'gpt-5.4', 1000, 100, 1100, 300, 100, 0.42, 'provider_reported', 0);
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1791014400, 'gpt-5.4', 500, 50, 550, 0, 0, NULL, NULL, 0);
    `)
    db.close()

    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    // 1790841600 = 2026-10-01T08:00:00Z, 1791014400 = 2026-10-03T08:00:00Z:
    // the lump used to land whole on updated_at (Oct 3).
    expect(calls[0]!.timestamp).toBe('2026-10-01T08:00:00.000Z')
    expect(calls[1]!.timestamp).toBe('2026-10-03T08:00:00.000Z')
    // Inclusive input folds cache out: 1000 - 300 - 100 = 600 plain input.
    expect(calls[0]).toMatchObject({
      inputTokens: 600,
      outputTokens: 100,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 100,
      cachedInputTokens: 300,
      costUSD: calculateCost('gpt-5.4', 600, 100, 100, 300, 0),
      deduplicationKey: 'goose:s1:ledger:1',
    })
    expect(calls[0]!.fallbackCostUSD).toBeUndefined()
    expect(calls[1]).toMatchObject({ inputTokens: 500, outputTokens: 50, deduplicationKey: 'goose:s1:ledger:2' })
    expect(calls[1]!.costUSD).toBe(calculateCost('gpt-5.4', 500, 50, 0, 0, 0))
  })

  it('gives the carried_forward row the session model and keeps its totals', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-09-01 10:00:00', '2026-10-03 10:00:00', 2000, 200, 'openai', '{"model_name":"gpt-5.4"}');
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, NULL, 1500, 150, 1650, 200, 0, 0.9, 'carried_forward', 0);
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1791014400, 'gpt-5.4', 500, 50, 550, 0, 0, 0.1, 'estimated', 0);
    `)
    db.close()

    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ model: 'gpt-5.4', inputTokens: 1300, outputTokens: 150, costUSD: calculateCost('gpt-5.4', 1300, 150, 0, 200, 0) })
    expect(calls[1]!.costUSD).toBe(calculateCost('gpt-5.4', 500, 50, 0, 0, 0))
    expect(calls.some(c => c.costIsEstimated)).toBe(false)
    // Ledger totals reconcile with the session accumulators (inclusive input).
    const totalIn = calls.reduce((s, c) => s + c.inputTokens + c.cacheReadInputTokens + c.cacheCreationInputTokens, 0)
    const totalOut = calls.reduce((s, c) => s + c.outputTokens, 0)
    expect(totalIn).toBe(2000)
    expect(totalOut).toBe(200)
  })

  it('prices a recorded zero cost at list price', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-01 11:00:00', 100, 10, 'openai', '{"model_name":"gpt-5.4"}');
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, 'gpt-5.4', 100, 10, 110, 0, 0, 0, 'provider_reported', 0);
    `)
    db.close()

    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.4', 100, 10, 0, 0, 0))
    expect(calls[0]!.costUSD).toBeGreaterThan(0)
    expect(calls[0]!.fallbackCostUSD).toBeUndefined()
  })

  it('keeps the recorded cost only as the fallback for a model it cannot price', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-01 11:00:00', 200, 20, 'custom', '{"model_name":"acme-unpriced-model-zz9"}');
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, 'acme-unpriced-model-zz9', 100, 10, 110, 0, 0, 0.37, 'provider_reported', 0);
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841700, 'acme-unpriced-model-zz9', 100, 10, 110, 0, 0, 0, 'provider_reported', 0);
    `)
    db.close()

    expect(calculateCost('acme-unpriced-model-zz9', 100, 10, 0, 0, 0)).toBe(0)
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ costUSD: 0.37, fallbackCostUSD: 0.37 })
    expect(calls[1]!.costUSD).toBe(0)
    expect(calls[1]!.fallbackCostUSD).toBeUndefined()
    expect(calls.some(c => c.costFromBilling)).toBe(false)
  })

  it('falls back to the session lump when the ledger is empty or absent', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-02 10:00:00', 100, 20, 'openai', '{"model_name":"gpt-5.4"}');
    `)
    db.close()

    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ inputTokens: 100, outputTokens: 20, deduplicationKey: 'goose:s1' })
    expect(calls[0]!.timestamp).toBe('2026-10-02T10:00:00.000Z')
  })

  it('yields nothing more when every ledger row was already seen', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-01 11:00:00', 100, 10, 'openai', '{"model_name":"gpt-5.4"}');
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, 'gpt-5.4', 100, 10, 110, 0, 0, NULL, NULL, 0);
    `)
    db.close()

    const provider = createGooseProvider()
    const [source] = await provider.discoverSessions()
    const seenKeys = new Set<string>()
    const keys = async () => {
      const out: string[] = []
      for await (const call of provider.createSessionParser(source!, seenKeys).parse()) out.push(call.deduplicationKey)
      return out
    }
    expect(await keys()).toEqual(['goose:s1:ledger:1'])
    expect(await keys()).toEqual([])
  })

  it('attaches tool attribution to the first ledger call only', async () => {
    const dbPath = join(root, 'data', 'sessions', 'sessions.db')
    await mkdir(dirname(dbPath), { recursive: true })
    const db = openDb(dbPath)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
      CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
      ${LEDGER_DDL}
      INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-10-01 10:00:00', '2026-10-01 11:00:00', 300, 30, 'openai', '{"model_name":"gpt-5.4"}');
      INSERT INTO messages VALUES ('s1', 'm1', 'assistant', '[{"type":"toolRequest","toolCall":{"value":{"name":"developer__shell","arguments":{"command":"ls -la"}}}}]', 1790841600);
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841600, 'gpt-5.4', 100, 10, 110, 0, 0, NULL, NULL, 0);
      INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction)
        VALUES ('s1', 1790841700, 'gpt-5.4', 200, 20, 220, 0, 0, NULL, NULL, 0);
    `)
    db.close()

    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.tools).toEqual(['Bash'])
    expect(calls[0]!.bashCommands).toEqual(['ls'])
    expect(calls[1]!.tools).toEqual([])
    expect(calls[1]!.bashCommands).toEqual([])
  })
})
