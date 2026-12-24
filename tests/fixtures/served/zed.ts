import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'
import type { ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  const dbPath = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Zed', 'threads', 'threads.db')
    : process.platform === 'win32' ? join(home, 'AppData', 'Local', 'Zed', 'threads', 'threads.db')
    : join(home, '.local', 'share', 'zed', 'threads', 'threads.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL, data_type TEXT NOT NULL, data BLOB NOT NULL,
    parent_id TEXT, folder_paths TEXT, folder_paths_order TEXT, created_at TEXT)`)
  const usage = (i: number, o: number, w: number, r: number) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: w, cache_read_input_tokens: r })
  const insert = (id: string, updated: string, thread: unknown) =>
    db.prepare('INSERT INTO threads (id, summary, updated_at, data_type, data) VALUES (?, ?, ?, ?, ?)')
      .run(id, 'a thread', updated, 'zstd', zlib.zstdCompressSync(Buffer.from(JSON.stringify(thread))))
  const model = { provider: 'anthropic', model: 'claude-opus-4-8' }
  insert('thread-1', '2026-04-14T09:30:00Z', { model, request_token_usage: { 'msg-1': usage(1200, 300, 100, 400), 'msg-2': usage(800, 200, 0, 900) } })
  insert('thread-2', '2026-04-15T10:00:00Z', { model, request_token_usage: { 'msg-1': usage(3000, 500, 0, 0) }, cumulative_token_usage: usage(5000, 800, 0, 0) })
  db.close()
}

export default fixture
