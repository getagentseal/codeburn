import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function asst(id: string, ts: string, input: number, output: number, cacheRead: number) {
  return { type: 'message', id, timestamp: ts, message: { role: 'assistant', content: [], api: 'openai-codex-responses', provider: 'openai-codex', model: 'gpt-5.4', responseId: `resp-${id}`, usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { input: 0.0025, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.0055 } }, stopReason: 'stop', timestamp: Date.parse(ts) } }
}
const user = (id: string, ts: string) => ({ type: 'message', id, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: 'do it' }], timestamp: Date.parse(ts) } })
const meta = (id: string, day: string) => ({ type: 'session', version: 3, id, timestamp: `${day}T10:00:00.000Z`, cwd: '/Users/test/myproject' })

const fixture: ServedFixture = home => {
  const dir = join(home, '.pi', 'agent', 'sessions', '--Users-test-myproject--')
  write(join(dir, 'sess-a.jsonl'), jsonl(meta('sess-a', '2026-04-14'), user('u1', '2026-04-14T10:00:10.000Z'), asst('a1', '2026-04-14T10:00:30.000Z', 1200, 300, 100), user('u2', '2026-04-15T09:00:00.000Z'), asst('a2', '2026-04-15T09:00:20.000Z', 800, 90, 400)))
  write(join(dir, 'sess-b.jsonl'), jsonl(meta('sess-b', '2026-04-15'), user('u3', '2026-04-15T11:00:00.000Z'), asst('b1', '2026-04-15T11:00:20.000Z', 5000, 1000, 0)))
  return {}
}

export default fixture
