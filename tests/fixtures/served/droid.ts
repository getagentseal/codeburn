import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(root: string, id: string, stamps: string[], tokens: number) {
  const base = join(root, 'sessions', '-work-app', id)
  write(`${base}.jsonl`, jsonl(
    { type: 'session_start', id, cwd: '/work/app', title: 't' },
    { type: 'message', id: 'u1', timestamp: stamps[0], message: { role: 'user', content: [{ type: 'text', text: 'build this' }] } },
    ...stamps.map((timestamp, i) => ({ type: 'message', id: `a${i}`, timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })),
  ))
  write(`${base}.settings.json`, JSON.stringify({ model: 'gpt-5', tokenUsage: { inputTokens: tokens, outputTokens: tokens / 10, cacheCreationTokens: 0, cacheReadTokens: tokens / 2, thinkingTokens: 0 } }))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'factory')
  session(root, 'sess-a', ['2026-04-20T10:00:01.000Z', '2026-04-21T10:00:01.000Z'], 2000)
  session(root, 'sess-b', ['2026-04-21T15:00:01.000Z'], 1000)
  return { FACTORY_DIR: root }
}

export default fixture
