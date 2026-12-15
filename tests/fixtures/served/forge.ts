import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { ServedFixture } from './index.js'

function ctx(turns: [number, number, number][]) {
  const messages: unknown[] = []
  turns.forEach(([prompt, out, cached], i) => {
    messages.push({ message: { text: { role: 'User', content: 'work' } } })
    messages.push({
      message: { text: { role: 'Assistant', content: '', model: 'claude-opus-4-6', tool_calls: [{ name: 'Read', call_id: `c${i}-${prompt}`, arguments: { file_path: '/a' } }] } },
      usage: { prompt_tokens: { actual: prompt }, completion_tokens: { actual: out }, cached_tokens: { actual: cached } },
    })
  })
  return JSON.stringify({ messages })
}

const fixture: ServedFixture = home => {
  mkdirSync(join(home, '.forge'), { recursive: true })
  const db = new DatabaseSync(join(home, '.forge', '.forge.db'))
  db.exec('CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY NOT NULL, title TEXT, workspace_id BIGINT NOT NULL, context TEXT, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP, metrics TEXT)')
  const ins = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?)')
  ins.run('conv-1', 'Proj A', 1, ctx([[1200, 300, 200], [800, 90, 100]]), '2026-05-06 15:00:00', '2026-05-06 15:20:41.379094', null)
  ins.run('conv-2', 'Proj B', 2, ctx([[5000, 1000, 0]]), '2026-05-07 09:00:00', '2026-05-07 09:30:00', null)
  db.close()
}

export default fixture
