import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import {
  DAILY_CACHE_VERSION,
  currentTzKey,
  ensureCacheHydrated,
  loadDailyCache,
  toDateString,
  type DailyEntry,
} from '../src/daily-cache.js'

// One below the current version, so this pins the ADJACENT-version case: v20
// is the SHIPPED predecessor (#1040, codex model attribution), and its days
// must be re-derived rather than adopted as finalized under a number that now
// means different accounting. Anything below MIN_SUPPORTED_VERSION is
// untrusted, which is what makes the re-derivation global rather than
// provider-scoped.
const PRE_FIX_DAILY_VERSION = 20
const cacheRoot = join(tmpdir(), `codeburn-daily-rederive-${process.pid}-${Date.now()}`)

function day(date: string, cost: number): DailyEntry {
  return {
    date,
    cost,
    savingsUSD: 0,
    calls: 1,
    sessions: 1,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 0,
    editTurns: 0,
    oneShotTurns: 0,
    models: {
      'Grok Build': {
        calls: 1,
        cost,
        savingsUSD: 0,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
      },
    },
    categories: {},
    providers: {
      grok: {
        calls: 1,
        cost,
        savingsUSD: 0,
        sessions: 1,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
      },
    },
  }
}

beforeEach(async () => {
  process.env['CODEBURN_CACHE_DIR'] = cacheRoot
  await rm(cacheRoot, { recursive: true, force: true })
  await mkdir(cacheRoot, { recursive: true })
})

afterEach(async () => {
  await rm(cacheRoot, { recursive: true, force: true })
})

// Raising MIN_SUPPORTED_VERSION re-derives EVERY day from EVERY provider - the
// daily cache has no per-provider invalidation. Which provider the seeded day
// belongs to is incidental; the mechanism under test is version-wide.
describe('daily-cache re-derivation on a DAILY_CACHE_VERSION bump', () => {
  it('re-derives a day from a below-minimum v20 cache while preserving the old file', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const oldPath = join(cacheRoot, `daily-cache.v${PRE_FIX_DAILY_VERSION}.json`)
    const oldCache = {
      version: PRE_FIX_DAILY_VERSION,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [day(date, 99)],
      complete: true,
      watermarkTrusted: true,
    }
    await writeFile(oldPath, JSON.stringify(oldCache))

    let parseCount = 0
    const corrected = day(date, 2)
    const hydrated = await ensureCacheHydrated(
      async () => {
        parseCount++
        return []
      },
      () => [corrected],
      'cfg',
      () => true,
    )

    const refreshedDay = hydrated.days.find(entry => entry.date === date)
    expect(parseCount).toBe(1)
    expect(refreshedDay?.providers.grok?.cost).toBe(2)
    expect(refreshedDay?.cost).toBe(2)
    expect(JSON.parse(await readFile(oldPath, 'utf8'))).toEqual(oldCache)
  })
})

// v30 is claimed by two open branches at once: this one and #1132. A v30 file
// on disk therefore carries UNKNOWN accounting, so adopting it as the
// finalized base would serve #1132's numbers under this branch's contract.
describe('daily-cache adoption of a v30 file written under a different accounting', () => {
  it('carries its days forward but never adopts it as the finalized base', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const foreign = day(date, 42)
    foreign.providers = {
      hermes: {
        calls: 1,
        cost: 42,
        savingsUSD: 0,
        sessions: 1,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
      },
    }
    await writeFile(
      join(cacheRoot, 'daily-cache.v30.json'),
      JSON.stringify({
        version: 30,
        savingsConfigHash: 'cfg',
        tzKey: currentTzKey(),
        lastComputedDate: yesterday,
        days: [foreign],
        complete: true,
        watermarkTrusted: true,
      }),
    )

    const loaded = await loadDailyCache()

    expect(loaded.version).toBe(DAILY_CACHE_VERSION)
    // A v30 candidate must not satisfy same-version adoption, so its trust
    // markers cannot survive migration to the current cache version.
    expect(loaded.complete).toBe(false)
    expect(loaded.watermarkTrusted).toBe(false)
    const carried = loaded.days.find(entry => entry.date === date)
    expect(carried?.carried).toBe(true)
    expect(loaded.pendingRederive).toContain('hermes')
    expect(loaded.pendingRederive).toContain('dsh')
  })
})

