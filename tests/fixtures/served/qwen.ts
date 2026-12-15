import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

const model = 'qwen3-coder-flash'
const user = (id: string, sid: string, ts: string) => ({ uuid: id, sessionId: sid, timestamp: ts, type: 'user', message: { role: 'user', parts: [{ text: 'go' }] }, executionContext: { modelId: model, authType: 'gemini' } })
const asst = (id: string, sid: string, ts: string, prompt: number, out: number, cached: number) => ({
  uuid: id, sessionId: sid, timestamp: ts, type: 'assistant', model, message: { role: 'model', parts: [{ text: 'done' }] },
  usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: out, thoughtsTokenCount: 0, totalTokenCount: prompt + out, cachedContentTokenCount: cached },
})

const fixture: ServedFixture = home => {
  const root = join(home, 'qwen-projects')
  write(join(root, '-tmp-demo', 'chats', 's1.jsonl'), jsonl(
    user('u1', 's1', '2026-04-14T09:59:00.000Z'), asst('a1', 's1', '2026-04-14T10:00:00.000Z', 20000, 800, 5000),
    user('u2', 's1', '2026-04-15T09:59:00.000Z'), asst('a2', 's1', '2026-04-15T10:00:00.000Z', 9000, 400, 0)))
  write(join(root, '-tmp-demo', 'chats', 's2.jsonl'), jsonl(
    user('u3', 's2', '2026-04-15T12:59:00.000Z'), asst('a3', 's2', '2026-04-15T13:00:00.000Z', 30000, 1500, 10000)))
  return { QWEN_DATA_DIR: root }
}

export default fixture
