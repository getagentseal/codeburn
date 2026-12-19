import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

const prompt = (stamp: string, text: string) => ({ role: 'user', message: { content: [{ type: 'text', text: `<timestamp>${stamp}</timestamp>\n<user_query>${text}</user_query>` }] } })
const step = (text: string) => ({ role: 'assistant', message: { content: [{ type: 'text', text }] } })

const fixture: ServedFixture = home => {
  const dir = join(home, '.cursor', 'projects', 'proj-a', 'agent-transcripts')
  const idA = '123e4567-e89b-12d3-a456-426614174000'
  const idB = '123e4567-e89b-12d3-a456-426614174001'
  write(join(dir, idA, `${idA}.jsonl`), jsonl(
    prompt('Tuesday, Apr 14, 2026, 10:00 AM (UTC+0)', 'please refactor the parser module so it streams rows instead of buffering them all'),
    step('I will read the parser first and then change the loop to yield one row at a time. '.repeat(6)),
    prompt('Wednesday, Apr 15, 2026, 9:00 AM (UTC+0)', 'now add tests for the streaming behaviour'),
    step('Here are the tests covering empty input, a single row and a large file. '.repeat(8)),
  ))
  write(join(dir, idB, `${idB}.jsonl`), jsonl(
    prompt('Wednesday, Apr 15, 2026, 2:00 PM (UTC+0)', 'explain how the cache invalidation works in this repo'),
    step('The cache keys on file mtime and size, and drops an entry when either changes. '.repeat(10)),
  ))
}

export default fixture
