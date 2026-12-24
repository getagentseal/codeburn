import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(home: string, file: string, id: string, turns: [string, string, number, number, number][]) {
  const rows: unknown[] = [{ type: 'session', version: 3, id, timestamp: `${turns[0]![0]}T10:00:00.000Z`, cwd: '/work/app' }]
  turns.forEach(([day, resp, input, output, cacheRead], i) => {
    rows.push({ type: 'message', id: `u${i}`, timestamp: `${day}T10:00:10.000Z`, message: { role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: Date.parse(`${day}T10:00:10Z`) } })
    rows.push({
      type: 'message', id: `a${i}`, timestamp: `${day}T10:00:30.000Z`,
      message: {
        role: 'assistant', content: [], provider: 'anthropic', model: 'claude-sonnet-4-5', responseId: resp,
        usage: { input, output, cacheRead, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.parse(`${day}T10:00:30Z`),
      },
    })
  })
  write(join(home, '.omp', 'agent', 'sessions', '--work-app--', file), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  session(home, '2026-04-14_a.jsonl', 'sess-a', [['2026-04-14', 'r1', 1000, 200, 0], ['2026-04-15', 'r2', 2000, 300, 500]])
  session(home, '2026-04-15_b.jsonl', 'sess-b', [['2026-04-15', 'r3', 4000, 800, 0]])
}

export default fixture
