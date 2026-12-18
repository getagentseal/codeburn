import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, expect, it, vi } from 'vitest'
import { notebookProgress, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { getDateRange } from '../src/cli-date.js'
import { dailyCachePath, toDateString } from '../src/daily-cache.js'
import { createServer } from '../src/mcp/server.js'
import { loadPricing } from '../src/models.js'
import { assembleDashboardFirstPaint } from '../src/dashboard.js'
import { clearSessionCache, filesParsedFromSourceCount, parseAllSessions, setInteractiveScanUI, withArchiveRead } from '../src/parser.js'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'
import { fillerLogs } from './helpers/notebook-steps.js'

// Every surface on a notebook still being built: a period whose days are stored answers what the old way answers,
// one whose days are not shows progress, never a number. Older logs sit 60 days back, before any month.
const file = archiveFixture()
afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  resetTripwire()
})

const firstDay = (period: string) => toDateString(getDateRange(period).range.start)

function setup() {
  menubarSessions(file)
  fillerLogs(3, 60)
  const home = process.env.HOME!
  return { cache: process.env.CODEBURN_CACHE_DIR!, oldCache: join(home, 'old-cache') }
}

function cli(env: Record<string, string>, ...args: string[]) {
  const out = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env },
  })
  expect(out.status, out.stderr).toBe(0)
  return out
}

/// The old way's day history, as a user switching notebook-only on has it.
function keepDayHistory(oldCache: string, cache: string) {
  mkdirSync(cache, { recursive: true })
  copyFileSync(join(oldCache, basename(dailyCachePath())), join(cache, basename(dailyCachePath())))
}

const allHistoryReady = async () => (await notebookProgress({ all: '' })).all!.ready

it('status answers once the notebook holds its days, as the old way, with progress on stderr and valid JSON on stdout', async () => {
  const { cache, oldCache } = setup()
  const old = cli({ CODEBURN_CACHE_DIR: oldCache }, 'status', '--format', 'json')
  keepDayHistory(oldCache, cache)
  const only = cli({ CODEBURN_ARCHIVE: 'only', CODEBURN_ARCHIVE_STEP_SECONDS: '0' }, 'status', '--format', 'json')
  // Stdout is the one JSON answer, equal to the old way's; the progress went to stderr.
  expect(JSON.parse(only.stdout)).toEqual(JSON.parse(old.stdout))
  expect(only.stdout.trim().split('\n')).toHaveLength(1)
  expect(only.stderr).toMatch(/building the notebook from your logs: today (\d+%|ready), month \d+%/)
  // It did not wait for the older logs: the notebook still lacks them.
  expect(await allHistoryReady()).toBe(false)
  expect((await notebookProgress({ month: firstDay('month') })).month!.ready).toBe(true)
}, 300_000)

it('MCP answers a stored period as the old way and an unstored one with progress, within its wait', async () => {
  await loadPricing()
  const { cache, oldCache } = setup()
  const call = async (server: ReturnType<typeof createServer>, period: string) => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), client.connect(b)])
    const started = performance.now()
    const result = await client.callTool({ name: 'get_usage', arguments: { period } })
    await client.close()
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
    return { content: result.structuredContent as Record<string, unknown>, ms: performance.now() - started }
  }
  vi.stubEnv('CODEBURN_CACHE_DIR', oldCache)
  clearSessionCache()
  const old = {
    today: (await call(createServer({ version: 't' }), 'today')).content,
    last_6_months: (await call(createServer({ version: 't' }), 'last_6_months')).content,
  }
  keepDayHistory(oldCache, cache)
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  process.env.CODEBURN_ARCHIVE = 'only'
  clearSessionCache()
  resetTripwire()

  // Today: answered from its own days, equal to the old way.
  expect((await call(createServer({ version: 't', notebookWaitMs: 60_000 }), 'today')).content).toEqual(old.today)
  expect(await allHistoryReady()).toBe(false)

  // Six months reach the older logs: progress, no totals, back within the wait.
  const server = createServer({ version: 't', notebookWaitMs: 0 })
  const building = await call(server, 'last_6_months')
  expect(building.ms).toBeLessThan(5_000)
  expect(building.content).toMatchObject({ period: 'last_6_months', empty: true, totals: null, breakdown: null })
  const progress = building.content.building as { percent: number; ready: string[] }
  expect(progress.percent).toBeLessThan(100)
  expect(progress.ready).toContain('today')
  expect(progress.ready).not.toContain('last_6_months')

  // The read goes on behind it; a later call takes its answer, equal to the old way.
  let content = building.content
  for (let n = 0; n < 300 && content.building; n++) {
    await new Promise(resolve => setTimeout(resolve, 200))
    content = (await call(server, 'last_6_months')).content
  }
  expect(content).toEqual(old.last_6_months)
  expect(await allHistoryReady()).toBe(true)
  expect(tripwireCounts().oldParse.answer).toBe(0)
}, 300_000)

