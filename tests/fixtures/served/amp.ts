import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const turn = (id: number, timestamp: string, input: number, output: number, cacheRead: number) => [
  { role: 'user', content: 'do it' },
  { role: 'assistant', messageId: id, usage: { model: 'claude-opus-4-6', inputTokens: input, outputTokens: output, cacheCreationInputTokens: 100, cacheReadInputTokens: cacheRead, timestamp } },
]

const fixture: ServedFixture = home => {
  const root = join(home, 'amp')
  write(join(root, 'threads', 'T-a.json'), JSON.stringify({ id: 'T-a', messages: [
    ...turn(1, '2026-09-20T11:42:10.652Z', 10, 178, 11372), ...turn(2, '2026-09-21T09:00:00.000Z', 20, 90, 5000),
  ] }))
  write(join(root, 'threads', 'T-b.json'), JSON.stringify({ id: 'T-b', messages: turn(1, '2026-09-21T14:00:00.000Z', 7, 300, 800) }))
  return { AMP_DATA_DIR: root }
}

export default fixture
