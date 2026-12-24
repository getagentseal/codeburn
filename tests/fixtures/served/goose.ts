import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { ServedFixture } from './index.js'

const sec = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h) / 1000

const fixture: ServedFixture = home => {
  const root = join(home, 'goose')
  mkdirSync(join(root, 'data', 'sessions'), { recursive: true })
  const db = new DatabaseSync(join(root, 'data', 'sessions', 'sessions.db'))
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, provider_name TEXT, model_config_json TEXT);
    CREATE TABLE messages (session_id TEXT, message_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);
    CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, created_timestamp INTEGER NOT NULL, model TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, cost_source TEXT, is_compaction INTEGER DEFAULT 0);
    INSERT INTO sessions VALUES ('s1', 't', '/w', '2026-05-16 10:00:00', '2026-05-17 10:00:00', 2000, 400, 'openai', '{"model_name":"gpt-5.4"}');
    INSERT INTO sessions VALUES ('s2', 't2', '/w2', '2026-05-17 11:00:00', '2026-05-17 11:00:00', 5000, 1000, 'openai', '{"model_name":"gpt-5.4"}');
  `)
  const ins = db.prepare('INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, is_compaction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
  ins.run('s1', sec(5, 16, 10), 'gpt-5.4', 1200, 300, 1500, 200, 0)
  ins.run('s1', sec(5, 17, 9), 'gpt-5.4', 800, 100, 900, 100, 0)
  ins.run('s2', sec(5, 17, 11), 'gpt-5.4', 5000, 1000, 6000, 0, 0)
  db.close()
  return { GOOSE_PATH_ROOT: root }
}

export default fixture
