import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const ms = (iso: string) => Date.parse(iso)
const req = (ts: string, tokensIn: number, tokensOut: number, cost?: number) => ({
  type: 'say', say: 'api_req_started', ts: ms(ts),
  text: JSON.stringify({ tokensIn, tokensOut, cacheReads: 50, cacheWrites: 20, ...(cost === undefined ? {} : { cost }) }),
})

function task(root: string, id: string, requests: unknown[]) {
  write(join(root, 'tasks', id, 'ui_messages.json'), JSON.stringify([{ type: 'say', say: 'text', text: 'hello', ts: 1 }, ...requests]))
  write(join(root, 'tasks', id, 'api_conversation_history.json'), JSON.stringify([
    { role: 'user', content: [{ type: 'text', text: 'hello\n<environment_details>\n<model>claude-sonnet-4-5</model>\n</environment_details>' }] },
  ]))
}

const fixture: ServedFixture = home => {
  const root = join(home, '.cline', 'data')
  task(root, '1700000000001', [req('2026-05-10T10:00:00Z', 1000, 200, 0.02), req('2026-05-11T10:00:00Z', 2000, 400)])
  task(root, '1700000000002', [req('2026-05-11T12:00:00Z', 500, 100)])
}

export default fixture
