import { existsSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { frameGeneration, framePath } from '../src/archive/frame-file.js'
import { ArchiveOnlyError, resetTripwire } from '../src/archive/only.js'
import { setFreeSpaceProbe, isDiskFull, DiskFullError } from '../src/archive/space.js'
import { pruneBrokenCopies } from '../src/archive/repair.js'
import { ArchiveWriter } from '../src/archive/writer.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const MiB = 1024 * 1024

// A build compacts right after a reread; the compaction test holds that back to compact by hand.
const hold = vi.hoisted(() => ({ compaction: false }))
vi.mock('../src/archive/compact.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/archive/compact.js')>()
  return { ...actual, compactArchive: (...args: Parameters<typeof actual.compactArchive>) => hold.compaction ? null : actual.compactArchive(...args) }
})
const { compactArchive } = await vi.importActual<typeof import('../src/archive/compact.js')>('../src/archive/compact.js')

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  setFreeSpaceProbe(undefined)
  hold.compaction = false
  vi.restoreAllMocks()
  shadowSettings({})
  resetTripwire()
})

const noSpace = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
const calls = (projects: Awaited<ReturnType<typeof parseAllSessions>>) =>
  projects.reduce((sum, project) => sum + project.sessions.reduce((n, session) => n + session.apiCalls, 0), 0)
const stored = () => existsSync(archivePath())
  ? readSnapshot(archivePath(), db => Number(db.prepare('SELECT count(*) AS n FROM calls').get()!.n)) : 0

async function oldWay(period: string, provider: string) {
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
  clearSessionCache()
  try {
    return calls(await parseAllSessions(getDateRange(period).range, provider))
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    clearSessionCache()
  }
}

describe('a full disk in notebook-only mode', () => {
  it('starts no step without room, and says the disk is full', async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(0, 0, 1)), reply('a1', 20, at(0, 0, 2))))
    setFreeSpaceProbe(() => 10 * MiB)
    process.env.CODEBURN_ARCHIVE = 'only'
    const error = await parseAllSessions(getDateRange('today').range, 'claude').then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ArchiveOnlyError)
    expect(error).toMatchObject({ reason: 'disk-full' })
    expect((error as Error).message).toMatch(/disk holding the notebook is full \(10 MiB free\)/)
    expect(stored()).toBe(0)
  }, 60_000)

  it('answers from the last commit when it holds what was asked, after a step that ran out of room', async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(0, 0, 1)), reply('a1', 20, at(0, 0, 2))))
    codexRollout('c1', at(0, 0, 3), process.env.HOME!, 'codex prompt')
    const claude = await oldWay('today', 'claude')
    const all = await oldWay('today', 'all')
    expect(all).toBeGreaterThan(claude)
    // The Claude step commits; copying Codex in right after it finds the disk full.
    const commit = ArchiveWriter.prototype.commit
    vi.spyOn(ArchiveWriter.prototype, 'commit').mockImplementation(function (this: ArchiveWriter, ...args) {
      if (this.adapter.provider === 'codex') throw noSpace()
      return commit.apply(this, args)
    })
    process.env.CODEBURN_ARCHIVE = 'only'
    expect(calls(await parseAllSessions(getDateRange('today').range, 'claude'))).toBe(claude)
    clearSessionCache()
    await expect(parseAllSessions(getDateRange('today').range, 'all')).rejects.toMatchObject({ reason: 'disk-full' })
    // Room again: the next read copies Codex in and answers.
    vi.restoreAllMocks()
    clearSessionCache()
    expect(calls(await parseAllSessions(getDateRange('today').range, 'all'))).toBe(all)
  }, 120_000)

  it('names a full disk from the file system and from SQLite', () => {
    expect(isDiskFull(noSpace())).toBe(true)
    expect(isDiskFull(Object.assign(new Error('database or disk is full'), { errcode: 13 }))).toBe(true)
    expect(isDiskFull(new DiskFullError(1, 2))).toBe(true)
    expect(isDiskFull(Object.assign(new Error('disk I/O error'), { errcode: 778 }), archivePath())).toBe(false)
    setFreeSpaceProbe(() => 0)
    expect(isDiskFull(Object.assign(new Error('disk I/O error'), { errcode: 778 }), archivePath())).toBe(true)
    expect(isDiskFull(Object.assign(new Error('busy'), { errcode: 5 }), archivePath())).toBe(false)
  })
})

