import { writeFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { CARRIED_MODEL_NAME, loadDailyCache, saveDailyCache, toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import type { ShadowCapture } from '../src/shadow/capture.js'
import { compareStatus } from '../src/shadow/compare.js'
import { flushComparisons, readShadowStatus } from '../src/shadow/stats.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, carryDay, jsonl, prompt, reply } from './fixtures/archive.js'
import { payloadPair, shapes, statusRequest } from './helpers/menubar-equality.js'

// Carried days (task 7). The daily cache never lowers a settled day it saved;
// such a day is `carried`. Rule, the same on both paths: per provider, a carried
// day shows whichever of the saved total and the from-logs count explains more
// calls (ties to the saved total). Logs gone: the saved total. Logs present but
// lower (an older release saved duplicates): still the saved total, so turning
// the archive on changes no number. Logs higher: the logs. The shadow sampler
// skips a day that is still carried after that choice ('product-carried').

const file = archiveFixture()
afterEach(() => { flushComparisons() })

const daysAgo = 10
const settled = () => toDateString(new Date(at(daysAgo, 12)))

async function setup() {
  await loadPricing()
  writeFileSync(file(), jsonl(
    prompt('p1', at(daysAgo, 9)), reply('r1', 10, at(daysAgo, 9, 1)), reply('r2', 20, at(daysAgo, 9, 2)),
    prompt('p2', at(0, 0, 5)), reply('r3', 30, at(0, 0, 6)),
  ))
  expect((await buildArchive()).complete).toBe(true)
  await buildMenubarPayloadForRange(getDateRange('all'), statusRequest(shapes.all).opts)
}

/// Rewrites the saved Claude slice of `date` to `calls` calls, marked carried.
async function saveClaudeDay(date: string, calls: number) {
  const cache = await loadDailyCache()
  const day = cache.days.find(entry => entry.date === date)!
  const slice = day.providers.claude!
  const delta = calls - slice.calls
  const cost = 0.25 * delta
  const row = { calls: delta, cost, savingsUSD: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  if (delta > 0) {
    day.models[CARRIED_MODEL_NAME] = row
    slice.models = { ...slice.models, [CARRIED_MODEL_NAME]: row }
  } else {
    // Fewer saved calls: shrink the only model row by the same amount.
    for (const models of [day.models, slice.models!]) {
      const [name, stats] = Object.entries(models)[0]!
      models[name] = { ...stats, calls: stats.calls + delta, cost: stats.cost + cost }
    }
  }
  day.calls += delta
  day.cost += cost
  slice.calls += delta
  slice.cost += cost
  day.carried = true
  await saveDailyCache(cache)
}

async function headline(period: '30days' = '30days') {
  for (const shape of [shapes.all, shapes.claude, shapes.desktop]) {
    const { expected, actual } = await payloadPair(shape, period)
    expect(actual, shape.join(' ')).toEqual(expected)
  }
  const { expected } = await payloadPair(shapes.all, period)
  return (expected as { current: { calls: number } }).current.calls
}

async function sample() {
  const { periodInfo, opts } = statusRequest(shapes.all, '30days')
  const shadow: ShadowCapture = { enabled: true }
  clearSessionCache()
  await buildMenubarPayloadForRange(periodInfo, { ...opts, shadow })
  expect(shadow.sample?.skipReason).toBeUndefined()
  compareStatus(shadow.sample!)
  return readShadowStatus()
}

it('keeps a saved total above the logs on both paths and leaves it out of the sampler', async () => {
  await setup()
  const fromLogs = await headline()
  expect(fromLogs).toBe(3)
  await saveClaudeDay(settled(), 2 + 5)
  expect(await headline()).toBe(fromLogs + 5)
  expect(await sample()).toMatchObject({ mismatches: 0, daysSkippedByReason: { 'product-carried': 1 } })
}, 60_000)

it('keeps a carried day whose logs are gone on both paths and leaves it out of the sampler', async () => {
  await setup()
  const fromLogs = await headline()
  await carryDay(20)
  expect(await headline()).toBe(fromLogs + 3)
  expect(await sample()).toMatchObject({ mismatches: 0, daysSkippedByReason: { 'product-carried': 1 } })
}, 60_000)

it('shows the logs when they explain more than a carried day and samples that day', async () => {
  await setup()
  const fromLogs = await headline()
  await saveClaudeDay(settled(), 1)
  expect(await headline()).toBe(fromLogs)
  const status = await sample()
  expect(status).toMatchObject({ mismatches: 0 })
  expect(status.daysSkippedByReason['product-carried']).toBeUndefined()
  expect(status.daysCompared).toBeGreaterThanOrEqual(1)
}, 60_000)
