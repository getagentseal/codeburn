import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const sec = (iso: string) => Date.parse(iso) / 1000

const fixture: ServedFixture = home => {
  const project = join(home, 'work', 'app')
  const dir = join(project, '.crush')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'crush.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0.0, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL, summary_message_id TEXT, todos TEXT)`)
  db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL DEFAULT '[]', model TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER, provider TEXT, is_summary_message INTEGER DEFAULT 0 NOT NULL)`)
  const session = db.prepare('INSERT INTO sessions (id, title, message_count, prompt_tokens, completion_tokens, cost, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const message = db.prepare('INSERT INTO messages (id, session_id, role, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  for (const [id, day, input, output, cost] of [['s1', '2026-06-10', 12000, 800, 0.05], ['s2', '2026-06-11', 6000, 400, 0.02], ['s3', '2026-06-11', 2000, 100, 0.01]] as const) {
    const t = sec(`${day}T10:00:00Z`)
    session.run(id, 't', 2, input, output, cost, t, t)
    message.run(`${id}-m`, id, 'assistant', 'claude-sonnet-4-5', t, t)
  }
  db.close()
  const globalData = join(home, 'crush-global')
  write(join(globalData, 'projects.json'), JSON.stringify({ projects: [{ path: project, data_dir: '.crush' }] }))
  return { CRUSH_GLOBAL_DATA: globalData }
}

export default fixture
