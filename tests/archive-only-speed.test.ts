import { appendFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

  /// A one-shot CLI's feed and tool copy: a new process, nothing kept in memory from an earlier copy.
  async function freshTools() {
    vi.resetModules()
    // The Codex provider resolves its folder from HOME at import.
    const home = process.env.HOME!
    vi.stubEnv('HOME', dirname(codexHome))
    let fresh: typeof import('../src/archive/build.js')
    let parser: typeof import('../src/parser.js')
    try {
      fresh = await import('../src/archive/build.js')
      parser = await import('../src/parser.js')
      await (await import('../src/models.js')).loadPricing()
    } finally {
      vi.stubEnv('HOME', home)
    }
    return async () => {
      await parser.feedArchivedTools()
      return fresh.buildArchivedTools()
    }
  }

  const note = (provider: string, value: string | null) => {
    const db = new DatabaseSync(archivePath())
    try { db.prepare('UPDATE state SET copy_note=$value WHERE provider=$provider').run({ provider, value }) } finally { db.close() }
  }

  it('a step for a tool\'s decline steps Claude only when the read still declines, and then reads a moved Claude log', async () => {
    await loadPricing()
    logs()
    expect(await stepArchive('archive-missing', () => {})).toBe('built')
    const before = toolSteps()
    codexRequest(codexLog())
    writeFileSync(file('b'), jsonl(prompt('b1', at(0, 0, 1)), reply('b1', 20, at(0, 0, 2))))
    await tick()
    resetTripwire()
    const answers = vi.fn(async () => true)
    expect(await stepArchive('source-changed', () => {}, undefined, answers, { tool: 'codex' })).toBe('built')
    expect(answers).toHaveBeenCalledTimes(1)
    expect(tripwireCounts().claudeSteps).toBe(0)
    expect(toolSteps().codex).not.toBe(before.codex)
    expect(toolSteps().gemini).toBe(before.gemini)
    const claudeLogs = () => readSnapshot(archivePath(), db => Number(db.prepare("SELECT count(*) AS n FROM sources WHERE provider='claude'").get()!.n))
    expect(claudeLogs()).toBe(1)
    codexRequest(codexLog())
    await tick()
    const declines = vi.fn(async () => false)
    expect(await stepArchive('source-changed', () => {}, undefined, declines, { tool: 'codex' })).toBe('built')
    expect(tripwireCounts().claudeSteps).toBe(1)
    expect(claudeLogs()).toBe(2)
  }, 60_000)

  it('reads again after the tools are copied, before another Claude step', async () => {
    await loadPricing()
    logs()
    expect(await stepArchive('archive-missing', () => {})).toBe('built')
    codexRequest(codexLog())
    writeFileSync(file('b'), jsonl(prompt('b1', at(0, 0, 1)), reply('b1', 20, at(0, 0, 2))))
    writeFileSync(file('c'), jsonl(prompt('c1', at(0, 0, 1)), reply('c1', 20, at(0, 0, 2))))
    await tick()
    // One log per Claude step: the first step leaves the other for the next.
    vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
    resetTripwire()
    const reads = [false, true]
    const ready = vi.fn(async () => reads.shift()!)
    expect(await stepArchive('source-changed', () => {}, undefined, ready)).toBe('built')
    expect(ready).toHaveBeenCalledTimes(2)
    expect(tripwireCounts().claudeSteps).toBe(1)
  }, 60_000)

  it('a new process copies only the tool whose stored sessions moved', async () => {
    await loadPricing()
    logs()
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name).sort()).toEqual(['codex', 'gemini'])
    const first = toolSteps()
    await tick()
    expect(await (await freshTools())()).toEqual([])
    expect(toolSteps()).toEqual(first)
    codexRequest(codexLog())
    expect((await (await freshTools())()).map(built => built.name)).toEqual(['codex'])
    const second = toolSteps()
    expect(second.codex).not.toBe(first.codex)
    expect(second.gemini).toBe(first.gemini)
  }, 60_000)

  it('a lost, corrupt or stale note still copies the tool', async () => {
    await loadPricing()
    logs()
    await feedArchivedTools()
    await buildArchivedTools()
    await tick()
    note('gemini', null)
    expect((await (await freshTools())()).map(built => built.name)).toEqual(['gemini'])
    await tick()
    note('gemini', '["half')
    expect((await (await freshTools())()).map(built => built.name)).toEqual(['gemini'])
    await tick()
    // A note of an earlier step than the notebook's last one, as an older CodeBurn would leave it.
    const stored = readSnapshot(archivePath(), db => String(db.prepare("SELECT copy_note FROM state WHERE provider='gemini'").get()!.copy_note))
    const [input] = JSON.parse(stored) as [string, string]
    note('gemini', JSON.stringify([input, '2000-01-01T00:00:00.000Z']))
    expect((await (await freshTools())()).map(built => built.name)).toEqual(['gemini'])
    // A note of another section than the one stored now.
    await tick()
    note('codex', JSON.stringify(['other', readSnapshot(archivePath(), db => String(db.prepare("SELECT step_started_at FROM state WHERE provider='codex'").get()!.step_started_at))]))
    expect((await (await freshTools())()).map(built => built.name)).toEqual(['codex'])
    expect(await (await freshTools())()).toEqual([])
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
    // One step, which copied the tool and made no Claude step.
    expect(tripwireCounts().steps).toBe(1)
    expect(tripwireCounts().claudeSteps).toBe(0)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected = await payload()
    expect(alignNumbers(expected, answer)).toEqual(expected)
  }, 120_000)
})

describe('notebook-only answers while a Claude line is half written', () => {
  const file = archiveFixture()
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

  async function old() {
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    try { return await payload() } finally { vi.stubEnv('CODEBURN_CACHE_DIR', cache) }
  }

  it('answers from the whole lines as the old way does, then counts the line once it is whole', async () => {
    await loadPricing()
    vi.stubEnv('CODEBURN_TZ', 'UTC')
    writeFileSync(file('a'), jsonl(prompt('a1', at(0, 0, 1)), reply('a1', 30, at(0, 0, 2))))
    expect((await only()).current.calls).toBe(1)
    const line = jsonl(reply('a2', 40, at(0, 0, 3)))
    appendFileSync(file('a'), line.slice(0, 40))
    await tick()
    resetTripwire()
    const cut = await only()
    expect(tripwireCounts().steps).toBe(0)
    expect(tripwireCounts().oldParse.answer).toBe(0)
    expect(cut.current.calls).toBe(1)
    const cutOld = await old()
    expect(alignNumbers(cutOld, cut)).toEqual(cutOld)
    appendFileSync(file('a'), line.slice(40))
    await tick()
    const whole = await only()
    expect(whole.current.calls).toBe(2)
    const wholeOld = await old()
    expect(alignNumbers(wholeOld, whole)).toEqual(wholeOld)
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
