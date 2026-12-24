import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { syncDailyHistory } from '../src/db-writer.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { currentUsageSnapshot } from '../src/db/context.js'
import { publishSnapshot, snapshotKey } from '../src/db/refresh.js'
import { previewReport } from '../src/db/snapshot.js'
import { folderNameOriginKey, projectOriginKey } from '../src/git-origin.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-publication-'))
  process.env.CODEBURN_DB_PATH = join(dir, 'usage.sqlite')
})
afterEach(() => {
  closeDbWriter()
  delete process.env.CODEBURN_DB_PATH
  rmSync(dir, { recursive: true, force: true })
})

it('rejects unfinished ingestion and a changed configuration without touching the old storage', async () => {
  const db = database()
  const cache = emptyCache()
  await syncDailyHistory(cache, 'test')
  const read = async () => currentUsageSnapshot()!.history()
  await expect(previewReport(read)).rejects.toThrow('No complete SQLite snapshot')
  publishSnapshot(db, [], cache)
  await expect(previewReport(read)).resolves.toEqual(cache)
  expect(currentUsageSnapshot()).toBeUndefined()
  db.prepare("UPDATE state SET value=? WHERE key='snapshot:ready'").run(snapshotKey(db) + '-stale')
  await expect(previewReport(read)).rejects.toThrow('No complete SQLite snapshot')
})

it('pins all reads even when another connection changes the database mid-report', async () => {
  const db = database()
  const cache = emptyCache()
  await syncDailyHistory(cache, 'test')
  db.exec("INSERT INTO path_origins VALUES ('/work/a',NULL,'repo-a','folder-a',0)")
  publishSnapshot(db, [], cache)
  const before = db.prepare('PRAGMA data_version').get()!.data_version
  await previewReport(async () => {
    const other = new DatabaseSync(process.env.CODEBURN_DB_PATH!)
    try {
      other.exec("BEGIN IMMEDIATE; DELETE FROM state WHERE key='snapshot:ready'; DELETE FROM path_origins; COMMIT")
    } finally {
      other.close()
    }
    // First lookup is after the concurrent commit.
    expect(projectOriginKey('/work/a')).toBe('repo-a')
    expect(folderNameOriginKey('/work/a')).toBe('folder-a')
    expect(projectOriginKey('/other')).toBeNull()
  })
  expect(() => publishSnapshot(db, [], cache, before)).toThrow('Concurrent change')
  await expect(previewReport(async () => null)).rejects.toThrow('No complete SQLite snapshot')
})

it('rolls back a publication failure and closes the failed preview context', async () => {
  const db = database()
  const cache = emptyCache()
  await syncDailyHistory(cache, 'test')
  const published = publishSnapshot(db, [], cache)
  db.exec(`CREATE TEMP TRIGGER fail_publication BEFORE INSERT ON state
    WHEN NEW.key='snapshot:ready' BEGIN SELECT RAISE(ABORT, 'simulated full disk'); END`)
  expect(() => publishSnapshot(db, [], cache)).toThrow('simulated full disk')
  expect(db.prepare("SELECT value FROM state WHERE key='snapshot:asOf'").get()?.value).toBe(published.asOf)
  await expect(
    previewReport(async () => {
      throw new Error('render failed')
    }),
  ).rejects.toThrow('render failed')
  expect(currentUsageSnapshot()).toBeUndefined()
  await expect(previewReport(async () => currentUsageSnapshot()!.history())).resolves.toEqual(cache)
})

it('chooses the project and PR evidence for the selected day after a folder move', async () => {
  const { clearSessionCache, parseAllSessions, refreshDbSessions } = await import('../src/parser.js')
  const { write, jsonl } = await import('./fixtures/served/index.js')
  const config = join(dir, '.claude')
  Object.assign(process.env, {
    HOME: dir,
    CLAUDE_CONFIG_DIR: config,
    CODEBURN_CACHE_DIR: join(dir, 'cache'),
    CODEBURN_ARCHIVE: 'off',
  })
  const file = join(config, 'projects', '-work-app', 'moving.jsonl')
  const rows = ['app', 'lib'].flatMap((name, i) => {
    const cwd = '/work/' + name
    const timestamp = '2026-09-2' + i + 'T12:00:00Z'
    const sessionId = 'moving'
    return [
      {
        type: 'user',
        sessionId,
        timestamp,
        cwd,
        message: { role: 'user', content: 'Review https://github.com/acme/app/pull/' + (12 + i) },
      },
      {
        type: 'assistant',
        sessionId,
        timestamp,
        cwd,
        message: {
          id: 'm' + i,
          role: 'assistant',
          type: 'message',
          model: 'claude-sonnet-4-5',
          content: [],
          usage: { input_tokens: i ? 100 : 10000, output_tokens: 10 },
        },
      },
    ]
  })
  write(file, jsonl(...rows))
  clearSessionCache()
  const range = { start: new Date('2026-09-21T00:00:00Z'), end: new Date('2026-09-21T23:59:59Z') }
  const projectRows = async () =>
    (await parseAllSessions(range, 'claude')).flatMap(project =>
      project.sessions.map(s => [project.projectPath, s.project, s.projectSplit, s.prLinks, s.apiCalls]),
    )
  const expected = await projectRows()
  expect(expected).toHaveLength(1)
  expect(expected[0]![0]).toBe('/work/lib')
  expect(expected[0]![2]).toBeUndefined()
  const projects = await refreshDbSessions('claude')
  expect(projects).toHaveLength(2)
  const cache = emptyCache()
  await syncDailyHistory(cache, 'test')
  publishSnapshot(database(), projects, cache)
  // The same sessions again change no row the reports are made from.
  const tables = ['report_projects', 'report_slices', 'report_prs', 'report_branch_origins', 'path_origins']
  expect(database().prepare('SELECT count(*) AS n FROM report_branch_origins').get()!.n).toBe(2)
  for (const table of tables) for (const change of ['INSERT', 'UPDATE', 'DELETE']) {
    database().exec(`CREATE TEMP TRIGGER no_${change}_${table} AFTER ${change} ON main.${table} BEGIN SELECT RAISE(ABORT, 'a row was written'); END`)
  }
  publishSnapshot(database(), projects, cache)
  clearSessionCache()
  rmSync(config, { recursive: true, force: true })
  await expect(previewReport(projectRows)).resolves.toEqual(expected)
})

it('publishes no first state with a reference to nothing', async () => {
  const db = database()
  const cache = emptyCache()
  await syncDailyHistory(cache, 'test')
  db.exec("PRAGMA foreign_keys = OFF; INSERT INTO report_live_agents VALUES (0, 0, 1); PRAGMA foreign_keys = ON")
  const tables = db.prepare('PRAGMA foreign_key_check').all()
  expect(tables).toHaveLength(1)
  db.exec("CREATE TEMP TRIGGER keep_it BEFORE DELETE ON report_live_agents BEGIN SELECT RAISE(IGNORE); END")
  expect(() => publishSnapshot(db, [], cache)).toThrow('referential integrity')
  await expect(previewReport(async () => null)).rejects.toThrow('No complete SQLite snapshot')
})