describe('cursor-agent re-derive after Cursor IDE chats moved to cursor (v73)', () => {
  function withSlices(date: string, providers: Record<string, number>): DailyEntry {
    const entry = day(date, 0)
    entry.providers = {}
    entry.models = {}
    entry.calls = 0
    for (const [name, cost] of Object.entries(providers)) {
      entry.providers[name] = { ...day(date, cost).providers.grok! }
      entry.cost += cost
      entry.calls += 1
    }
    return entry
  }

  it('drops the old cursor-agent slice only where the fresh parse has a cursor slice instead', async () => {
    const moved = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const pruned = toDateString(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v72.json'), JSON.stringify({
      version: 72,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [withSlices(moved, { 'cursor-agent': 5, claude: 1 }), withSlices(pruned, { 'cursor-agent': 3, claude: 1 })],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(
      async () => [],
      () => [withSlices(moved, { cursor: 2, claude: 1 }), withSlices(pruned, { claude: 1 })],
      'cfg',
      () => true,
    )

    const movedDay = hydrated.days.find(entry => entry.date === moved)!
    expect(movedDay.providers['cursor-agent']).toBeUndefined()
    expect(movedDay.providers.cursor?.cost).toBe(2)
    expect(movedDay.cost).toBe(3)
    const prunedDay = hydrated.days.find(entry => entry.date === pruned)!
    expect(prunedDay.providers['cursor-agent']?.cost).toBe(3)
    expect(prunedDay.cost).toBe(4)
  })
})

describe('copilot re-derive after chat-session twins moved to the agent host (v75)', () => {
  it('replaces a settled copilot slice with fewer fresh calls and leaves other providers alone', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const slice = (calls: number, cost: number) => ({ ...day(settled, cost).providers.grok!, calls })
    const entry = (copilotCalls: number, copilotCost: number): DailyEntry => ({
      ...day(settled, copilotCost + 1),
      calls: copilotCalls + 1,
      providers: { copilot: slice(copilotCalls, copilotCost), claude: slice(1, 1) },
      models: {},
    })
    await writeFile(join(cacheRoot, 'daily-cache.v74.json'), JSON.stringify({
      version: 74,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(5, 9)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(3, 4)], 'cfg', () => true)

    const settledDay = hydrated.days.find(d => d.date === settled)!
    expect(settledDay.providers.copilot).toMatchObject({ calls: 3, cost: 4 })
    expect(settledDay.providers.claude).toMatchObject({ calls: 1, cost: 1 })
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('re-derive after the November provider fixes (v79)', () => {
  const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
  const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
  const slice = (calls: number) => ({ ...day(settled, calls).providers.grok!, calls })
  const entry = (date: string, providers: DailyEntry['providers']): DailyEntry => ({
    ...day(date, 0),
    cost: Object.values(providers).reduce((sum, s) => sum + s.cost, 0),
    calls: Object.values(providers).reduce((sum, s) => sum + s.calls, 0),
    providers,
    models: {},
  })
  const seedV78 = (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v78.json'), JSON.stringify({
    version: 78,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: yesterday,
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('lets a settled day shrink for the providers whose calls left it, and guards the rest', async () => {
    const providers = ['codex', 'copilot', 'cursor', 'goose', 'quickdesk']
    await seedV78([entry(settled, Object.fromEntries([...providers, 'claude'].map(p => [p, slice(5)])))])

    const hydrated = await ensureCacheHydrated(
      async () => [],
      () => [entry(settled, Object.fromEntries([...providers, 'claude'].map(p => [p, slice(3)])))],
      'cfg',
      () => true,
    )

    const settledDay = hydrated.days.find(d => d.date === settled)!
    for (const p of providers) expect(settledDay.providers[p]?.calls, p).toBe(3)
    expect(settledDay.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })

  const daysAgo = (n: number) => toDateString(new Date(Date.now() - n * 24 * 60 * 60 * 1000))
  const hydrate = (fresh: DailyEntry[]) => ensureCacheHydrated(async () => [], () => fresh, 'cfg', () => true)
  const providerOn = (days: DailyEntry[], date: string, provider: string) => days.find(d => d.date === date)?.providers[provider]

  it('drops a codex day the pings emptied inside the fresh span and carries pruned days before it', async () => {
    await seedV78([
      entry(daysAgo(14), { codex: slice(4), claude: slice(1) }),
      entry(daysAgo(12), { codex: slice(6) }),
      entry(daysAgo(10), { codex: slice(2), claude: slice(1) }),
    ])

    const hydrated = await hydrate([entry(daysAgo(12), { codex: slice(6) }), entry(daysAgo(10), { claude: slice(1) })])

    expect(providerOn(hydrated.days, daysAgo(14), 'codex')?.calls).toBe(4)
    expect(providerOn(hydrated.days, daysAgo(10), 'codex')).toBeUndefined()
    expect(hydrated.days.find(d => d.date === daysAgo(10))!.calls).toBe(1)
  })

  it('moves a goose session across midnight once and drops a superseded quickdesk estimate', async () => {
    await seedV78([
      entry(daysAgo(12), { quickdesk: slice(1) }),
      entry(daysAgo(10), { goose: slice(1), quickdesk: slice(2), claude: slice(1) }),
    ])

    const hydrated = await hydrate([
      entry(daysAgo(12), { quickdesk: slice(1) }),
      entry(daysAgo(11), { goose: slice(1) }),
      entry(daysAgo(10), { claude: slice(1) }),
    ])

    const gooseCalls = hydrated.days.reduce((sum, d) => sum + (d.providers.goose?.calls ?? 0), 0)
    expect(gooseCalls).toBe(1)
    expect(providerOn(hydrated.days, daysAgo(11), 'goose')?.calls).toBe(1)
    expect(providerOn(hydrated.days, daysAgo(10), 'quickdesk')).toBeUndefined()
    expect(providerOn(hydrated.days, daysAgo(10), 'claude')?.calls).toBe(1)
  })

  it('still carries a vanished slice of a provider that is not pending', async () => {
    await seedV78([entry(daysAgo(12), { claude: slice(3) }), entry(daysAgo(10), { claude: slice(2), codex: slice(1) })])

    const hydrated = await hydrate([entry(daysAgo(12), { claude: slice(3) }), entry(daysAgo(10), { codex: slice(1) })])

    expect(providerOn(hydrated.days, daysAgo(10), 'claude')?.calls).toBe(2)
  })

  it('keeps every carried row of a pending provider the fresh parse has no rows for', async () => {
    await seedV78([entry(daysAgo(12), { codex: slice(3), claude: slice(1) }), entry(daysAgo(10), { codex: slice(2), claude: slice(1) })])

    const hydrated = await hydrate([entry(daysAgo(12), { claude: slice(1) }), entry(daysAgo(10), { claude: slice(1) })])

    expect(providerOn(hydrated.days, daysAgo(12), 'codex')?.calls).toBe(3)
    expect(providerOn(hydrated.days, daysAgo(10), 'codex')?.calls).toBe(2)
  })

  it('changes nothing on a second hydration after the entitlement is spent', async () => {
    const modelled = (calls: number) => ({
      ...slice(calls),
      models: { m: { calls, cost: calls, savingsUSD: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 } },
    })
    const modelledEntry = (date: string, providers: DailyEntry['providers']): DailyEntry => {
      const e = entry(date, providers)
      e.inputTokens = Object.values(providers).reduce((sum, p) => sum + (p.inputTokens ?? 0), 0)
      e.outputTokens = Object.values(providers).reduce((sum, p) => sum + (p.outputTokens ?? 0), 0)
      e.cacheReadTokens = Object.values(providers).reduce((sum, p) => sum + (p.cacheReadTokens ?? 0), 0)
      e.models = { m: { calls: e.calls, cost: e.cost, savingsUSD: 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, cacheReadTokens: e.cacheReadTokens, cacheWriteTokens: 0 } }
      return e
    }
    await seedV78([
      modelledEntry(daysAgo(12), { codex: modelled(6) }),
      modelledEntry(daysAgo(10), { codex: modelled(2), claude: modelled(1) }),
    ])
    const fresh = [modelledEntry(daysAgo(12), { codex: modelled(6) }), modelledEntry(daysAgo(10), { claude: modelled(1) })]

    const first = await hydrate(fresh)
    expect(first.pendingRederive).toBeUndefined()
    expect(providerOn(first.days, daysAgo(10), 'codex')).toBeUndefined()
    const second = await ensureCacheHydrated(async () => [], () => fresh, 'cfg', () => true)
    expect(second.days).toEqual(first.days)
    expect(second.pendingRederive).toBeUndefined()
    expect(JSON.parse(await readFile(join(cacheRoot, `daily-cache.v${DAILY_CACHE_VERSION}.json`), 'utf-8')).days).toEqual(first.days)
  })
})

describe('pi and omp re-derive after forks stopped counting copied history (v83)', () => {
  it('lets a settled pi or omp day shrink to the fresh call count, and guards the rest', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const slice = (calls: number) => ({ ...day(settled, calls).providers.grok!, calls })
    const entry = (calls: number): DailyEntry => ({
      ...day(settled, 3 * calls),
      calls: 3 * calls,
      providers: { pi: slice(calls), omp: slice(calls), claude: slice(calls) },
      models: {},
    })
    await writeFile(join(cacheRoot, 'daily-cache.v82.json'), JSON.stringify({
      version: 82,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(5)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(3)], 'cfg', () => true)

    const settledDay = hydrated.days.find(d => d.date === settled)!
    expect(settledDay.providers.pi?.calls).toBe(3)
    expect(settledDay.providers.omp?.calls).toBe(3)
    expect(settledDay.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('copilot re-derives after the events of one API call became one call (v86)', () => {
  it('lets a settled copilot day shrink to the fresh call count, and guards the rest', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const slice = (calls: number) => ({ ...day(settled, calls).providers.grok!, calls })
    const entry = (calls: number): DailyEntry => ({
      ...day(settled, 2 * calls),
      calls: 2 * calls,
      providers: { copilot: slice(calls), claude: slice(calls) },
      models: {},
    })
    await writeFile(join(cacheRoot, 'daily-cache.v85.json'), JSON.stringify({
      version: 85,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(5)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(3)], 'cfg', () => true)

    const settledDay = hydrated.days.find(d => d.date === settled)!
    expect(settledDay.providers.copilot?.calls).toBe(3)
    expect(settledDay.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('antigravity re-derives after failed prompts became calls and folders came from steps (v89)', () => {
  it('lets a settled antigravity day take the fresh call count, and guards the rest', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const slice = (calls: number) => ({ ...day(settled, calls).providers.grok!, calls })
    const entry = (calls: number): DailyEntry => ({
      ...day(settled, 2 * calls),
      calls: 2 * calls,
      providers: { antigravity: slice(calls), claude: slice(calls) },
      models: {},
    })
    await writeFile(join(cacheRoot, 'daily-cache.v88.json'), JSON.stringify({
      version: 88,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(5)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(3)], 'cfg', () => true)

    const settledDay = hydrated.days.find(d => d.date === settled)!
    expect(settledDay.providers.antigravity?.calls).toBe(3)
    expect(settledDay.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('copilot days are rebuilt when CLI calls gained their tool steps (v90)', () => {
  it('replaces a settled copilot day\'s categories and turn counts, with calls, tokens and cost unchanged', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const entry = (category: string, editTurns: number, oneShotTurns: number): DailyEntry => {
      const base = day(settled, 4)
      const slice = { ...base.providers.grok!, calls: 3, editTurns, oneShotTurns, categories: { [category]: { turns: 2, cost: 4, editTurns, oneShotTurns } } }
      return { ...base, calls: 3, editTurns, oneShotTurns, providers: { copilot: slice }, categories: { [category]: { turns: 2, cost: 4, editTurns, oneShotTurns } } } as DailyEntry
    }
    await writeFile(join(cacheRoot, 'daily-cache.v89.json'), JSON.stringify({
      version: 89,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry('exploration', 0, 0)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry('coding', 2, 1)], 'cfg', () => true)

    const rebuilt = hydrated.days.find(d => d.date === settled)!
    expect(rebuilt.providers.copilot?.categories).toEqual({ coding: { turns: 2, cost: 4, editTurns: 2, oneShotTurns: 1 } })
    expect([rebuilt.providers.copilot?.editTurns, rebuilt.providers.copilot?.oneShotTurns]).toEqual([2, 1])
    expect([rebuilt.calls, rebuilt.cost, rebuilt.inputTokens, rebuilt.outputTokens]).toEqual([3, 4, 100, 20])
    expect(rebuilt.carried).toBeUndefined()
  })
})

describe('copilot days are rebuilt when a store compaction row stopped forming its own turn (v91)', () => {
  it('replaces a settled copilot day\'s turn counts, with calls, tokens and cost unchanged', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const entry = (turns: number): DailyEntry => {
      const base = day(settled, 4)
      const categories = { coding: { turns, cost: 4, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } }
      return { ...base, calls: 3, providers: { copilot: { ...base.providers.grok!, calls: 3, categories } }, categories } as DailyEntry
    }
    await writeFile(join(cacheRoot, 'daily-cache.v90.json'), JSON.stringify({
      version: 90,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(3)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(2)], 'cfg', () => true)

    const rebuilt = hydrated.days.find(d => d.date === settled)!
    expect(rebuilt.providers.copilot?.categories?.coding?.turns).toBe(2)
    expect([rebuilt.calls, rebuilt.cost, rebuilt.inputTokens, rebuilt.outputTokens]).toEqual([3, 4, 100, 20])
    expect(rebuilt.carried).toBeUndefined()
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('goose re-derives after per-row ledger calls (v93)', () => {
  it('lets a settled goose day shrink to the fresh call count, and guards the rest', async () => {
    const settled = toDateString(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const slice = (calls: number) => ({ ...day(settled, calls).providers.grok!, calls })
    const entry = (calls: number): DailyEntry => ({
      ...day(settled, 2 * calls),
      calls: 2 * calls,
      providers: { goose: slice(calls), claude: slice(calls) },
      models: {},
    })
    await writeFile(join(cacheRoot, 'daily-cache.v92.json'), JSON.stringify({
      version: 92,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [entry(5)],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [entry(3)], 'cfg', () => true)

    const settledDay = hydrated.days.find(d => d.date === settled)!
    expect(settledDay.providers.goose?.calls).toBe(3)
    expect(settledDay.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('speed id prices re-derive from a v93 cache (v94)', () => {
  it('re-derives a settled day a v93 build priced, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v93.json'), JSON.stringify({
      version: 93,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [day(date, 99)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 2)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(2)
  })
})

describe('Windows Claude Desktop folders re-derive from a v94 cache (v95)', () => {
  it('re-derives a settled day a v94 build saved without them, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v94.json'), JSON.stringify({
      version: 94,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [day(date, 1)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 2)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(2)
  })
})

describe('tagged model ids re-derive from a v95 cache (v96)', () => {
  it('re-derives a settled day a v95 build priced, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v95.json'), JSON.stringify({
      version: 95,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [day(date, 3)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(1)
  })
})

describe('Claude ledger rows count once across Desktop roots (v97)', () => {
  const claudeDay = (date: string, calls: number): DailyEntry => {
    const base = day(date, calls)
    return { ...base, calls, providers: { claude: { ...base.providers.grok!, calls } }, models: {} }
  }
  const writeV96 = async (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v96.json'), JSON.stringify({
    version: 96,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a recent day a v96 build saved with a doubled ledger row', async () => {
    const recent = toDateString(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000))
    await writeV96([claudeDay(recent, 2)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [claudeDay(recent, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === recent)?.providers.claude?.calls).toBe(1)
  }, 30_000)

  it('keeps every call of a settled day whose transcripts are gone', async () => {
    const settled = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV96([claudeDay(settled, 5)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [claudeDay(settled, 3)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === settled)?.providers.claude?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  }, 30_000)
})

describe('speed-id settings and estimated marks re-derive from a v101 cache (v102)', () => {
  it('re-derives a settled day a v101 build priced, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    const yesterday = toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v101.json'), JSON.stringify({
      version: 101,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: yesterday,
      days: [day(date, 3)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(1)
  })
})

describe('named Kimi Code models re-derive from a v106 cache (v107)', () => {
  const writeV106 = (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v106.json'), JSON.stringify({
    version: 106,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a settled day a v106 build saved as kimicode-unknown at $0, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    await writeV106([day(date, 0)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(1)
  })

  it('keeps the saved cost of a settled day whose wires are gone', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV106([day(date, 3)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(3)
  })
})

describe('a Claude message saved under two sessions re-derives from a v108 cache (v109)', () => {
  const claudeDay = (date: string, calls: number): DailyEntry => {
    const entry = day(date, calls)
    return { ...entry, calls, providers: { claude: { ...entry.providers['grok']!, calls } } }
  }
  const rederived = async (daysAgo: number) => {
    const date = toDateString(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000))
    await writeFile(join(cacheRoot, 'daily-cache.v108.json'), JSON.stringify({
      version: 108,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      days: [claudeDay(date, 2)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [claudeDay(date, 1)], 'cfg', () => true)
    return hydrated.days.find(entry => entry.date === date)?.calls
  }

  it('drops the second count from a day of the last week', async () => {
    expect(await rederived(3)).toBe(1)
  })

  it('keeps an older day as saved, since its transcripts may be partly gone', async () => {
    expect(await rederived(20)).toBe(2)
  })
})

describe('OpenCode activity re-derives from a v109 cache (v111)', () => {
  it('replaces the category of a saved day and keeps its calls', async () => {
    const date = toDateString(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000))
    const opencodeDay = (category: string): DailyEntry => {
      const entry = day(date, 1)
      return {
        ...entry,
        categories: { [category]: { turns: 1, cost: 1, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } },
        providers: { opencode: entry.providers['grok']! },
      }
    }
    await writeFile(join(cacheRoot, 'daily-cache.v109.json'), JSON.stringify({
      version: 109,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      days: [opencodeDay('conversation')],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [opencodeDay('exploration')], 'cfg', () => true)
    const saved = hydrated.days.find(entry => entry.date === date)
    expect(Object.keys(saved?.categories ?? {})).toEqual(['exploration'])
    expect(saved?.calls).toBe(1)
  })
})

describe('Copilot days re-derive from a v111 cache (v112)', () => {
  const copilotDay = (date: string, calls: number): DailyEntry => {
    const entry = day(date, 1)
    return { ...entry, calls, providers: { copilot: { ...entry.providers['grok']!, calls } } }
  }
  const writeV111 = (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v111.json'), JSON.stringify({
    version: 111,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))
  const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))

  it('drops the calls an older build counted twice on a settled day', async () => {
    await writeV111([copilotDay(date, 4)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [copilotDay(date, 2)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.calls).toBe(2)
  })

  it('keeps a settled day whose sessions are gone', async () => {
    await writeV111([copilotDay(date, 4)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.calls).toBe(4)
  })
})

describe('Claude background usage re-derives from a v112 cache (v113)', () => {
  const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
  const claudeDay = (calls: number, cost: number): DailyEntry => {
    const entry = day(date, cost)
    return { ...entry, calls, providers: { claude: { ...entry.providers['grok']!, calls } } }
  }
  const rederived = async (fresh: DailyEntry) => {
    await writeFile(join(cacheRoot, 'daily-cache.v112.json'), JSON.stringify({
      version: 112,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      days: [claudeDay(3, 1)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [fresh], 'cfg', () => true)
    return hydrated.days.find(entry => entry.date === date)?.cost
  }

  it('gives a settled day its background usage back while its transcripts are there', async () => {
    expect(await rederived(claudeDay(3, 2))).toBe(2)
  })

  it('keeps a settled day whose transcripts are partly gone', async () => {
    expect(await rederived(claudeDay(1, 0.5))).toBe(1)
  })
})

describe('a message a fork copied moves to the project it was written in, from a v113 cache (v114)', () => {
  const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
  const claudeDay = (calls: number, cost: number, project: string): DailyEntry => {
    const entry = day(date, cost)
    const projects = { [project]: { cost, calls, savingsUSD: 0, sessions: 1 } }
    return { ...entry, calls, projects, providers: { claude: { ...entry.providers['grok']!, calls, projects } } }
  }
  const rederived = async (fresh: DailyEntry) => {
    await writeFile(join(cacheRoot, 'daily-cache.v113.json'), JSON.stringify({
      version: 113,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      days: [claudeDay(3, 9, 'app')],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [fresh], 'cfg', () => true)
    return Object.entries(hydrated.days.find(entry => entry.date === date)?.projects ?? {}).map(([name, { cost }]) => [name, cost])
  }

  it('while its transcripts are there', async () => {
    expect(await rederived(claudeDay(3, 9, 'lib'))).toEqual([['lib', 9]])
  })

  it('but not once they are partly gone', async () => {
    expect(await rederived(claudeDay(1, 3, 'lib'))).toEqual([['app', 9]])
  })
})

describe('Qwen Code costs re-derive from a v120 cache (v121)', () => {
  const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
  const qwenDay = (cost: number): DailyEntry => {
    const entry = day(date, cost)
    return { ...entry, providers: { qwen: entry.providers['grok']! } }
  }
  const rederivedCost = async (fresh: DailyEntry[]) => {
    await writeFile(join(cacheRoot, 'daily-cache.v120.json'), JSON.stringify({
      version: 120,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      days: [qwenDay(1)],
      complete: true,
      watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => fresh, 'cfg', () => true)
    return hydrated.days.find(entry => entry.date === date)?.cost
  }

  it('prices a settled day at the tier its prompts fall in', async () => {
    expect(await rederivedCost([qwenDay(1.8)])).toBe(1.8)
  })

  it('keeps the saved cost of a settled day whose sessions are gone', async () => {
    expect(await rederivedCost([])).toBe(1)
  })
})

describe('Grok Build\'s new stores re-derive from a v104 cache (v105)', () => {
  const writeV104 = (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v104.json'), JSON.stringify({
    version: 104,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a settled day a v104 build saved without them, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    await writeV104([day(date, 0)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 2)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(2)
  })

  it('keeps the saved cost of a settled day whose sessions are gone', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV104([day(date, 3)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(3)
  })
})

describe('a refreshed price list re-derives from a v102 cache (v103)', () => {
  const writeV102 = async (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v102.json'), JSON.stringify({
    version: 102,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a settled day a v102 build priced, instead of adopting it', async () => {
    const date = toDateString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    await writeV102([day(date, 3)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [day(date, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(1)
  })

  it('keeps the saved cost of a settled day whose transcripts are gone', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV102([day(date, 3)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.cost).toBe(3)
  })
})

describe('Codex turns and tools re-derive from a v103 cache (v104)', () => {
  const codexDay = (date: string, calls: number, turns: number): DailyEntry => {
    const base = day(date, 1)
    const categories = { coding: { turns, cost: 1, savingsUSD: 0, editTurns: turns, oneShotTurns: 0 } }
    return { ...base, calls, categories, providers: { codex: { ...base.providers.grok!, calls, categories } }, models: {} }
  }
  const writeV103 = async (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v103.json'), JSON.stringify({
    version: 103,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a settled day a v103 build counted, with the same calls and fewer turns', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV103([codexDay(date, 4, 4)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [codexDay(date, 4, 3)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.providers.codex?.categories?.['coding']?.turns).toBe(3)
  })

  it('keeps every call of a settled day whose rollouts are gone', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV103([codexDay(date, 5, 5)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [codexDay(date, 3, 3)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.providers.codex?.calls).toBe(5)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('Codex web search prices re-derive from a v104 cache (v105)', () => {
  const codexDay = (date: string, calls: number, cost: number): DailyEntry => {
    const base = day(date, cost)
    return { ...base, calls, providers: { codex: { ...base.providers.grok!, calls, cost } }, models: {} }
  }
  const writeV104 = async (days: DailyEntry[]) => writeFile(join(cacheRoot, 'daily-cache.v104.json'), JSON.stringify({
    version: 104,
    savingsConfigHash: 'cfg',
    tzKey: currentTzKey(),
    lastComputedDate: toDateString(new Date(Date.now() - 24 * 60 * 60 * 1000)),
    days,
    complete: true,
    watermarkTrusted: true,
  }))

  it('re-derives a settled day a v104 build priced, with the same calls and the searches priced', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV104([codexDay(date, 4, 1)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [codexDay(date, 4, 1.03)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.providers.codex?.cost).toBe(1.03)
  })

  it('keeps the cost of a settled day whose rollouts are gone', async () => {
    const date = toDateString(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000))
    await writeV104([codexDay(date, 5, 2)])
    const hydrated = await ensureCacheHydrated(async () => [], () => [codexDay(date, 3, 1)], 'cfg', () => true)
    expect(hydrated.days.find(entry => entry.date === date)?.providers.codex?.cost).toBe(2)
    expect(hydrated.pendingRederive).toBeUndefined()
  })
})

describe('a re-derivation takes no usage away with a deleted log', () => {
  const daysAgo = (n: number) => toDateString(new Date(Date.now() - n * 24 * 60 * 60 * 1000))
  const entry = (date: string, provider: string, calls: number, cost = calls): DailyEntry => ({
    ...day(date, cost), calls, models: {}, providers: { [provider]: { ...day(date, cost).providers.grok!, calls } },
  })
  const seedFile = (version: number, days: DailyEntry[], lastComputedDate = daysAgo(1)) => writeFile(join(cacheRoot, `daily-cache.v${version}.json`), JSON.stringify({
    version, savingsConfigHash: 'cfg', tzKey: currentTzKey(), lastComputedDate, days, complete: true, watermarkTrusted: true,
  }))
  const hydrated = async (fresh: DailyEntry[]) => Object.fromEntries((await ensureCacheHydrated(async () => [], () => fresh, 'cfg', () => true)).days.map(d => [d.date, [d.calls, d.cost]]))

  it('keeps a copilot day from before the 90 days a deleted session is known for', async () => {
    await seedFile(103, [entry(daysAgo(200), 'copilot', 2), entry(daysAgo(150), 'copilot', 4), entry(daysAgo(120), 'copilot', 5), entry(daysAgo(100), 'copilot', 5), entry(daysAgo(20), 'copilot', 5)])
    expect(await hydrated([entry(daysAgo(200), 'copilot', 2), entry(daysAgo(120), 'copilot', 3), entry(daysAgo(100), 'copilot', 3, 9), entry(daysAgo(20), 'copilot', 3)])).toEqual({
      [daysAgo(200)]: [2, 2],
      // Every log of it is gone.
      [daysAgo(150)]: [4, 4],
      // One of its logs is gone.
      [daysAgo(120)]: [5, 5],
      // Fewer calls that cost more are the new way of counting, and so is less on a day that is known in full.
      [daysAgo(100)]: [3, 9],
      [daysAgo(20)]: [3, 3],
    })
  })

  it('does not begin again for a tool because an older file is still there', async () => {
    const days = [entry(daysAgo(40), 'codex', 2), entry(daysAgo(30), 'codex', 4), entry(daysAgo(20), 'codex', 5)]
    await seedFile(103, days)
    // Its extra day was dropped by the re-derivation the newer file has behind it.
    await seedFile(75, [entry(daysAgo(60), 'codex', 7), ...days, entry(daysAgo(25), 'codex', 1)])
    expect(await hydrated([days[0]!, entry(daysAgo(20), 'codex', 3)])).toEqual({
      [daysAgo(60)]: [7, 7], [daysAgo(40)]: [2, 2], [daysAgo(30)]: [4, 4], [daysAgo(20)]: [5, 5],
    })
  })

  it.each([['before', 160], ['before and after', 1]])('takes over the days an older version saved when the newer one was used %s', async (_, lastUsed) => {
    await seedFile(103, [entry(daysAgo(160), 'copilot', 2)], daysAgo(lastUsed))
    await seedFile(102, [entry(daysAgo(160), 'copilot', 2), entry(daysAgo(120), 'copilot', 3)], daysAgo(120))
    expect(await hydrated([])).toEqual({ [daysAgo(160)]: [2, 2], [daysAgo(120)]: [3, 3] })
  })

  it('does not count a Cursor chat again from a file that had it under another tool', async () => {
    const chat = entry(daysAgo(20), 'cursor', 2)
    await seedFile(103, [chat])
    await seedFile(72, [entry(daysAgo(20), 'cursor-agent', 2)])
    expect(await hydrated([chat])).toEqual({ [daysAgo(20)]: [2, 2] })
  })
})
