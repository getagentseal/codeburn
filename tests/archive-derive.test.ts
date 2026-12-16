import { expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openWriter } from '../src/archive/database.js'
import { derive, ownershipSql, trackChanges } from '../src/archive/derive.js'
import { factTables } from '../src/archive/schema.js'
import { pricedSql, writtenCalls } from '../src/archive/reprice.js'

function fact(db: DatabaseSync, provider: string, source_id: number, group_id: string, cost: number) {
  db.prepare(`INSERT INTO calls
    (provider, source_id, session_id, turn_number, event_id, timestamp, frame_id, position,
     filter_version, translator_version, group_id, date, model, input_tokens,
     output_tokens, cache_read_tokens, cache_write_tokens, cost)
    VALUES ($provider, $source_id, 's', 1, $group_id, '2026-01-01T00:00:00Z', 1, $position,
     1, 1, $group_id, '2026-01-01', 'model', 1, 1, 0, 0, $cost)`)
    .run({ provider, source_id, group_id, position: source_id, cost })
}

it('keeps ownership and daily totals scoped by provider', () => {
  const { db } = openWriter(':memory:')
  try {
    db.exec(`INSERT INTO sources (id, provider, path, cursor, ordinal) VALUES
      (1, 'claude', 'a', 'a', 0), (2, 'codex', 'b', 'b', 0);
      INSERT INTO frames (id, source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes) VALUES
      (1, 1, 0, 1, 1, 1, 'gzip', '{}', 0, 0), (2, 2, 0, 1, 1, 1, 'gzip', '{}', 0, 0);`)
    fact(db, 'claude', 1, 'same', 1)
    fact(db, 'codex', 2, 'same', 2)
    derive(db, true, false, 'claude')
    expect(db.prepare("SELECT counted FROM calls WHERE provider='claude'").get()?.counted).toBe(1)
    expect(db.prepare("SELECT counted FROM calls WHERE provider='codex'").get()?.counted).toBe(1)
    expect(db.prepare('SELECT provider, cost FROM days').all()).toEqual([{ provider: 'claude', cost: 1 }])
  } finally {
    db.close()
  }
})

it('reassigns ownership when discovery order changes', () => {
  const { db } = openWriter(':memory:')
  try {
    db.exec(`INSERT INTO sources (id, provider, path, cursor, ordinal) VALUES
      (1, 'claude', 'a', 'a', 1), (2, 'claude', 'b', 'b', 0);
      INSERT INTO frames (id, source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes) VALUES
      (1, 1, 0, 1, 1, 1, 'gzip', '{}', 0, 0), (2, 2, 0, 1, 1, 1, 'gzip', '{}', 0, 0);`)
    fact(db, 'claude', 1, 'same', 1)
    fact(db, 'claude', 2, 'same', 2)
    derive(db, true, false, 'claude')
    expect(db.prepare("SELECT cost FROM calls WHERE provider='claude' AND counted=1").get()?.cost).toBe(2)
    trackChanges(db)
    db.exec("UPDATE sources SET ordinal=0 WHERE id=1; UPDATE sources SET ordinal=1 WHERE id=2")
    derive(db, false, true, 'claude')
    expect(db.prepare("SELECT cost FROM calls WHERE provider='claude' AND counted=1").get()?.cost).toBe(1)
  } finally {
    db.close()
  }
})

it('finds the copies of a changed identity through its index, not by scanning the provider', () => {
  const { db } = openWriter(':memory:')
  try {
    trackChanges(db)
    for (const table of factTables) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${ownershipSql(table, false, false)}`)
        .all({ provider: 'claude', kind: table }).map(row => String(row.detail))
      expect(plan.join(' | '), table).toMatch(new RegExp(`SEARCH f USING INDEX \\w+ \\(provider=\\? AND ${table === 'calls' ? 'group_id' : 'event_id'}=\\?\\)`))
    }
  } finally {
    db.close()
  }
})

it('checks the calls a step wrote by their row ids, not by scanning the provider', () => {
  const { db } = openWriter(':memory:')
  try {
    db.exec('CREATE TEMP TABLE priced_calls (id INTEGER PRIMARY KEY)')
    for (const sql of Object.values(pricedSql(writtenCalls))) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ provider: 'claude' }).map(row => String(row.detail))
      expect(plan.filter(step => step.startsWith('SEARCH calls') || step.startsWith('SCAN calls')))
        .toEqual(plan.filter(step => step.startsWith('SEARCH calls USING INTEGER PRIMARY KEY (rowid=?)')))
    }
  } finally {
    db.close()
  }
})
