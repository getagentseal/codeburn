import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LIVE_TOOLS } from '../src/archive/tools.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { sessionCacheDir } from '../src/session-cache.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, rounded, shapes, statusRequest, turnless, type Period } from './helpers/menubar-equality.js'

// Index reads by provider: one per load of that provider's cached sessions.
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

// The Codex provider resolves its folder from HOME once, at import.
const codexHome = join(process.env.HOME!, '.codex')
const file = archiveFixture()
afterEach(() => vi.useRealTimers())

const reads: Array<[string[], Period]> = [
  [shapes.all, 'today'], [shapes.all, 'week'], [shapes.desktop, '30days'], [shapes.all, 'month'],
  [shapes.all, 'all'], [shapes.desktop, 'lifetime'], [shapes.all, 'today'],
]

async function normal([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  clearSessionCache()
  return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
}

async function archived([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv))
  if ('reason' in read) throw new Error(`archive read declined: ${read.reason}`)
  return rounded(read.value)
}

function counted() {
  const out = Object.fromEntries(indexReads)
  indexReads.clear()
  return out
}

function envelopeIndexes(): Record<string, string> {
  const { providers } = JSON.parse(readFileSync(join(sessionCacheDir(), 'envelope.json'), 'utf8'))
  return Object.fromEntries(Object.entries(providers as Record<string, { index: string }>).map(([name, meta]) => [name, meta.index]))
}

it('loads each other tool once across archive reads and again only when its cache or config changes', async () => {
  await menubarFixture(file)
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  // A live tool is read the old way on every read, so it holds no copy of its own.
  const others = Object.keys(envelopeIndexes()).filter(name => name !== 'claude' && !LIVE_TOOLS.has(name))
  expect(others).toEqual(expect.arrayContaining(['codex', 'copilot']))

  const expected = []
  for (const read of reads) expected.push(await normal(read))
  clearSessionCache()
  counted()
  for (const [i, read] of reads.entries()) expect(alignNumbers(expected[i], await archived(read)), read.join(' ')).toEqual(expected[i])
  const first = counted()
  expect(first.claude).toBeUndefined()
  // The first period holds its months; the first read past them holds the rest.
  for (const name of others) expect(first[name], name).toBe(2)
  for (const [i, read] of reads.entries()) expect(alignNumbers(expected[i], await archived(read)), read.join(' ')).toEqual(expected[i])
  expect(counted()).toEqual({})

  // A new Codex request: the normal path publishes Codex's section again, the others stay.
  const rollout = readdirSync(codexHome, { recursive: true, encoding: 'utf8' }).find(path => path.endsWith('-shared.jsonl'))!
  appendFileSync(join(codexHome, rollout), jsonl({ type: 'event_msg', timestamp: at(4, 15, 5), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 500, output_tokens: 50 }, total_token_usage: { total_tokens: 1750 },
  } } }))
  const before = envelopeIndexes()
  const changed = []
  for (const read of reads) changed.push(await normal(read))
  const after = envelopeIndexes()
  expect(after.codex).not.toBe(before.codex)
  expect(changed[1]).not.toEqual(expected[1])
  counted()
  for (const [i, read] of reads.entries()) expect(alignNumbers(changed[i], await archived(read)), read.join(' ')).toEqual(changed[i])
  const reloaded = counted()
  for (const name of others) {
    if (after[name] === before[name]) expect(reloaded[name], name).toBeUndefined()
    else expect(reloaded[name], name).toBe(2)
  }

  // A config fingerprint change reloads that tool alone, with the same answer.
  vi.stubEnv('CODEX_HOME', codexHome)
  for (const [i, read] of reads.entries()) expect(alignNumbers(changed[i], await archived(read)), read.join(' ')).toEqual(changed[i])
  const rekeyed = counted()
  expect(rekeyed.codex).toBe(2)
  expect(Object.keys(rekeyed)).toEqual(['codex'])
}, 60_000)
