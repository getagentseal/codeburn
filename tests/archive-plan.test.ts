import { statSync, writeFileSync } from 'node:fs'
import { defaultAdapter } from '../src/archive/adapter.js'
import { archiveFixture } from './fixtures/archive.js'
import { expect, it } from 'vitest'
import { archiveProgress, batches, type Source } from '../src/archive/plan.js'

it('batches bounded windows in discovery order and preserves source tails', () => {
  const frameBytes = 2 * 1024 * 1024
  const size = frameBytes + 17
  const sources: Source[] = [
    { path: 'a.jsonl', ordinal: 0, inode: 'a', size, offset: 0, reset: false },
    { path: 'b.jsonl', ordinal: 1, inode: 'b', size: 3, offset: 0, reset: false },
    { path: 'c.jsonl', ordinal: 2, inode: 'c', size: frameBytes + 9, offset: frameBytes, reset: false },
    { path: 'empty.jsonl', ordinal: 3, inode: 'empty', size: 0, offset: 0, reset: false },
    ...Array.from({ length: 129 }, (_, index) => ({
      path: `empty-${index}.jsonl`, ordinal: index + 4, inode: `empty-${index}`, size: 0, offset: 0, reset: false,
    })),
  ]
  const groups = [...batches(sources)]
  const windows = groups.flat()
  expect(groups.every(group => group.length <= 32)).toBe(true)
  expect(groups.every(group => group.reduce((bytes, window) => bytes + window.end - window.start, 0) <= frameBytes)).toBe(true)
  expect(windows.map(window => [window.source.path, window.start, window.end])).toEqual([
    ['a.jsonl', 0, frameBytes],
    ['a.jsonl', frameBytes, size],
    ['b.jsonl', 0, 3],
    ['c.jsonl', frameBytes, frameBytes + 9],
    ['empty.jsonl', 0, 0],
    ...Array.from({ length: 129 }, (_, index) => [`empty-${index}.jsonl`, 0, 0]),
  ])
  expect(groups.find(group => group.some(window => window.source.path === 'a.jsonl' && window.start === frameBytes)))
    .toContainEqual({ source: sources[0], start: frameBytes, end: size })
  expect(groups.some(group => group.some(window => window.source.path === 'a.jsonl' && window.start === frameBytes)
    && group.some(window => window.source.path === 'b.jsonl'))).toBe(true)
  expect(windows.filter(window => window.source.path === 'c.jsonl')).toHaveLength(1)
})

it('counts unread bytes from committed cursors once across the current plan', () => {
  const sources: Source[] = [
    { path: 'a.jsonl', ordinal: 0, inode: 'a', size: 100, offset: 20, reset: false, older: false, modified: 0, lastStoredAt: null },
    { path: 'b.jsonl', ordinal: 1, inode: 'b', size: 50, offset: 0, reset: false, older: false, modified: 0, lastStoredAt: null },
  ]
  const committed = new Map([
    ['a.jsonl', { cursor: JSON.stringify({ inode: 'a', offset: 60, size: 100 }) }],
    ['b.jsonl', { cursor: JSON.stringify({ inode: 'b', offset: 50, size: 50 }) }],
  ])
  expect(archiveProgress(sources, committed)).toMatchObject({ filesRead: 1, bytesRead: 110, filesRemaining: 1, bytesRemaining: 40 })
})

it('does not use a stale cursor after a replacement reset', () => {
  const source: Source = {
    path: 'replaced.jsonl', ordinal: 0, inode: 'new', size: 100, offset: 0,
    reset: true, older: false, modified: 0, lastStoredAt: null,
  }
  expect(archiveProgress([source], new Map([
    ['replaced.jsonl', { cursor: JSON.stringify({ inode: 'old', offset: 100, size: 100 }) }],
  ]))).toMatchObject({ filesRemaining: 1, bytesRemaining: 100 })
  expect(archiveProgress([source], new Map([
    ['replaced.jsonl', { cursor: JSON.stringify({ inode: 'new', offset: 100, size: 100 }) }],
  ]))).toMatchObject({ filesRead: 1, bytesRead: 100, filesRemaining: 0, bytesRemaining: 0 })
})

it('uses the committed source state after an older-format reset is reread', () => {
  const source: Source = {
    path: 'older.jsonl', ordinal: 0, inode: 'same', size: 100, offset: 0,
    reset: true, older: true, modified: 0, lastStoredAt: null,
  }
  const cursor = JSON.stringify({ inode: 'same', offset: 100, size: 100 })
  expect(archiveProgress([source], new Map([['older.jsonl', { cursor, older: true }]])))
    .toMatchObject({ filesRemaining: 1, bytesRemaining: 100 })
  expect(archiveProgress([source], new Map([['older.jsonl', { cursor }]])))
    .toMatchObject({ filesRead: 1, bytesRead: 100, filesRemaining: 0 })
})

it('reports the oldest affected day from remaining source timestamps', () => {
  const source: Source = {
    path: 'a.jsonl', ordinal: 0, inode: 'a', size: 100, offset: 20,
    reset: false, older: false, modified: Date.parse('2026-04-10T00:00:00Z'), lastStoredAt: null,
  }
  expect(archiveProgress([source], new Map([
    ['a.jsonl', { cursor: JSON.stringify({ inode: 'a', offset: 60, size: 100 }) }],
  ]))).toMatchObject({ oldestAffectedDay: '2026-04-10' })
})

const file = archiveFixture()

it.each(['changed inode', 'shrink'])('resets cursor and translator on %s', async reason => {
  const path = file()
  writeFileSync(path, '{}\n')
  const { dev, ino, size } = statSync(path)
  const cursor = JSON.stringify({
    inode: reason === 'changed inode' ? 'different' : `${dev}:${ino}`,
    size: reason === 'shrink' ? size + 1 : size,
    offset: size,
  })
  const previous = { provider: defaultAdapter.provider, path, ordinal: 0, id: 1, cursor, translator_state: 'stale' }
  const adapter = { ...defaultAdapter, discover: async () => [path] }
  const { changes } = await adapter.plan(new Map([[path, previous]]))
  const change = await changes[Symbol.asyncIterator]().next()
  expect(change.value).toMatchObject({ first: true, last: true, reset: true, frame: { start: 0, end: size } })
  expect(change.value.translator.serialize()).toBe(adapter.createTranslator(path).serialize())
})
