import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(id: string, rows: [string, string, number, number, number, number][]) {
  return jsonl({ type: 'session', id, cwd: '/work/app' }, ...rows.flatMap(([mid, timestamp, inputTokens, outputTokens, cacheReadTokens, costUsd]) => [
    { type: 'message', id: mid.slice(0, 8), timestamp, message: { role: 'user', content: 'go' } },
    { type: 'message', id: mid.slice(0, 8), timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], meta: { messageId: mid } },
      usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, costUsd }, model: 'claude-sonnet-4-5' },
  ]))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'commandcode')
  write(join(root, 'projects', '-work-app', 'sess-a.jsonl'), session('sess-a', [
    ['aaaaaaa1-0000', '2026-09-29T10:00:00Z', 5000, 100, 1000, 0.05], ['aaaaaaa2-0000', '2026-09-30T10:00:00Z', 3000, 60, 0, 0.03],
  ]))
  write(join(root, 'projects', '-work-app', 'sess-b.jsonl'), session('sess-b', [['bbbbbbb1-0000', '2026-09-30T15:00:00Z', 2000, 40, 500, 0.02]]))
  return { CODEBURN_COMMANDCODE_DIR: root }
}

export default fixture
