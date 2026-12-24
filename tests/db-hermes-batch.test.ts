import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { resetHermesSessionLedgerForTests, setHermesLedgerNow } from '../src/hermes-session-ledger.js'
import * as models from '../src/models.js'
import { clearSessionCache, refreshDbSessions } from '../src/parser.js'
import { createHermesProvider, hermes } from '../src/providers/hermes.js'
import type { ParsedProviderCall, SessionParser } from '../src/providers/types.js'
import * as sqlite from '../src/sqlite.js'
import seed from './fixtures/served/hermes.js'

let home: string
let path: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-hermes-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_ARCHIVE: 'off',
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  path = join(home, 'hermes', 'state.db')
  clearSessionCache()
  resetHermesSessionLedgerForTests()
  setHermesLedgerNow(() => new Date('2026-05-20T14:00:00Z'))
})

afterEach(() => {
  clearSessionCache()
  resetHermesSessionLedgerForTests()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

async function collect(parser: SessionParser) {
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls
}

it('opens one source handle per Hermes writer batch and closes it after parsing', async () => {
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  vi.spyOn(hermes, 'discoverSessions').mockImplementation(createHermesProvider().discoverSessions)
  const open = vi.spyOn(sqlite, 'openDatabase')
  const create = vi.spyOn(hermes, 'createWriterBatch')
  await refreshDbSessions('hermes')
  expect(create).toHaveBeenCalledTimes(1)
  // One handle for discovery, then just one more for two sessions.
  expect(open.mock.calls.filter(([file]) => file === path)).toHaveLength(2)
  const handle = open.mock.results.at(-1)!.value
  expect(() => handle.query('SELECT 1')).toThrow()
  expect(database().prepare('SELECT sum(input_tokens) n FROM calls').get()).toEqual({ n: 6200 })
})

it('observes WAL edits, new helper rows and pricing changes without a new message ID or timestamp', async () => {
  const sourceDb = new DatabaseSync(path)
  const provider = createHermesProvider()
  const batch = provider.createWriterBatch!()
  try {
    sourceDb.exec(`
      PRAGMA journal_mode=WAL;
      INSERT INTO messages(session_id, role, content, timestamp) VALUES ('sess-a','assistant','result',123)
    `)
    const source = (await provider.discoverSessions()).find(s => s.path.endsWith('=sess-a'))!
    const read = () => collect(batch.createSessionParser(source, new Set()))
    const price = vi.spyOn(models, 'calculateCost').mockReturnValue(1)
    expect(await read()).toMatchObject([{ tools: [], costUSD: 1 }])
    const tools = [{ function: { name: 'terminal', arguments: JSON.stringify({ command: 'status' }) } }]
    sourceDb.prepare('UPDATE messages SET tool_calls=?').run(JSON.stringify(tools))
    expect(await read()).toMatchObject([{ tools: ['Bash'], bashCommands: ['status'] }])

    price.mockReturnValue(3)
    const repriced = await read()
    expect(repriced.map(c => c.costUSD)).toEqual([1, 2])
    expect(repriced.map(c => c.inputTokens)).toEqual([1200, 0])

    sourceDb.exec(`
      CREATE TABLE session_model_usage AS SELECT 'sess-a' session_id, 'compression' task,
        'gpt-5.5' model, 'openai' billing_provider, '' billing_base_url, '' billing_mode,
        70 input_tokens, 5 output_tokens, 0 cache_read_tokens, 0 cache_write_tokens, 0 reasoning_tokens,
        0 estimated_cost_usd, 0 actual_cost_usd, NULL cost_status, NULL cost_source, 123 first_seen
    `)
    expect((await read()).map(c => c.inputTokens)).toEqual([1200, 0, 70])
    sourceDb.exec('UPDATE session_model_usage SET input_tokens=93')
    const edited = await read()
    expect(edited.map(c => c.inputTokens)).toEqual([1200, 0, 70, 23])
    expect(edited).toEqual(await collect(provider.createSessionParser(source, new Set())))
  } finally {
    batch.close()
    sourceDb.close()
  }
})

it('reopens a replaced database during one batch', async () => {
  const provider = createHermesProvider()
  const batch = provider.createWriterBatch!()
  try {
    const source = (await provider.discoverSessions()).find(s => s.path.endsWith('=sess-a'))!
    const read = () => collect(batch.createSessionParser(source, new Set()))
    expect((await read()).map(c => c.inputTokens)).toEqual([1200])
    const replacement = join(home, 'replacement')
    await seed(replacement)
    const file = join(replacement, 'hermes', 'state.db')
    const db = new DatabaseSync(file)
    try { db.exec("UPDATE sessions SET input_tokens=1234 WHERE id='sess-a'") } finally { db.close() }
    renameSync(file, path)
    expect((await read()).map(c => c.inputTokens)).toEqual([1200, 34])
  } finally {
    batch.close()
  }
})
