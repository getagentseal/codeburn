import { join } from 'node:path'
import { write, jsonl, type ServedFixture } from './index.js'

const at = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h)

function session(id: string, created: number, calls: [number, number, number][]) {
  return jsonl(
    { type: 'session', version: 0, id, createdAt: created, cwd: '/home/u/proj', delegationDepth: 0, agentPreset: 'cordis' },
    { type: 'request/header', seq: 10, time: created + 1000, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash', maxTokens: 256000 } } } },
    ...calls.flatMap(([time, inputTokens, outputTokens], i) => [
      { type: 'assistant/message', seq: 20 + i, time, data: { turn: 1, step: i + 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens, outputTokens } } },
    ]),
  )
}

const fixture: ServedFixture = home => {
  const root = join(home, 'dsh')
  write(join(root, 'sessions', '--home-u-proj--', 'session-a', 'session.jsonl'),
    session('session-a', at(5, 16, 10), [[at(5, 16, 10) + 5000, 1200, 300], [at(5, 17, 9), 800, 90]]))
  write(join(root, 'sessions', '--home-u-proj--', 'session-b', 'session.jsonl'),
    session('session-b', at(5, 17, 11), [[at(5, 17, 11) + 5000, 5000, 1000]]))
  return { DSH_HOME: root }
}

export default fixture
