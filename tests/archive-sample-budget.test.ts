import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { archivePath, openWriter } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import * as sample from '../src/shadow/sample.js'
import { flushComparisons, readShadowStatus } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const read = { version: 'v', fingerprint: 'f', tails: new Map(), recent: new Map(), inactive: new Map() }
const args = ['status', '--period', 'week']
const GB = 1024 ** 3

/// A comparison that stands in for the normal-path child: it matches, or waits until it is aborted.
function fakeCompare(wait = false) {
  const calls: AbortSignal[] = []
  const compare = (_sample: unknown, signal: AbortSignal) => {
    calls.push(signal)
    if (!wait) return Promise.resolve(undefined)
    return new Promise<undefined>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
  }
  return { compare, calls }
}

function counts() {
  flushComparisons()
  return readShadowStatus().read
}

it('never starts a comparison for a memo hit', async () => {
  const { compare, calls } = fakeCompare()
  const sampler = sample.readSampler(() => 1, undefined, { minIntervalMs: 0, memoryOk: () => true, compare })
  for (let i = 0; i < 12; i++) {
    sampler.afterReply(read, args, '{}', 1, true)
    await sampler.drain(1000)
  }
  expect(calls).toHaveLength(0)
  expect(counts()).toMatchObject({ answered: 12, sampled: 0, skippedMoved: 0, failed: 0 })
})

it('starts at most one comparison per interval, on the first and every tenth derived answer', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-16T09:00:00Z'), toFake: ['Date'] })
  try {
    const { compare, calls } = fakeCompare()
    const sampler = sample.readSampler(() => 1, undefined, { minIntervalMs: 10 * 60_000, memoryOk: () => true, compare })
    const answer = async () => {
      sampler.afterReply(read, args, '{}', 1)
      await sampler.drain(1000)
    }
    for (let i = 1; i <= 20; i++) await answer()
    expect(calls).toHaveLength(1)
    vi.setSystemTime(Date.now() + 10 * 60_000)
    for (let i = 21; i <= 30; i++) await answer()
    expect(calls).toHaveLength(2)
    expect(counts()).toMatchObject({ answered: 30, sampled: 2, skippedBudget: 2, failed: 0 })
  } finally {
    vi.useRealTimers()
  }
})

it('skips a comparison while memory is short', async () => {
  const { compare, calls } = fakeCompare()
  const sampler = sample.readSampler(() => 1, undefined, { minIntervalMs: 0, memoryOk: () => false, compare })
  sampler.afterReply(read, args, '{}', 1)
  await sampler.drain(1000)
  expect(calls).toHaveLength(0)
  expect(counts()).toMatchObject({ answered: 1, sampled: 0, skippedBudget: 1 })
  // The child can take 3.5 GB: it starts only when that and this helper fit in half the machine.
  expect(sample.sampleMemoryOk(0.5 * GB, 16 * GB)).toBe(true)
  expect(sample.sampleMemoryOk(5 * GB, 16 * GB)).toBe(false)
  expect(sample.sampleMemoryOk(1 * GB, 8 * GB)).toBe(false)
})

it('gives the exclusive turn back as soon as a request needs to derive', async () => {
  const { compare, calls } = fakeCompare(true)
  let held = false
  const exclusive = async <T>(work: () => Promise<T>) => {
    held = true
    try { return await work() } finally { held = false }
  }
  const sampler = sample.readSampler(() => 1, exclusive, { minIntervalMs: 0, memoryOk: () => true, compare })
  sampler.afterReply(read, args, '{}', 1)
  await vi.waitFor(() => expect(calls).toHaveLength(1))
  expect(held).toBe(true)
  sampler.preempt()
  await vi.waitFor(() => expect(held).toBe(false), { timeout: 500 })
  expect(counts()).toMatchObject({ answered: 1, sampled: 0, skippedBudget: 1, failed: 0 })
})

it('starts no comparison for a serve helper\'s memo hits', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('m', 10, now)))
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  expect(archive('build', '--provider', 'claude').complete).toBe(true)
  vi.stubEnv('CODEBURN_SAMPLE_BUDGET', 'off')
  // Comparisons started, whether they matched or found the inputs moved under them.
  const started = () => { const { sampled, skippedMoved, failed } = readShadowStatus().read; return sampled + skippedMoved + failed }
  // Holding the write lock keeps the helper's own build from moving the archive under the comparison.
  const writer = openWriter(archivePath()).db
  const generations: number[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'])
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value!)
  try {
    expect(await next()).toMatchObject({ ready: true })
    for (let id = 1; id <= 12; id++) {
      child.stdin.write(jsonl({ id, args: ['status', '--format', 'menubar-json', '--provider', 'claude', '--no-optimize', '--no-timeline', '--period', 'week'] }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame).toMatchObject({ ok: true, id })
      generations.push(frame.generation.n)
      if (id === 1) await vi.waitFor(() => expect(started()).toBe(1), { timeout: 20_000 })
    }
  } finally {
    child.stdin.end()
    await exit
    writer.close()
  }
  // A memo hit re-serves the generation its answer was derived under.
  const derived = new Set(generations).size
  expect(derived).toBeLessThan(5)
  // The first derived answer, and at most a retry of a moved one on the next derived answer.
  expect(started()).toBeGreaterThanOrEqual(1)
  expect(started()).toBeLessThanOrEqual(derived)
  expect(readShadowStatus().read).toMatchObject({ answered: 12, skippedBudget: 0, failed: 0, mismatches: 0 })
}, 60_000)
