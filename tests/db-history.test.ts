import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it } from 'vitest'
import { emptyCache, emptyModelStats, projectDayKey, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { syncDailyHistory } from '../src/db-writer.js'
import { closeDbWriter, database, openReadDatabase } from '../src/db/connection.js'
import { readHistory } from '../src/db/history.js'
import { publishSnapshot } from '../src/db/refresh.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-history-'))
  process.env['CODEBURN_DB_PATH'] = join(dir, 'usage.sqlite')
})
afterEach(() => {
  closeDbWriter()
  delete process.env['CODEBURN_DB_PATH']
  rmSync(dir, { recursive: true, force: true })
})

function day(date: string): DailyEntry {
  return {
    ...emptyModelStats(), date, sessions: 0, editTurns: 0, oneShotTurns: 0,
    models: {}, categories: {}, providers: {},
  }
}

async function roundtrip(cache: DailyCache) {
  await syncDailyHistory(cache, 'daily-cache.test')
  publishSnapshot(database(), [], cache)
  const reader = openReadDatabase()
  try { return readHistory(reader) } finally { reader.close() }
}

it('keeps opaque carried days, legacy slices, and explicit empty breakdowns distinct', async () => {
  const opaque = { ...day('2025-01-03'), carried: true as const, calls: 44, cost: 8.225 }
  const old = { ...day('2025-01-04'), carried: true as const, calls: 2, cost: 1.1, savingsUSD: 0.125 }
  old.providers.codex = { calls: 2, cost: 1.1, savingsUSD: 0.125 }
  old.providers.claude = { calls: 0, cost: 0, savingsUSD: 0, sessions: 0, models: {}, categories: {}, projects: {} }
  const cache: DailyCache = {
    ...emptyCache('baseline'), tzKey: 'Europe/Berlin', lastComputedDate: old.date,
    complete: true, watermarkTrusted: true, days: [opaque, old],
  }
  const loaded = await roundtrip(cache)
  expect(loaded).toEqual(cache)
  expect(loaded.days[0]!.projects).toBeUndefined()
  expect(Object.keys(loaded.days[1]!.providers)).toEqual(['codex', 'claude'])
  expect(Object.keys(loaded.days[1]!.providers.codex!)).toEqual(['calls', 'cost', 'savingsUSD'])
})

it('preserves insertion order on ties, paths sharing a label, and prototype-member project keys', async () => {
  const item = day('2026-03-29')
  const model = { ...emptyModelStats(), calls: 1, cost: 0.002, inputTokens: 7, outputTokens: 8, cacheReadTokens: 9, cacheWriteTokens: 11 }
  const category = { turns: 1, cost: 0.002, savingsUSD: 0, editTurns: 1, oneShotTurns: 0 }
  const project = { calls: 1, cost: 0.002, savingsUSD: 0, sessions: 1 }
  const projects = {
    [projectDayKey('project', '/z')]: { ...project, path: '/z', originKey: 'example.com/repo' },
    [projectDayKey('project', '/a')]: { ...project, path: '/a' },
    ['__proto__']: project,
    constructor: project,
  }
  const categories = { testing: category, debugging: category }
  const models = { 'z-model': model, 'a-model': model }
  const slice = { calls: 2, cost: 0.004, savingsUSD: 0, sessions: 1, models, categories, projects }
  Object.assign(item, slice)
  item.providers.claude = slice
  const cache = { ...emptyCache(), complete: true, days: [item] }
  const loaded = await roundtrip(cache)
  expect(loaded).toEqual(cache)
  for (const result of [loaded.days[0]!, loaded.days[0]!.providers.claude!]) {
    expect(Object.keys(result.models!)).toEqual(Object.keys(models))
    expect(Object.keys(result.categories!)).toEqual(Object.keys(categories))
    expect(Object.keys(result.projects!)).toEqual(Object.keys(projects))
    expect(Object.hasOwn(result.projects!, '__proto__')).toBe(true)
  }
  // The writer skips identical input on the next pass.
  expect(await roundtrip(cache)).toEqual(cache)
})

it('drops removed providers, restores them with the same digest, and removes stale days', async () => {
  const d = day('2025-12-01')
  d.providers.codex = { calls: 1, cost: 2, savingsUSD: 0, models: { m: emptyModelStats() } }
  const cache = { ...emptyCache(), complete: true, days: [d] }
  expect(await roundtrip(cache)).toEqual(cache)
  const empty = { ...emptyCache(), complete: true }
  expect(await roundtrip(empty)).toEqual(empty)
  expect(database().prepare('SELECT count(*) AS n FROM saved_day_models').get()?.n).toBe(0)
  expect(await roundtrip(cache)).toEqual(cache)
})

it('rejects unpublished history and detects a missing provider slice', async () => {
  expect(() => readHistory(database())).toThrow(/metadata/)
  const d = day('2026-05-01')
  d.providers.claude = { calls: 1, cost: 1, savingsUSD: 0 }
  await roundtrip({ ...emptyCache(), complete: true, days: [d] })
  database().exec('DELETE FROM saved_days')
  expect(() => readHistory(database())).toThrow(/provider slices/)
})

it('loads only requested project slices and keeps them pinned to the original publication', async () => {
  const d = day('2026-03-29')
  const project = { calls: 1, cost: 0.1, savingsUSD: 0, sessions: 1 }
  const projects = {
    [projectDayKey('\uFEFFproject', '/z')]: { ...project, path: '/z' },
    [projectDayKey('\uFEFFproject', '/a')]: { ...project, path: '/a' },
    ['__proto__']: project,
  }
  d.projects = projects
  d.providers.claude = { ...project, projects }
  d.providers.codex = { ...project, projects: {} }
  const cache = { ...emptyCache(), complete: true, days: [d] }
  const eager = await roundtrip(cache)
  const reader = openReadDatabase()
  try {
    reader.exec('BEGIN')
    const lazy = readHistory(reader, { lazyProjects: true })
    const entry = lazy.days[0]!
    const claude = entry.providers.claude!
    expect(Object.getOwnPropertyDescriptor(entry, 'projects')?.get).toBeDefined()
    database().exec('DELETE FROM saved_day_projects; DELETE FROM saved_whole_day_projects')
    expect(entry.projects).toEqual(projects)
    expect(Object.getOwnPropertyDescriptor(claude, 'projects')?.get).toBeDefined()
    expect(JSON.stringify(lazy)).toBe(JSON.stringify(eager))
    expect(structuredClone(lazy)).toEqual(cache)
    expect(claude.projects).toBe(claude.projects)
    expect(Object.keys(claude.projects!)).toEqual(Object.keys(projects))
    expect(Object.hasOwn(claude.projects!, '__proto__')).toBe(true)
  } finally {
    reader.close()
  }
})

it('allows replacing a deferred breakdown and rejects loading an untouched one after close', async () => {
  const d = day('2026-03-29')
  d.projects = {}
  d.providers.claude = { calls: 0, cost: 0, savingsUSD: 0, projects: {} }
  await roundtrip({ ...emptyCache(), complete: true, days: [d] })
  const reader = openReadDatabase()
  const entry = (() => {
    try {
      reader.exec('BEGIN')
      return readHistory(reader, { lazyProjects: true }).days[0]!
    } finally {
      reader.close()
    }
  })()
  const replacement = {}
  entry.projects = replacement
  expect(entry.projects).toBe(replacement)
  expect(() => entry.providers.claude!.projects).toThrow(/within its snapshot/)
})
