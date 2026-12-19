import { statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive, buildArchivedTools } from '../src/archive/build.js'
import { parseCursor } from '../src/archive/coverage.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { answerFromArchive, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { verify } from '../src/archive/verify.js'
import { loadPricing } from '../src/models.js'
import { feedArchivedTools } from '../src/parser.js'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'
import { fillerLogs, notebookContent } from './helpers/notebook-steps.js'

afterEach(() => resetTripwire())

describe('the notebook-only build', () => {
  const file = archiveFixture()

  it('commits whole logs newest first, one step at a time, and reads again after each step', async () => {
    await loadPricing()
    menubarSessions(file)
    fillerLogs(4)
    vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
    const logs = await defaultAdapter.discover()
    const mtime = new Map(logs.map(log => [log, statSync(log).mtimeMs]))
    const seen: string[][] = []
    const ready = vi.fn(async () => {
      seen.push(readSnapshot(archivePath(), db => db.prepare("SELECT path, cursor FROM sources WHERE provider='claude'").all().map(row => {
        // No log is left half read between two steps.
        expect(parseCursor(String(row.cursor))!.offset).toBe(statSync(String(row.path)).size)
        return String(row.path)
      })))
      return false
    })
    expect(await stepArchive('archive-missing', () => {}, undefined, ready)).toBe('built')
    // A step per log, each committed before the next: the reads saw the notebook grow one log at a time.
    expect(seen.map(stored => stored.length)).toEqual(Array.from({ length: logs.length - 1 }, (_, index) => index + 1))
    // Newest first: every log a step added was written no earlier than any log still waiting.
    for (const [index, stored] of seen.entries()) {
      const added = stored.filter(path => !seen[index - 1]?.includes(path))
      const waiting = logs.filter(log => !stored.includes(log))
      expect(Math.min(...added.map(path => mtime.get(path)!))).toBeGreaterThanOrEqual(Math.max(...waiting.map(log => mtime.get(log)!)))
    }
    expect(readSnapshot(archivePath(), db => db.prepare("SELECT count(*) AS n FROM sources WHERE provider='claude'").get()!.n)).toBe(logs.length)
    expect(tripwireCounts().built).toBeGreaterThanOrEqual(logs.length)
  }, 120_000)

  it('ends with the notebook one pass in discovery order builds, row for row', async () => {
    await loadPricing()
    menubarSessions(file)
    fillerLogs(4)
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'one-pass'))
    expect((await buildArchive(Infinity)).complete).toBe(true)
    await feedArchivedTools()
    await buildArchivedTools()
    const onePass = notebookContent()
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
    expect(await stepArchive('archive-missing', () => {})).toBe('built')
    expect(Object.entries(verify(archivePath())).filter(([, value]) => value !== 0)).toEqual([])
    const stepped = notebookContent()
    expect(stepped.calls!.length).toBeGreaterThan(10)
    expect(stepped).toEqual(onePass)
    // Nothing left: a second build reads nothing.
    expect(await stepArchive('archive-incomplete', () => {})).toBe('still')
  }, 120_000)
})

describe('answering', () => {
  it('keeps building while steps read logs, with no fixed number of attempts', async () => {
    const reads = [...Array.from({ length: 7 }, () => ({ reason: 'archive-incomplete' })), { version: 'v', value: 1 }]
    const step = vi.fn(async () => 'built' as const)
    expect(await answerFromArchive(async () => reads.shift()!, step, () => {})).toEqual({ version: 'v', value: 1 })
    expect(step).toHaveBeenCalledTimes(7)
  })

  it('answers between two steps of one build', async () => {
    const reads = [{ reason: 'archive-incomplete' }, { reason: 'archive-incomplete' }, { version: 'v', value: 1 }]
    const read = vi.fn(async () => reads.shift()!)
    const step = vi.fn(async (_reason: string, _progress: unknown, ready: () => Promise<boolean>) => {
      while (!await ready()) { /* the next step */ }
      return 'built' as const
    })
    expect(await answerFromArchive(read, step, () => {})).toEqual({ version: 'v', value: 1 })
    expect(step).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('stops when a step has nothing left to read, after one last read', async () => {
    const step = vi.fn(async () => 'still' as const)
    const read = vi.fn(async () => ({ reason: 'resumed-owner' }))
    await expect(answerFromArchive(read, step, () => {})).rejects.toThrow(/notebook cannot answer yet \(resumed-owner\)/)
    expect(step).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
