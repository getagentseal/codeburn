import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, join } from 'path'

import type { DateRange } from '../src/types.js'

/// What the disk refuses: reading files whose name starts like that, `left` times, and finishing any file.
const refused = vi.hoisted(() => ({ read: null as null | { name: string; code: string; left: number }, sync: null as null | string }))

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  const refusal = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code })
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (refused.read && refused.read.left > 0 && basename(String(args[0])).startsWith(refused.read.name)) {
        refused.read.left--
        throw refusal(refused.read.code)
      }
      return actual.readFile(...args)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (refused.sync) handle.sync = async () => { throw refusal(refused.sync!) }
      return handle
    },
  }
})

const { DAILY_CACHE_VERSION, currentTzKey, dailyCachePath, ensureCacheHydrated, invalidateProviderDays, loadDailyCache, requireSavedDays, saveDailyCache } = await import('../src/daily-cache.js')
const { addRemote, pullDevices } = await import('../src/sharing/host.js')
const { loadPeers, loadRemotes, loadShareAlways, savePeers, saveRemotes } = await import('../src/sharing/store.js')

vi.mock('../src/sharing/client.js', () => ({
  hello: async () => ({ status: 200, json: { fingerprint: 'new', name: 'New' } }),
  pair: async () => ({ status: 200, json: { token: 'token' } }),
  pairRequest: async () => ({ status: 200, json: { token: 'token' } }),
  fetchUsage: async () => ({ status: 200, json: {} }),
}))

type Day = Awaited<ReturnType<typeof loadDailyCache>>['days'][number]

let dir: string
let logs: Record<string, number>
let asked: DateRange[]
let printed: string[]

/// A day with `calls` calls of one dollar each.
const day = (date: string, calls: number, tool = 'claude'): Day => ({
  date, cost: calls, savingsUSD: 0, calls, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: { [tool]: { cost: calls, calls, sessions: 1, savingsUSD: 0 } },
})
const at = (date: string): void => { vi.setSystemTime(new Date(`${date}T12:00:00`)) }
const run = () => ensureCacheHydrated(async range => { asked.push(range); return [] }, () => Object.entries(logs).map(([key, calls]) => day(key.slice(0, 10), calls, key.slice(11) || undefined)))
/// A day that is there twice shows as one of double cost.
const costs = (cache: { days: Day[] }): Record<string, number> => cache.days.reduce<Record<string, number>>((sum, d) => ({ ...sum, [d.date]: (sum[d.date] ?? 0) + d.cost }), {})
const onDisk = async () => JSON.parse(await readFile(dailyCachePath(), 'utf-8')) as { days: Day[]; lastComputedDate: string }

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  dir = await mkdtemp(join(tmpdir(), 'codeburn-kept-'))
  process.env['CODEBURN_CACHE_DIR'] = dir
  refused.read = refused.sync = null
  asked = []; printed = []
  vi.spyOn(process.stderr, 'write').mockImplementation(text => { printed.push(String(text)); return true })
  // Two days whose logs are gone, and three that can still be read.
  logs = { '2026-06-07': 7, '2026-06-08': 8, '2026-06-09': 9 }
  at('2026-06-10')
  await saveDailyCache({
    version: DAILY_CACHE_VERSION, savingsConfigHash: '', tzKey: currentTzKey(), lastComputedDate: '2026-06-09', complete: true, watermarkTrusted: true,
    days: [day('2026-03-01', 31), day('2026-05-20', 20), day('2026-06-07', 7), day('2026-06-08', 8), day('2026-06-09', 9)],
  })
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(dir, { recursive: true, force: true })
})

const all = { '2026-03-01': 31, '2026-05-20': 20, '2026-06-07': 7, '2026-06-08': 8, '2026-06-09': 9 }
const saved = basename(dailyCachePath())