it('the helper paints a period from its own days on a client that labels it, never writing the day history', async () => {
  const { cache, oldCache } = setup()
  const args = ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize', '--no-timeline']
  const served = { CODEBURN_SERVE_HYDRATION: '1' }
  const old = JSON.parse(cli({ ...served, CODEBURN_CACHE_DIR: oldCache }, ...args).stdout)
  expect(old.hydration).toBeUndefined()
  // No day history yet: its backfill reads a year, which the notebook does not hold.
  const history = join(cache, basename(dailyCachePath()))

  const only = { ...served, CODEBURN_SERVE_PROGRESSIVE: '1', CODEBURN_ARCHIVE: 'only', CODEBURN_ARCHIVE_STEP_SECONDS: '0' }
  const paint = JSON.parse(cli(only, ...args).stdout)
  // Today is the old way's; the rest is labelled as still being indexed, with the notebook's file counts.
  expect(alignNumbers(rounded(old.current), rounded(paint.current))).toEqual(rounded(old.current))
  expect(paint.hydration).toMatchObject({ complete: false })
  expect(paint.hydration.indexedFiles).toBeLessThan(paint.hydration.totalFiles)
  expect(await allHistoryReady()).toBe(false)
  expect(existsSync(history)).toBe(false)

  // A client that does not label a partial answer waits for every day it shows, then gets the old way's payload.
  const whole = JSON.parse(cli({ ...served, CODEBURN_ARCHIVE: 'only', CODEBURN_ARCHIVE_STEP_SECONDS: '0' }, ...args).stdout)
  // Day sums from the notebook's facts may differ from the old way's in the last bit of a float.
  expect(alignNumbers(rounded(old), rounded(whole))).toEqual(rounded(old))
  expect(existsSync(history)).toBe(true)
}, 300_000)

it('a read declared from a day widens itself when what it runs asks for earlier days, so it never answers short', async () => {
  await loadPricing()
  setup()
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  process.env.CODEBURN_ARCHIVE = 'only'
  // Only today's days stored.
  await stepArchive('archive-missing', () => {}, undefined, async () => (await notebookProgress({ today: firstDay('today') })).today!.ready)
  // Declared from today, but it reads all history and swallows the decline: still no answer.
  const read = await withArchiveRead(async () => {
    try { return (await parseAllSessions(undefined, 'all')).length } catch { return -1 }
  }, false, true, true, firstDay('today'))
  expect(read).toEqual({ reason: 'archive-incomplete' })
}, 120_000)

it('the interactive dashboard paints today from its own days with a files line for the rest, drawing nothing over the screen', async () => {
  await loadPricing()
  const { cache, oldCache } = setup()
  const paint = async () => {
    clearSessionCache()
    const { result, deferredFiles } = await assembleDashboardFirstPaint('today', 'all', undefined, undefined, null, null)
    return { today: rounded({ projects: result.filteredProjects, durable: result.initialDurable }), deferredFiles }
  }
  vi.stubEnv('CODEBURN_CACHE_DIR', oldCache)
  const old = await paint()
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  process.env.CODEBURN_ARCHIVE = 'only'
  resetTripwire()
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  setInteractiveScanUI()
  try {
    const only = await paint()
    expect(alignNumbers(old.today, only.today)).toEqual(old.today)
    // The rest is still being read: the banner's files line counts the notebook's logs left.
    expect(only.deferredFiles).toBeGreaterThan(0)
    expect(await allHistoryReady()).toBe(false)
    expect(filesParsedFromSourceCount()).toBeGreaterThan(0)
    expect(stderr.mock.calls.map(([text]) => String(text)).filter(text => text.includes('notebook'))).toEqual([])
  } finally {
    setInteractiveScanUI(false)
    stderr.mockRestore()
  }
  expect(tripwireCounts().oldParse.answer).toBe(0)
}, 300_000)
