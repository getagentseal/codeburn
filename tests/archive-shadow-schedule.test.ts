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
  await vi.advanceTimersByTimeAsync(299_999)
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

it('retries a busy child with growing pauses for ten seconds, then every thirty, never waiting the step interval', async () => {
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  const busy = () => {
    children.at(-1)?.emit('message', 'busy')
    children.at(-1)?.emit('close', 0)
  }
  for (const pause of [250, 500, 1000, 2000, 4000, 4000]) {
    const launched = children.length
    busy()
    await vi.advanceTimersByTimeAsync(pause - 1)
    expect(children).toHaveLength(launched)
    await vi.advanceTimersByTimeAsync(1)
    expect(children).toHaveLength(launched + 1)
  }
  // Ten seconds of turns away: the next try waits thirty seconds, then the quick retries start over.
  busy()
  await vi.advanceTimersByTimeAsync(29_999)
  expect(children).toHaveLength(7)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(8)
  busy()
  await vi.advanceTimersByTimeAsync(250)
  expect(children).toHaveLength(9)
  // A step that ran waits the interval again.
  closeBuild(true)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(children).toHaveLength(9)
})

it('waits the configured step interval, five minutes by default', async () => {
  const { shadowSettings } = await import('../src/shadow/capture.js')
  expect(shadowSettings({}).stepMs).toBe(300_000)
  expect(shadowSettings({ archiveStepIntervalMinutes: 3 }).stepMs).toBe(180_000)
  expect(shadowSettings({ archiveStepIntervalMinutes: 0 }).stepMs).toBe(60_000)
  expect(shadowSettings({ archiveStepIntervalMinutes: 9999 }).stepMs).toBe(360 * 60_000)
  expect(shadowSettings({ archiveStepIntervalMinutes: Number.NaN }).stepMs).toBe(300_000)
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  closeBuild(true)
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(299_999)
  expect(children).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(2)

  const { fallbackMaintenance } = await import('../src/shadow/build.js')
  fallbackMaintenance({ enabled: true, ...shadowSettings({ archiveStepIntervalMinutes: 3 }) }, run => run())
  closeBuild(true)
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(179_999)
  expect(children).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(3)
  fallbackMaintenance({ enabled: true, ...shadowSettings({}) }, run => run())
})

it('steps right after local midnight even inside the interval', async () => {
  vi.setSystemTime(new Date(2026, 0, 1, 23, 58, 0))
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  closeBuild(true)
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(119_999)
  expect(children).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(2)
})

it('asks for a prompt step when a read declines for a reason a step can fix', async () => {
  const { fallbackMaintenance } = await import('../src/shadow/build.js')
  const queue: (() => void)[] = []
  const shadow = { enabled: true, readFallback: undefined as string | undefined }
  const fallback = fallbackMaintenance(shadow, run => queue.push(run))
  scheduleBuild()
  await vi.advanceTimersByTimeAsync(0)
  expect(spawnMock.mock.calls.at(-1)?.[1]).not.toContain('--prompt')
  closeBuild(true)
  await vi.advanceTimersByTimeAsync(10_000)
  shadow.readFallback = 'source-changed'
  fallback.schedule()
  await vi.advanceTimersByTimeAsync(250)
  queue.shift()!()
  await vi.advanceTimersByTimeAsync(49_749)
  expect(children).toHaveLength(1)
  queue.splice(0).forEach(run => run())
  await vi.advanceTimersByTimeAsync(1)
  queue.splice(0).forEach(run => run())
  expect(children).toHaveLength(2)
  expect(spawnMock.mock.calls.at(-1)?.[1]).toContain('--prompt')

  closeBuild(true)
  shadow.readFallback = 'oversized-source'
  fallback.schedule()
  await vi.advanceTimersByTimeAsync(250)
  queue.shift()!()
  await vi.advanceTimersByTimeAsync(120_000)
  queue.splice(0).forEach(run => run())
  expect(children).toHaveLength(2)
})

it('cools a child down by interval, prompt floor and local day', async () => {
  const { stepCooldown } = await import('../src/shadow/build.js')
  vi.setSystemTime(new Date(2026, 0, 2, 0, 1, 0))
  const done = (seconds: number, ...at: number[]) => ({
    time: new Date(2026, 0, ...(at as [number])).toISOString(), seconds, filesRead: 1, complete: true,
  })
  const today = done(20, 2, 0, 0, 50)
  expect(stepCooldown(null, 300_000, false)).toBe(0)
  expect(stepCooldown({ ...today, complete: false }, 300_000, false)).toBe(0)
  expect(stepCooldown(today, 300_000, false)).toBe(300_000)
  expect(stepCooldown(today, 300_000, true)).toBe(60_000)
  // Started 23:59:30 the day before and finished after midnight: the archive still holds yesterday.
  expect(stepCooldown(done(30, 2, 0, 0, 0), 300_000, false)).toBe(0)
})
