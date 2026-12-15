import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(root: string, id: string, day: string, input: number, output: number) {
  const dir = join(root, 'logs', 'session', `session_${day.replaceAll('-', '')}_100000_${id}`)
  const model = 'mistral-medium-3.5'
  write(join(dir, 'meta.json'), JSON.stringify({
    session_id: id, start_time: `${day}T10:00:00+00:00`, end_time: `${day}T10:05:00+00:00`,
    environment: { working_directory: '/work/app' },
    stats: { session_prompt_tokens: input, session_completion_tokens: output, input_price_per_million: 1.5, output_price_per_million: 7.5 },
    config: { active_model: model, models: [{ alias: model, name: 'mistral-vibe-cli-latest', provider: 'mistral', input_price: 1.5, output_price: 7.5 }] },
    title: 'task', total_messages: 2,
  }))
  write(join(dir, 'messages.jsonl'), jsonl({ role: 'user', content: 'do it', message_id: 'u1' }, { role: 'assistant', content: 'Done', message_id: 'a1' }))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'vibe')
  session(root, 'sa', '2026-05-11', 2000, 3000)
  session(root, 'sb', '2026-05-11', 800, 400)
  session(root, 'sc', '2026-05-12', 5000, 1000)
  return { VIBE_HOME: root }
}

export default fixture
