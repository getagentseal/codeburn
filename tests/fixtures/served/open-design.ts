import { join } from 'node:path'
import { jsonl, write, type ServedFixture } from './index.js'

function run(dataDir: string, id: string, day: string, usages: [number, number, number][]) {
  const rows: unknown[] = [{ id: `${id}-start`, event: 'start', timestamp: `${day}T10:00:00.000Z`, data: { model: 'openai-codex:gpt-5.5' } }]
  usages.forEach(([input, output, cached], i) => rows.push({
    id: `${id}-u${i}`, event: 'agent', timestamp: `${day}T10:00:${10 + i}.000Z`,
    data: { type: 'usage', usage: { input_tokens: input, output_tokens: output, cached_read_tokens: cached, thought_tokens: 0, total_tokens: input + output }, costUsd: null },
  }))
  write(join(dataDir, 'runs', id, 'events.jsonl'), jsonl(...rows))
}

const fixture: ServedFixture = home => {
  const dataDir = join(home, 'open-design', 'namespaces', 'release-stable', 'data')
  run(dataDir, 'run-a', '2026-06-22', [[1000, 200, 50], [3000, 400, 100]])
  run(dataDir, 'run-b', '2026-06-23', [[2000, 300, 0]])
  return { CODEBURN_OPEN_DESIGN_DIR: dataDir }
}

export default fixture
