import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, readSnapshot } from '../src/archive/database.js'
import { FILTER_VERSION } from '../src/archive/filter.js'
import { derivationKey, derivationParts } from '../src/archive/writer.js'
import { storedCallCost } from '../src/archive/reprice.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { getConfigFilePath, readConfig } from '../src/config.js'
import { applyPricingConfig, CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, payloadPair, periods, rounded, shapes, statusRequest, turnless, type Period } from './helpers/menubar-equality.js'

const file = archiveFixture()
afterEach(async () => {
  vi.useRealTimers()
  applyPricingConfig({})
  rmSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), { force: true })
  await loadPricing()
})

const reads: Array<[string[], Period]> = [[shapes.all, 'today'], [shapes.all, 'month'], [shapes.desktop, '30days']]

async function normal([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  clearSessionCache()
  return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
}

async function archived([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv))
  return 'reason' in read ? { reason: read.reason } : { value: rounded(read.value) }
}

/// The step a resident helper runs after a fallback, in its own process.
function rebuild() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'archive', 'build', '--provider', 'claude', '--format', 'json'], { env: { ...process.env } })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  const state = { exited: false }
  const done = once(child, 'exit').then(([code]) => {
    state.exited = true
    expect(code, err).toBe(0)
    return JSON.parse(out) as { filesRead: number; sourcesReread: number; complete: boolean }
  })
  return { state, done }
}

async function expectedPayloads() {
  const out = []
  for (const read of reads) out.push(await normal(read))
  return out
}

/// Polls through a rebuild in another process: each answer is the normal one
/// while the archive declines, or the archive's own once the rebuild commits;
/// never the old derivation or a half-built archive, and none waits on the build.
async function pollThroughRebuild(expected: unknown[]) {
  for (const read of reads) expect(await archived(read)).toEqual({ reason: 'stale-derivation' })
  const build = rebuild()
  let polls = 0
  let slowest = 0
  while (!build.state.exited) {
    for (const [i, read] of reads.entries()) {
      const started = performance.now()
      const actual = await archived(read)
      if ('reason' in actual) {
        // A poll that opens while the build commits or checkpoints finds the file locked and declines too.
        expect(['stale-derivation', 'archive-unavailable'], read.join(' ')).toContain(actual.reason)
        expect(await normal(read), read.join(' ')).toEqual(expected[i])
      } else {
        expect(alignNumbers(expected[i], actual.value), read.join(' ')).toEqual(expected[i])
      }
      slowest = Math.max(slowest, performance.now() - started)
      polls++
    }
  }
  const result = await build.done
  expect(polls).toBeGreaterThan(0)
  expect(slowest).toBeLessThan(5_000)
  expect(result.complete).toBe(true)
  for (const [i, read] of reads.entries()) {
    const actual = await archived(read)
    expect('value' in actual, JSON.stringify(actual)).toBe(true)
    expect(alignNumbers(expected[i], (actual as { value: unknown }).value), read.join(' ')).toEqual(expected[i])
  }
  return result
}

it('answers every poll through the rebuilds after a price change and then a filter change', async () => {
  await menubarFixture(file)
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  const before = await expectedPayloads()

  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ modelAliases: { 'claude-sonnet-4-5': 'claude-opus-4-5' } }))
  applyPricingConfig(await readConfig())
  const repriced = await expectedPayloads()
  expect(repriced[0]).not.toEqual(before[0])
  // New prices come from the stored frames: no log is read again.
  expect(await pollThroughRebuild(repriced)).toMatchObject({ filesRead: 0, sourcesReread: 0 })

  // What an upgrade that changes the filter finds: frames and a key from the one before.
  const db = openSqlite(archivePath(), false)
  try {
    db.exec(`UPDATE frames SET filter_version=${FILTER_VERSION - 1}`)
    db.prepare("UPDATE state SET derivation_key=? WHERE provider='claude'").run(derivationKey({ ...defaultAdapter, filterVersion: FILTER_VERSION - 1 }))
  } finally { db.close() }
  expect(await expectedPayloads()).toEqual(repriced)
  // A filter change reads every source it filtered again.
  const refiltered = await pollThroughRebuild(repriced)
  expect(refiltered.sourcesReread).toBeGreaterThan(0)
  expect(refiltered.sourcesReread).toBe(refiltered.filesRead)
}, 120_000)

/** Every row of every table that holds a cost or a cost sum. */
function costRows() {
  return readSnapshot(archivePath(), db => Object.fromEntries(['calls', 'days', 'status_turns', 'status_sessions', 'status_days'].map(table => [table,
    db.prepare(`SELECT * FROM ${table}`).all()
      .map(row => JSON.stringify(row, (_, value) => value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value)).sort()])))
}

