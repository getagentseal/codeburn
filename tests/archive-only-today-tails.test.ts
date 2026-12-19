import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { resetTripwire, tripwireCounts } from '../src/archive/only.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

describe('notebook-only today read after a step left logs half done', () => {
  const file = archiveFixture()
  const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

  async function payload(period: string) {
    const { periodInfo, opts } = statusRequest(argv, period as never)
    clearSessionCache()
    return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
  }

  it('answers today from the tails it reads itself, without a catch-up step, as the old way does', async () => {
    await loadPricing()
    // Sessions last written on earlier days, stored by a step.
    writeFileSync(file('older'), jsonl(prompt('o1', at(3, 9)), reply('o1r', 40, at(3, 9, 1)), prompt('o2', at(1, 22)), reply('o2r', 30, at(1, 22, 1))))
    writeFileSync(file('other'), jsonl(prompt('t1', at(2, 10)), reply('t1r', 25, at(2, 10, 1))))
    process.env.CODEBURN_ARCHIVE = 'only'
    await payload('today')
    // Both resumed today, and a new session started; a step out of time leaves what it did not read as ranges.
    appendFileSync(file('older'), jsonl(prompt('o3', at(0, 0, 2)), reply('o3r', 50, at(0, 0, 3))))
    appendFileSync(file('other'), jsonl(prompt('t2', at(0, 0, 4)), reply('t2r', 60, at(0, 0, 5))))
    writeFileSync(file('fresh'), jsonl(prompt('f1', at(0, 0, 6)), reply('f1r', 70, at(0, 0, 7))))
    await buildArchive(0)
    expect(readSnapshot(archivePath(), db => db.prepare("SELECT count(*) AS n FROM source_coverage WHERE affected_from < date('now', 'localtime') OR affected_from IS NULL").get()!.n)).toBeGreaterThan(0)
    resetTripwire()
    const answer = await payload('today')
    expect(tripwireCounts().steps).toBe(0)
    delete process.env.CODEBURN_ARCHIVE
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected = await payload('today')
    expect(alignNumbers(expected, answer)).toEqual(expected)
    // A read that needs the earlier days still waits for the step: those lines are not in its day history.
    process.env.CODEBURN_ARCHIVE = 'only'
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache'))
    resetTripwire()
    const week = await payload('week')
    expect(tripwireCounts().declines['archive-incomplete']).toBe(1)
    delete process.env.CODEBURN_ARCHIVE
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const weekOld = await payload('week')
    expect(alignNumbers(weekOld, week)).toEqual(weekOld)
  }, 120_000)
})
