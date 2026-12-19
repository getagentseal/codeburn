import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { archivePath } from '../src/archive/database.js'
import { answerFromArchive, ArchiveOnlyError, archiveOnly, resetTripwire, tripwireCounts } from '../src/archive/only.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { serveRoute } from '../src/serve.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { getDateRange } from '../src/cli-date.js'
import { archiveFixture, at, codexRollout, jsonl, menubarSessions, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'
import { configure, startServe } from './helpers/serve-client.js'

// Every way an answer used to leave the archive for the old path, found with:
//   grep -n "shadow.read = { reason" src/main.ts                         7 route declines (status)
//   grep -n "ArchiveDeclined(\|return { reason" src/parser.ts            source-changed, discovery-failed, desktop-ledger, prepare reasons
//   grep -rn "reason: '" src/archive/status.ts src/archive/status-derive.ts src/archive/tool-status.ts   22 read declines
//   grep -n "'normal'\|coldToday\|loadToday\|archive-child-failed\|afterReply\|coldFirstPaintRangeStart(request" src/serve.ts
//   grep -n "loadHeldProvider(name" src/parser.ts                         archived tool read from its own stored sessions
//   grep -rln "parseAllSessions(" src                                     every one-shot, web, MCP, share and sync parse
const STEPPED = [
  'archive-missing', 'archive-incomplete', 'archive-unavailable', 'moving-day', 'stale-derivation', 'source-changed',
  'invalid-cursor', 'source-without-status', 'resumed-owner', 'project-changed', 'tool-not-built', 'stale-tool-parse',
  'pr-set-missed', 'discovery-failed', 'old-parse', 'undated-tail', 'resumed-tail', 'tool-result-tail',
  'streaming-conflict',
]
// A half-written last line is read again a moment later instead (archive-only-speed.test.ts).
const UNFIXABLE = ['desktop-ledger', 'oversized-source', 'unsupported-provider']

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

describe('the switch', () => {
  it('turns on from the config or CODEBURN_ARCHIVE=only, and off always wins', () => {
    expect(shadowSettings({ experimentalArchiveOnly: true })).toMatchObject({ enabled: true, readEnabled: true, only: true })
    expect(archiveOnly()).toBe(true)
    expect(shadowSettings({})).toMatchObject({ enabled: false, readEnabled: false, only: false })
    expect(archiveOnly()).toBe(false)
    process.env.CODEBURN_ARCHIVE = 'only'
    expect(shadowSettings({})).toMatchObject({ readEnabled: true, only: true })
    process.env.CODEBURN_ARCHIVE = 'off'
    expect(shadowSettings({ experimentalArchiveOnly: true, experimentalArchiveRead: true })).toMatchObject({ readEnabled: false, only: false })
    expect(archiveOnly()).toBe(false)
  })

  it('routes every served status to the archive, today and shapes the old path kept', () => {
    const status = (...args: string[]) => ['status', '--format', 'menubar-json', ...args]
    const today = status('--no-timeline', '--no-optimize')
    const shapes = [today, status('--period', 'week'), status('--period', 'week', '--project', 'x', '--no-timeline', '--no-optimize'),
      ['status', '--format', 'json'], ['status'], status('--period', 'yesterday', '--no-timeline', '--no-optimize')]
    expect(shapes.map(serveRoute)).toEqual(['normal', 'normal', 'normal', 'normal', 'normal', 'normal'])
    process.env.CODEBURN_ARCHIVE = 'only'
    expect(shapes.map(serveRoute)).toEqual(['archive-in-process', 'archive-child', 'archive-child', 'archive-child', 'archive-child', 'archive-in-process'])
    expect(serveRoute(['models', '--format', 'json'])).toBe('other')
  })
})

describe('a decline', () => {
  it.each(STEPPED)('%s steps the archive and reads again', async reason => {
    const step = vi.fn(async () => 'built' as const)
    const reads = [{ reason }, { version: 'v', value: 1 }]
    const read = await answerFromArchive(async () => reads.shift()!, step, () => {})
    expect(read).toEqual({ version: 'v', value: 1 })
    expect(step).toHaveBeenCalledTimes(1)
    expect(tripwireCounts()).toMatchObject({ steps: 1, answered: 1, declines: { [reason]: 1 } })
  })

  it.each(UNFIXABLE)('%s is a loud error, never an answer', async reason => {
    const step = vi.fn(async () => 'built' as const)
    await expect(answerFromArchive(async () => ({ reason }), step, () => {})).rejects.toBeInstanceOf(ArchiveOnlyError)
    expect(step).not.toHaveBeenCalled()
  })

  it('reads again after the last step', async () => {
    const step = vi.fn(async () => 'built' as const)
    const reads = [{ reason: 'source-changed' }, { reason: 'source-changed' }, { reason: 'source-changed' }, { reason: 'source-changed' }, { version: 'v', value: 1 }]
    expect(await answerFromArchive(async () => reads.shift()!, step, () => {})).toEqual({ version: 'v', value: 1 })
    expect(step).toHaveBeenCalledTimes(4)
  })

  it('a source that moves after every step that read logs ends in an error after four, never a loop', async () => {
    const step = vi.fn(async () => 'built' as const)
    const read = vi.fn(async () => ({ reason: 'source-changed' }))
    await expect(answerFromArchive(read, step, () => {})).rejects.toThrow(/notebook cannot answer yet \(source-changed\)/)
    expect(step).toHaveBeenCalledTimes(4)
    expect(read).toHaveBeenCalledTimes(5)
  })

  it('that a step cannot clear ends in an error once a step reads nothing, after a last read', async () => {
    const step = vi.fn(async () => 'still' as const)
    const read = vi.fn(async () => ({ reason: 'source-changed' }))
    await expect(answerFromArchive(read, step, () => {})).rejects.toThrow(/notebook cannot answer yet \(source-changed\)/)
    expect(read).toHaveBeenCalledTimes(2)
    expect(step).toHaveBeenCalledTimes(1)
    expect(tripwireCounts().errors).toEqual({ 'source-changed': 1 })
  })
})

describe('notebook-only answers', () => {
  const file = archiveFixture()
  const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

  async function payload(period: string) {
    const { periodInfo, opts } = statusRequest(argv, period as never)
    clearSessionCache()
    return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
  }

  async function oldAndOnly(period: string) {
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected = await payload(period)
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    process.env.CODEBURN_ARCHIVE = 'only'
    try {
      return { expected, actual: alignNumbers(expected, await payload(period)) }
    } finally {
      delete process.env.CODEBURN_ARCHIVE
    }
  }

  it('builds the archive on the first read, waits for it, and answers what the old path answers', async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
    codexRollout('c1', at(2, 11), process.env.HOME!, 'codex prompt')
    resetTripwire()
    const { expected, actual } = await oldAndOnly('week')
    expect(actual).toEqual(expected)
    expect((expected as { current: { calls: number } }).current.calls).toBeGreaterThan(1)
    expect(existsSync(archivePath())).toBe(true)
    const counts = tripwireCounts()
    expect(counts.steps).toBeGreaterThan(0)
    // The old-path run above parsed; only the feed for the Codex step may parse in this mode.
    const oldRun = counts.oldParse.answer
    resetTripwire()
    appendFileSync(file('a'), jsonl(prompt('a3', at(0, 0, 3)), reply('a3', 40, at(0, 0, 4))))
    for (const period of ['today', 'week', 'all']) {
      const pair = await oldAndOnly(period)
      expect(pair.actual, period).toEqual(pair.expected)
    }
    expect(oldRun).toBeGreaterThan(0)
    // Three old-path payloads parsed the appended log; the only-mode reads parsed nothing.
    const after = tripwireCounts()
    expect(after.oldParse.answer).toBeLessThanOrEqual(3)
    process.env.CODEBURN_ARCHIVE = 'only'
    resetTripwire()
    clearSessionCache()
    await parseAllSessions(getDateRange('week').range, 'all')
    await parseAllSessions(getDateRange('all').range, 'claude')
    expect(tripwireCounts().oldParse.answer).toBe(0)
  }, 120_000)

  it('never takes an archived tool from its own stored sessions', async () => {
    await loadPricing()
    menubarSessions(file)
    // The old path stores every tool's sessions; the archive has not stepped any of them.
    await payload('all')
    const { buildArchive } = await import('../src/archive/build.js')
    expect((await buildArchive()).complete).toBe(true)
    process.env.CODEBURN_ARCHIVE = 'only'
    shadowSettings({})
    const read = await withArchiveRead(() => parseAllSessions(getDateRange('all').range, 'all'))
    expect(read).toMatchObject({ reason: 'tool-not-built' })
    // The way in that every caller takes steps the tools and answers.
    clearSessionCache()
    resetTripwire()
    await parseAllSessions(getDateRange('all').range, 'all')
    expect(tripwireCounts()).toMatchObject({ oldParse: { answer: 0 } })
    expect(tripwireCounts().steps).toBeGreaterThan(0)
  }, 120_000)

  it('hands out the same session ids as the old path, the set compare scans for self-corrections', async () => {
    await loadPricing()
    menubarSessions(file)
    const ids = async (period: string, provider: string) => {
      clearSessionCache()
      const projects = await parseAllSessions(getDateRange(period).range, provider)
      return projects.flatMap(project => project.sessions.map(session => `${project.project}:${session.sessionId}`)).sort()
    }
    const cache = process.env.CODEBURN_CACHE_DIR!
    const expected: Record<string, string[]> = {}
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    for (const period of ['today', 'week', 'all']) for (const provider of ['all', 'claude']) expected[`${period} ${provider}`] = await ids(period, provider)
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    process.env.CODEBURN_ARCHIVE = 'only'
    resetTripwire()
    for (const period of ['today', 'week', 'all']) for (const provider of ['all', 'claude']) {
      expect(await ids(period, provider), `${period} ${provider}`).toEqual(expected[`${period} ${provider}`])
    }
    expect(expected['all all']!.length).toBeGreaterThan(3)
    expect(tripwireCounts().oldParse.answer).toBe(0)
  }, 120_000)

  it('answers one-shot commands from the notebook with no old-path parse, as the old path would', async () => {
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
    const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
    const run = (env: Record<string, string>, ...args: string[]) => {
      const out = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        encoding: 'utf8', timeout: 90_000, env: { ...process.env, ...env },
      })
      expect(out.status, out.stderr).toBe(0)
      return out.stdout
    }
    const old = { CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') }
    const only = { CODEBURN_ARCHIVE: 'only', CODEBURN_TRIPWIRE_FILE: tripwire }
    const day = (daysAgo: number) => at(daysAgo, 12).slice(0, 10)
    const mb = ['status', '--format', 'menubar-json']
    const commands = [
      // The shapes status sent to the old path: terminal, optimize on, another provider, a past Claude range, a day past today.
      ['status'],
      [...mb, '--period', 'week', '--no-timeline'],
      [...mb, '--provider', 'codex', '--no-timeline', '--no-optimize'],
      [...mb, '--provider', 'claude', '--day', day(3), '--no-timeline', '--no-optimize'],
      [...mb, '--day', day(-1), '--no-timeline', '--no-optimize'],
      [...mb, '--period', 'today', '--no-timeline', '--no-optimize'],
      ['status', '--format', 'json'],
      ['status', '--format', 'menubar-json', '--period', 'week'],
      ['report', '--format', 'json', '--period', 'week'],
      ['models', '--format', 'json', '--period', 'all'],
      ['sessions', '--format', 'json', '--period', 'all'],
    ]
    for (const args of commands) {
      const strip = (text: string) => { try { return JSON.stringify(rounded(JSON.parse(text))) } catch { return text } }
      expect(strip(run(only, ...args)), args.join(' ')).toBe(strip(run(old, ...args)))
    }
    const lines = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(lines.length).toBe(commands.length)
    for (const line of lines) expect(line, line.argv.join(' ')).toMatchObject({ only: true, oldParse: { answer: 0 } })
  }, 300_000)
})

