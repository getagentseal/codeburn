import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

// 2026-07-01T10:00:00Z and 2026-07-02T10:00:00Z
const DAYS = [1782900000000, 1782986400000]

function session(root: string, id: string, base: number, turns: [number, number, number][]) {
  const dir = join(root, 'sessions', 'wd_proj_0123456789ab', `session_${id}`)
  write(join(dir, 'state.json'), JSON.stringify({ createdAt: new Date(base).toISOString(), updatedAt: new Date(base + 600000).toISOString(), workDir: '/workspace/proj', agents: { main: { homedir: '/workspace', type: 'main', parentAgentId: null } } }))
  const rows: unknown[] = [{ type: 'metadata', protocol_version: '1.4', created_at: base }]
  turns.forEach(([input, output, cacheRead], i) => {
    const t = base + i * 60000
    rows.push({ type: 'turn.prompt', input: [{ type: 'text', text: `task ${i}` }], origin: { kind: 'user' }, time: t })
    rows.push({ type: 'llm.request', kind: 'loop', provider: 'p', model: 'kimi-k3', modelAlias: 'k3', maxTokens: 4096, messageCount: 2, turnStep: `${i}.1`, time: t + 1000 })
    rows.push({ type: 'usage.record', model: 'k3', usage: { inputOther: input, output, inputCacheRead: cacheRead, inputCacheCreation: 0 }, usageScope: 'turn', time: t + 2000 })
  })
  write(join(dir, 'agents', 'main', 'wire.jsonl'), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  const root = join(home, 'kimicode')
  session(root, 'a', DAYS[0]!, [[1000, 200, 300], [2000, 400, 0]])
  session(root, 'b', DAYS[1]!, [[3000, 500, 1000]])
  return { KIMI_CODE_HOME: root }
}

export default fixture
