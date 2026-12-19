import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, readSnapshot } from '../src/archive/database.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
afterEach(async () => {
  rmSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), { force: true })
  await loadPricing()
})

let stamp = Date.now() - 60_000
// A list that brings back the same prices changes nothing; one model's new price is a price change.
const changed = { 'gpt-4o': { inputCostPerToken: 1e-5, outputCostPerToken: 4e-5, cacheWriteCostPerToken: 0, cacheReadCostPerToken: 5e-6,
  webSearchCostPerRequest: 0, fastMultiplier: 1 } }
async function refresh(data: Record<string, unknown> = changed) {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: stamp++, data, tiered: {} }))
  await loadPricing()
}
const state = () => readSnapshot(archivePath(), db => db.prepare("SELECT derivation_key AS key, unpriceable_calls AS n FROM state WHERE provider='claude'").get()!)
const costs = () => readSnapshot(archivePath(), db => db.prepare('SELECT event_id, timestamp, cost FROM calls ORDER BY rowid').all())

// Documents a fallback: a dated alias streamed across its switch date is stored under the first
// row's time but priced at the last row's, so its columns do not price it back and every price
// change derives everything again. Passes today.
it('falls back to a full derivation for a dated alias streamed across its switch date', async () => {
  await loadPricing()
  const row = (timestamp: string, output: number) => {
    const line = reply('kimi', output, timestamp)
    line.message.model = 'kimi-for-coding'
    return line
  }
  writeFileSync(file(), jsonl(prompt('p', '2026-06-11T23:59:00Z'), row('2026-06-11T23:59:58Z', 5), row('2026-06-12T00:00:02Z', 80)))
  expect((await buildArchive()).complete).toBe(true)
  const before = costs()
  expect(before).toHaveLength(1)
  expect(state().n).toBe(1)
  await refresh()
  const step = await buildArchive()
  expect(step).not.toHaveProperty('repriced')
  expect(step.rowsWritten.calls).toBe(1)
  expect(costs()).toEqual(before)
}, 120_000)

// A cleared key is how compaction (frames of a vanished log stored again under a newer
// redactor) tells the next writer to read every fact again. A price refresh landing before
// that writer must not turn the full derivation into a reprice-only step.
it('derives every fact again when the key was cleared, even if prices also changed', async () => {
  await loadPricing()
  writeFileSync(file(), jsonl(prompt('p'), reply('r')))
  expect((await buildArchive()).complete).toBe(true)
  const db = openSqlite(archivePath(), false)
  try { db.exec('UPDATE state SET derivation_key=NULL') } finally { db.close() }
  await refresh()
  const step = await buildArchive()
  expect(step).not.toHaveProperty('repriced')
  expect(step.rowsWritten.calls).toBeGreaterThan(0)
}, 120_000)
