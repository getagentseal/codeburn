import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function session(root: string, id: string, turns: [string, string, number, number, number][]) {
  const rows = turns.flatMap(([day, msg, input, output, cacheRead], i) => [
    { type: 'user', sessionId: id, timestamp: `${day}T10:00:00.000Z`, uuid: `${id}-u${i}`, cwd: '/work/app', message: { id: `${msg}-u`, role: 'user', content: 'go' } },
    {
      type: 'assistant', sessionId: id, timestamp: `${day}T10:00:20.000Z`, uuid: `${id}-a${i}`, cwd: '/work/app',
      message: {
        id: msg, role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
      },
    },
  ])
  write(join(root, 'projects', '-work-app', `${id}.jsonl`), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'openclaude')
  session(root, '00000000-0000-4000-8000-000000000001', [['2026-08-04', 'msg_1', 1000, 200, 0], ['2026-08-05', 'msg_2', 2000, 300, 800]])
  session(root, '00000000-0000-4000-8000-000000000002', [['2026-08-05', 'msg_3', 4000, 500, 0]])
  return { CODEBURN_OPENCLAUDE_DIR: root }
}

export default fixture
