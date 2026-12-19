import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { notebookProgress, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { getDateRange } from '../src/cli-date.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'
import { rounded } from './helpers/menubar-equality.js'
import { fillerLogs } from './helpers/notebook-steps.js'

const file = archiveFixture()
afterEach(() => resetTripwire())

const periods = ['today', 'week', 'all'] as const
const firstDay = (period: string) => period === 'all' ? '' : toDateString(getDateRange(period).range.start)
const project = async (period: string) => {
  clearSessionCache()
  return rounded(await parseAllSessions(getDateRange(period).range, 'all'))
}

/// A read declared from the period's first day, as notebook-only answers one, without stepping the notebook.
async function readFrom(period: string, from = firstDay(period)) {
  vi.stubEnv('CODEBURN_ARCHIVE', 'only')
  try {
    clearSessionCache()
    const read = await withArchiveRead(() => parseAllSessions(getDateRange(period).range, 'all'), false, true, true, from)
    return 'reason' in read ? { reason: read.reason } : { value: rounded(read.value) }
  } finally {
    vi.stubEnv('CODEBURN_ARCHIVE', '')
  }
}

it('answers a period as soon as the notebook holds its days, with the old way\'s numbers, and never earlier', async () => {
  await loadPricing()
  menubarSessions(file)
  fillerLogs(3)
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
  const old: Record<string, unknown> = {}
  for (const period of periods) old[period] = await project(period)
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  resetTripwire()

  const answeredAt: Record<string, number> = {}
  const progressAt: Record<string, { ready: boolean; percent: number }>[] = []
  let steps = 0
  const ready = async () => {
    steps++
    progressAt.push(await notebookProgress(Object.fromEntries(periods.map(period => [period, firstDay(period)]))))
    for (const period of periods) {
      const read = await readFrom(period)
      expect(read.reason === undefined, `${period} after step ${steps}`).toBe(progressAt.at(-1)![period]!.ready)
      if ('reason' in read) continue
      // An open period answers what the old way answers, every step from then on.
      expect(read.value, `${period} after step ${steps}`).toEqual(old[period])
      answeredAt[period] ??= steps
    }
    return false
  }
  expect(await stepArchive('archive-missing', () => {}, undefined, ready)).toBe('built')
  for (const period of periods) expect(await readFrom(period), period).toEqual({ value: old[period] })
  // Today opened while older logs were still waiting; all history only at the end.
  expect(answeredAt.today).toBeDefined()
  expect(answeredAt.today).toBeLessThan(steps)
  expect(answeredAt.all).toBeUndefined()
  expect(answeredAt.week ?? Infinity).toBeGreaterThan(answeredAt.today!)
  // The progress a surface reads: open periods ready, the rest counting up to done.
  const before = progressAt[answeredAt.today! - 1]!
  expect(before.today).toEqual({ ready: true, percent: 100 })
  expect(before.all!.ready).toBe(false)
  expect(before.all!.percent).toBeGreaterThan(0)
  expect(before.all!.percent).toBeLessThan(100)
  expect(progressAt.map(step => step.all!.percent)).toEqual([...progressAt.map(step => step.all!.percent)].sort((a, b) => a - b))
  expect(await notebookProgress({ all: '' })).toEqual({ all: { ready: true, percent: 100 } })
  expect(tripwireCounts().oldParse.answer).toBe(0)
}, 120_000)

it('reads again declaring the days a read asked for before the ones it declared, so it never answers short', async () => {
  await loadPricing()
  menubarSessions(file)
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  expect(await stepArchive('archive-missing', () => {})).toBe('built')
  expect(await readFrom('week', firstDay('today'))).toEqual(await readFrom('week'))
  expect(await readFrom('week')).toHaveProperty('value')
}, 120_000)
