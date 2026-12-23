import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { DAILY_CACHE_VERSION, currentTzKey, dailyCachePath, type DailyEntry, type ProviderDaySlice } from '../src/daily-cache.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import type { DateRange, ProjectSummary } from '../src/types.js'

const parseAllSessions = vi.hoisted(() => vi.fn(async (_range: DateRange, _provider?: string, _opts?: unknown): Promise<ProjectSummary[]> => []))

vi.mock('../src/parser.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/parser.js')>()
  return {
    ...mod,
    parseAllSessions,
    isSessionHydrationComplete: vi.fn(() => true),
    sessionHydrationSnapshot: vi.fn(() => ({ complete: true, deferredForFirstPaint: false, indexedFiles: 0, pendingFiles: 0 })),
  }
})

const cursorImportGate = vi.hoisted(() => ({ hold: null as Promise<void> | null }))

vi.mock('../src/cursor-import.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/cursor-import.js')>()
  return {
    ...mod,
    loadCursorImport: vi.fn(async () => {
      const hold = cursorImportGate.hold
      cursorImportGate.hold = null
      if (hold) await hold
      return mod.loadCursorImport()
    }),
  }
})

const linkFailure = vi.hoisted(() => ({ code: undefined as string | undefined }))

vi.mock('fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('fs/promises')>()
  return {
    ...mod,
    link: vi.fn(async (from: string, to: string) => {
      if (linkFailure.code) throw Object.assign(new Error(`${linkFailure.code}: link`), { code: linkFailure.code })
      return mod.link(from, to)
    }),
  }
})

const { buildDurablePeriod, buildMenubarPayloadForRange, getDailyCacheConfigHash } = await import('../src/usage-aggregator.js')
const { buildDashboardHistoryIndex, selectDashboardHistoryIndex } = await import('../src/dashboard.js')
const { filterProjectsByDateRange, isSessionHydrationComplete } = await import('../src/parser.js')

const ROOT = join(tmpdir(), `codeburn-pending-filter-${process.pid}-${Date.now()}`)
// copilot's re-derive contract is newer than 85, so a v85 file owes it one.
const OLD_VERSION = 85

