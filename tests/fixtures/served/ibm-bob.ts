import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

function task(root: string, id: string, calls: [number, number, number, number, number][]) {
  const dir = join(root, 'tasks', id)
  write(join(dir, 'ui_messages.json'), JSON.stringify(calls.map(([ts, tokensIn, tokensOut, cacheReads, cost]) => ({
    type: 'say', say: 'api_req_started', ts, text: JSON.stringify({ tokensIn, tokensOut, cacheReads, cacheWrites: 0, cost }),
  }))))
  write(join(dir, 'api_conversation_history.json'), JSON.stringify([
    { role: 'user', content: [{ type: 'text', text: 'hi\n<environment_details>\n<model>anthropic/claude-sonnet-4-6</model>\n</environment_details>' }] },
  ]))
}

const fixture: ServedFixture = home => {
  const root = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'IBM Bob', 'User', 'globalStorage', 'ibm.bob-code')
    : process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'IBM Bob', 'User', 'globalStorage', 'ibm.bob-code')
    : join(home, '.config', 'IBM Bob', 'User', 'globalStorage', 'ibm.bob-code')
  task(root, 'task-a', [[Date.UTC(2026, 4, 16, 10), 1200, 300, 200, 0.05], [Date.UTC(2026, 4, 17, 9), 800, 90, 100, 0.03]])
  task(root, 'task-b', [[Date.UTC(2026, 4, 17, 11), 5000, 1000, 0, 0.12]])
  return { XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'AppData', 'Roaming') }
}

export default fixture
