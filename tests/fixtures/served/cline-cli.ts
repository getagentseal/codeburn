import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

function session(root: string, id: string, calls: [number, number, number, number][]) {
  const messages = calls.flatMap(([ts, inputTokens, outputTokens, cost], i) => [
    { id: `u${i}`, role: 'user', content: [{ type: 'text', text: 'go' }], ts: ts - 500 },
    { id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }], ts, metrics: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, cost } },
  ])
  write(join(root, id, `${id}.json`), JSON.stringify({
    version: 1, session_id: id, source: 'cli', status: 'completed', provider: 'cline-pass', model: 'z-ai/glm-5.2',
    cwd: '/work/app', workspace_root: '/work/app', started_at: new Date(calls[0]![0]).toISOString(), ended_at: new Date(calls.at(-1)![0]).toISOString(),
    metadata: {}, messages_path: join(root, id, `${id}.messages.json`),
  }))
  write(join(root, id, `${id}.messages.json`), JSON.stringify({ version: 1, agent: 'lead', sessionId: id, messages, system_prompt: 'sp' }))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'cline-sessions')
  session(root, 'sess-a', [[Date.parse('2026-08-02T10:00:00Z'), 1000, 100, 0.01], [Date.parse('2026-08-03T10:00:00Z'), 2000, 200, 0.02]])
  session(root, 'sess-b', [[Date.parse('2026-08-03T15:00:00Z'), 300, 50, 0.005]])
  return { CLINE_SESSION_DATA_DIR: root }
}

export default fixture