function daysAgo(n: number): string {
  const now = new Date()
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const SETTLED_DAY = daysAgo(20)
const SOURCES_GONE_DAY = daysAgo(60)

function slice(calls: number, cost: number): ProviderDaySlice {
  return { calls, cost, savingsUSD: 0, sessions: 1, inputTokens: 100 * calls, outputTokens: 10 * calls, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function cachedDay(date: string, providers: Record<string, ProviderDaySlice>): DailyEntry {
  const sum = (k: keyof ProviderDaySlice) => Object.values(providers).reduce((s, p) => s + ((p[k] as number | undefined) ?? 0), 0)
  return {
    date, cost: sum('cost'), savingsUSD: 0, calls: sum('calls'), sessions: sum('sessions'),
    inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers,
  }
}

function call(provider: string, timestamp: string, costUSD: number, n: number) {
  return {
    provider, model: provider === 'copilot' ? 'gpt-5' : 'Opus 4.7',
    usage: { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    costUSD, tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard' as const,
    timestamp, bashCommands: [], deduplicationKey: `${provider}-${timestamp}-${n}`,
  }
}

function project(provider: string, date: string, calls: number, costPerCall: number, ts = new Date(`${date}T12:00:00`).toISOString()): ProjectSummary {
  const assistantCalls = Array.from({ length: calls }, (_, i) => call(provider, ts, costPerCall, i))
  const total = calls * costPerCall
  return {
    project: `${provider}-p`, projectPath: `/work/${provider}-p`, totalCostUSD: total, totalApiCalls: calls,
    sessions: [{
      sessionId: `${provider}-${date}`, project: `${provider}-p`, firstTimestamp: ts, lastTimestamp: ts,
      totalCostUSD: total, totalInputTokens: 100 * calls, totalOutputTokens: 10 * calls, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      apiCalls: calls,
      turns: [{ userMessage: 'x', timestamp: ts, sessionId: `${provider}-${date}`, category: 'coding', retries: 0, hasEdits: false, assistantCalls }],
      modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as never, skillBreakdown: {} as never,
    }],
  } as unknown as ProjectSummary
}

// What the session files say now: copilot has 3 calls ($3) on the settled day
// where the old version recorded 10 ($8); its 60-day-old day has no sources.
const sources = (): ProjectSummary[] => [
  project('copilot', SETTLED_DAY, 3, 1),
  project('claude', SETTLED_DAY, 2, 1),
]

async function seedOldCache(version = OLD_VERSION, extra: Record<string, unknown> = {}): Promise<void> {
  await writeFile(join(ROOT, `daily-cache.v${version}.json`), JSON.stringify({
    version,
    savingsConfigHash: getDailyCacheConfigHash(),
    tzKey: currentTzKey(),
    lastComputedDate: daysAgo(1),
    days: [
      cachedDay(SOURCES_GONE_DAY, { copilot: slice(5, 4) }),
      cachedDay(SETTLED_DAY, { copilot: slice(10, 8), claude: slice(2, 2) }),
    ],
    complete: true,
    watermarkTrusted: true,
    ...extra,
  }))
}

const lifetime = () => getDateRange('lifetime')
const parsedProviders = () => parseAllSessions.mock.calls.map(([, provider]) => provider ?? 'all')

async function copilotLifetime() {
  const d = await buildDurablePeriod(lifetime(), { provider: 'copilot' })
  return { calls: d.data.calls, cost: d.data.cost }
}

beforeAll(async () => {
  await loadPricing()
})

beforeEach(async () => {
  process.env['CODEBURN_CACHE_DIR'] = ROOT
  await rm(ROOT, { recursive: true, force: true })
  await mkdir(ROOT, { recursive: true })
  parseAllSessions.mockReset()
  parseAllSessions.mockImplementation(async (range, provider = 'all') =>
    filterProjectsByDateRange(sources(), range).filter(p => provider === 'all' || p.sessions[0]!.turns[0]!.assistantCalls[0]!.provider === provider))
})

afterEach(async () => {
  linkFailure.code = undefined
  await rm(ROOT, { recursive: true, force: true })
})

describe('provider-filtered reads of a provider pending re-derive', () => {
  it('report --provider copilot as the first command serves the re-derived days', async () => {
    await seedOldCache()
    // 3 re-derived calls on the settled day + 5 carried on the day with no sources.
    expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
    const cache = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))
    expect(cache.pendingRederive).toContain('copilot')
  })

  it('status --format menubar-json --provider copilot serves the re-derived headline and history', async () => {
    await seedOldCache()
    const payload = await buildMenubarPayloadForRange(lifetime(), { provider: 'copilot', optimize: false, timeline: false })
    expect(payload.current.calls).toBe(8)
    expect(payload.current.cost).toBeCloseTo(7, 9)
    const settled = payload.history.daily.find(d => d.date === SETTLED_DAY)
    expect(settled?.calls).toBe(3)
    expect(settled?.cost).toBeCloseTo(3, 9)
    const today = await buildMenubarPayloadForRange(getDateRange('today'), { provider: 'copilot', optimize: false, timeline: false })
    expect(today.history.daily.find(d => d.date === SETTLED_DAY)?.calls).toBe(3)
  })

  it('the provider-scoped dashboard index serves the re-derived days', async () => {
    await seedOldCache()
    const index = await buildDashboardHistoryIndex('copilot', [], [])
    const { durable } = selectDashboardHistoryIndex(index, 'lifetime')
    expect(durable.calls).toBe(8)
    expect(durable.cost).toBeCloseTo(7, 9)
  })

  it('prints the same copilot figures as a full report does', async () => {
    await seedOldCache()
    const filteredFirst = await copilotLifetime()
    await buildDurablePeriod(lifetime(), { provider: 'all' })
    expect(await copilotLifetime()).toEqual(filteredFirst)
  })

  it('a filtered command then a full report leaves the same cache and totals as a full report alone', async () => {
    await seedOldCache()
    await copilotLifetime()
    const afterFiltered = await buildDurablePeriod(lifetime(), { provider: 'all' })
    const fileAfterFiltered = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))

    await rm(ROOT, { recursive: true, force: true })
    await mkdir(ROOT, { recursive: true })
    await seedOldCache()
    const fullAlone = await buildDurablePeriod(lifetime(), { provider: 'all' })
    const fileFullAlone = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))

    expect({ calls: afterFiltered.data.calls, cost: afterFiltered.data.cost }).toEqual({ calls: fullAlone.data.calls, cost: fullAlone.data.cost })
    expect(fileAfterFiltered.days).toEqual(fileFullAlone.days)
    expect(fileAfterFiltered.pendingRederive).toEqual(fileFullAlone.pendingRederive)
    expect(fileAfterFiltered.complete).toBe(fileFullAlone.complete)
  })

  it('keeps the carried day of a pending provider whose sources are gone', async () => {
    await seedOldCache()
    await copilotLifetime()
    const cache = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))
    const gone = cache.days.find((d: DailyEntry) => d.date === SOURCES_GONE_DAY)
    expect(gone.providers.copilot.calls).toBe(5)
    expect(gone.carried).toBe(true)
  })

  it('two independent module instances re-deriving at once leave a whole file', async () => {
    await seedOldCache()
    vi.resetModules()
    const other = await import('../src/usage-aggregator.js')
    await Promise.all([
      copilotLifetime(),
      other.buildDurablePeriod(lifetime(), { provider: 'all' }),
      other.buildDurablePeriod(lifetime(), { provider: 'copilot' }),
    ])
    const cache = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))
    expect(cache.version).toBe(DAILY_CACHE_VERSION)
    expect(cache.pendingRederive).toBeUndefined()
    expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
  })

  for (const code of [undefined, 'EPERM', 'ENOTSUP']) {
    it(`a filtered read that started adopting before a full report finished does not put the old days back${code ? `, with hard links failing ${code}` : ''}`, { timeout: 30_000 }, async () => {
      await seedOldCache()
      linkFailure.code = code
      let release!: () => void
      cursorImportGate.hold = new Promise(r => { release = r })
      const filtered = copilotLifetime()
      await vi.waitFor(() => expect(cursorImportGate.hold).toBeNull(), { timeout: 10_000 })
      await buildDurablePeriod(lifetime(), { provider: 'all' })
      const finished = await readFile(dailyCachePath(), 'utf-8')
      expect(JSON.parse(finished).pendingRederive).toBeUndefined()
      release()
      expect(await filtered).toEqual({ calls: 8, cost: 7 })
      expect(await readFile(dailyCachePath(), 'utf-8')).toBe(finished)
    })
  }

  it('a filtered read that started adopting over an unreadable file does not replace the full report\'s repair', { timeout: 30_000 }, async () => {
    await seedOldCache()
    await writeFile(dailyCachePath(), '{"version":')
    let release!: () => void
    cursorImportGate.hold = new Promise(r => { release = r })
    const filtered = copilotLifetime()
    await vi.waitFor(() => expect(cursorImportGate.hold).toBeNull(), { timeout: 10_000 })
    await buildDurablePeriod(lifetime(), { provider: 'all' })
    const repaired = await readFile(dailyCachePath(), 'utf-8')
    expect(JSON.parse(repaired).pendingRederive).toBeUndefined()
    release()
    expect(await filtered).toEqual({ calls: 8, cost: 7 })
    expect(await readFile(dailyCachePath(), 'utf-8')).toBe(repaired)
  })

  for (const code of ['EPERM', 'ENOTSUP']) {
    it(`with hard links failing ${code}, filtered reads serve the adoption unsaved and the next full report saves`, { timeout: 30_000 }, async () => {
      await seedOldCache()
      linkFailure.code = code
      for (let i = 0; i < 3; i++) expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
      await expect(stat(dailyCachePath())).rejects.toMatchObject({ code: 'ENOENT' })
      await buildDurablePeriod(lifetime(), { provider: 'all' })
      const saved = JSON.parse(await readFile(dailyCachePath(), 'utf-8'))
      expect([saved.version, saved.pendingRederive, saved.complete]).toEqual([DAILY_CACHE_VERSION, undefined, true])
      expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
      expect((await readdir(ROOT)).filter(name => name.endsWith('.tmp'))).toEqual([])
    })
  }

  it('parses only the pending provider, never every provider', async () => {
    await seedOldCache()
    for (let i = 0; i < 5; i++) await copilotLifetime()
    expect(parsedProviders()).toEqual(Array(10).fill('copilot'))
  })

  it('a partial session parse still serves the provider\'s fresh days, with no all-provider parse', async () => {
    await seedOldCache()
    vi.mocked(isSessionHydrationComplete).mockReturnValue(false)
    try {
      for (let i = 0; i < 5; i++) expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
      expect(parsedProviders()).not.toContain('all')
    } finally {
      vi.mocked(isSessionHydrationComplete).mockReturnValue(true)
    }
  })

  it('an all-provider parse that throws does not change the filtered figures', async () => {
    await seedOldCache()
    parseAllSessions.mockImplementation(async (range, provider = 'all') => {
      if (provider === 'all') throw new Error('unreadable')
      return filterProjectsByDateRange(sources(), range).filter(p => p.sessions[0]!.turns[0]!.assistantCalls[0]!.provider === provider)
    })
    expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
  })

  it('a current-version cache that still lists a pending provider: filtered and full reads re-derive it', async () => {
    await seedOldCache(DAILY_CACHE_VERSION, { pendingRederive: ['copilot'] })
    expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
    await buildDurablePeriod(lifetime(), { provider: 'all' })
    expect(JSON.parse(await readFile(dailyCachePath(), 'utf-8')).pendingRederive).toBeUndefined()
    parseAllSessions.mockClear()
    expect(await copilotLifetime()).toEqual({ calls: 8, cost: 7 })
    expect(parsedProviders()).toEqual(['copilot'])
  })

  it('a filtered command for a provider that is not pending parses only that provider', async () => {
    await seedOldCache()
    await buildDurablePeriod(lifetime(), { provider: 'claude' })
    expect(parsedProviders()).toEqual(['claude'])
  })

  it('a cache with nothing pending takes the same path: one provider parse, no write', async () => {
    await seedOldCache(DAILY_CACHE_VERSION)
    const path = dailyCachePath()
    const before = { text: await readFile(path, 'utf-8'), mtimeMs: (await stat(path)).mtimeMs }
    await new Promise(r => setTimeout(r, 20))
    await copilotLifetime()
    expect(parsedProviders()).toEqual(['copilot'])
    expect(await readFile(path, 'utf-8')).toBe(before.text)
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs)
  })
})

