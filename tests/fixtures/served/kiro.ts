import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(dir: string, id: string, day: string, turns: string[]) {
  const rows: unknown[] = []
  turns.forEach((q, i) => {
    rows.push({ version: '1', kind: 'Prompt', data: { message_id: `p${i}`, content: [{ kind: 'text', data: q }], meta: { timestamp: Date.parse(`${day}T10:0${i}:00Z`) / 1000 } } })
    rows.push({ version: '1', kind: 'AssistantMessage', data: { message_id: `a${i}`, content: [{ kind: 'text', data: `answer to ${q}` }] } })
  })
  write(join(dir, `${id}.jsonl`), jsonl(...rows))
  write(join(dir, `${id}.json`), JSON.stringify({
    session_id: id, cwd: '/work/app', created_at: `${day}T10:00:00Z`, updated_at: `${day}T10:30:00Z`,
    session_state: {
      rts_model_state: { model_info: { model_id: 'claude-sonnet-4' } },
      conversation_metadata: { user_turn_metadatas: turns.map((_, i) => ({ end_timestamp: `${day}T10:0${i}:30Z`, metering_usage: [{ value: 0.05 + i * 0.01, unit: 'credit' }] })) },
    },
  }))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'kiro')
  const cli = join(root, 'sessions', 'cli')
  session(cli, '11111111-1111-1111-1111-111111111111', '2026-03-10', ['first question', 'second question'])
  session(cli, '22222222-2222-2222-2222-222222222222', '2026-03-11', ['third question'])
  return { KIRO_HOME: root }
}

export default fixture
