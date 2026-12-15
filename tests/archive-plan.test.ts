import { statSync, writeFileSync } from 'node:fs'
import { defaultAdapter } from '../src/archive/adapter.js'
import { archiveFixture } from './fixtures/archive.js'
import { expect, it } from 'vitest'
import { batches, type Source } from '../src/archive/plan.js'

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