describe('compaction', () => {
  async function superseded() {
    writeFileSync(file('a'), jsonl(prompt('a1', at(1, 9)), reply('a1', 20, at(1, 10))))
    await buildArchive()
    const db = new DatabaseSync(archivePath())
    db.exec('UPDATE frames SET filter_version=filter_version-1')
    db.close()
    expect((await buildArchive()).sourcesReread).toBeGreaterThan(0)
  }
  const force = { minReclaimBytes: 0, minFreeBytes: 0, minFreeShare: 0 }

  it('never starts without room for the new frame file, and runs once there is room', async () => {
    await loadPricing()
    hold.compaction = true
    await superseded()
    const generation = () => readSnapshot(archivePath(), db => frameGeneration(db))
    const before = { generation: generation(), size: statSync(framePath(archivePath(), generation())).size }
    setFreeSpaceProbe(() => 1 * MiB)
    const result = compactArchive(archivePath(), force)!
    expect(result.framesReclaimed).toBe(0)
    expect(result.vacuumed).toBe(false)
    expect(result.skipped.join(' ')).toMatch(/no room/)
    expect({ generation: generation(), size: statSync(framePath(archivePath(), generation())).size }).toEqual(before)
    setFreeSpaceProbe(undefined)
    expect(compactArchive(archivePath(), force)!.framesReclaimed).toBeGreaterThan(0)
  }, 60_000)
})

describe('broken copies', () => {
  const folder = () => dirname(archivePath())
  const aside = () => readdirSync(folder()).filter(name => name.startsWith('broken-')).sort()
  /// Breaks the notebook's frame file and builds: the notebook is set aside whole and built again from the logs.
  async function breakAndRebuild() {
    // Distinct folder names: each set-aside is stamped to the millisecond.
    await new Promise(resolve => setTimeout(resolve, 5))
    truncateSync(framePath(archivePath(), readSnapshot(archivePath(), db => frameGeneration(db))), 10)
    const built = await buildArchive()
    expect(built.setAside?.reason).toBe('frames-truncated')
    return built.setAside!.keptAs
  }

  it('keeps an older copy holding the only lines of a deleted log, removes one the notebook holds all of, and names what it keeps', async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(1, 9)), reply('a1', 20, at(1, 10))))
    writeFileSync(file('b'), jsonl(prompt('b1', at(2, 9)), reply('b1', 30, at(2, 10))))
    await buildArchive()
    // The tool deletes log b; the notebook breaks before its next step: b's lines now live only in the first copy.
    rmSync(file('b'))
    const first = await breakAndRebuild()
    const second = await breakAndRebuild()
    expect(aside()).toEqual([first, second])
    // Both stay their first week, for a look at what broke.
    expect(pruneBrokenCopies(archivePath()).removed).toEqual([])
    const later = Date.now() + 8 * 86_400_000
    const result = pruneBrokenCopies(archivePath(), Infinity, later)
    expect(result.removed).toEqual([second])
    expect(aside()).toEqual([first])
    expect(result.notice).toBeUndefined()
    // Low on space: one line names the kept copy and its size, and the choice stays the user's.
    const low = pruneBrokenCopies(archivePath(), 0, later)
    expect(low.removed).toEqual([])
    expect(low.notice).toMatch(new RegExp(`${first} \\(\\d+ MiB\\) is an earlier notebook set aside as broken`))
    expect(aside()).toEqual([first])
  }, 120_000)
})