describe('a live tool', () => {
  const file = archiveFixture()

  it('reads the gateway report as the old path does, stale on both when the report fails', async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10))))
    vi.stubEnv('AI_GATEWAY_API_KEY', 'fixture')
    const fetches = vi.fn(async () => new Response('unavailable', { status: 503 }))
    vi.stubGlobal('fetch', fetches)
    const { periodInfo, opts } = statusRequest(['--provider', 'all', '--no-optimize', '--no-timeline'], 'week')
    // Four reads in a row on each path from its own cache: stale while the day's fetches keep failing,
    // then the saved failure count gives the report up, the same on both.
    const reads = async () => {
      const seen = []
      for (let n = 0; n < 4; n++) {
        clearSessionCache()
        seen.push(rounded(await buildMenubarPayloadForRange(periodInfo, opts)) as { stale?: boolean })
      }
      return seen
    }
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const old = await reads()
    const oldFetches = fetches.mock.calls.length
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    process.env.CODEBURN_ARCHIVE = 'only'
    resetTripwire()
    const only = await reads()
    expect(old.map(read => read.stale)).toContain(true)
    expect(only.map(read => read.stale)).toEqual(old.map(read => read.stale))
    expect(only).toEqual(old)
    // The notebook keeps no copy of the report: each read fetched it, counted as a live source.
    expect(fetches.mock.calls.length).toBe(2 * oldFetches)
    expect(tripwireCounts()).toMatchObject({ oldParse: { answer: 0 }, liveSource: { 'vercel-gateway': expect.any(Number) } })
  }, 120_000)
})

