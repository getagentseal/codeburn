import { appendFileSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const reranked = vi.hoisted(() => [] as boolean[])
const checked = vi.hoisted(() => [] as string[])
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    accessSync: (...args: Parameters<typeof actual.accessSync>) => {
      checked.push(String(args[0]))
      return actual.accessSync(...args)
    },
  }
})
vi.mock('../src/archive/derive.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/archive/derive.js')>()
  return {
    ...actual,
    derive: (...args: Parameters<typeof actual.derive>) => {
      reranked.push(!!args[2])
      return actual.derive(...args)
    },
  }
})

const file = archiveFixture()
const owners = () => readSnapshot(archivePath(), db => db.prepare(`
  SELECT path, event_id, counted FROM calls JOIN sources ON sources.id=calls.source_id ORDER BY path, event_id
`).all())

it('ranks only the copies a new log touches when it lands between known logs', async () => {
  writeFileSync(file('a'), jsonl(prompt('pa'), reply('same', 20), reply('only-a')))
  writeFileSync(file('c'), jsonl(prompt('pc'), reply('same', 30), reply('later', 40), reply('only-c')))
  await buildArchive()
  writeFileSync(file('b'), jsonl(prompt('pb'), reply('same', 50), reply('later', 60), reply('only-b')))
  const order = await defaultAdapter.discover()
  expect(order).toEqual([file('a'), file('b'), file('c')])

  reranked.length = 0
  expect(await buildArchive()).toMatchObject({ complete: true, filesRead: 1 })
  // The new log shifts every later log's rank but keeps their order, so no identity it lacks is ranked again.
  expect(reranked).toEqual([false])
  expect(owners()).toEqual([
    { path: file('a'), event_id: 'only-a', counted: 1 },
    { path: file('a'), event_id: 'same', counted: 1 },
    { path: file('b'), event_id: 'later', counted: 1 },
    { path: file('b'), event_id: 'only-b', counted: 1 },
    { path: file('b'), event_id: 'same', counted: 0 },
    { path: file('c'), event_id: 'later', counted: 0 },
    { path: file('c'), event_id: 'only-c', counted: 1 },
    { path: file('c'), event_id: 'same', counted: 0 },
  ])
  // The logs around it keep their stored rank, so their rows are not written again.
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT path, ordinal FROM sources ORDER BY ordinal').all()))
    .toEqual([{ path: file('a'), ordinal: 0 }, { path: file('b'), ordinal: 0.5 }, { path: file('c'), ordinal: 1 }])
  expect(Object.values(verify(archivePath())).every(count => count === 0)).toBe(true)
})

it('ranks every copy again when known logs trade places', async () => {
  writeFileSync(file('a'), jsonl(prompt('pa'), reply('same', 20)))
  writeFileSync(file('c'), jsonl(prompt('pc'), reply('same', 30)))
  await buildArchive()
  writeFileSync(file('b'), jsonl(prompt('pb'), reply('only-b')))
  reranked.length = 0
  await buildArchive(Infinity, { ...defaultAdapter, discover: async () => [file('c'), file('b'), file('a')] })
  expect(reranked).toEqual([true])
  expect(owners()).toEqual([
    { path: file('a'), event_id: 'same', counted: 0 },
    { path: file('b'), event_id: 'only-b', counted: 1 },
    { path: file('c'), event_id: 'same', counted: 1 },
  ])
})

it('checks access only to the logs a step reads', async () => {
  writeFileSync(file('a'), jsonl(prompt('pa'), reply('one')))
  writeFileSync(file('c'), jsonl(prompt('pc'), reply('two')))
  await buildArchive()
  appendFileSync(file('c'), jsonl(reply('three')))
  checked.length = 0
  expect(await buildArchive()).toMatchObject({ complete: true, filesRead: 1 })
  expect(checked.filter(path => path.endsWith('.jsonl'))).toEqual([file('c')])
})
