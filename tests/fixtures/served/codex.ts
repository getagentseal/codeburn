import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

function usage(timestamp: string, input: number, cached: number, output: number, total: number[]) {
  const tokens = (i: number, c: number, o: number) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o })
  return { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { last_token_usage: tokens(input, cached, output), total_token_usage: tokens(total[0]!, total[1]!, total[2]!) } } }
}

function session(id: string, day: string, turns: [string, number, number, number][]) {
  const rows: unknown[] = [{ type: 'session_meta', timestamp: `${day}T10:00:00Z`, payload: { cwd: '/work/app', originator: 'codex-cli', session_id: id, model: 'gpt-5.3-codex' } }]
  const total = [0, 0, 0]
  for (const [timestamp, input, cached, output] of turns) {
    rows.push({ type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'fix it' } })
    rows.push({ type: 'response_item', timestamp, payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}' } })
    total[0] += input; total[1] += cached; total[2] += output
    rows.push(usage(timestamp, input, cached, output, [...total]))
  }
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

const fixture: ServedFixture = home => {
  const root = join(home, 'codex')
  write(join(root, 'sessions', '2026', '04', '14', 'rollout-a.jsonl'), session('sess-a', '2026-04-14', [
    ['2026-04-14T10:01:00Z', 1200, 200, 300], ['2026-04-15T09:00:00Z', 800, 600, 90],
  ]))
  write(join(root, 'sessions', '2026', '04', '15', 'rollout-b.jsonl'), session('sess-b', '2026-04-15', [
    ['2026-04-15T11:00:00Z', 5000, 0, 1000],
  ]))
  return { CODEX_HOME: root }
}

export default fixture
