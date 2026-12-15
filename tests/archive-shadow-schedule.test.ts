import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { archiveFixture } from './fixtures/archive.js'

const { children, spawnMock } = vi.hoisted(() => ({
  children: [] as FakeChild[],
  spawnMock: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + children.length, unref: vi.fn(), kill: vi.fn(),
    })
    children.push(child)
    return child
  }),
}))

vi.mock('node:child_process', async () => ({
  ...(await vi.importActual<typeof import('node:child_process')>('node:child_process')),
  spawn: spawnMock,
}))

type FakeChild = InstanceType<typeof EventEmitter> & {
  pid: number
  unref: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}

const file = archiveFixture()
let scheduleBuild: typeof import('../src/shadow/build.js').scheduleBuild
let stopBuild: typeof import('../src/shadow/build.js').stopBuild
let recordBuild: typeof import('../src/shadow/stats.js').recordBuild

beforeEach(async () => {
  vi.useFakeTimers()
  children.length = 0
  spawnMock.mockClear()
  const shadow = await import('../src/shadow/build.js')
  const stats = await import('../src/shadow/stats.js')
  scheduleBuild = shadow.scheduleBuild
  stopBuild = shadow.stopBuild
  recordBuild = stats.recordBuild
  file()
})

afterEach(() => {
  stopBuild()
  vi.useRealTimers()
})

function closeBuild(complete: boolean, error?: string) {
  recordBuild({ time: new Date().toISOString(), seconds: 1, filesRead: 1, complete, error })
  if (complete === false && !error) children.at(-1)?.emit('message', 'catching-up')
  children.at(-1)?.emit('close', 0)
}

it('continues catch-up back to back, then stops when caught up', async () => {
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  expect(children).toHaveLength(1)

  closeBuild(false)
  expect(children).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(249)
  expect(children).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(2)

  closeBuild(true)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(children).toHaveLength(2)
})

it('gives a fallback burst time to finish before writing counters or launching a build', async () => {
  const { buildingArchive, fallbackMaintenance } = await import('../src/shadow/build.js')
  const queue: (() => void)[] = []
  const shadow = { enabled: true, readFallback: 'stale-derivation' }
  const fallback = fallbackMaintenance(shadow, run => queue.push(run))
  const { recordRead } = await import('../src/shadow/stats.js')
  const counters = join(process.env.CODEBURN_CACHE_DIR!, 'archive', 'shadow.sqlite')
  recordRead({ reason: 'stale-derivation' })
  fallback.schedule()
  await vi.advanceTimersByTimeAsync(249)
  recordRead({ reason: 'stale-derivation' })
  fallback.schedule()
  expect(children).toHaveLength(0)
  expect(existsSync(counters)).toBe(false)
  expect(buildingArchive()).toBe(false)
  expect(queue).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(queue).toHaveLength(1)
  expect(children).toHaveLength(0)
  expect(existsSync(counters)).toBe(false)
  queue[0]!()
  expect(children).toHaveLength(1)
  expect(existsSync(counters)).toBe(true)
  expect(buildingArchive()).toBe(true)
  closeBuild(true)
  expect(buildingArchive()).toBe(false)
})

it('queues catch-up and cooldown launches between requests and cancels queued work on stop', async () => {
  const { fallbackMaintenance } = await import('../src/shadow/build.js')
  const queue: (() => void)[] = []
  const shadow = { enabled: true, readFallback: 'archive-incomplete' }
  const fallback = fallbackMaintenance(shadow, run => queue.push(run))
  fallback.schedule()
  await vi.advanceTimersByTimeAsync(250)
  queue.shift()!()
  closeBuild(false)
  await vi.advanceTimersByTimeAsync(250)
  expect(children).toHaveLength(1)
  queue.shift()!()
  expect(children).toHaveLength(2)
  closeBuild(true)
  fallback.schedule()
  await vi.advanceTimersByTimeAsync(250)
  queue.shift()!()
  await vi.advanceTimersByTimeAsync(59_750)
  expect(children).toHaveLength(2)
  stopBuild()
  queue.shift()!()
  expect(children).toHaveLength(2)
})

it('does not spin after a cooldown no-op or after stopping', async () => {
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  closeBuild(true)
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(59_999)
  expect(children).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(2)
  children.at(-1)?.emit('close', 0)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(children).toHaveLength(2)
  stopBuild()
})

it('restarts after a catch-up child is killed', async () => {
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  children[0]?.emit('message', 'catching-up')
  stopBuild()

  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  expect(children).toHaveLength(2)
  closeBuild(true)
  expect(children[0]?.kill).toHaveBeenCalledTimes(1)
})

it('bounds busy-child retries', async () => {
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  for (let attempt = 0; attempt < 5; attempt++) {
    children.at(-1)?.emit('message', 'busy')
    children.at(-1)?.emit('close', 0)
    await vi.advanceTimersByTimeAsync(250)
  }
  expect(children).toHaveLength(5)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(children).toHaveLength(5)
})
