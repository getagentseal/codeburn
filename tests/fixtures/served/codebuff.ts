import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const ai = (id: string, timestamp: string, inputTokens: number, outputTokens: number) => ({
  id, variant: 'ai', content: '', timestamp, credits: 10,
  metadata: { model: 'claude-haiku-4-5-20251001', usage: { inputTokens, outputTokens, cacheCreationInputTokens: 100, cacheReadInputTokens: 50 } },
})
const user = (id: string, timestamp: string) => ({ id, variant: 'user', content: 'hi', timestamp })

const fixture: ServedFixture = home => {
  const root = join(home, 'codebuff')
  const chat = (project: string, id: string, msgs: unknown[]) => write(join(root, 'projects', project, 'chats', id, 'chat-messages.json'), JSON.stringify(msgs))
  chat('proj-a', '2026-04-14T10-00-00.000Z', [user('u1', '2026-04-14T10:00:10.000Z'), ai('a1', '2026-04-14T10:00:30.000Z', 5000, 2000), ai('a2', '2026-04-15T08:00:00.000Z', 3000, 700)])
  chat('proj-b', '2026-04-15T12-00-00.000Z', [user('u1', '2026-04-15T12:00:10.000Z'), ai('a1', '2026-04-15T12:00:30.000Z', 800, 300)])
  return { CODEBUFF_DATA_DIR: root }
}

export default fixture
