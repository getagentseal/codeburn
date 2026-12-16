import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { archivePath, openSnapshot, openWriter } from '../src/archive/database.js'
import { days } from '../src/archive/queries.js'
import { ARCHIVE_APPLICATION_ID, SCHEMA_VERSION } from '../src/archive/schema.js'
import { buildArchive } from '../src/archive/build.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, downgradeFrames, dropDetail, dropOrigin, downgradeSources, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function currentDatabase() {
  const { db } = openWriter(archivePath())
  db.close()
  return archivePath()
}

function addFrame(db: DatabaseSync) {
  db.prepare("INSERT INTO sources (id, provider, path, inode, size, ordinal, offset) VALUES (1, 'claude', $path, 'inode', 10, 0, 10)").run({ path: file() })
  db.prepare("INSERT INTO frames (id, source_id, start, end, filter_version, line_count, compression, metrics, data) VALUES (1, 1, 0, 10, 1, 0, 'gzip', '{}', X'')").run()
  db.prepare("INSERT INTO line_ranges (provider, frame_id, position, length, session_id, turn_number) VALUES ('claude', 1, 0, 0, 'session', 1)").run()
}

function downgrade(version: 1 | 2) {
  const path = currentDatabase()
  const db = new DatabaseSync(path)
  downgradeFrames(db, path)
  db.exec(`
    ${downgradeSources}
    INSERT INTO state (provider, complete, derivation_key) VALUES ('claude', 1, 'key');
    ALTER TABLE state RENAME TO state_v3;
    CREATE TABLE state (complete INTEGER NOT NULL${version === 2 ? ', derivation_key TEXT' : ''});
    INSERT INTO state SELECT complete${version === 2 ? ', derivation_key' : ''} FROM state_v3;
    DROP TABLE state_v3;
  `)
  addFrame(db)
  db.exec(`
    DROP INDEX session_ranges;
    ALTER TABLE line_ranges RENAME TO line_ranges_v3;
    CREATE TABLE line_ranges (frame_id INTEGER NOT NULL REFERENCES frames, position INTEGER NOT NULL, length INTEGER NOT NULL, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, PRIMARY KEY (frame_id, position)) WITHOUT ROWID;
    INSERT INTO line_ranges SELECT frame_id, position, length, session_id, turn_number FROM line_ranges_v3;
    DROP TABLE line_ranges_v3;
    CREATE INDEX session_ranges ON line_ranges(session_id, turn_number);
    DROP INDEX daily_calls;
    CREATE INDEX daily_calls ON calls(date) WHERE counted = 1;
    PRAGMA application_id = 0;
    PRAGMA user_version = ${version};
  `)
  db.close()
  return path
}

it.each([1, 2])('migrates a real v%d archive while preserving frames and provider links', version => {
  const path = downgrade(version as 1 | 2)
  expect(() => openSnapshot(path)).toThrow('Run archive build to update the old archive schema')
  expect(() => verify(path)).toThrow('Run archive build to update the old archive schema')
  const { db } = openWriter(path)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
  expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: ARCHIVE_APPLICATION_ID })
  expect(db.prepare('SELECT provider, complete, derivation_key FROM state').all()).toEqual([{ provider: 'claude', complete: 1, derivation_key: null }])
  expect(db.prepare('SELECT count(*) AS n FROM frames').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT provider FROM line_ranges').get()).toEqual({ provider: 'claude' })
  expect(JSON.parse(String(db.prepare('SELECT cursor FROM sources').get()?.cursor))).toEqual({ inode: 'inode', offset: 10, size: 10 })
  db.close()
})

