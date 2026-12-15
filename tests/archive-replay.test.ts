import { unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { saveConfig } from '../src/config.js'
import { archivePath } from '../src/archive/database.js'
import { days } from '../src/archive/queries.js'
import { archive, archiveFixture, downgradeFrames, downgradeSources, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const build = () => archive('build', '--provider', 'claude')

it('reprices a vanished session and moves its streamed call to the new local day', async () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  const timestamp = '2026-04-10T01:00:00Z'
  writeFileSync(file(), jsonl(prompt('p', timestamp), reply('m', 10, timestamp), reply('m', 80)))
  build()
  unlinkSync(file())
  const path = archivePath()
  const original = days(path)
  await saveConfig({ priceOverrides: { 'claude-sonnet-4-5': { input: 1, output: 2, cacheRead: 0, cacheCreation: 0 } } })
  expect(build()).toMatchObject({ filesGone: 1, bytesRead: 0, rowsWritten: { frames: 0, calls: 1, days: 1 } })
  const repriced = days(path)
  expect(repriced.totals.cost).not.toBe(original.totals.cost)
  expect(repriced.totals.cost).toBeCloseTo((1200 + 80 * 2) / 1e6, 12)
  expect(repriced.days[0].date).toBe('2026-04-10')

  vi.stubEnv('CODEBURN_TZ', 'America/Los_Angeles')
  expect(build()).toMatchObject({ bytesRead: 0, rowsWritten: { frames: 0, calls: 1, days: 1 } })
  expect(days(path)).toEqual({ ...repriced, days: [{ ...repriced.days[0], date: '2026-04-09' }] })
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
  expect(Object.values(build().rowsWritten).every(n => n === 0)).toBe(true)
})

it('upgrades an unkeyed archive without reviving superseded frames or counting new rows twice', () => {
  writeFileSync(file(), jsonl(prompt('old'), reply('old')))
  build()
  writeFileSync(file(), jsonl(reply('active')))
  build()
  unlinkSync(file())
  const db = new DatabaseSync(archivePath())
  try {
    downgradeFrames(db, archivePath())
    db.exec(`
      ${downgradeSources}
      ALTER TABLE state RENAME TO state_v3;
      CREATE TABLE state (complete INTEGER NOT NULL, derivation_key TEXT);
      INSERT INTO state (complete, derivation_key)
        SELECT complete, derivation_key FROM state_v3 WHERE provider='claude';
      DROP TABLE state_v3;
      DROP INDEX session_ranges;
      ALTER TABLE line_ranges RENAME TO line_ranges_v3;
      CREATE TABLE line_ranges (frame_id INTEGER NOT NULL REFERENCES frames, position INTEGER NOT NULL, length INTEGER NOT NULL, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, PRIMARY KEY (frame_id, position)) WITHOUT ROWID;
      INSERT INTO line_ranges (frame_id, position, length, session_id, turn_number)
        SELECT frame_id, position, length, session_id, turn_number FROM line_ranges_v3;
      DROP TABLE line_ranges_v3;
      CREATE INDEX session_ranges ON line_ranges(session_id, turn_number);
      DROP INDEX daily_calls;
      CREATE INDEX daily_calls ON calls(date) WHERE counted = 1;
      PRAGMA application_id=0;
      PRAGMA user_version=2;
    `)
  } finally {
    db.close()
  }
  writeFileSync(file('second'), jsonl(prompt('new'), reply('new')))
  expect(build()).toMatchObject({ rowsWritten: { frames: 1, turns: 1, calls: 2, sessions: 2 } })
  expect(days(archivePath()).totals.calls).toBe(2)
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
})
