import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { archivePath } from '../src/archive/database.js'
import {
  archiveAuto, archiveOnly, autoBuild, autoNotebook, resetNewerNotebook, resetTripwire, setAutoBuildRequest, stepArchive, tripwireCounts,
} from '../src/archive/only.js'
import { setFreeSpaceProbe } from '../src/archive/space.js'
import { noteConsent, resetNotebookConsent } from '../src/archive/telemetry.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { serveRoute } from '../src/serve.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'
import { rounded, statusRequest } from './helpers/menubar-equality.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { configure, menubarArgs, startServe } from './helpers/serve-client.js'

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  setFreeSpaceProbe(undefined)
  setAutoBuildRequest(() => undefined)
  shadowSettings({})
  resetTripwire()
  resetNewerNotebook()
  resetNotebookConsent()
  vi.restoreAllMocks()
})

type Projects = Awaited<ReturnType<typeof parseAllSessions>>
/// What an answer says, session by session.
const shape = (projects: Projects) => projects.flatMap(project => project.sessions.map(session =>
  `${project.project}:${session.sessionId}:${session.apiCalls}:${session.totalCostUSD.toFixed(9)}`)).sort()

describe('the switch', () => {
  it('turns auto on from the config or CODEBURN_ARCHIVE=auto; notebook-only and off win', () => {
    expect(shadowSettings({ experimentalArchive: 'auto' })).toMatchObject({ enabled: true, readEnabled: true, only: false, auto: true })
    expect(archiveAuto()).toBe(true)
    // Outside an answer nothing reads as notebook-only.
    expect(archiveOnly()).toBe(false)
    expect(shadowSettings({ experimentalArchive: 'auto', experimentalArchiveOnly: true })).toMatchObject({ only: true, auto: false })
    expect(shadowSettings({})).toMatchObject({ enabled: false, auto: false })
    expect(archiveAuto()).toBe(false)
    process.env.CODEBURN_ARCHIVE = 'auto'
    expect(shadowSettings({ experimentalArchiveOnly: true })).toMatchObject({ only: false, auto: true })
    process.env.CODEBURN_ARCHIVE = 'off'
    expect(shadowSettings({ experimentalArchive: 'auto' })).toMatchObject({ enabled: false, readEnabled: false, auto: false })
    expect(archiveAuto()).toBe(false)
  })

  it('routes served statuses as notebook-only does', () => {
    const status = (...args: string[]) => ['status', '--format', 'menubar-json', ...args]
    process.env.CODEBURN_ARCHIVE = 'auto'
    expect([status('--no-timeline', '--no-optimize'), status('--period', 'week')].map(serveRoute)).toEqual(['archive-in-process', 'archive-child'])
  })
})