it('rejects foreign, newer and incomplete database files before opening a journal', () => {
  const cases = [
    { application: 123, version: 3, message: 'Not a CodeBurn archive' },
    { application: ARCHIVE_APPLICATION_ID, version: 99, message: 'schema is newer' },
    { application: ARCHIVE_APPLICATION_ID, version: 3, message: 'Not a CodeBurn archive' },
    { application: 0, version: 3, message: 'Not a CodeBurn archive' },
    { application: 0, version: 0, message: 'Not a CodeBurn archive' },
  ]
  for (const [index, test] of cases.entries()) {
    const path = file('invalid-' + index)
    const db = new DatabaseSync(path)
    db.exec(`PRAGMA application_id = ${test.application}; PRAGMA user_version = ${test.version};`)
    if (index === 2) db.exec('CREATE TABLE state (provider TEXT PRIMARY KEY, complete INTEGER NOT NULL, derivation_key TEXT) WITHOUT ROWID;')
    if (index === 4) db.exec('CREATE TABLE unrelated (value TEXT);')
    db.close()
    expect(() => openWriter(path)).toThrow(test.message)
    const check = new DatabaseSync(path)
    expect(check.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' })
    check.close()
  }
})

it('uses a five-second timeout for read snapshots and isolates provider state', () => {
  const path = currentDatabase()
  const db = new DatabaseSync(path)
  db.exec(`
    INSERT INTO state (provider, complete, derivation_key) VALUES ('claude', 1, 'claude-key'), ('other', 0, 'other-key');
    INSERT INTO days (provider, date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
      VALUES ('claude', '2026-04-10', 2, 3.5, 1, 2, 3, 4), ('other', '2026-04-10', 7, 9, 5, 6, 7, 8);
  `)
  db.close()
  const snapshot = openSnapshot(path)
  expect(snapshot.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
  snapshot.close()
  expect(days(path, '2026-04-10', '2026-04-10', 'claude').totals.calls).toBe(2)
  expect(days(path, '2026-04-10', '2026-04-10', 'other').totals.calls).toBe(7)
})

// Another process can lock the file for a moment with no build running, e.g. a connection
// closing as the last one checkpoints the WAL. A build that opens then waits, not gives up.
it('opens a writer through a brief lock another process holds on the file', async () => {
  const path = currentDatabase()
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
    db.prepare('SELECT count(*) FROM sqlite_schema').get()
    process.stdout.write('held\\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
    db.exec('ROLLBACK')
    db.close()
  `, path])
  const exited = once(holder, 'exit')
  await once(holder.stdout, 'data')
  try {
    const { db } = openWriter(path)
    db.close()
  } finally {
    await exited
  }
}, 20_000)

it('does not create a missing database during verify', () => {
  const path = file('missing')
  expect(() => verify(path)).toThrow()
  expect(existsSync(path)).toBe(false)
})

it('adds call weights to a v7 archive in place, keeping every stored call at one request', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m1', 10), reply('m2', 20, '2026-04-11T09:00:00Z')))
  await buildArchive()
  const before = days(archivePath())
  const db = new DatabaseSync(archivePath())
  db.exec('ALTER TABLE calls DROP COLUMN weight; ' + dropDetail + dropOrigin + " PRAGMA user_version=7; UPDATE state SET derivation_key='v7'")
  db.close()
  const result = await buildArchive()
  expect(result.rowsWritten).toMatchObject({ frames: 0, calls: 2 })
  expect(days(archivePath())).toEqual(before)
  const check = new DatabaseSync(archivePath(), { readOnly: true })
  expect(check.prepare('SELECT DISTINCT weight FROM calls').all()).toEqual([{ weight: 1 }])
  check.close()
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it.each([
  ['an archive-line v8', 8, 'DROP TABLE source_coverage; ALTER TABLE state DROP COLUMN step_started_at; ALTER TABLE state DROP COLUMN step_completed_at; ALTER TABLE frames DROP COLUMN status; DROP TABLE status_sources; DROP TABLE status_days; DROP TABLE status_turns; DROP TABLE accounts;'],
  ['a read-line v10', 10, `ALTER TABLE calls DROP COLUMN weight; ${dropDetail} ${dropOrigin}`],
])('upgrades %s archive by the tables and columns it holds', async (_name, version, downgrade) => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m1', 10), reply('m2', 20, '2026-04-11T09:00:00Z')))
  await buildArchive()
  const before = days(archivePath())
  const db = new DatabaseSync(archivePath())
  db.exec(`${downgrade} PRAGMA user_version=${version}; UPDATE state SET derivation_key='old'`)
  db.close()
  await buildArchive()
  expect(days(archivePath())).toEqual(before)
  const check = new DatabaseSync(archivePath(), { readOnly: true })
  expect(check.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
  expect(check.prepare('SELECT count(*) AS n FROM status_sources').get()).toEqual({ n: 1 })
  check.close()
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})
