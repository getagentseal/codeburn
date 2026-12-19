import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { resetTripwire, stepArchive } from '../src/archive/only.js'
import { archiveReadiness } from '../src/archive/status.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { toDateString } from '../src/daily-cache.js'
import { getDateRange } from '../src/cli-date.js'
import { CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'
import { alignNumbers, rounded, shapes, statusRequest, turnless, type Period } from './helpers/menubar-equality.js'
import { fillerLogs, notebookContent } from './helpers/notebook-steps.js'

/** Runs `during` at the next status day write, inside the writer's open transaction; `fail` stops that step there. */
const hook: { during?: () => void; fail?: boolean } = {}
vi.mock(import('../src/archive/status-facts.js'), async original => {
  const actual = await original()
  return {
    ...actual,
    dayWriter: (...args: Parameters<typeof actual.dayWriter>) => {
      const write = actual.dayWriter(...args)
      return (...inner: Parameters<typeof write>) => {
        const during = hook.during
        hook.during = undefined
        during?.()
        if (hook.fail) {
          hook.fail = false
          throw new Error('interrupted')
        }
        return write(...inner)
      }
    },
  }
})

afterEach(async () => {
  vi.useRealTimers()
  hook.during = undefined
  hook.fail = false
  resetTripwire()
})

/** The live price list charges twice as much for the fixture's Claude models. */
const doubled = {
  'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5, cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7,
    webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true },
  'claude-opus-4-5': { inputCostPerToken: 1e-5, outputCostPerToken: 5e-5, cacheWriteCostPerToken: 1.25e-5, cacheReadCostPerToken: 1e-6,
    webSearchCostPerRequest: 0.02, fastMultiplier: 1, cacheWriteCostIsExplicit: true },
}

/** The daily fetch: the list written again with a new fetch time. */
async function refreshPrices(data: object) {
  writeFileSync(join(getCodeburnCacheDir(), 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data }))
  await loadPricing()
}

async function built() {
  await loadPricing()
  menubarSessions(file)
  fillerLogs(4)
  expect((await buildArchive()).complete).toBe(true)
}

const first = (period: Period) => toDateString(getDateRange(period).range.start)

/** The old way's payload at the current prices. */
async function oldWay(period: Period) {
  const { periodInfo, opts } = statusRequest(shapes.all, period)
  clearSessionCache()
  return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
}

/** The notebook's payload for a read that needs the days from the period's first day on. */
async function notebook(period: Period, argv = shapes.all) {
  const { periodInfo, opts } = statusRequest(argv, period)
  const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv), true, true, first(period))
  return 'reason' in read ? { reason: read.reason } : { value: rounded(read.value) }
}

const costTables = ['calls', 'days', 'status_turns', 'status_days', 'status_sessions', 'status_sources']
const costs = () => Object.fromEntries(Object.entries(notebookContent()).filter(([table]) => costTables.includes(table)))
const fence = () => readSnapshot(archivePath(), db => db.prepare("SELECT affected_through AS day FROM source_coverage WHERE reason='repricing'").get()?.day)

const file = archiveFixture()

