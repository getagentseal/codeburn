import { spawnSync } from 'node:child_process'
import { appendFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSnapshot, openWriter, WRITER_VERSION } from '../src/archive/database.js'
import { archiveOnly, NewerNotebookError, resetNewerNotebook } from '../src/archive/only.js'
import { frameGeneration, framePath } from '../src/archive/frame-file.js'
import { verify } from '../src/archive/verify.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { rounded } from './helpers/menubar-equality.js'

const file = archiveFixture()

/** What another CodeBurn left in the notebook: its version, or none for one written before versions were kept. */
function stamp(version: number | null) {
  const db = new DatabaseSync(archivePath())
  db.exec(version === null ? 'DROP TABLE IF EXISTS last_writer' : `
    CREATE TABLE IF NOT EXISTS last_writer (id INTEGER PRIMARY KEY CHECK (id = 0), version INTEGER NOT NULL);
    INSERT OR REPLACE INTO last_writer (id, version) VALUES (0, ${version});`)
  db.close()
}

function contents() {
  const db = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)
    const generation = frameGeneration(db)
    return {
      rows: Object.fromEntries(['sources', 'frames', 'calls', 'days', 'status_turns', 'source_coverage', 'state'].map(table => [table, count(table)])),
      keys: db.prepare('SELECT provider, derivation_key, step_completed_at FROM state ORDER BY provider').all(),
      writer: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='last_writer'").get()
        ? Number(db.prepare('SELECT version FROM last_writer').get()?.version) : null,
      frameGeneration: generation,
      frameBytes: statSync(framePath(archivePath(), generation), { throwIfNoEntry: false })?.size ?? 0,
    }
  } finally {
    db.close()
  }
}

const week = () => getDateRange('week').range
const calls = (projects: Awaited<ReturnType<typeof parseAllSessions>>) =>
  projects.reduce((sum, project) => sum + project.sessions.reduce((n, session) => n + session.apiCalls, 0), 0)

describe('the last writer version', () => {
  beforeEach(async () => {
    await loadPricing()
    writeFileSync(file('a'), jsonl(prompt('a1', at(2, 9)), reply('a1', 30, at(2, 10))))
    await buildArchive()
    // A later turn the next build has to read.
    appendFileSync(file('a'), jsonl(prompt('a2', at(1, 9)), reply('a2', 40, at(1, 10))))
  })

  afterEach(() => {
    delete process.env.CODEBURN_ARCHIVE
    resetNewerNotebook()
    clearSessionCache()
  })

  it('is stamped on a new notebook', () => {
    expect(contents().writer).toBe(WRITER_VERSION)
  })

  it('stops an older program: it writes nothing and reads nothing', async () => {
    stamp(WRITER_VERSION + 1)
    const before = contents()
    expect(() => openSnapshot(archivePath())).toThrow(NewerNotebookError)
    expect(() => verify(archivePath())).toThrow(NewerNotebookError)
    expect(() => openWriter(archivePath())).toThrow(NewerNotebookError)
    await expect(buildArchive()).rejects.toThrow(NewerNotebookError)
    expect(await withArchiveRead(async () => 'read')).toEqual({ reason: 'archive-unavailable' })
    expect(contents()).toEqual(before)
  })

  it('never sets a newer notebook aside as broken when this program cannot read its frames', async () => {
    stamp(WRITER_VERSION + 1)
    const frames = framePath(archivePath(), contents().frameGeneration)
    // A frame format this program does not know reads to it as damage.
    writeFileSync(frames, Buffer.alloc(statSync(frames).size, 0x7f))
    const before = contents()
    await expect(buildArchive()).rejects.toThrow(NewerNotebookError)
    expect(readdirSync(dirname(archivePath())).filter(name => name.startsWith('broken-'))).toEqual([])
    expect(contents()).toEqual(before)
  })

  it('in notebook-only mode answers the old way and changes nothing', async () => {
    stamp(WRITER_VERSION + 1)
    const before = contents()
    const expected = calls(await parseAllSessions(week(), 'claude'))
    process.env.CODEBURN_ARCHIVE = 'only'
    clearSessionCache()
    expect(calls(await parseAllSessions(week(), 'claude'))).toBe(expected)
    clearSessionCache()
    expect(calls(await parseAllSessions(getDateRange('all').range, 'all'))).toBeGreaterThanOrEqual(expected)
    expect(archiveOnly()).toBe(false)
    expect(expected).toBe(2)
    expect(contents()).toEqual(before)
  })

  it('a one-shot command in notebook-only mode answers as with the notebook off, and writes nothing to it', () => {
    stamp(WRITER_VERSION + 1)
    const before = contents()
    const run = (mode: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
      encoding: 'utf8', timeout: 90_000, env: { ...process.env, CODEBURN_ARCHIVE: mode },
    })
    for (const args of [['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize'], ['report', '--format', 'json', '--period', 'week']]) {
      const off = run('off', ...args)
      const only = run('only', ...args)
      expect(only.status, only.stderr).toBe(0)
      const strip = (text: string) => JSON.stringify(rounded({ ...JSON.parse(text), generated: '' }))
      expect(strip(only.stdout), args.join(' ')).toBe(strip(off.stdout))
      // One line, once: the old way answers and the notebook stays the newer CodeBurn's.
      expect(only.stderr.split('\n').filter(line => line.includes('newer CodeBurn')), only.stderr).toEqual([`codeburn: the notebook was written by a newer CodeBurn (notebook version ${WRITER_VERSION + 1}, this CodeBurn ${WRITER_VERSION}). Answering the old way and leaving the notebook as it is; update CodeBurn to use it.`])
    }
    expect(contents()).toEqual(before)
  }, 240_000)

  it('with the notebook off or not only, the old way answers as it does with no notebook', async () => {
    stamp(WRITER_VERSION + 1)
    const before = contents()
    const answer = calls(await parseAllSessions(week(), 'claude'))
    process.env.CODEBURN_ARCHIVE = 'off'
    clearSessionCache()
    expect(calls(await parseAllSessions(week(), 'claude'))).toBe(answer)
    delete process.env.CODEBURN_ARCHIVE
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'no-notebook'))
    clearSessionCache()
    expect(calls(await parseAllSessions(week(), 'claude'))).toBe(answer)
    expect(answer).toBe(2)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache'))
    expect(contents()).toEqual(before)
  })

  it.each([null, WRITER_VERSION - 1])('lets a newer program read and build an older notebook (stamp %s) and raises the number', async version => {
    stamp(version)
    const before = contents()
    openSnapshot(archivePath()).close()
    const result = await buildArchive()
    expect(result.filesRead).toBe(1)
    const after = contents()
    expect(after.rows.calls).toBeGreaterThan(before.rows.calls)
    expect(after.writer).toBe(WRITER_VERSION)
  })

  it('works as today on an equal version and leaves the number as it is', async () => {
    stamp(WRITER_VERSION)
    const before = contents()
    const result = await buildArchive()
    expect(result.filesRead).toBe(1)
    const after = contents()
    expect(after.rows.calls).toBeGreaterThan(before.rows.calls)
    expect(after.writer).toBe(WRITER_VERSION)
    expect(verify(archivePath())).toBeDefined()
  })
})
