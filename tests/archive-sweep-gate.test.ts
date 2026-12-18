// In the resident helper the root watchers vouch for the archive read's listing
// and file stats: a quiet gate since the last sweep reuses that sweep whole, an
// event re-reads only what it named, and the periodic full sweep catches what a
// watcher missed.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { loadPricing } from '../src/models.js'
import { setSweepWatchSource, withArchiveRead } from '../src/parser.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

type Event = { path: string; at: number }
let events: Event[] | null
let healthy = true

function watch(root: string): void {
  events = []
  healthy = true
  setSweepWatchSource({
    startedAt: 0,
    roots: [root],
    healthy: () => healthy,
    changedSince: since => events && events.filter(event => event.at >= since).map(event => event.path),
  })
}
const event = (path: string) => events!.push({ path, at: Date.now() })

afterEach(() => {
  setSweepWatchSource(null)
  vi.restoreAllMocks()
})

async function read() {
  const result = await withArchiveRead(async () => 0, true)
  if ('reason' in result) throw new Error(result.reason)
  return result
}

async function built(): Promise<string> {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p1', now), reply('r1', 50, now)))
  await loadPricing({ localOnly: true })
  expect((await buildArchive()).complete).toBe(true)
  watch(dirname(dirname(file())))
  return now
}

const append = (path: string, id: string) => appendFileSync(path, jsonl(reply(id, 10, new Date().toISOString())))

it('reuses the whole listing and stats while no event landed since the last sweep', async () => {
  await built()
  // An event from before the first sweep is already reflected in it.
  event(file())
  await new Promise(resolve => setTimeout(resolve, 5))
  const first = await read()
  append(file(), 'missed')
  const second = await read()
  expect(second.fingerprint).toBe(first.fingerprint)
  expect(second.tails.size).toBe(0)
})

it('re-reads the path an event named after the last sweep', async () => {
  await built()
  const first = await read()
  await new Promise(resolve => setTimeout(resolve, 5))
  append(file(), 'seen')
  event(file())
  const second = await read()
  expect(second.fingerprint).not.toBe(first.fingerprint)
  expect([...second.tails.keys()]).toEqual([file()])
})

it('finds a transcript in a folder created after the last sweep', async () => {
  await built()
  await read()
  await new Promise(resolve => setTimeout(resolve, 5))
  const folder = join(dirname(dirname(file())), 'other')
  mkdirSync(folder)
  const added = join(folder, 'added.jsonl')
  writeFileSync(added, jsonl(prompt('p2', new Date().toISOString()), reply('r2', 20, new Date().toISOString())))
  event(folder)
  event(added)
  const second = await read()
  expect(second.tails.has(added)).toBe(true)
})

it('sweeps everything again once the reuse cap has passed, catching a missed event', async () => {
  await built()
  const first = await read()
  append(file(), 'missed')
  // Wall clock and monotonic clock move together: this is time passing, not a suspend.
  const wall = Date.now()
  const mono = performance.now()
  vi.spyOn(Date, 'now').mockImplementation(() => wall + 271_000)
  vi.spyOn(performance, 'now').mockImplementation(() => mono + 271_000)
  const second = await read()
  expect(second.fingerprint).not.toBe(first.fingerprint)
  expect(second.tails.has(file())).toBe(true)
})

it('sweeps everything again when the watcher lost coverage', async () => {
  await built()
  const first = await read()
  append(file(), 'missed')
  healthy = false
  const second = await read()
  expect(second.fingerprint).not.toBe(first.fingerprint)
})

it('sweeps everything again after an event without a path', async () => {
  await built()
  const first = await read()
  append(file(), 'missed')
  events = null
  const second = await read()
  expect(second.fingerprint).not.toBe(first.fingerprint)
})

it('a read scoped to another tool leaves the Claude listing as it was', async () => {
  await built()
  event(file())
  await new Promise(resolve => setTimeout(resolve, 5))
  const first = await read()
  await withArchiveRead(async () => 0, true, true, 'codex')
  const again = await read()
  expect(again.fingerprint).toBe(first.fingerprint)
  expect(again.recent.size + again.inactive.size + again.tails.size).toBe(first.recent.size + first.inactive.size + first.tails.size)
})