describe('a price refresh', () => {
  it('redoes nothing when the fetched prices are the same', async () => {
    await built()
    const before = notebookContent()
    await refreshPrices({})
    // A reader answers at once: nothing stored depends on when the list was fetched.
    expect(readSnapshot(archivePath(), db => archiveReadiness(db, true))).not.toHaveProperty('reason')
    const step = await buildArchive()
    expect(step).not.toHaveProperty('repriced')
    expect(step.rowsWritten).toMatchObject({ calls: 0, days: 0, status_turns: 0, status_days: 0, status_sessions: 0, status_sources: 0 })
    expect(notebookContent()).toEqual(before)
  }, 60_000)

  it('reprices no status turn when only models no call uses changed price', async () => {
    await built()
    const before = costs()
    await refreshPrices({ 'gpt-4o': { inputCostPerToken: 1e-5, outputCostPerToken: 4e-5, cacheWriteCostPerToken: 0, cacheReadCostPerToken: 5e-6,
      webSearchCostPerRequest: 0, fastMultiplier: 1 } })
    const step = await buildArchive()
    expect(step).toMatchObject({ complete: true, repriced: true, filesRead: 0 })
    // Every source is checked against the new prices, none is summed again and nothing is projected from the frames.
    expect(step.repricedSources).toBeGreaterThan(0)
    expect(step.rowsWritten).toMatchObject({ calls: 0, status_turns: 0, status_days: 0, status_sessions: 0, status_sources: 0 })
    expect(costs()).toEqual(before)
  }, 60_000)

  it('redoes changed prices newest day first in committed steps, and no read mixes old and new prices', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    await built()
    await refreshPrices(doubled)
    const periods = ['today', '30days'] as const
    const expected = Object.fromEntries(await Promise.all(periods.map(async period => [period, await oldWay(period)] as const)))
    for (const period of periods) expect(await notebook(period)).toEqual({ reason: 'stale-derivation' })

    const answered: Record<string, number> = { today: 0, '30days': 0 }
    const fences: string[] = []
    let steps = 0
    for (;;) {
      // Mid-step, another reader sees the last commit: none of this step's writes.
      const committed = costs()
      const midStep = vi.fn(() => expect(costs()).toEqual(committed))
      hook.during = midStep
      const step = await buildArchive(0)
      steps++
      expect(midStep).toHaveBeenCalled()
      const day = fence()
      if (day !== undefined) fences.push(String(day))
      for (const period of periods) {
        const read = await notebook(period)
        if ('reason' in read) {
          expect(read.reason).toBe('archive-incomplete')
          continue
        }
        answered[period]++
        expect(alignNumbers(expected[period], read.value), `${period} after step ${steps}`).toEqual(expected[period])
      }
      if (step.complete) break
      expect(steps).toBeLessThan(20)
    }
    // Today answered at the new prices before the older days were redone; the fence only moved back.
    expect(steps).toBeGreaterThan(2)
    expect(answered.today).toBe(steps)
    expect(answered['30days']).toBeLessThan(steps)
    expect(answered['30days']).toBeGreaterThan(0)
    expect(fences).toEqual([...fences].sort().reverse())
    expect(fence()).toBeUndefined()
  }, 120_000)

  it('ends an interrupted and resumed redo as a fresh build at the new prices ends', async () => {
    await built()
    await refreshPrices(doubled)
    expect(await buildArchive(0)).toMatchObject({ complete: false, repriced: true })
    const afterFirst = notebookContent()
    hook.fail = true
    await expect(buildArchive(0)).rejects.toThrow('interrupted')
    expect(notebookContent()).toEqual(afterFirst)
    while (!(await buildArchive(0)).complete) { /* resumed step by step */ }
    const resumed = notebookContent()

    const prices = join(getCodeburnCacheDir(), 'litellm-pricing.json')
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'fresh'))
    mkdirSync(getCodeburnCacheDir(), { recursive: true })
    copyFileSync(prices, join(getCodeburnCacheDir(), 'litellm-pricing.json'))
    await loadPricing()
    expect((await buildArchive()).complete).toBe(true)
    expect(resumed).toEqual(notebookContent())
  }, 120_000)

  it('lets the reader that noticed the change answer once its days are redone, and steps on for the rest', async () => {
    await built()
    await refreshPrices(doubled)
    vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
    // A read of Claude's days only: with every tool, the day history the read fills asks for a year.
    const today = vi.fn(async () => !('reason' in await notebook('today', shapes.claude)))
    expect(await stepArchive('stale-derivation', () => {}, undefined, today)).toBe('built')
    expect(today).toHaveBeenCalledTimes(1)
    expect(fence()).toBeDefined()
    expect(await stepArchive('archive-incomplete', () => {}, undefined, async () => false)).toBe('built')
    expect(fence()).toBeUndefined()
    expect(await notebook('30days', shapes.claude)).toHaveProperty('value')
  }, 120_000)
})