describe('provider-filtered reads of a pending provider after a time-zone change', () => {
  const zoneDate = (iso: string, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
  const periods = ['lifetime', '30days', 'month', 'today'] as const

  async function copilotFigures() {
    const out: Record<string, { calls: number; cost: number }> = {}
    for (const period of periods) {
      const d = await buildDurablePeriod(getDateRange(period), { provider: 'copilot' })
      out[period] = { calls: d.data.calls, cost: d.data.cost }
    }
    return out
  }

  async function filteredAndFull(oldTz: string, ts: string) {
    const old = zoneDate(ts, oldTz)
    expect(old).not.toBe(zoneDate(ts, currentTzKey()))
    const seed = () => seedOldCache(OLD_VERSION, {
      tzKey: oldTz,
      days: [cachedDay(SOURCES_GONE_DAY, { copilot: slice(5, 4) }), cachedDay(old, { copilot: slice(10, 8) })],
    })
    parseAllSessions.mockImplementation(async (range, provider = 'all') =>
      filterProjectsByDateRange([project('copilot', '', 3, 1, ts)], range).filter(() => provider === 'all' || provider === 'copilot'))
    await seed()
    const filtered = await copilotFigures()
    await rm(ROOT, { recursive: true, force: true })
    await mkdir(ROOT, { recursive: true })
    await seed()
    await buildDurablePeriod(lifetime(), { provider: 'all' })
    return { filtered, full: await copilotFigures() }
  }

  it('a zone ahead of the machine: filtered figures equal the full report in every period', async () => {
    const oldTz = currentTzKey() === 'Pacific/Kiritimati' ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati'
    const now = new Date()
    const ts = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 20, 12)).toISOString()
    const { filtered, full } = await filteredAndFull(oldTz, ts)
    expect(filtered).toEqual(full)
  })

  it('a zone behind the machine, the call early today: filtered figures equal the full report in every period', async () => {
    const oldTz = currentTzKey() === 'Pacific/Pago_Pago' ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago'
    const now = new Date()
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const ts = new Date(midnight + Math.min(60_000, Math.max(0, now.getTime() - midnight - 1000))).toISOString()
    const { filtered, full } = await filteredAndFull(oldTz, ts)
    expect(filtered).toEqual(full)
  })

  for (const sameConfig of [true, false]) {
    it(`a provider that is not pending, zone behind${sameConfig ? '' : ' and savings config changed'}: filtered figures equal the full report, two more provider parses and no write`, async () => {
      const oldTz = currentTzKey() === 'Pacific/Pago_Pago' ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago'
      const now = new Date()
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      const ts = new Date(midnight + Math.min(60_000, Math.max(0, now.getTime() - midnight - 1000))).toISOString()
      const old = zoneDate(ts, oldTz)
      const seed = async () => {
        await rm(ROOT, { recursive: true, force: true })
        await mkdir(ROOT, { recursive: true })
        await seedOldCache(DAILY_CACHE_VERSION, {
          tzKey: oldTz,
          ...(sameConfig ? {} : { savingsConfigHash: 'other-config' }),
          days: [cachedDay(SOURCES_GONE_DAY, { claude: slice(5, 4) }), cachedDay(old, { claude: slice(2, 2) })],
        })
      }
      parseAllSessions.mockImplementation(async (range, provider = 'all') =>
        filterProjectsByDateRange([project('claude', '', 2, 1, ts)], range).filter(() => provider === 'all' || provider === 'claude'))
      const figures = async () => {
        const out: Record<string, { calls: number; cost: number }> = {}
        for (const period of periods) {
          const d = await buildDurablePeriod(getDateRange(period), { provider: 'claude' })
          out[period] = { calls: d.data.calls, cost: d.data.cost }
        }
        return out
      }
      await seed()
      const path = dailyCachePath()
      const before = await readFile(path, 'utf-8')
      parseAllSessions.mockClear()
      await buildDurablePeriod(lifetime(), { provider: 'claude' })
      expect(parsedProviders()).toEqual(['claude', 'claude', 'claude'])
      expect(await readFile(path, 'utf-8')).toBe(before)
      const filtered = await figures()
      await seed()
      await buildDurablePeriod(lifetime(), { provider: 'all' })
      expect(filtered).toEqual(await figures())
    })
  }
})