async function menubarPayloads() {
  const result: Record<string, unknown> = {}
  for (const [name, argv] of Object.entries(shapes)) {
    for (const period of periods) {
      const pair = await payloadPair(argv, period)
      expect(pair.actual, `${name} ${period}`).toEqual(pair.expected)
      result[`${name} ${period}`] = pair.actual
    }
  }
  return result
}

it('reprices from stored token counts when only prices change, equal to a fresh build at the new prices', async () => {
  // An advisor iteration's row carries its message's one-hour writes and web searches, so its line prices it.
  const advised = reply('advised', 60, '2026-04-10T09:05:00Z')
  Object.assign(advised.message.usage, {
    cache_creation: { ephemeral_1h_input_tokens: 300 }, server_tool_use: { web_search_requests: 2 },
    iterations: [{ type: 'advisor_message', model: 'claude-opus-4-5', input_tokens: 500, output_tokens: 40, cache_creation_input_tokens: 100 }],
  })
  writeFileSync(file('advised'), jsonl({ ...prompt('advised'), sessionId: 'advised' }, { ...advised, sessionId: 'advised' }))
  await menubarFixture(file)
  const advisor = readSnapshot(archivePath(), db => db.prepare("SELECT * FROM calls WHERE model='claude-opus-4-5'").get()!)
  expect(storedCallCost(advisor as never)).not.toBe(advisor.cost)
  const before = costRows()
  const parts = derivationParts()
  // A price refresh: the live price list now charges twice as much for the fixture's Claude model.
  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {
    'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5, cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7,
      webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true },
    'claude-opus-4-5': { inputCostPerToken: 1e-5, outputCostPerToken: 5e-5, cacheWriteCostPerToken: 1.25e-5, cacheReadCostPerToken: 1e-6,
      webSearchCostPerRequest: 0.02, fastMultiplier: 1, cacheWriteCostIsExplicit: true },
  } }))
  await loadPricing()
  expect(derivationParts().map((part, index) => part === parts[index])).toEqual(parts.map((_, index) => index !== 4))

  const repriced = await buildArchive()
  expect(repriced).toMatchObject({ complete: true, filesRead: 0, repriced: true })
  // Facts are not read again from the frames: only costs move.
  expect(repriced.rowsWritten.calls).toBe(0)
  const after = costRows()
  expect(after.calls).not.toEqual(before.calls)
  const payloads = await menubarPayloads()

  rmSync(dirname(archivePath()), { recursive: true })
  expect(await buildArchive()).toMatchObject({ complete: true })
  expect(costRows()).toEqual(after)
  expect(await menubarPayloads()).toEqual(payloads)
}, 120_000)

it('derives every fact again on a price change when a stored call does not price back from its columns', async () => {
  await menubarFixture(file)
  const db = openSqlite(archivePath(), false)
  try {
    // A cost the stored columns cannot give back, in an archive whose calls were never checked.
    db.exec("UPDATE calls SET cost=cost+1 WHERE rowid=(SELECT min(rowid) FROM calls WHERE provider='claude'); UPDATE state SET unpriceable_calls=NULL")
  } finally { db.close() }
  writeFileSync(file('later'), jsonl({ ...prompt('later'), sessionId: 'later' }))
  await buildArchive()
  expect(readSnapshot(archivePath(), db => db.prepare("SELECT unpriceable_calls AS n FROM state WHERE provider='claude'").get()!.n)).toBe(1)

  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {} }))
  await loadPricing()
  const rebuilt = await buildArchive()
  expect(rebuilt).not.toHaveProperty('repriced')
  expect(rebuilt.rowsWritten.calls).toBeGreaterThan(0)
  expect(readSnapshot(archivePath(), db => db.prepare("SELECT unpriceable_calls AS n FROM state WHERE provider='claude'").get()!.n)).toBe(0)
}, 120_000)

it('leaves the key unset when a call no longer prices during a price change, so the next step derives everything', async () => {
  await menubarFixture(file)
  const db = openSqlite(archivePath(), false)
  try {
    // A second row on a line that translates to one call: its line cannot price it.
    const columns = db.prepare("SELECT group_concat(name) AS names FROM pragma_table_info('calls')").get()!.names
    db.exec(`INSERT INTO calls (${columns}) SELECT ${columns} FROM calls WHERE rowid=(SELECT min(rowid) FROM calls WHERE provider='claude')`)
  } finally { db.close() }
  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {} }))
  await loadPricing()
  expect(await buildArchive()).toMatchObject({ repriced: true })
  expect(readSnapshot(archivePath(), db => db.prepare("SELECT derivation_key AS key FROM state WHERE provider='claude'").get()!.key)).toBeNull()
  const next = await buildArchive()
  expect(next).not.toHaveProperty('repriced')
  expect(next.rowsWritten.calls).toBeGreaterThan(0)
}, 120_000)
