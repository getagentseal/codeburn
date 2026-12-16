import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { pipeline } from '../src/archive/pipeline.js'
import { translateLine } from '../src/archive/translate.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

afterEach(async () => {
  rmSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), { force: true })
  await loadPricing()
})

it('prices calls in archive workers with the prices the build runs on', async () => {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  // A refreshed price list that differs from the bundled one.
  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {
    'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5, cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7,
      webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true },
  } }))
  await loadPricing()
  const sources = ['first', 'second'].map((name, ordinal) => {
    const path = file(name)
    writeFileSync(path, jsonl({ ...prompt(name), sessionId: name }, { ...reply(`${name}-reply`), sessionId: name }))
    const { size, dev, ino } = statSync(path)
    return { path, size, ordinal, reset: false, offset: 0, inode: `${dev}:${ino}` }
  })
  const costs: number[] = []
  for await (const { result } of pipeline(sources, 64 * 1024 * 1024, defaultAdapter, 2)) {
    if ('error' in result || !result.frame) throw new Error('Missing frame')
    for (const line of result.frame.lines) for (const call of (line as { calls?: { cost: number }[] }).calls ?? []) costs.push(call.cost)
  }
  const expected = translateLine(reply('first-reply')).calls![0]!.cost
  expect(costs).toEqual([expected, expected])
})