describe('the file of saved days cannot be read', () => {
  it('waits while another program holds it', async () => {
    refused.read = { name: saved, code: 'EBUSY', left: 3 }
    expect(costs(await run())).toEqual(all)
    expect(printed).toEqual([])
  })

  it('leaves it as it is when it stays held, and the next run has every day again', async () => {
    const before = await readFile(dailyCachePath(), 'utf-8')
    refused.read = { name: saved, code: 'EBUSY', left: Infinity }
    expect(costs(await run())).toEqual({ '2026-06-07': 7, '2026-06-08': 8, '2026-06-09': 9 })
    expect(printed.join('')).toContain('EBUSY')
    await expect(invalidateProviderDays(['claude'], '2026-06-08', '2026-06-08')).rejects.toThrow('cannot be read')
    refused.read = null
    expect(await readFile(dailyCachePath(), 'utf-8')).toBe(before)
    expect(costs(await run())).toEqual(all)
  })

  it('keeps it under another name when there is no right to read it, for the next version that may', async () => {
    const before = await readFile(dailyCachePath(), 'utf-8')
    refused.read = { name: saved, code: 'EACCES', left: 2 }
    expect(costs(await run())).toEqual({ '2026-06-07': 7, '2026-06-08': 8, '2026-06-09': 9 })
    const kept = (await readdir(dir)).find(name => name.endsWith('.unreadable'))!
    expect(await readFile(join(dir, kept), 'utf-8')).toBe(before)
    expect(costs(await onDisk())).toEqual({ '2026-06-07': 7, '2026-06-08': 8, '2026-06-09': 9 })
    await rm(dailyCachePath())
    expect(costs(await run())).toEqual(all)
  })
})

it('a report that saves nothing leaves the file where it is', async () => {
  refused.read = { name: saved, code: 'EACCES', left: 1 }
  await loadDailyCache()
  expect((await readdir(dir)).filter(name => name.endsWith('.unreadable'))).toEqual([])
})

it('an import is not started while the days it replaces cannot be read', async () => {
  refused.read = { name: saved, code: 'EACCES', left: 1 }
  await expect(requireSavedDays()).rejects.toThrow('cannot be read')
  expect(await readdir(dir)).toContain(saved)
  refused.read = { name: saved, code: 'EBUSY', left: Infinity }
  await expect(invalidateProviderDays(['cursor'], '2026-06-01', '2026-06-09')).rejects.toThrow('cannot be read')
  // Nor does the question itself write anything.
  await rename(join(dir, saved), join(dir, `daily-cache.v${DAILY_CACHE_VERSION - 1}.json`))
  refused.read = null
  await requireSavedDays()
  expect(await readdir(dir)).not.toContain(saved)
})

describe('the clock is wrong for one run', () => {
  it.each(['2026-06-08', '2026-05-01', '2026-01-01', '2001-01-01', '1970-01-02'])('every day is back after a run on %s', async wrong => {
    at(wrong)
    const seen = await run()
    expect(seen.days.every(d => d.date < wrong)).toBe(true)
    // An older version that reads the file next finds every day too.
    expect(costs(await onDisk())).toEqual(all)
    at('2026-06-10')
    expect(costs(await loadDailyCache())).toEqual(all)
    expect(costs(await run())).toEqual(all)
    expect(costs(await onDisk())).toEqual(all)
    expect((await onDisk()).lastComputedDate).toBe('2026-06-09')
  })

  it.each(['2026-07-10', '2027-06-10', '2060-01-01'])('new days are saved after a run on %s', async wrong => {
    // What was read of today counted as a whole day then.
    logs['2026-06-10'] = 4
    at(wrong)
    await run()
    at('2026-06-10')
    expect(costs(await run())).toEqual(all)
    logs = { ...logs, '2026-06-10': 10, '2026-06-11': 11 }
    at('2026-06-11')
    expect(costs(await run())).toEqual({ ...all, '2026-06-10': 10 })
    at('2026-06-12')
    expect(costs(await run())).toEqual({ ...all, '2026-06-10': 10, '2026-06-11': 11 })
    expect((await onDisk()).lastComputedDate).toBe('2026-06-11')
  })

  it('no saved day gets smaller by it, though part of its logs is gone', async () => {
    logs = { '2026-06-08': 1, '2026-06-09': 2 }
    at('2026-06-08')
    await run()
    at('2026-06-10')
    expect(costs(await run())).toEqual(all)
    // With nothing saved past the wrong day, the newest one is read again.
    at('2026-06-20')
    await run()
    at('2026-06-10')
    expect(costs(await run())).toEqual(all)
  })

  it('also in the first run of a new version', async () => {
    await writeFile(join(dir, `daily-cache.v${DAILY_CACHE_VERSION - 1}.json`), JSON.stringify({ ...await onDisk(), version: DAILY_CACHE_VERSION - 1 }))
    await rm(dailyCachePath())
    refused.read = { name: `daily-cache.v${DAILY_CACHE_VERSION - 1}.json`, code: 'EBUSY', left: 1 }
    at('2026-05-01')
    await run()
    at('2026-06-10')
    expect(costs(await run())).toEqual(all)
  })

  it('days of the old zone do not come back after a move west', async () => {
    await saveDailyCache({ ...await onDisk(), version: DAILY_CACHE_VERSION, savingsConfigHash: '', complete: true, watermarkTrusted: true, tzKey: 'Pacific/Kiritimati' })
    at('2026-06-09')
    await run()
    expect(Object.keys(costs(await onDisk()))).not.toContain('2026-06-09')
  })

  it('a removed import takes its share of the days ahead with it', async () => {
    await saveDailyCache({ ...await onDisk(), version: DAILY_CACHE_VERSION, savingsConfigHash: '' })
    at('2026-06-08')
    await invalidateProviderDays(['claude'], '2026-06-09', '2026-06-09')
    expect(costs(await onDisk())).toEqual({ '2026-03-01': 31, '2026-05-20': 20, '2026-06-07': 7, '2026-06-08': 8 })
  })

  it('a tool that a new version counts anew is counted once, and the year is not read again and again', async () => {
    // Nine calls as the old version counted them, three as the new one does.
    logs = { '2026-06-07': 7, '2026-06-08': 8, '2026-06-09 copilot': 3 }
    const { days, ...rest } = await onDisk()
    await saveDailyCache({ ...rest, version: DAILY_CACHE_VERSION, savingsConfigHash: '', tzKey: currentTzKey(), complete: true, watermarkTrusted: true, days: [...days.slice(0, -1), day('2026-06-09', 9, 'copilot')], pendingRederive: ['copilot'] })
    at('2026-05-01')
    await run()
    asked = []
    await run()
    expect(asked).toEqual([])
    at('2026-06-20')
    expect(costs(await run())).toEqual({ ...all, '2026-06-09': 3 })
  })
})

