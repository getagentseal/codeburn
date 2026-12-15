import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(home: string, agent: string, id: string, turns: [string, number, number, number][]) {
  const rows: unknown[] = [
    { type: 'session', version: 3, id, timestamp: `${turns[0]![0]}T10:00:00.000Z`, cwd: '/tmp' },
    { type: 'model_change', id: 'mc1', timestamp: `${turns[0]![0]}T10:00:01.000Z`, provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
  ]
  turns.forEach(([day, input, output, cacheRead], i) => {
    rows.push({ type: 'message', id: `u${i}`, timestamp: `${day}T10:00:02.000Z`, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } })
    rows.push({
      type: 'message', id: `a${i}`, timestamp: `${day}T10:00:03.000Z`,
      message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Hi' }], usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead } },
    })
  })
  write(join(home, '.openclaw', 'agents', agent, 'sessions', `${id}.jsonl`), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  session(home, 'main', 'sess-a', [['2026-04-20', 500, 100, 200], ['2026-04-21', 800, 150, 0]])
  session(home, 'main', 'sess-b', [['2026-04-21', 1200, 300, 400]])
}

export default fixture