describe('auto answers', () => {
  const file = archiveFixture()

  function logs() {
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
    writeFileSync(file('b'), jsonl(prompt('b1', at(9, 9)), reply('b1', 70, at(9, 10))))
    codexRollout('c1', at(2, 11), process.env.HOME!, 'codex prompt')
  }

  async function oldWay(period: string, provider = 'all') {
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    clearSessionCache()
    try {
      return shape(await parseAllSessions(getDateRange(period).range, provider))
    } finally {
      vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    }
  }

  async function auto(period: string, provider = 'all') {
    process.env.CODEBURN_ARCHIVE = 'auto'
    clearSessionCache()
    resetTripwire()
    try {
      return shape(await parseAllSessions(getDateRange(period).range, provider))
    } finally {
      delete process.env.CODEBURN_ARCHIVE
    }
  }

  /// Builds the notebook whole, as the quiet builder does.
  async function build() {
    expect(await stepArchive('test', () => {})).toBe('built')
  }

  /// Fallback counts kept for a consenting client.
  function fallbacks(): Record<string, number> {
    const path = join(getCodeburnCacheDir(), 'notebook-telemetry.json')
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).current.fallbacks ?? {} : {}
  }

  function quiet() {
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((text: string | Uint8Array) => { written.push(String(text)); return true }) as typeof process.stderr.write)
    return written
  }

  it('answers the old way while the notebook is not built, asks the builder once per answer, and says nothing', async () => {
    await loadPricing()
    logs()
    noteConsent(true)
    const asked: string[] = []
    setAutoBuildRequest(reason => { asked.push(reason) })
    const expected = { week: await oldWay('week'), all: await oldWay('all') }
    const written = quiet()
    for (const period of ['week', 'all'] as const) {
      expect(await auto(period), period).toEqual(expected[period])
      expect(tripwireCounts().answered, period).toBe(0)
      // The first answer parsed the logs; the second finds what it stored.
      if (period === 'week') expect(tripwireCounts().oldParse.answer).toBeGreaterThan(0)
    }
    expect(existsSync(archivePath()), 'an answer never builds').toBe(false)
    expect(asked).toEqual(['archive-missing', 'archive-missing'])
    expect(fallbacks()).toEqual({ declined: 2 })
    expect(written.join('')).toBe('')
  }, 120_000)

  it('answers from the notebook once it is built, equal to the old way and with no old parse', async () => {
    await loadPricing()
    logs()
    const expected = { today: await oldWay('today'), week: await oldWay('week'), all: await oldWay('all'), claude: await oldWay('all', 'claude') }
    await build()
    const written = quiet()
    for (const period of ['today', 'week', 'all'] as const) {
      expect(await auto(period), period).toEqual(expected[period])
      expect(tripwireCounts(), period).toMatchObject({ answered: 1, oldParse: { answer: 0 }, steps: 0 })
    }
    expect(await auto('all', 'claude')).toEqual(expected.claude)
    expect(tripwireCounts()).toMatchObject({ answered: 1, oldParse: { answer: 0 } })
    expect(expected.all.length).toBeGreaterThan(2)
    expect(written.join('')).toBe('')
  }, 120_000)

  describe('falls back to the old way silently, and counts it', () => {
    async function fallsBack(kind: string, change: () => void | Promise<void>, expectedReason?: string) {
      await loadPricing()
      logs()
      await build()
      await change()
      const expected = await oldWay('all')
      noteConsent(true)
      const asked: string[] = []
      setAutoBuildRequest(reason => { asked.push(reason) })
      const written = quiet()
      expect(await auto('all')).toEqual(expected)
      expect(tripwireCounts().answered, 'the notebook answered nothing').toBe(0)
      expect(tripwireCounts().oldParse.answer).toBeGreaterThan(0)
      expect(fallbacks()).toEqual({ [kind]: 1 })
      if (expectedReason) expect(asked).toEqual([expectedReason])
      expect(written.join('')).toBe('')
      return asked
    }

    it('an older CodeBurn (the notebook is a newer one\'s), and the builder is not asked', async () => {
      const asked = await fallsBack('older-codeburn', () => {
        const db = new DatabaseSync(archivePath())
        db.exec('CREATE TABLE IF NOT EXISTS last_writer (id INTEGER PRIMARY KEY CHECK (id = 0), version INTEGER NOT NULL); INSERT OR REPLACE INTO last_writer (id, version) VALUES (0, 99)')
        db.close()
      })
      expect(asked).toEqual([])
    }, 120_000)

    it('a redo in progress (another time zone)', async () => {
      await fallsBack('declined', () => { vi.stubEnv('TZ', process.env.TZ === 'Pacific/Auckland' ? 'America/Los_Angeles' : 'Pacific/Auckland') }, 'stale-derivation')
    }, 120_000)

    it('a damaged notebook', async () => {
      await fallsBack('declined', () => truncateSync(archivePath(), 4096), 'archive-unavailable')
    }, 120_000)

    it('a notebook that no longer holds what a log says (the log was rewritten under it)', async () => {
      await fallsBack('declined', () => writeFileSync(file('b'), jsonl(prompt('b1', at(9, 9)), reply('b1', 75, at(9, 10)))))
    }, 120_000)

    it('a full disk or no room: the builder cannot step, and the old way answers', async () => {
      await loadPricing()
      logs()
      noteConsent(true)
      setFreeSpaceProbe(() => 0)
      const expected = await oldWay('all')
      const written = quiet()
      // The builder finds no room and stores nothing; the answer is the old way's.
      expect(await stepArchive('test', () => {})).not.toBe('built')
      expect(await auto('all')).toEqual(expected)
      expect(tripwireCounts().answered).toBe(0)
      expect(fallbacks()).toMatchObject({ 'no-room': expect.any(Number), declined: 1 })
      expect(written.join('')).toBe('')
    }, 120_000)

    it('an error in the notebook\'s answer', async () => {
      noteConsent(true)
      process.env.CODEBURN_ARCHIVE = 'auto'
      await loadPricing()
      logs()
      await build()
      const written = quiet()
      expect(await autoNotebook(async () => { throw new Error('broken read') })).toEqual({ reason: 'error' })
      expect(fallbacks()).toEqual({ other: 1 })
      expect(written.join('')).toBe('')
    }, 120_000)
  })

  it('a one-shot status says nothing and answers as the old way does, before and after the build', async () => {
    logs()
    const run = (env: Record<string, string>, ...args: string[]) => {
      const out = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        encoding: 'utf8', timeout: 90_000, env: { ...process.env, ...env },
      })
      expect(out.status, out.stderr).toBe(0)
      return out
    }
    const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
    const old = { CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache'), CODEBURN_ARCHIVE: 'off' }
    const autoEnv = { CODEBURN_ARCHIVE: 'auto', CODEBURN_TRIPWIRE_FILE: tripwire }
    const commands = [[...menubarArgs('week')], ['status', '--format', 'json'], ['report', '--format', 'json', '--period', 'all']]
    const strip = (text: string) => { try { return JSON.stringify(rounded(JSON.parse(text))) } catch { return text } }
    const expected = commands.map(args => strip(run(old, ...args).stdout))
    for (const [index, args] of commands.entries()) {
      const out = run(autoEnv, ...args)
      expect(strip(out.stdout), args.join(' ')).toBe(expected[index])
      expect(out.stderr, args.join(' ')).toBe('')
    }
    await loadPricing()
    await build()
    for (const [index, args] of commands.entries()) {
      const out = run(autoEnv, ...args)
      expect(strip(out.stdout), args.join(' ')).toBe(expected[index])
      expect(out.stderr, args.join(' ')).toBe('')
    }
    const lines = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => line.answered > 0 && line.oldParse.answer === 0)).toEqual([false, false, false, true, true, true])
  }, 300_000)
})

