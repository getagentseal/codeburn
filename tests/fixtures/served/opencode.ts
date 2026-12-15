import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  const dir = join(home, 'opencode-data')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL)`)
  const day = (d: string, h: number) => Date.parse(`${d}T${String(h).padStart(2, '0')}:00:00Z`)
  const session = (id: string, created: number, turns: [string, number, number, number, number][]) => {
    db.prepare(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_archived, parent_id) VALUES (?, 'proj-1', 's', '/work/app', 'App', '1.0', ?, NULL, NULL)`).run(id, created)
    turns.forEach(([d, input, output, cacheRead, cost], i) => {
      const t = day(d, 10 + i)
      db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`).run(`${id}-u${i}`, id, t, JSON.stringify({ role: 'user' }))
      db.prepare(`INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, ?, ?)`).run(`${id}-up${i}`, `${id}-u${i}`, id, JSON.stringify({ type: 'text', text: 'do it' }))
      db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`).run(`${id}-a${i}`, id, t + 5000, JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4-5', providerID: 'anthropic', cost, tokens: { input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } } }))
    })
  }
  session('ses_a', day('2026-05-04', 9), [['2026-05-04', 1000, 200, 0, 0.006], ['2026-05-05', 2000, 300, 500, 0.012]])
  session('ses_b', day('2026-05-05', 9), [['2026-05-05', 4000, 600, 1000, 0.02]])
  db.close()
  return { OPENCODE_DATA_DIR: dir }
}

export default fixture
