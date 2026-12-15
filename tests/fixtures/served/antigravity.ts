import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

// Only the statusline events file is used: it is read straight from disk, while
// conversation files would make the parser look for a running language server.
const event = (at: string, conversationId: string, input: number, output: number, cacheRead: number) => ({
  at, conversationId, model: 'gemini-2.5-pro',
  usage: { inputTokens: input, outputTokens: output, cacheCreationInputTokens: 0, cacheReadInputTokens: cacheRead },
})

const fixture: ServedFixture = home => {
  write(join(home, 'cache', 'antigravity-statusline.jsonl'), jsonl(
    event('2026-04-14T10:00:00.000Z', 'conv-a', 1000, 200, 0),
    event('2026-04-14T10:00:30.000Z', 'conv-a', 1000, 200, 0),
    event('2026-04-15T09:00:00.000Z', 'conv-a', 2500, 600, 300),
    event('2026-04-15T09:00:30.000Z', 'conv-a', 2500, 600, 300),
    event('2026-04-15T11:00:00.000Z', 'conv-b', 4000, 900, 0),
  ))
}

export default fixture