describe('a fallback after the notebook answered for a while', () => {
  const file = archiveFixture()

  it.each([['and the builder ran after it grew', true], ['before the builder ran again', false]])('answers what a user who never left the old way sees, after Claude deleted one log and another grew, %s', async (_, builderRan) => {
    await loadPricing()
    const always = join(process.env.HOME!, 'always-old')
    const own = process.env.CODEBURN_CACHE_DIR!
    const answer = async () => {
      clearSessionCache()
      const projects = await parseAllSessions(getDateRange('all').range, 'all')
      const { periodInfo, opts } = statusRequest(['--provider', 'all', '--no-optimize', '--no-timeline'], 'all' as never)
      clearSessionCache()
      return { sessions: shape(projects), payload: rounded(await buildMenubarPayloadForRange(periodInfo, opts)) }
    }
    /// The user who never switched: the old way, its caches refreshed by every answer.
    const neverSwitched = async () => {
      vi.stubEnv('CODEBURN_CACHE_DIR', always)
      process.env.CODEBURN_ARCHIVE = 'off'
      try { return await answer() } finally {
        vi.stubEnv('CODEBURN_CACHE_DIR', own)
        delete process.env.CODEBURN_ARCHIVE
      }
    }
    /// The user who switched: the old way until the switch, auto after it.
    const switched = async (mode: 'off' | 'auto') => {
      process.env.CODEBURN_ARCHIVE = mode
      resetTripwire()
      try { return await answer() } finally { delete process.env.CODEBURN_ARCHIVE }
    }

    writeFileSync(file('a'), jsonl(prompt('a1', at(6, 9)), reply('a1', 30, at(6, 10))))
    writeFileSync(file('b'), jsonl(prompt('b1', at(5, 9)), reply('b1', 70, at(5, 10))))
    await neverSwitched()
    await switched('off')
    // The switch: the background builder builds the notebook.
    expect(await autoBuild()).toBe('built')
    // A log grows while the notebook answers, and the builder runs again a few minutes later.
    appendFileSync(file('a'), jsonl(prompt('a2', at(4, 9)), reply('a2', 45, at(4, 10))))
    await neverSwitched()
    expect(await switched('auto')).toEqual(await neverSwitched())
    expect(tripwireCounts().answered, 'the notebook answered').toBeGreaterThan(0)
    if (builderRan) await autoBuild()
    // Weeks on, Claude deletes that log and another one grows.
    rmSync(file('a'))
    appendFileSync(file('b'), jsonl(prompt('b2', at(1, 9)), reply('b2', 20, at(1, 10))))
    const expected = await neverSwitched()
    // Anything that makes the old way answer: here a newer CodeBurn's notebook.
    const db = new DatabaseSync(archivePath())
    db.exec('CREATE TABLE IF NOT EXISTS last_writer (id INTEGER PRIMARY KEY CHECK (id = 0), version INTEGER NOT NULL); INSERT OR REPLACE INTO last_writer (id, version) VALUES (0, 99)')
    db.close()
    const fallback = await switched('auto')
    expect(tripwireCounts().answered, 'the old way answered').toBe(0)
    // The deleted log's days still count, from the day history, for the never-switched user.
    expect((expected.payload as { current: { calls: number } }).current.calls).toBeGreaterThan(2)
    expect(fallback).toEqual(expected)
  }, 180_000)
})

describe('a served menu bar in auto mode', () => {
  const file = archiveFixture()

  it('answers the old way on its first run while its builder works in the background, then from the notebook, saying nothing', async () => {
    writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
    configure({ experimentalArchive: 'auto', archiveStepIntervalMinutes: 1 })
    const old = await startServe({ CODEBURN_ARCHIVE: 'off', CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') })
    const expected = rounded((await old.request(menubarArgs('week'))).output)
    await old.close()
    const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
    const serve = await startServe({ CODEBURN_TRIPWIRE_FILE: tripwire })
    const answered = () => existsSync(tripwire)
      ? readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line)).reduce((most, line) => Math.max(most, line.answered), 0) : 0
    expect(rounded((await serve.request(menubarArgs('week'))).output)).toEqual(expected)
    expect(answered(), 'the first run answers the old way').toBe(0)
    // The helper's background builder builds the notebook; the helper answers from it once it is built.
    const deadline = Date.now() + 90_000
    let notebook = false
    while (!notebook && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      expect(rounded((await serve.request(menubarArgs('week'))).output)).toEqual(expected)
      notebook = answered() > 0
    }
    expect(notebook, serve.log()).toBe(true)
    expect(serve.log()).not.toMatch(/codeburn:/)
    await serve.close()
  }, 180_000)
})
