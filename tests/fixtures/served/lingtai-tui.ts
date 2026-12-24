import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  const root = join(home, 'lingtai')
  const agent = (name: string, rows: unknown[]) => {
    write(join(root, name, '.agent.json'), JSON.stringify({ agent_id: name, agent_name: name, llm: { model: 'gpt-5.5' } }))
    write(join(root, name, 'logs', 'token_ledger.jsonl'), jsonl(...rows))
  }
  agent('agent-a', [
    { source: 'main', ts: '2026-06-04T01:25:09Z', input: 1000, output: 200, thinking: 5, cached: 100, model: 'gpt-5.5' },
    { source: 'main', ts: '2026-06-05T01:28:24Z', input: 2500, output: 500, thinking: 0, cached: 1000, model: 'gpt-5.5' },
  ])
  agent('agent-b', [
    { source: 'main', ts: '2026-06-05T09:00:00Z', input: 400, output: 80, thinking: 0, cached: 0, model: 'gpt-5.5' },
  ])
  return { LINGTAI_HOME: root, LINGTAI_TUI_GLOBAL_DIR: join(home, 'lingtai-global') }
}

export default fixture
