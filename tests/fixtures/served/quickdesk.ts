import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

const rec = (session: string, ts: string, input: number, output: number, cost: number) => ({
  _aws: { Timestamp: Date.parse(ts) }, session_id: session, Model: 'claude-sonnet-4-5', InputTokens: input, OutputTokens: output, CostUSD: cost,
})

const fixture: ServedFixture = home => {
  const root = join(home, 'quickwork')
  write(join(root, 'metrics', 'metrics-2026-04-14.jsonl'), jsonl(
    rec('s1', '2026-04-14T10:00:00Z', 1200, 300, 0.008), rec('s1', '2026-04-14T10:05:00Z', 2000, 500, 0.0135)))
  write(join(root, 'metrics', 'metrics-2026-04-15.jsonl'), jsonl(
    rec('s2', '2026-04-15T09:00:00Z', 5000, 1000, 0.03)))
  return { QUICKWORK_HOME: root }
}

export default fixture
