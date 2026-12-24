import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database, openReadDatabase } from '../src/db/connection.js'
import { indexLive } from '../src/db/live.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { storeReady } from '../src/db/store.js'
import { clearSessionCache, refreshDbSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { getAllProviders } from '../src/providers/index.js'
import seed from './fixtures/served/amp.js'

let home: string
let path: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-store-schema-'))
  path = join(home, 'usage.sqlite')
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: path,
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  clearSessionCache()
})

afterEach(() => {
  clearSessionCache()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const STORE = ['session_day', 'day_totals', 'turn_parts', 'model_labels', 'model_names']
const dump = (db: DatabaseSync) => Object.fromEntries(STORE.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all()]))
const counts = (db: DatabaseSync) => STORE.map(table => Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n))

it('reads nothing from sums without a stamp, and fills them in the next write', async () => {
  await refreshDbSessions('amp')
  const filled = dump(database())
  expect(filled['session_day']).toHaveLength(3)
  closeDbWriter()

  const other = new DatabaseSync(path)
  other.exec(`${STORE.map(table => `DELETE FROM ${table};`).join(' ')} DELETE FROM state WHERE key = 'store:stamp'`)
  other.close()
  const waiting = openReadDatabase()
  try { expect(storeReady(waiting)).toBe(false) } finally { waiting.close() }
  expect(counts(database())).toEqual([0, 0, 0, 0, 0])

  // no session changed, yet the write fills the store and only then marks it
  clearSessionCache()
  await refreshDbSessions('amp')
  expect(storeReady(database())).toBe(true)
  expect(dump(database())).toEqual(filled)
})

it('is not ready where the tables or the stamp are missing', () => {
  const plain = new DatabaseSync(':memory:')
  expect(storeReady(plain)).toBe(false)
  plain.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  expect(storeReady(plain)).toBe(false)
  plain.close()
  expect(storeReady(database())).toBe(false)
})

it('lists installed tools in registry order', async () => {
  const registry = (await getAllProviders()).map(provider => provider.name)
  await refreshUsageDatabase()
  const db = database()
  const installed = () => db.prepare('SELECT name, position FROM report_installed ORDER BY position').all()
  expect(installed()).toEqual([{ name: 'amp', position: registry.indexOf('amp') }])
  expect(registry.indexOf('amp')).toBeGreaterThan(registry.indexOf('codex'))

  const order = new Map(registry.map((name, position) => [name, position]))
  indexLive(db, { installed: new Set(['unlisted', 'codex', 'amp', 'claude']), order, configs: [], inputs: [] })
  expect(installed()).toEqual([
    { name: 'claude', position: 0 }, { name: 'codex', position: registry.indexOf('codex') }, { name: 'amp', position: registry.indexOf('amp') },
    { name: 'unlisted', position: registry.length },
  ])
  // without a registry the order given is kept
  indexLive(db, { installed: new Set(['codex', 'claude']), configs: [], inputs: [] })
  expect(installed()).toEqual([{ name: 'codex', position: 0 }, { name: 'claude', position: 1 }])
})
