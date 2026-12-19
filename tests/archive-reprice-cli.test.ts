import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CACHE_SCHEMA_VERSION } from '../src/models.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

const doubled = { 'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5, cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7,
  webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true } }

const reads = {
  report: ['report', '--format', 'json', '--period', '30days'],
  menubar: ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize', '--no-timeline'],
}

it('answers a price change between two reads as the old way does on the same cache, through the CLI and the menu bar', () => {
  const home = process.env.HOME!
  const cache = (mode: string) => join(home, 'cache-' + mode)
  const env = (mode: string) => ({ ...process.env, AI_GATEWAY_API_KEY: '', CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: cache(mode) })
  const run = (mode: string, args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { encoding: 'utf8', timeout: 200_000, env: env(mode) })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  const strip = (text: string) => text.replace(/"(generated|generatedAt|idleSeconds)":[^,\n}]*/g, '')
  const both = () => Object.fromEntries(Object.entries(reads).map(([name, args]) => {
    const off = run('off', args)
    expect(strip(run('only', args)), name).toBe(strip(off))
    return [name, off]
  }))
  const daily = (text: string) => (JSON.parse(text) as { daily: { cost: number }[] }).daily.map(day => day.cost)

  const lines = []
  for (const back of [1, 2, 3, 5]) lines.push(prompt(`p${back}`, at(back, 10)), reply(`r${back}`, 500, at(back, 10, 1)))
  writeFileSync(file(), jsonl(...lines))
  const before = both()

  // The daily fetch brings a list that doubles the model's price; each way keeps its own cache.
  for (const mode of ['off', 'only']) {
    mkdirSync(cache(mode), { recursive: true })
    writeFileSync(join(cache(mode), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: doubled }))
  }
  // Both ways answer alike; saved past days keep the prices they were saved with in each.
  const changed = both()
  expect(strip(changed.report)).not.toBe(strip(before.report))
  expect(daily(changed.report)).toEqual(daily(before.report))

  // Without the saved days (and the old way's rendered menu bar answers), both ways price every day at the new prices.
  for (const mode of ['off', 'only']) {
    const saved = readdirSync(cache(mode)).filter(name => /^daily-cache\.v\d+\.json$/.test(name))
    expect(saved).toHaveLength(1)
    for (const name of readdirSync(cache(mode))) if (saved.includes(name) || name.startsWith('status-snapshot.')) rmSync(join(cache(mode), name))
  }
  const after = both()
  expect(daily(after.report)).toEqual(daily(before.report).map(cost => expect.closeTo(cost * 2, 9)))
}, 300_000)

