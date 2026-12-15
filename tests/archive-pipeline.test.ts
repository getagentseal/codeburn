import { EventEmitter } from 'node:events'
import { statSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { decode } from '../src/archive/codec.js'
import { defaultAdapter } from '../src/archive/adapter.js'
import { pipeline } from '../src/archive/pipeline.js'
import { archiveFixture, jsonl, prompt } from './fixtures/archive.js'

const file = archiveFixture()
const dispatched = vi.fn()
const constructed = vi.fn()
vi.mock('node:os', { spy: true })
vi.mock('node:worker_threads', async importOriginal => ({
  ...await importOriginal<typeof import('node:worker_threads')>(),
  Worker: class extends EventEmitter {
    constructor() {
      super()
      constructed()
    }
    postMessage() {
      dispatched()
      this.emit('message', { kind: 'too-large' })
    }
    terminate() {}
  },
}))

it('rereads an oversized worker reply locally and delivers every window in order', async () => {
  const { availableParallelism } = await import('node:os')
  vi.mocked(availableParallelism).mockReturnValue(3)
  vi.spyOn(process, 'availableMemory').mockReturnValue(2 ** 30)
  const sources = ['first', 'second'].map((name, ordinal) => {
    const path = file(name)
    writeFileSync(path, jsonl(prompt(name)))
    const { size, dev, ino } = statSync(path)
    return { path, size, ordinal, reset: false, offset: 0, inode: `${dev}:${ino}` }
  })
  const lines = []
  for await (const { result } of pipeline(sources, 16 * 1024 * 1024)) {
    if ('error' in result || !result.frame) throw new Error('Missing frame')
    lines.push(...decode(result.frame))
  }
  expect(dispatched).toHaveBeenCalledOnce()
  expect(lines).toEqual(['first', 'second'].map(id => JSON.stringify(prompt(id))))
})

it('honors an explicit worker limit for a registered adapter', async () => {
  dispatched.mockClear()
  constructed.mockClear()
  const { availableParallelism } = await import('node:os')
  vi.mocked(availableParallelism).mockReturnValue(64)
  vi.spyOn(process, 'availableMemory').mockReturnValue(2 ** 30)
  const sources = ['limited-first', 'limited-second'].map((name, ordinal) => {
    const path = file(name)
    writeFileSync(path, jsonl(prompt(name)))
    const { size, dev, ino } = statSync(path)
    return { path, size, ordinal, reset: false, offset: 0, inode: `${dev}:${ino}` }
  })
  for await (const { result } of pipeline(sources, 64 * 1024 * 1024, defaultAdapter, 2)) {
    if ('error' in result) throw new Error(result.error)
  }
  expect(constructed).toHaveBeenCalledTimes(2)
})
