import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildArchivedTools } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { resetStalledTools, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, feedArchivedTools, setShardPublishCoalescing } from '../src/parser.js'
import { storedSectionIds } from '../src/session-cache.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, codexRollout, jsonl } from './fixtures/archive.js'
import gemini from './fixtures/served/gemini.js'
import warp from './fixtures/served/warp.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

// The Codex provider resolves its folder from HOME once, at import, as the fixture does.
const codexHome = join(process.env.HOME!, '.codex')
const codexDir = () => join(codexHome, 'sessions', ...toDateString(new Date(at(0, 0, 1))).split('-'))
const tick = () => new Promise(resolve => setTimeout(resolve, 5))

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
  resetStalledTools()
})

/// One more Codex request in the log.
function codexRequest() {
  const log = join(codexDir(), readdirSync(codexDir())[0]!)
  appendFileSync(log, jsonl({ type: 'event_msg', timestamp: at(0, 0, 1), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 500, output_tokens: 100 }, total_token_usage: { total_tokens: 1800 } } } }))
}

const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

async function payload() {
  const { periodInfo, opts } = statusRequest(argv, 'today' as never)
  clearSessionCache()
  return rounded(await buildMenubarPayloadForRange(periodInfo, opts)) as { current: { calls: number } }
}

async function only() {
  process.env.CODEBURN_ARCHIVE = 'only'
  try { return await payload() } finally { delete process.env.CODEBURN_ARCHIVE }
}

/// The old way, reading the same logs into stored sessions of its own.
async function old() {
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
  try { return await payload() } finally { vi.stubEnv('CODEBURN_CACHE_DIR', cache) }
}

const toolSteps = () => readSnapshot(archivePath(), db => Object.fromEntries(db.prepare("SELECT provider, step_started_at FROM state WHERE provider<>'claude'")
  .all().map(row => [String(row.provider), String(row.step_started_at)])))

describe('a tool whose log is gone', () => {
  archiveFixture()

  it('is not copied again while nothing of it moved, though the gone log was stored under an older filter', async () => {
    await loadPricing()
    codexRollout('kept', at(0, 0, 1), process.env.HOME!, 'kept prompt')
    codexRollout('gone', at(0, 0, 2), process.env.HOME!, 'gone prompt')
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name)).toEqual(['codex'])
    rmSync(join(codexDir(), readdirSync(codexDir()).find(name => name.includes('gone'))!))
    await tick()
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name)).toEqual(['codex'])
    // The gone log's lines were stored before the last filter change, which no copy reads again: its session left
    // the stored sessions, and its entry is noted as removed.
    const db = new DatabaseSync(archivePath())
    try {
      db.prepare(`UPDATE frames SET filter_version=filter_version-1 WHERE source_id IN (SELECT id FROM sources
        WHERE provider='codex' AND path LIKE '%gone%')`).run()
    } finally { db.close() }
    const before = toolSteps()
    for (let step = 0; step < 2; step++) {
      await tick()
      await feedArchivedTools()
      expect(await buildArchivedTools()).toEqual([])
    }
    expect(toolSteps()).toEqual(before)
  }, 60_000)
})

describe('a tool whose read declines while its copy note matches', () => {
  archiveFixture()

  function logs() {
    vi.stubEnv('CODEBURN_TZ', 'UTC')
    codexRollout('live', at(0, 0, 1), process.env.HOME!, 'codex prompt')
    gemini(process.env.HOME!)
  }

  it('is copied by the step for its decline, and the read answers with its new request', async () => {
    await loadPricing()
    logs()
    await feedArchivedTools()
    await buildArchivedTools()
    codexRequest()
    await tick()
    await feedArchivedTools()
    // A note naming the stored sessions as they are now, as a step that copied them would leave it.
    const input = (await storedSectionIds())!.get('codex')!
    const db = new DatabaseSync(archivePath())
    try {
      db.prepare("UPDATE state SET copy_note=json_array($input, step_started_at) WHERE provider='codex'").run({ input })
    } finally { db.close() }
    const before = toolSteps()
    await tick()
    resetTripwire()
    const ready = vi.fn(async () => true)
    expect(await stepArchive('source-changed', () => {}, undefined, ready, { tool: 'codex' })).toBe('built')
    expect(tripwireCounts().claudeSteps).toBe(0)
    expect(toolSteps().codex).not.toBe(before.codex)
    expect(toolSteps().gemini).toBe(before.gemini)
  }, 60_000)

  it('in a helper that holds back its stored sessions, answers a moved log once and then reads without a step', async () => {
    await loadPricing()
    logs()
    setShardPublishCoalescing(true)
    try {
      expect((await only()).current.calls).toBe(1)
      codexRequest()
      await tick()
      resetTripwire()
      const answer = await only()
      expect(tripwireCounts().steps).toBe(1)
      expect(tripwireCounts().oldParse.answer).toBe(0)
      expect(answer.current.calls).toBe(2)
      const expected = await old()
      expect(alignNumbers(expected, answer)).toEqual(expected)
      // The step copied the tool: the next answer reads it with no step.
      resetTripwire()
      expect((await only()).current.calls).toBe(2)
      expect(tripwireCounts().steps).toBe(0)
    } finally {
      setShardPublishCoalescing(false)
    }
  }, 120_000)
})

describe('a tool whose source cannot be read', () => {
  archiveFixture()

  /// Warp's database with its requests moved to yesterday, so today's answers count them.
  function recentWarp() {
    const env = warp(process.env.HOME!)!
    const db = new DatabaseSync(env.WARP_DB_PATH!)
    try {
      db.prepare('UPDATE ai_queries SET start_ts=$at').run({ at: at(0, 0, 1).replace('T', ' ').replace('Z', '') })
      db.prepare('UPDATE agent_conversations SET last_modified_at=$at').run({ at: at(0, 0, 1).replace('T', ' ').replace(/\.\d+Z$/, '') })
    } finally { db.close() }
    return env.WARP_DB_PATH!
  }

  it('answers as the old way does, and is not stepped again while nothing of it changes', async () => {
    await loadPricing()
    vi.stubEnv('CODEBURN_TZ', 'UTC')
    codexRollout('live', at(0, 0, 1), process.env.HOME!, 'codex prompt')
    const readable = recentWarp()
    vi.stubEnv('WARP_DB_PATH', readable)
    const first = await only() as { current: { providers: Record<string, number> } }
    expect(first.current.providers.warp).toBeGreaterThan(0)
    // The tool now reads a database the system will not open (here a new path, so the stored derivation is stale, as
    // after a parse change), and its stored sessions cannot be brought up to it.
    const blocked = join(process.env.HOME!, 'blocked', 'warp.sqlite')
    mkdirSync(join(process.env.HOME!, 'blocked'))
    copyFileSync(readable, blocked)
    chmodSync(blocked, 0o000)
    vi.stubEnv('WARP_DB_PATH', blocked)
    try {
      resetTripwire()
      const answer = await only()
      expect(tripwireCounts().oldParse.answer).toBe(0)
      expect(tripwireCounts().steps).toBe(1)
      const expected = await old()
      expect(alignNumbers(expected, answer)).toEqual(expected)
      // Nothing of it changed: the next answers make no step for it.
      for (let again = 0; again < 2; again++) {
        resetTripwire()
        expect(alignNumbers(expected, await only())).toEqual(expected)
        expect(tripwireCounts().steps).toBe(0)
        expect(tripwireCounts().oldParse.answer).toBe(0)
      }
    } finally {
      chmodSync(blocked, 0o644)
    }
  }, 120_000)
})
