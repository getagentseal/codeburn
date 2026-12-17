import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openWriter } from '../src/archive/database.js'
import { bumpedSql, pendingSql, staleFramesSql } from '../src/archive/compact.js'
import { olderFormatSql } from '../src/archive/queries.js'
import { changedStatusSql } from '../src/archive/status-derive.js'
import { ArchiveWriter, accountsSql, derivationKey, missingStatusSql, olderSourcesSql, sourcesSql, statelessSql, updateAccounts } from '../src/archive/writer.js'

// A step on an archive the OS has not cached waits on every page it reads. These checks keep the
// step from walking whole tables (calls, frames, status rows) to find the few rows it needs.
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function plan(db: DatabaseSync, sql: string, params: Record<string, string | number | null> = {}) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map(row => String(row.detail))
}

// A step over the table that names no index reads the whole table, whether the plan calls it SCAN or SEARCH; an IN
// list answered by row id lookups reads a table page for every row it checks.
const walks = (steps: string[], table: string) => steps.filter(step => (new RegExp(`^(SCAN|SEARCH) ${table}( |$)`).test(step)
  && !/ INDEX | PRIMARY KEY/.test(step)) || step.includes(`ROWID SEARCH ON TABLE ${table} `))

it('finds accounts, stale or older frames and sources without status through indexes, not by walking tables', () => {
  const { db } = openWriter(':memory:')
  try {
    db.exec('CREATE TEMP TABLE written_sources (id INTEGER PRIMARY KEY); CREATE TEMP TABLE changed_owners (id INTEGER PRIMARY KEY)')
    const accounts = plan(db, accountsSql, { emails: '{}' })
    expect([...walks(accounts, 'calls'), ...walks(accounts, 'c')]).toEqual([])
    expect(walks(plan(db, staleFramesSql), 'f')).toEqual([])
    expect(walks(plan(db, pendingSql), 'frames')).toEqual([])
    expect(walks(plan(db, bumpedSql), 'f')).toEqual([])
    expect(walks(plan(db, olderSourcesSql, { provider: 'claude', version: 10 }), 'f')).toEqual([])
    expect(walks(plan(db, olderFormatSql('main'), { provider: 'claude', version: 10, max: 10 }), 'f')).toEqual([])
    expect(walks(plan(db, olderFormatSql('main'), { provider: null, version: null, max: 10 }), 'f')).toEqual([])
    expect(walks(plan(db, missingStatusSql, { provider: 'claude' }), 'status_sources')).toEqual([])
    expect(walks(plan(db, changedStatusSql), 'status_sources')).toEqual([])
    // Listing the sources reads an index of the columns a step uses, not the rows with their translator state.
    expect(plan(db, sourcesSql, { provider: 'claude' }).join(' | ')).toMatch(/SEARCH sources USING COVERING INDEX sources_listing/)
    expect(plan(db, changedStatusSql).join(' | ')).toMatch(/SEARCH sources USING COVERING INDEX sources_listing/)
    expect(plan(db, statelessSql, { provider: 'claude' }).join(' | ')).toMatch(/SEARCH sources USING (COVERING )?INDEX sources_stateless/)
  } finally {
    db.close()
  }
})

it('adds those indexes to an archive written before them when a step opens it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-step-reads-'))
  dirs.push(dir)
  const path = join(dir, 'archive.sqlite')
  const names = ['calls_accounts', 'frames_redactor', 'frames_version', 'frames_superseded', 'status_sources_ids', 'sources_listing', 'sources_stateless']
  let { db } = openWriter(path)
  db.exec('COMMIT')
  for (const name of names) db.exec(`DROP INDEX ${name}`)
  db.close()
  ;({ db } = openWriter(path))
  try {
    const present = db.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all().map(row => String(row.name))
    expect(present).toEqual(expect.arrayContaining(names))
  } finally {
    db.close()
  }
})

it('keeps each account first and last call time, NULL times and every provider included', () => {
  const { db } = openWriter(':memory:')
  try {
    db.exec(`INSERT INTO sources (id, provider, path, cursor, ordinal) VALUES (1, 'claude', 'a', 'a', 0), (2, 'codex', 'b', 'b', 0);
      INSERT INTO frames (id, source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes) VALUES
      (1, 1, 0, 1, 1, 1, 'gzip', '{}', 0, 0), (2, 2, 0, 1, 1, 1, 'gzip', '{}', 0, 0);`)
    const call = db.prepare(`INSERT INTO calls (provider, source_id, session_id, turn_number, event_id, timestamp, frame_id, position,
      filter_version, translator_version, group_id, date, model, cost, account)
      VALUES ($provider, $source, 's', 1, $id, $timestamp, $source, $position, 1, 1, $id, '2026-01-01', 'm', 0, $account)`)
    const rows: [string, number, string | null, string | null][] = [
      ['claude', 1, '2026-01-02T00:00:00Z', 'b'], ['claude', 1, null, 'b'], ['claude', 1, '2026-01-01T00:00:00Z', 'b'],
      ['codex', 2, '2026-01-05T00:00:00Z', 'b'], ['claude', 1, null, 'a'], ['claude', 1, '2026-01-03T00:00:00Z', null],
      ['codex', 2, '2026-01-04T00:00:00Z', 'c'],
    ]
    rows.forEach(([provider, source, timestamp, account], position) => call.run({ provider, source, timestamp, account, position, id: `g${position}` }))
    db.exec("INSERT INTO accounts (account, email, first_seen, last_seen) VALUES ('a', 'kept@example.com', '2025-01-01', '2025-01-02')")
    const expected = db.prepare(`SELECT account, min(timestamp) AS first_seen, max(timestamp) AS last_seen
      FROM calls WHERE account IS NOT NULL GROUP BY account ORDER BY account`).all()
    updateAccounts(db, new Map([['c', 'c@example.com']]))
    expect(db.prepare('SELECT account, first_seen, last_seen FROM accounts ORDER BY account').all()).toEqual(expected)
    expect(db.prepare('SELECT account, email FROM accounts ORDER BY account').all()).toEqual([
      { account: 'a', email: 'kept@example.com' }, { account: 'b', email: null }, { account: 'c', email: 'c@example.com' },
    ])
  } finally {
    db.close()
  }
})

it('reads a source translator state only when the step asks for it, and keeps a state it sets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-step-reads-'))
  dirs.push(dir)
  const path = join(dir, 'archive.sqlite')
  const { db } = openWriter(path)
  db.exec(`INSERT INTO sources (id, provider, path, cursor, ordinal, translator_state) VALUES
    (1, 'claude', 'a', '{}', 0, '{"keys":[]}'), (2, 'claude', 'b', '{}', 1, '{"keys":[1]}');
    INSERT INTO state (provider, complete, derivation_key) VALUES ('claude', 1, '${derivationKey()}'); COMMIT`)
  db.close()
  const writer = new ArchiveWriter(path)
  try {
    const a = writer.sources.get('a')!
    expect(Object.getOwnPropertyDescriptor(a, 'translator_state')?.get).toBeTypeOf('function')
    expect(a.translator_state).toBe('{"keys":[]}')
    expect(writer.sources.get('b')!.translator_state).toBe('{"keys":[1]}')
    a.translator_state = 'changed'
    expect(a.translator_state).toBe('changed')
  } finally {
    writer.close()
  }
})
