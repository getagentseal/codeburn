import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function workspace(root: string, id: string, turns: [string, number, number, number][]) {
  const rows = turns.flatMap(([day, input, output, cached], i) => [
    { id: `u${i}`, role: 'user', parts: [{ type: 'text', text: 'hi' }], metadata: { historySequence: 0, timestamp: Date.parse(`${day}T09:00:00Z`) } },
    { id: `a${i}`, role: 'assistant', parts: [{ type: 'text', text: 'done' }], metadata: { historySequence: 1, model: 'anthropic:claude-opus-4-8', timestamp: Date.parse(`${day}T09:00:30Z`), usage: { inputTokens: input, outputTokens: output, reasoningTokens: 0, cachedInputTokens: cached } } },
  ])
  write(join(root, 'sessions', id, 'chat.jsonl'), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'mux')
  write(join(root, 'config.json'), JSON.stringify({ projects: [['/work/app', { workspaces: [{ id: 'ws-a', name: 'main', path: '/work/app/a' }, { id: 'ws-b', name: 'main', path: '/work/app/b' }] }]] }))
  workspace(root, 'ws-a', [['2026-04-20', 1000, 200, 100], ['2026-04-21', 3000, 400, 500]])
  workspace(root, 'ws-b', [['2026-04-21', 1500, 300, 0]])
  return { MUX_ROOT: root }
}

export default fixture
