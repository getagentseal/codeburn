import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  const dir = join(home, 'warp-data')
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'warp.sqlite')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(`CREATE TABLE ai_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL,
    working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '')`)
  db.exec(`CREATE TABLE blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, pane_leaf_uuid BLOB NOT NULL, stylized_command BLOB NOT NULL, stylized_output BLOB NOT NULL, pwd TEXT, git_branch TEXT,
    virtual_env TEXT, conda_env TEXT, exit_code INTEGER NOT NULL, did_execute BOOLEAN NOT NULL, completed_ts DATETIME, start_ts DATETIME, ps1 TEXT, honor_ps1 BOOLEAN NOT NULL DEFAULT 0,
    shell TEXT, user TEXT, host TEXT, is_background BOOLEAN NOT NULL DEFAULT 0, rprompt TEXT, prompt_snapshot TEXT, block_id TEXT NOT NULL DEFAULT '', ai_metadata TEXT,
    is_local BOOLEAN, agent_view_visibility TEXT, git_branch_name TEXT)`)
  const conv = (id: string, tokens: number, cents: number, modified: string) =>
    db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at) VALUES (?, ?, ?)').run(id, JSON.stringify({
      conversation_usage_metadata: {
        token_usage: [{ model_id: 'GPT-5.3 Codex (medium reasoning)', warp_tokens: tokens, byok_tokens: 0, warp_token_usage_by_category: { primary_agent: tokens }, byok_token_usage_by_category: {} }],
        total_provider_cost_in_cents: cents,
      },
    }), modified)
  const query = (ex: string, c: string, ts: string, input: string) =>
    db.prepare(`INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?, ?, ?, ?, ?, '"Completed"', 'auto-efficient')`)
      .run(ex, c, ts, input, '/Users/test/project-a')
  conv('conv-1', 3000, 12, '2026-04-15 12:00:00')
  query('ex-1', 'conv-1', '2026-04-14 10:00:00.000000', JSON.stringify([{ Query: { text: 'first question here' } }]))
  query('ex-2', 'conv-1', '2026-04-15 09:00:00.000000', JSON.stringify([{ Query: { text: 'second question, a bit longer' } }]))
  conv('conv-2', 1500, 5, '2026-04-15 14:00:00')
  query('ex-3', 'conv-2', '2026-04-15 13:00:00.000000', JSON.stringify([{ Query: { text: 'third' } }]))
  db.close()
  return { WARP_DB_PATH: dbPath }
}

export default fixture
