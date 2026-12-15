import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

function session(id: string, day: string, turns: [string, number, number, number][]) {
  const messages: unknown[] = []
  turns.forEach(([time, input, cached, output], i) => {
    messages.push({ id: `u${i}`, timestamp: `${day}T${time}:00.000Z`, type: 'user', content: 'do it' })
    messages.push({ id: `g${i}`, timestamp: `${day}T${time}:05.000Z`, type: 'gemini', content: 'ok', model: 'gemini-2.5-pro', tokens: { input, cached, output, thoughts: 10 } })
  })
  return JSON.stringify({ sessionId: id, startTime: `${day}T10:00:00.000Z`, messages })
}

const fixture: ServedFixture = home => {
  const chats = join(home, '.gemini', 'tmp', 'proj1', 'chats')
  write(join(chats, 'session-a.json'), session('gem-a', '2026-05-16', [['10:00', 1200, 200, 300], ['10:30', 800, 100, 90]]))
  write(join(chats, 'session-b.json'), session('gem-b', '2026-05-17', [['09:00', 5000, 0, 1000]]))
}

export default fixture
