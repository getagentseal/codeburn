import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const step = (id: number, at: string, input: number, output: number) => ({
  step_id: id, model_name: 'claude-sonnet-4-6',
  metadata: { created_at: at, metrics: { input_tokens: input, output_tokens: output, cache_creation_tokens: 10, cache_read_tokens: 5 } },
  tool_calls: [{ function_name: 'read_file' }],
})
const user = (id: number, at: string) => ({ step_id: id, message: 'inspect the repo', metadata: { is_user_input: true, created_at: at } })

const fixture: ServedFixture = home => {
  const dir = join(home, '.local', 'share', 'devin', 'cli', 'transcripts')
  write(join(dir, 'glimmer-platinum.json'), JSON.stringify({ schema_version: '1', session_id: 'session-a', agent: { model_name: 'claude-sonnet-4-6' }, steps: [
    user(1, '2026-10-05T08:00:00.000Z'), step(2, '2026-10-05T08:00:01.000Z', 1000, 200), step(3, '2026-10-06T09:00:00.000Z', 500, 80),
  ] }))
  write(join(dir, 'amber-copper.json'), JSON.stringify({ schema_version: '1', session_id: 'session-b', agent: { model_name: 'claude-sonnet-4-6' }, steps: [
    user(1, '2026-10-06T12:00:00.000Z'), step(2, '2026-10-06T12:00:01.000Z', 300, 60),
  ] }))
}

export default fixture
