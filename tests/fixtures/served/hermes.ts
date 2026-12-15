import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { ServedFixture } from './index.js'

const sec = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h) / 1000

const fixture: ServedFixture = home => {
  const root = join(home, 'hermes')
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, 'state.db'))
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, cwd TEXT, git_repo_root TEXT, billing_provider TEXT, billing_base_url TEXT, billing_mode TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0,
      estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, api_call_count INTEGER DEFAULT 0, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0,
      started_at REAL, ended_at REAL, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL);
  `)
  const ins = db.prepare('INSERT INTO sessions (id, source, model, billing_provider, input_tokens, output_tokens, cache_read_tokens, api_call_count, started_at, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  ins.run('sess-a', 'cli', 'gpt-5.5', 'openai-codex', 1200, 300, 200, 1, sec(5, 16, 10), 'A')
  ins.run('sess-b', 'cli', 'gpt-5.5', 'openai-codex', 5000, 1000, 0, 1, sec(5, 17, 11), 'B')
  db.close()
  return { HERMES_HOME: root }
}

export default fixture
