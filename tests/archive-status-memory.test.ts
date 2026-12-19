import { utimesSync, writeFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archiveMemory, keepDecodedTurns, openArchiveStatus, releaseArchiveSums, settledSumsBuilt } from '../src/archive/status.js'
import { parseDayFlag } from '../src/cli-date.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
afterEach(() => { releaseArchiveSums(); keepDecodedTurns(false); vi.useRealTimers() })

async function settledSession() {
  await loadPricing()
  const cwd = { cwd: process.env.HOME }
  writeFileSync(file('tools'), jsonl(
    { ...prompt('a', at(3, 9)), ...cwd },
    { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__srv__lookup'] }, timestamp: at(3, 9), ...cwd },
    { ...reply('a1', 10, at(3, 9, 1)), ...cwd },
  ))
  // Untouched today, so its sums count as settled.
  const old = new Date(at(3, 10))
  utimesSync(file('tools'), old, old)
  expect((await buildArchive()).complete).toBe(true)
}

const dayRange = (daysAgo: number) => parseDayFlag(toDateString(new Date(Date.now() - daysAgo * 86_400_000)))!.range

async function read(daysAgo: number) {
  const status = await openArchiveStatus([file('tools')])
  if ('reason' in status) throw new Error(status.reason)
  const files = status.details(dayRange(daysAgo), new Set([file('tools')])).files
  status.sessions(dayRange(daysAgo))
  status.days(dayRange(daysAgo))
  status.close()
  return files.get(file('tools'))
}

it('keeps sums but no detail rows or tool inventories between reads, for the 12 periods used last', async () => {
  keepDecodedTurns(true)
  await settledSession()
  expect((await read(3))?.mcpInventory, 'a read still sees the inventory').toEqual(['mcp__srv__lookup'])
  const built = settledSumsBuilt()
  for (let daysAgo = 4; daysAgo < 18; daysAgo++) {
    await read(daysAgo)
    expect((await read(3))?.mcpInventory).toEqual(['mcp__srv__lookup'])
  }
  expect(settledSumsBuilt() - built, 'the period read most often is never started over').toBe(14)
  expect(archiveMemory()).toEqual({ periods: 12, detailRows: 0, inventories: 0, decodedSources: 1, tools: 0 })
})

it('drops period sums and decoded turns after five idle minutes', async () => {
  keepDecodedTurns(true)
  await settledSession()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const status = await openArchiveStatus([file('tools')])
  if ('reason' in status) throw new Error(status.reason)
  status.days(dayRange(3))
  status.details(dayRange(3), new Set([file('tools')]))
  status.close()
  expect(archiveMemory()).toMatchObject({ periods: 1, decodedSources: 1 })
  vi.advanceTimersByTime(4 * 60_000)
  expect(archiveMemory()).toMatchObject({ periods: 1, decodedSources: 1 })
  vi.advanceTimersByTime(60_000)
  expect(archiveMemory()).toMatchObject({ periods: 0, decodedSources: 0 })
})

it('keeps no decoded turns in a one-shot process, and reads the same details', async () => {
  await settledSession()
  keepDecodedTurns(true)
  const kept = await read(3)
  releaseArchiveSums()
  keepDecodedTurns(false)
  const once = await read(3)
  expect(archiveMemory().decodedSources).toBe(0)
  expect(once).toEqual(kept)
})
