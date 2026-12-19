import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { getConfigFilePath } from '../src/config.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { isColdCacheOnDisk, sessionCacheDir } from '../src/session-cache.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

const file = archiveFixture()
const periods = ['today', 'week', '30days', 'month', 'all', 'lifetime']
const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

function configure(read: boolean) {
  const path = getConfigFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ experimentalArchiveRead: read }))
}

/// The one-shot CLI is the old path: no serve helper, no archive read.
function oldPath(period: string, cache = process.env.CODEBURN_CACHE_DIR!) {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', '--period', period, ...argv], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, CODEBURN_CACHE_DIR: cache },
  })
  expect(run.status, run.stderr).toBe(0)
  return rounded(JSON.parse(run.stdout))
}

function shards() {
  const folder = sessionCacheDir()
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => { const path = join(entry.parentPath, entry.name); return `${path.slice(folder.length)} ${statSync(path).mtimeMs} ${statSync(path).size}` }).sort()
}

it('forces the old path with CODEBURN_ARCHIVE=off whatever the config says', () => {
  const config = { experimentalArchiveRead: true, experimentalArchiveShadow: true }
  expect(shadowSettings(config)).toMatchObject({ enabled: true, readEnabled: true })
  process.env.CODEBURN_ARCHIVE = 'off'
  try {
    expect(shadowSettings(config)).toMatchObject({ enabled: false, readEnabled: false })
  } finally {
    delete process.env.CODEBURN_ARCHIVE
  }
})

it('leaves the old path warm and right after the archive answered through days of appends', async () => {
  await loadPricing()
  writeFileSync(file('a'), jsonl(prompt('a1', at(12, 9)), reply('a1', 30, at(12, 10)), prompt('a2', at(9, 9)), reply('a2', 20, at(9, 10))))
  configure(false)
  // The old path last ran a week before the archive was turned on.
  vi.useFakeTimers({ now: new Date(at(8, 16)), toFake: ['Date'] })
  for (const period of periods) {
    const { periodInfo, opts } = statusRequest(argv, period as never)
    clearSessionCache()
    await buildMenubarPayloadForRange(periodInfo, opts)
  }
  vi.useRealTimers()
  expect(await isColdCacheOnDisk()).toBe(false)
  const warm = shards()

  // Days with the archive on: the logs grow, a new session starts, steps run, the menu bar reads.
  configure(true)
  expect((await buildArchive()).complete).toBe(true)
  for (const [n, daysAgo] of [6, 4, 2, 1, 0].entries()) {
    const stamp = (hour: number, minute = 0) => at(daysAgo, hour, minute)
    const step = [stamp(16), stamp(11), stamp(11, 5), stamp(14), stamp(14, 2), stamp(15)]
    // Each step happens on its own day, so the daily history moves forward as it would.
    vi.useFakeTimers({ now: new Date(step[0]!), toFake: ['Date'] })
    appendFileSync(file('a'), jsonl(prompt(`a${n + 3}`, step[1]), reply(`a${n + 3}`, 10 + n, step[2])))
    if (daysAgo === 4) writeFileSync(file('b'), jsonl(prompt('b1', step[3]), reply('b1', 44, step[4])))
    else if (daysAgo < 4) appendFileSync(file('b'), jsonl(reply(`b${n}`, 5 + n, step[5])))
    expect((await buildArchive()).complete).toBe(true)
    for (const period of periods) {
      const { periodInfo, opts } = statusRequest(argv, period as never)
      clearSessionCache()
      const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), true)
      expect('version' in read, period).toBe(true)
    }
    vi.useRealTimers()
  }
  // Reading the archive never writes the session cache: it is as the old path last left it.
  expect(shards()).toEqual(warm)

  configure(false)
  const fresh = join(process.env.HOME!, 'fresh-cache')
  for (const period of periods) {
    const started = performance.now()
    const after = oldPath(period)
    expect(performance.now() - started).toBeLessThan(30_000)
    const expected = oldPath(period, fresh)
    // Summed in a different order from carried days, so equal under the payload number rule.
    expect(alignNumbers(expected, after), period).toEqual(expected)
  }
  expect(await isColdCacheOnDisk()).toBe(false)
  expect(shards()).not.toEqual(warm)
  expect(existsSync(fresh)).toBe(true)
}, 300_000)
