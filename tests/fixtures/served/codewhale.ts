import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const session = (id: string, updated: string, tokens: number) => JSON.stringify({
  schema_version: 1,
  metadata: { id, title: 't', created_at: updated, updated_at: updated, message_count: 1, total_tokens: tokens, model: 'deepseek-chat', model_provider: 'deepseek', workspace: '/work/app', mode: 'agent', cost: { session_cost_usd: 0.25, subagent_cost_usd: 0.05 } },
  messages: [{ role: 'user', content: 'hi' }], system_prompt: null,
})

const fixture: ServedFixture = home => {
  const root = join(home, 'codewhale')
  write(join(root, 'sessions', 'a.json'), session('a', '2026-07-14T11:00:00.000Z', 1000))
  write(join(root, 'sessions', 'b.json'), session('b', '2026-07-15T09:00:00.000Z', 2500))
  write(join(root, 'sessions', 'c.json'), session('c', '2026-07-15T18:00:00.000Z', 400))
  return { CODEWHALE_HOME: root }
}

export default fixture
