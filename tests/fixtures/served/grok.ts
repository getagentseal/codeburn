import { join } from 'node:path'
import { write, jsonl, type ServedFixture } from './index.js'

const done = (sid: string, ts: string, prompt: number, cached: number, completion: number, loop: number) =>
  ({ msg: 'shell.turn.inference_done', sid, pid: 1, ts, ctx: { prompt_tokens: prompt, cached_prompt_tokens: cached, completion_tokens: completion, reasoning_tokens: 10, loop_index: loop } })

const fixture: ServedFixture = home => {
  const root = join(home, 'grokhome')
  write(join(root, 'logs', 'unified.jsonl'), jsonl(
    { msg: 'model changed', sid: 'sess-a', pid: 1, ts: '2026-05-16T10:00:00.000Z', ctx: { model: 'grok-4' } },
    { msg: 'model changed', sid: 'sess-b', pid: 1, ts: '2026-05-17T10:00:00.000Z', ctx: { model: 'grok-4' } },
    done('sess-a', '2026-05-16T10:00:05.000Z', 1200, 200, 300, 1),
    done('sess-a', '2026-05-17T09:00:05.000Z', 800, 100, 90, 2),
    done('sess-b', '2026-05-17T11:00:05.000Z', 5000, 0, 1000, 1),
  ))
  return { GROK_HOME: root }
}

export default fixture
