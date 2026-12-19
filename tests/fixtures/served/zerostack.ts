import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const session = (id: string, updated: string, input: number, output: number) => JSON.stringify({
  id, name: '', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }], compactions: [],
  created_at: updated, updated_at: updated, total_input_tokens: input, total_output_tokens: output,
  model: 'deepseek/deepseek-v4-pro', provider: 'openrouter', working_dir: '/Users/test/myproject',
})

const fixture: ServedFixture = home => {
  const root = join(home, 'zs-data')
  write(join(root, 'sessions', 'sess-a.json'), session('sess-a', '2026-04-14T10:00:00+00:00', 34119, 961))
  write(join(root, 'sessions', 'sess-b.json'), session('sess-b', '2026-04-15T09:00:00+00:00', 12000, 700))
  write(join(root, 'sessions', 'sess-c.json'), session('sess-c', '2026-04-15T15:00:00+00:00', 8000, 400))
  return { ZS_DATA_DIR: root }
}

export default fixture