describe('copilot days after a store compaction row stopped forming its own turn', () => {
  // The last version that counted the row as a turn: 2 coding turns where the
  // rebuilt day has 1, with the same calls and cost.
  const seedPreFix = async (version = 90) => {
    const coding = (turns: number) => ({ coding: { turns, cost: 3, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } })
    const day = cachedDay(SETTLED_DAY, { copilot: { ...slice(3, 3), categories: coding(2) }, claude: slice(2, 2) })
    await seedOldCache(version, { days: [{ ...day, categories: coding(2) }] })
  }
  const codingTurns = (categories: Array<{ rawCategory?: string; turns: number }>) => categories.find(c => c.rawCategory === 'coding')?.turns

  it('a report filtered to copilot, run first, serves the rebuilt turn counts with calls and cost unchanged', async () => {
    await seedPreFix()
    const d = await buildDurablePeriod(lifetime(), { provider: 'copilot' })
    expect([d.data.calls, d.data.cost, codingTurns(d.data.categories)]).toEqual([3, 3, 1])
    const payload = await buildMenubarPayloadForRange(lifetime(), { provider: 'copilot', optimize: false, timeline: false })
    expect(payload.current.calls).toBe(3)
    expect(codingTurns(payload.current.topActivities)).toBe(1)
  })

  it('a full report rebuilds the saved day with calls and cost unchanged', async () => {
    await seedPreFix()
    await buildDurablePeriod(lifetime(), { provider: 'all' })
    const saved = JSON.parse(await readFile(dailyCachePath(), 'utf-8')).days.find((d: DailyEntry) => d.date === SETTLED_DAY)
    expect(saved.providers.copilot).toMatchObject({ calls: 3, cost: 3, categories: { coding: { turns: 1 } } })
  })
})
