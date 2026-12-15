import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  const dbPath = join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  mkdirSync(dirname(dbPath), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL)`)
  db.exec(`CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, model_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL, completed_at INTEGER)`)
  db.exec(`CREATE TABLE tool_usage (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, tool_name TEXT NOT NULL, started_at INTEGER NOT NULL)`)
  db.exec(`INSERT INTO session VALUES ('s1', '/work/app'), ('s2', '/work/app')`)
  const ins = db.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const t = (s: string) => Date.parse(s)
  ins.run('m1', 's1', 't1', 'claude-sonnet-4-5', 2000, 300, 0, 0, 500, t('2026-04-14T10:00:00Z'), t('2026-04-14T10:00:05Z'))
  ins.run('m2', 's1', 't2', 'claude-sonnet-4-5', 3000, 400, 50, 0, 1000, t('2026-04-15T09:00:00Z'), t('2026-04-15T09:00:05Z'))
  ins.run('m3', 's2', 't3', 'claude-sonnet-4-5', 6000, 900, 0, 200, 0, t('2026-04-15T12:00:00Z'), t('2026-04-15T12:00:05Z'))
  db.close()
}

export default fixture
