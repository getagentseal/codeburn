import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import { closeDbWriter, database } from '../src/db/connection.js'
import { refreshUsageDatabase, snapshotKey, type WorkerBaseline } from '../src/db/refresh.js'
import { fillStore, loadStoreNames, storeReady, storeStamp } from '../src/db/store.js'
import {
  CACHE_SCHEMA_VERSION, calculateCost, getModelCosts, loadPricing, modelPriceKey, type ModelCosts, setLocalModelSavings,
} from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { forgetInputs } from './db-forget-inputs.js'
import seed from './fixtures/served/amp.js'
import { write } from './fixtures/served/index.js'

const SUMS = {
  session_day: 'day, session_id, record, project_id, model_id, git_branch, route, category, skill, billing, turn_kind',
  day_totals: 'day, provider_id, project_id, model_id, route, category, agent, billing, turn_kind',
  turn_parts: 'day, turn_id, model_id', model_labels: 'provider_id, model_id, route', model_names: 'name',
}
const version = pkg.version
let home: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-stamps-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  clearSessionCache()
  clearLoadCacheMemo()
})

afterEach(async () => {
  pkg.version = version
  setLocalModelSavings({})
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
  rmSync(home, { recursive: true, force: true })
  await loadPricing()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/// A new price list with twice the price for these models, and new rows as they are given.
async function newList(doubled: string[], rows: Record<string, ModelCosts> = {}) {
  const twice = (model: string) => {
    const costs = getModelCosts(model)!
    return [model, { ...costs, inputCostPerToken: costs.inputCostPerToken * 2, outputCostPerToken: costs.outputCostPerToken * 2 }]
  }
  write(join(home, 'cache', 'litellm-pricing.json'), JSON.stringify({
    version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { ...Object.fromEntries(doubled.map(twice)), ...rows },
  }))
  await loadPricing()
}

/// Runs an update in a new process, unless a worker is kept, and counts the rows of the stored sums it wrote.
async function update(worker?: WorkerBaseline) {
  if (!worker) {
    clearSessionCache()
    clearLoadCacheMemo()
    closeDbWriter()
  }
  const db = database()
  db.exec('CREATE TEMP TABLE IF NOT EXISTS written(tab TEXT); DELETE FROM written')
  for (const table of Object.keys(SUMS)) for (const what of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS written_${table}_${what} AFTER ${what} ON main.${table} BEGIN INSERT INTO written VALUES ('${table}'); END`)
  }
  await refreshUsageDatabase(undefined, worker)
  return Object.fromEntries(db.prepare('SELECT tab, count(*) AS n FROM temp.written GROUP BY tab').all().map(row => [String(row.tab), Number(row.n)]))
}

const keys = () => ({ store: storeStamp(database()), ready: snapshotKey(database()) })
const kept = () => Object.fromEntries(database().prepare("SELECT key, value FROM state WHERE key IN ('store:stamp', 'snapshot:ready')").all().map(row => [row.key, row.value]))
const cost = () => Number(database().prepare('SELECT sum(cost_usd) AS usd FROM calls').get()!.usd)

/// The kept stamps are the current ones, and the stored sums are what a fill from nothing gives.
async function expectReady() {
  const db = database()
  expect(kept()).toEqual({ 'store:stamp': keys().store, 'snapshot:ready': keys().ready })
  expect(storeReady(db)).toBe(true)
  const dump = () => Object.entries(SUMS).map(([table, key]) => db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all())
  const before = dump()
  const names = await loadStoreNames(db)
  db.exec('BEGIN')
  fillStore(db, names)
  expect(before).toEqual(dump())
  db.exec('ROLLBACK')
}

function appendTurn(model: string) {
  const file = join(home, 'amp', 'threads', 'T-a.json')
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  const last = thread.messages.at(-1)
  thread.messages.push(thread.messages[0], { ...last, messageId: 3, usage: { ...last.usage, model, timestamp: '2026-09-22T13:00:00Z' } })
  writeFileSync(file, JSON.stringify(thread))
}

it('builds no stored sum again under a new version of the package', async () => {
  await update()
  const before = keys()
  pkg.version = '99.0.0'
  expect(keys()).toEqual(before)
  expect(await update()).toEqual({})
  await expectReady()
})

it('stays ready under a new price for a model that is not in the database, and not for one that is', async () => {
  const worker: WorkerBaseline = {}
  await update(worker)
  const before = keys()
  const spent = cost()
  await newList(['claude-haiku-4-5'], { 'a-new-vendor/a-new-model': getModelCosts('claude-haiku-4-5')! })
  expect(keys()).toEqual(before)
  await expectReady()
  forgetInputs()
  expect(await update(worker)).toEqual({})
  expect(await update()).toEqual({})
  expect(cost()).toBe(spent)

  await newList(['claude-opus-4-6'])
  expect(keys().store).not.toBe(before.store)
  expect(keys().ready).not.toBe(before.ready)
  expect(storeReady(database())).toBe(false)
  expect((await update()).session_day).toBeGreaterThan(0)
  expect(cost()).toBeGreaterThan(spent * 1.5)
  await expectReady()
})

it('takes in a model that a log brings without a new sum for any other', async () => {
  const worker: WorkerBaseline = {}
  await update(worker)
  const before = keys()
  appendTurn('claude-haiku-4-5')
  expect(await update(worker)).toEqual({ session_day: 1, day_totals: 1, model_labels: 1, model_names: 1 })
  expect(keys().store).not.toBe(before.store)
  expect(keys().ready).not.toBe(before.ready)
  await expectReady()
  expect(await update(worker)).toEqual({})
  // From here on the price of the new model counts.
  const held = keys()
  await newList(['claude-haiku-4-5'])
  expect(keys().store).not.toBe(held.store)
  expect(keys().ready).not.toBe(held.ready)
})

it('names every price a call of a model can have, and no other', async () => {
  const ids = {
    // priced as another model up to a date
    'codex-auto-review': 'gpt-5.4', 'kimi-for-coding': 'kimi-k2.5',
    // priced from the row of its base model
    'claude-opus-4-6-fast': 'claude-opus-4-6', 'antigravity/claude-opus-4-6': 'claude-opus-4-6',
    // saves what another model costs
    'my-local-model': 'claude-sonnet-4-5',
  }
  setLocalModelSavings({ 'my-local-model': 'claude-sonnet-4-5' })
  for (const [id, priced] of Object.entries(ids)) {
    await loadPricing()
    const before = modelPriceKey([id])
    await newList(['claude-haiku-4-5'])
    expect(modelPriceKey([id]), id).toBe(before)
    await newList([priced])
    expect(modelPriceKey([id]), id).not.toBe(before)
    rmSync(join(home, 'cache', 'litellm-pricing.json'))
  }
  // A vendor the list did not have is taken off an id, which then has a price.
  await loadPricing()
  const unknown = modelPriceKey(['a-new-vendor/claude-opus-4-6'])
  expect(calculateCost('a-new-vendor/claude-opus-4-6', 100, 10, 0, 0, 0)).toBe(0)
  await newList([], { 'a-new-vendor/a-new-model': getModelCosts('claude-haiku-4-5')! })
  expect(calculateCost('a-new-vendor/claude-opus-4-6', 100, 10, 0, 0, 0)).toBeGreaterThan(0)
  expect(modelPriceKey(['a-new-vendor/claude-opus-4-6'])).not.toBe(unknown)
})

it('is not ready once the id changes in price that Antigravity prices a stored model by', async () => {
  await update()
  database().exec("INSERT INTO models(name, display_name) VALUES ('gemini-3-flash-a', 'gemini-3-flash-a')")
  const before = keys().ready
  await newList(['claude-haiku-4-5'])
  expect(keys().ready).toBe(before)
  await newList(['gemini-3-flash-preview'])
  expect(keys().ready).not.toBe(before)
})
