import { appendFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildArchivedTools } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { answerFromArchive, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, feedArchivedTools } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'
import gemini from './fixtures/served/gemini.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

// The Codex provider resolves its folder from HOME once, at import, as the fixture does.
const codexHome = join(process.env.HOME!, '.codex')

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

/// When each tool other than Claude was last stepped.
const toolSteps = () => readSnapshot(archivePath(), db => Object.fromEntries(db.prepare("SELECT provider, step_started_at FROM state WHERE provider<>'claude'")
  .all().map(row => [String(row.provider), String(row.step_started_at)])))

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

function codexLog() {
  const dir = join(codexHome, 'sessions', ...toDateString(new Date(at(0, 0, 1))).split('-'))
  return join(dir, readdirSync(dir)[0]!)
}

/// One more Codex request in the log.
function codexRequest(log: string) {
  appendFileSync(log, jsonl({ type: 'event_msg', timestamp: at(0, 0, 1), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 500, output_tokens: 100 }, total_token_usage: { total_tokens: 1800 } } } }))
}

describe('a step while only some logs moved', () => {
  const file = archiveFixture()

  function logs() {
    writeFileSync(file('a'), jsonl(prompt('a1', at(1, 9)), reply('a1', 30, at(1, 10))))
    codexRollout('live', at(0, 0, 1), process.env.HOME!, 'codex prompt')
    gemini(process.env.HOME!)
  }

  it('steps only Claude when the read answers after the Claude step', async () => {
    await loadPricing()
    logs()
    expect(await stepArchive('archive-missing', () => {})).toBe('built')
    const before = toolSteps()
    expect(Object.keys(before).sort()).toEqual(['codex', 'gemini'])
    writeFileSync(file('b'), jsonl(prompt('b1', at(0, 0, 1)), reply('b1', 20, at(0, 0, 2))))
    resetTripwire()
    await tick()
    const ready = vi.fn(async () => true)
    expect(await stepArchive('source-changed', () => {}, undefined, ready)).toBe('built')
    expect(ready).toHaveBeenCalledTimes(1)
    // No tool's logs were read and none was copied again.
    expect(tripwireCounts().oldParse.build).toBe(0)
    expect(toolSteps()).toEqual(before)
  }, 60_000)

  it('steps the other tools when the read still declines after the Claude step', async () => {
    await loadPricing()
    logs()
    expect(await stepArchive('archive-missing', () => {})).toBe('built')
    const before = toolSteps()
    codexRequest(codexLog())
    await tick()
    const ready = vi.fn(async () => false)
    expect(await stepArchive('source-changed', () => {}, undefined, ready)).toBe('built')
    expect(ready).toHaveBeenCalledTimes(1)
    expect(toolSteps().codex).not.toBe(before.codex)
  }, 60_000)

  it('copies again only the tools whose stored sessions changed', async () => {
    await loadPricing()
    logs()
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name).sort()).toEqual(['codex', 'gemini'])
    const first = toolSteps()
    await tick()
    // Nothing moved: no tool is stepped again.
    await feedArchivedTools()
    expect(await buildArchivedTools()).toEqual([])
    expect(toolSteps()).toEqual(first)
    // A Codex log moved: Codex alone is copied, and the copy holds the new request.
    codexRequest(codexLog())
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name)).toEqual(['codex'])
    const second = toolSteps()
    expect(second.codex).not.toBe(first.codex)
    expect(second.gemini).toBe(first.gemini)
  }, 60_000)
})

describe('notebook-only answers while a tool writes', () => {
  archiveFixture()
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

  it('holds a Codex log that moved after its tools were copied, as the old way reads it', async () => {
    await loadPricing()
    vi.stubEnv('CODEBURN_TZ', 'UTC')
    codexRollout('live', at(0, 0, 1), process.env.HOME!, 'codex prompt')
    gemini(process.env.HOME!)
    expect((await only()).current.calls).toBe(1)
    codexRequest(codexLog())
    await tick()
    resetTripwire()
    const answer = await only()
    expect(answer.current.calls).toBe(2)
    expect(tripwireCounts().oldParse.answer).toBe(0)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected = await payload()
    expect(alignNumbers(expected, answer)).toEqual(expected)
  }, 120_000)
})

describe('a log caught mid-line', () => {
  it('is read again a moment later, with no step', async () => {
    const step = vi.fn(async () => 'built' as const)
    const reads = [{ reason: 'partial-tail' }, { version: 'v', value: 1 }]
    const read = vi.fn(async () => reads.shift()!)
    expect(await answerFromArchive(read, step, () => {})).toEqual({ version: 'v', value: 1 })
    expect(step).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('still cut on the second read ends the read, with no step', async () => {
    const step = vi.fn(async () => 'still' as const)
    const read = vi.fn(async () => ({ reason: 'partial-tail' }))
    const began = Date.now()
    await expect(answerFromArchive(read, step, () => {})).rejects.toThrow(/notebook cannot answer yet \(partial-tail\)/)
    expect(step).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(2)
    expect(Date.now() - began).toBeLessThan(2000)
  })
})