describe('a serve helper in notebook-only', () => {
  const file = archiveFixture()

  it('answers today, other periods and other commands from the notebook, set from config.json alone', async () => {
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
    const requests = [
      ['status', '--format', 'menubar-json', '--period', 'today', '--provider', 'all', '--no-timeline', '--no-optimize'],
      ['status', '--format', 'menubar-json', '--period', 'week', '--provider', 'all', '--no-timeline', '--no-optimize'],
      ['status', '--format', 'menubar-json', '--period', 'month', '--no-optimize'],
      ['models', '--format', 'json', '--period', 'all'],
    ]
    const answers = async (env: Record<string, string>) => {
      const serve = await startServe(env)
      const out = []
      for (const args of requests) out.push(rounded((await serve.request(args)).output))
      await serve.close()
      return out
    }
    const old = await answers({ CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') })
    const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
    configure({ experimentalArchiveOnly: true })
    const only = await answers({ CODEBURN_TRIPWIRE_FILE: tripwire })
    expect(only).toEqual(old)
    const lines = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const last = new Map(lines.map(line => [line.pid, line]))
    expect([...last.values()].map(line => line.role).sort()).toEqual(['answer-child', 'serve'])
    for (const line of last.values()) expect(line, line.role).toMatchObject({ only: true, oldParse: { answer: 0 } })
    expect([...last.values()].reduce((sum, line) => sum + line.answered, 0)).toBeGreaterThanOrEqual(requests.length)
  }, 300_000)
})

describe('serve', () => {
  it('compares nothing on the old path in notebook-only', async () => {
    const { readSampler } = await import('../src/shadow/sample.js')
    const compare = vi.fn(async () => undefined)
    const sampler = readSampler(() => 1, work => work(), { minIntervalMs: 0, memoryOk: () => true, compare } as never)
    process.env.CODEBURN_ARCHIVE = 'only'
    sampler.afterReply({ version: 'v', fingerprint: 'f' } as never, ['status'], '{}', 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(compare).not.toHaveBeenCalled()
    delete process.env.CODEBURN_ARCHIVE
    sampler.afterReply({ version: 'v', fingerprint: 'f' } as never, ['status'], '{}', 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(compare).toHaveBeenCalledTimes(1)
  })
})

