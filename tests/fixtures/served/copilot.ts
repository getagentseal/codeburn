import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(root: string, id: string, day: string, turns: number[]) {
  write(join(root, id, 'workspace.yaml'), `id: ${id}\ncwd: /work/app\n`)
  write(join(root, id, 'events.jsonl'), jsonl(
    { type: 'session.model_change', timestamp: `${day}T10:00:01Z`, data: { newModel: 'claude-sonnet-4-5' } },
    { type: 'user.message', timestamp: `${day}T10:00:10Z`, data: { content: 'do it', interactionId: 'int-1' } },
    ...turns.map((outputTokens, i) => ({ type: 'assistant.message', timestamp: `${day}T10:0${i + 1}:15Z`, data: { messageId: `${id}-m${i}`, outputTokens, interactionId: 'int-1', toolRequests: [] } })),
    { type: 'session.shutdown', timestamp: `${day}T10:30:00Z`, data: { shutdownType: 'routine', sessionStartTime: Date.parse(`${day}T10:00:00Z`), modelMetrics: {
      'claude-sonnet-4-5': { requests: { count: 1, cost: 1 }, usage: { inputTokens: 71282, outputTokens: turns.reduce((a, b) => a + b, 0), cacheReadTokens: 35495, cacheWriteTokens: 35783, reasoningTokens: 0 } },
    } } },
  ))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'copilot-state')
  session(root, 'sess-a', '2026-04-15', [345, 120])
  session(root, 'sess-b', '2026-04-16', [200])
  return {
    CODEBURN_COPILOT_SESSION_STATE_DIR: root,
    CODEBURN_COPILOT_SESSION_STORE_DB: join(home, 'none', 'session-store.db'),
    CODEBURN_COPILOT_DISABLE_OTEL: '1',
  }
}

export default fixture
