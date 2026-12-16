import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { FILTER_VERSION } from '../src/archive/filter.js'
import { derivationKey } from '../src/archive/writer.js'
import { getConfigFilePath, readConfig } from '../src/config.js'
import { applyPricingConfig } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, rounded, shapes, statusRequest, turnless, type Period } from './helpers/menubar-equality.js'

const file = archiveFixture()
afterEach(() => {
  vi.useRealTimers()
  applyPricingConfig({})
})

const reads: Array<[string[], Period]> = [[shapes.all, 'today'], [shapes.all, 'month'], [shapes.desktop, '30days']]

async function normal([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  clearSessionCache()
  return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
}

async function archived([argv, period]: [string[], Period]) {
  const { periodInfo, opts } = statusRequest(argv, period)
  const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv))
  return 'reason' in read ? { reason: read.reason } : { value: rounded(read.value) }
}

/// The step a resident helper runs after a fallback, in its own process.
function rebuild() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'archive', 'build', '--provider', 'claude', '--format', 'json'], { env: { ...process.env } })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  const state = { exited: false }
  const done = once(child, 'exit').then(([code]) => {
    state.exited = true
    expect(code, err).toBe(0)
    return JSON.parse(out) as { filesRead: number; sourcesReread: number; complete: boolean }
  })
  return { state, done }
}

async function expectedPayloads() {
  const out = []
  for (const read of reads) out.push(await normal(read))
  return out
}

/// Polls through a rebuild in another process: each answer is the normal one
/// while the archive declines, or the archive's own once the rebuild commits;
/// never the old derivation or a half-built archive, and none waits on the build.
async function pollThroughRebuild(expected: unknown[]) {
  for (const read of reads) expect(await archived(read)).toEqual({ reason: 'stale-derivation' })
  const build = rebuild()
  let polls = 0
  let slowest = 0
  while (!build.state.exited) {
    for (const [i, read] of reads.entries()) {
      const started = performance.now()
      const actual = await archived(read)
      if ('reason' in actual) {
        expect(actual.reason, read.join(' ')).toBe('stale-derivation')
        expect(await normal(read), read.join(' ')).toEqual(expected[i])
      } else {
        expect(alignNumbers(expected[i], actual.value), read.join(' ')).toEqual(expected[i])
      }
      slowest = Math.max(slowest, performance.now() - started)
      polls++
    }
  }
  const result = await build.done
  expect(polls).toBeGreaterThan(0)
  expect(slowest).toBeLessThan(5_000)
  expect(result.complete).toBe(true)
  for (const [i, read] of reads.entries()) {
    const actual = await archived(read)
    expect('value' in actual, JSON.stringify(actual)).toBe(true)
    expect(alignNumbers(expected[i], (actual as { value: unknown }).value), read.join(' ')).toEqual(expected[i])
  }
  return result
}

it('answers every poll through the rebuilds after a price change and then a filter change', async () => {
  await menubarFixture(file)
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  const before = await expectedPayloads()

  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ modelAliases: { 'claude-sonnet-4-5': 'claude-opus-4-5' } }))
  applyPricingConfig(await readConfig())
  const repriced = await expectedPayloads()
  expect(repriced[0]).not.toEqual(before[0])
  // New prices come from the stored frames: no log is read again.
  expect(await pollThroughRebuild(repriced)).toMatchObject({ filesRead: 0, sourcesReread: 0 })

  // What an upgrade that changes the filter finds: frames and a key from the one before.
  const db = openSqlite(archivePath(), false)
  try {
    db.exec(`UPDATE frames SET filter_version=${FILTER_VERSION - 1}`)
    db.prepare("UPDATE state SET derivation_key=? WHERE provider='claude'").run(derivationKey({ ...defaultAdapter, filterVersion: FILTER_VERSION - 1 }))
  } finally { db.close() }
  expect(await expectedPayloads()).toEqual(repriced)
  // A filter change reads every source it filtered again.
  const refiltered = await pollThroughRebuild(repriced)
  expect(refiltered.sourcesReread).toBeGreaterThan(0)
  expect(refiltered.sourcesReread).toBe(refiltered.filesRead)
}, 120_000)
