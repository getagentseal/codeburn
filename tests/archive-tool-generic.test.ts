import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { adapters, type ArchiveAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { ARCHIVED_TOOLS } from '../src/archive/tools.js'
import { toDateString } from '../src/daily-cache.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { syntheticAdapter } from './fixtures/synthetic-adapter.js'
import { syntheticRoot, type SyntheticCall } from './fixtures/synthetic-provider.js'
import { statusRequest } from './helpers/menubar-equality.js'
import { equalToolPayloads } from './helpers/tool-equality.js'

// Loads of each tool's stored sessions, counted by the index file a load reads.
const indexReads = vi.hoisted(() => new Map<string, number>())
vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    readFile: (async (...args: Parameters<typeof fs.readFile>) => {
      const name = /^index\.(.+)\.[0-9a-f]{16}\.json$/.exec(basename(String(args[0])))?.[1]
      if (name) indexReads.set(name, (indexReads.get(name) ?? 0) + 1)
      return fs.readFile(...args)
    }) as typeof fs.readFile,
  }
})

// Claude and the made-up tool only: no other tool's reader runs.
vi.mock('../src/providers/index.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/providers/index.js')>()
  const { synthetic } = await import('./fixtures/synthetic-provider.js')
  const list = [(await real.getProvider('claude'))!, synthetic]
  return {
    ...real,
    getAllProviders: async () => list,
    getProvider: async (name: string) => list.find(provider => provider.name === name),
    discoverAllSessionsWithFailures: (filter?: string, providers = list) => real.discoverAllSessionsWithFailures(filter, providers),
    discoverAllSessions: (filter?: string, providers = list) => real.discoverAllSessions(filter, providers),
  }
})

const file = archiveFixture()
beforeAll(() => { (adapters as ArchiveAdapter[]).push(syntheticAdapter) })
afterAll(() => { (adapters as ArchiveAdapter[]).splice(adapters.indexOf(syntheticAdapter), 1) })
afterEach(() => {
  ARCHIVED_TOOLS.delete('synthetic')
  vi.useRealTimers()
})

function call(id: string, session: string, timestamp: string, prompt: string, tools: string[] = []): SyntheticCall {
  return { id, session, timestamp, model: 'gpt-5', prompt, input: 2000, output: 300, cacheRead: 500, tools, cwd: '/work/synthetic-app' }
}

const day = toDateString(new Date(at(3, 9)))
const days = [day, toDateString(new Date(at(0, 8)))]

/// Claude and the tool on overlapping days, the tool also before this month.
async function logs() {
  await loadPricing()
  writeFileSync(file(), jsonl(prompt('a', at(3, 9)), reply('a', 80, at(3, 9, 1)), prompt('b', at(0, 8)), reply('b', 90, at(0, 8, 2))))
  mkdirSync(syntheticRoot(), { recursive: true })
  writeFileSync(join(syntheticRoot(), 'one.jsonl'), jsonl(
    call('1', 'one', at(45, 10), 'fix the login bug', ['Edit']),
    call('2', 'one', at(3, 11), 'add a test for it', ['Read', 'Edit']),
  ))
  writeFileSync(join(syntheticRoot(), 'two.jsonl'), jsonl(
    call('3', 'two', at(1, 14), 'explain this module'),
    call('4', 'two', at(0, 7), 'refactor the parser', ['Edit', 'Bash']),
  ))
}

/// The tool's stored sessions come from its own report first, as for every served tool.
async function build() {
  expect((await buildArchive()).complete).toBe(true)
  const { periodInfo, opts } = statusRequest(['--provider', 'all'], 'lifetime')
  await buildMenubarPayloadForRange(periodInfo, opts)
  return buildArchive(Infinity, syntheticAdapter)
}

it('fills day facts for a tool whose adapter rebuilds its stored sessions, keyed by that tool', async () => {
  await logs()
  expect(await build()).toMatchObject({ complete: true, rowsWritten: { status_sources: 2, status_turns: 2 } })
  const stored = readSnapshot(archivePath(), db => db.prepare(`SELECT provider, date, facts FROM status_days WHERE dimension=''`).all(), 0)
  const sums = new Map<string, { calls: number; cost: number }>()
  for (const row of stored.filter(row => row.provider === 'synthetic')) {
    const { calls, cost } = JSON.parse(String(row.facts))
    const sum = sums.get(String(row.date)) ?? { calls: 0, cost: 0 }
    sums.set(String(row.date), { calls: sum.calls + calls, cost: sum.cost + cost })
  }
  clearSessionCache()
  const normal = aggregateProjectsIntoDays(await parseAllSessions(undefined, 'synthetic'))
  expect(normal.length).toBe(4)
  expect(Object.fromEntries(sums)).toEqual(Object.fromEntries(normal.map(entry => [entry.date, { calls: entry.calls, cost: expect.closeTo(entry.cost, 9) }])))
  expect(new Set(stored.map(row => row.provider))).toEqual(new Set(['claude', 'synthetic']))
}, 60_000)

it('reads a tool in the set from the archive with equal payloads, and from its own sessions once it leaves', async () => {
  await logs()
  await build()
  let loads = 0
  const counted = async <T>(read: () => Promise<T>) => {
    indexReads.clear()
    try { return await read() } finally { loads += indexReads.get('synthetic') ?? 0 }
  }

  ARCHIVED_TOOLS.add('synthetic')
  expect(await equalToolPayloads('synthetic', { day, days, aroundArchive: counted })).toBe(28)
  expect(loads).toBe(0)
  const lifetime = async (provider: string) => {
    const { periodInfo, opts } = statusRequest(['--provider', provider, '--no-optimize', '--no-timeline'], 'lifetime')
    const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), true)
    if ('reason' in read) throw new Error(read.reason)
    return read.value
  }
  expect(await lifetime('synthetic')).toMatchObject({ current: { calls: 4 } })
  expect(await lifetime('all')).toMatchObject({ current: { calls: 6 } })

  ARCHIVED_TOOLS.delete('synthetic')
  expect(await equalToolPayloads('synthetic', { day, days, aroundArchive: counted })).toBe(28)
  expect(loads).toBeGreaterThan(0)
}, 240_000)

it('declines a tool not yet stored, and one whose source changed after the archive stored it', async () => {
  await logs()
  ARCHIVED_TOOLS.add('synthetic')
  const read = (provider: string) => {
    const { periodInfo, opts } = statusRequest(['--provider', provider, '--no-optimize', '--no-timeline'], 'week')
    clearSessionCache()
    return withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), true)
  }
  expect((await buildArchive()).complete).toBe(true)
  expect(await read('synthetic')).toEqual({ reason: 'archive-incomplete' })
  expect((await build()).complete).toBe(true)
  expect(await read('synthetic')).toHaveProperty('version')
  appendFileSync(join(syntheticRoot(), 'two.jsonl'), jsonl(call('5', 'two', at(0, 9), 'one more thing')))
  expect(await read('synthetic')).toEqual({ reason: 'source-changed' })
  expect(await read('all')).toEqual({ reason: 'source-changed' })
  // Claude alone still reads from the archive.
  expect(await read('claude')).toHaveProperty('version')
}, 60_000)