it('someone who comes back after more than a year gets every day in between', async () => {
  logs['2026-06-15'] = 15
  at('2027-08-01')
  expect(costs(await run())).toEqual({ ...all, '2026-06-15': 15 })
  expect(asked[0]!.start <= new Date('2026-06-10T00:00:00')).toBe(true)
})

describe('the days cannot be saved', () => {
  it('shows them all the same and leaves no part of a file behind', async () => {
    at('2026-06-11')
    logs['2026-06-10'] = 10
    refused.sync = 'ENOSPC'
    const before = await readFile(dailyCachePath(), 'utf-8')
    expect(costs(await run())).toEqual({ ...all, '2026-06-10': 10 })
    expect(printed.join('')).toContain('ENOSPC')
    expect(await readFile(dailyCachePath(), 'utf-8')).toBe(before)
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([])
    refused.sync = null
    await run()
    expect(costs(await onDisk())).toEqual({ ...all, '2026-06-10': 10 })
  })
})

describe('the paired computers', () => {
  it('a pairing that cannot be saved does not stop the sharing', async () => {
    refused.sync = 'EBUSY'
    await expect(savePeers([], dir)).resolves.toBeUndefined()
  })

  const old = { name: 'Old', host: 'old', port: 1, fingerprint: 'old', token: 'token', addedAt: 1 }

  it('are all still there when saving is cut off', async () => {
    await saveRemotes([old], dir)
    refused.sync = 'ENOSPC'
    await expect(saveRemotes([old, { ...old, fingerprint: 'new' }], dir)).rejects.toThrow('ENOSPC')
    expect(await loadRemotes(dir)).toEqual([old])
  })

  it('are not replaced by the new one alone when the list cannot be read', async () => {
    await addRemote('old', '1', { defaultPort: 1, dir })
    await saveRemotes([old], dir)
    refused.read = { name: 'remote-devices.json', code: 'EACCES', left: 1 }
    await expect(addRemote('new', '1', { defaultPort: 1, dir })).rejects.toThrow('EACCES')
    refused.read.left = 1
    expect(await pullDevices(async () => ({}), {}, 'This', { dir })).toEqual([{ id: 'local', name: 'This', local: true, payload: {} }])
    expect(printed.join('')).toContain('only this one is counted')
    expect(await loadRemotes(dir)).toEqual([old])
    await addRemote('new', '1', { defaultPort: 1, dir })
    expect((await loadRemotes(dir)).map(r => r.fingerprint)).toEqual(['old', 'new'])
  })

  it('start from nothing where there is no list or a broken one', async () => {
    expect(await loadPeers(dir)).toEqual([])
    await writeFile(join(dir, 'paired-peers.json'), '[{"na')
    expect(await loadPeers(dir)).toEqual([])
    refused.read = { name: 'web-share.json', code: 'EACCES', left: 1 }
    expect(await loadShareAlways(dir)).toBe(false)
  })
})
