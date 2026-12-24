import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database, DB_STEPS, plainSql } from '../src/db/connection.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-table-text-'))
  vi.stubEnv('CODEBURN_DB_PATH', join(dir, 'usage.sqlite'))
})
afterEach(() => {
  closeDbWriter()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

// A file is recognized by its whole table text. Once a step has left this machine, an edit of it makes every file
// people have unreadable. Do not change a line here then: add a step to DB_STEPS, and its line below.
const PINNED = [
  [10, '6cc107efb5806c4239f92ee0c763365d6eca71b7ae0e65f3fc840254e240caae'],
]

it('keeps the text of every step', () => {
  expect(DB_STEPS.map(({ version, sql }) => [version, createHash('sha256').update(plainSql(sql)).digest('hex')])).toEqual(PINNED)
})

it('creates step 10 without the tables nothing uses', () => {
  const db = database()
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(10)
  expect(db.prepare(`SELECT name FROM sqlite_master WHERE name IN ('model_prices', 'units', 'unit_rates', 'charges', 'limits', 'api_errors',
    'approvals', 'captures', 'day_rollup', 'day_tool_use', 'day_source', 'rollup_stamps', 'report_cards')`).all()).toEqual([])
})

it('lists no values a column may take', () => {
  for (const { sql } of DB_STEPS) expect(plainSql(sql)).not.toMatch(/\bCHECK\b/i)
})

// Binding since the end of step 5: a build of 0.9.30 is on other machines after it, so step 10 keeps its text for good.
it('notices one character more, less or another one, anywhere in the text of a step', () => {
  const digest = (sql: string) => createHash('sha256').update(plainSql(sql)).digest('hex')
  for (const [version, pinned] of PINNED) {
    const { sql } = DB_STEPS.find(step => step.version === version)!
    const text = plainSql(sql)
    const seen = new Set([pinned])
    for (let at = 0; at < text.length; at += 97) {
      const [before, after] = [text.slice(0, at), text.slice(at)]
      for (const other of [before + 'x' + after, before + after.slice(1), before + (after[0] === 'x' ? 'y' : 'x') + after.slice(1)]) {
        // A space taken from beside a word joins it to the next one, so that is another text too.
        expect(digest(other), `at ${at}: ${after.slice(0, 30)}`).not.toBe(pinned)
        seen.add(digest(other))
      }
    }
    expect(seen.size).toBeGreaterThan(text.length / 50)
    // Comments and line breaks are no part of what SQLite is given.
    expect(digest(sql + '\n-- a word more\n')).toBe(pinned)
  }
})
