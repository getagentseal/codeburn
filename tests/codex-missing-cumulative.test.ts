import { it, expect, vi } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodexProvider } from '../src/providers/codex.js'

vi.mock('../src/codex-cache.js', async (original) => ({
  ...await original<typeof import('../src/codex-cache.js')>(),
  readCachedCodexResults: async () => null,
  readCodexResume: async () => null,
  writeCachedCodexResults: async () => {},
}))

// Real-data basis (codeset-ai/codeset-release-evals, 53 sessions / 1313
// token_count events): 603 events are byte-identical repeats of their
// predecessor -- Codex re-emits token_count snapshots unchanged within a
// response -- while 54 events carry no total_token_usage at all. Both
// behaviors must be handled: identical repeats collapse (#257), distinct
// payloads without cumulative stay distinct.
for (const total of [undefined, null, {}]) {
  it(`collapses byte-identical re-emitted records with cumulative ${JSON.stringify(total)}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-missing-total-'))
    try {
      const path = join(dir, 'rollout-reemit.jsonl')
      const identical = { last_token_usage: { input_tokens: 100, output_tokens: 20 }, total_token_usage: total }
      const lines = [
        { type: 'session_meta', timestamp: '2026-09-01T10:00:00Z', payload: { session_id: 's', model: 'gpt-5.3-codex' } },
        ...[1, 2, 3].map(n => ({ type: 'event_msg', timestamp: `2026-09-01T10:00:0${n}Z`, payload: { type: 'token_count', info: identical } })),
      ]
      await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
      const parser = createCodexProvider(dir).createSessionParser({ path, project: 'test', provider: 'codex' }, new Set())
      const calls = []
      for await (const call of parser.parse()) calls.push(call)
      expect(calls).toHaveLength(1)
      expect(calls[0].outputTokens).toBe(20)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it(`preserves distinct records with differing payloads when cumulative is ${JSON.stringify(total)}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-missing-total-'))
    try {
      const path = join(dir, 'rollout-distinct.jsonl')
      const lines = [
        { type: 'session_meta', timestamp: '2026-09-01T10:00:00Z', payload: { session_id: 's', model: 'gpt-5.3-codex' } },
        ...[0, 1, 2].map(n => ({ type: 'event_msg', timestamp: `2026-09-01T10:00:0${n + 1}Z`, payload: {
          type: 'token_count', info: { last_token_usage: { input_tokens: 100 + n, output_tokens: 20 + n }, total_token_usage: total },
        } })),
      ]
      await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
      const parser = createCodexProvider(dir).createSessionParser({ path, project: 'test', provider: 'codex' }, new Set())
      const calls = []
      for await (const call of parser.parse()) calls.push(call)
      expect(calls).toHaveLength(3)
      expect(calls.reduce((sum, call) => sum + call.outputTokens, 0)).toBe(63)
      expect(new Set(calls.map(call => call.deduplicationKey)).size).toBe(3)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
}

// Follow-up boundary cases for #1264 from the synthetic codeburn-missing-cumulative-001
// conformance vector (Verovo PR #179 unmerged at authoring time; URL omitted until on main).
it('collapses only adjacent byte-identical info without cumulative, keeping non-consecutive repeats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-missing-total-'))
  try {
    const path = join(dir, 'rollout-nonconsecutive.jsonl')
    const first = { last_token_usage: { input_tokens: 50, output_tokens: 10 } }
    const middle = { last_token_usage: { input_tokens: 70, output_tokens: 20 } }
    const lines = [
      { type: 'session_meta', timestamp: '2026-09-01T10:00:00Z', payload: { session_id: 's', model: 'gpt-5.3-codex' } },
      ...[first, first, middle, first].map((info, n) => ({
        type: 'event_msg',
        timestamp: `2026-09-01T10:00:0${n + 1}Z`,
        payload: { type: 'token_count', info },
      })),
    ]
    await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
    const parser = createCodexProvider(dir).createSessionParser({ path, project: 'test', provider: 'codex' }, new Set())
    const calls = []
    for await (const call of parser.parse()) calls.push(call)
    expect(calls).toHaveLength(3)
    expect(calls.map(call => call.inputTokens)).toEqual([50, 70, 50])
    expect(calls.map(call => call.outputTokens)).toEqual([10, 20, 10])
    const keys = calls.map(call => call.deduplicationKey)
    expect(keys.every(key => key.startsWith('codex:record:'))).toBe(true)
    expect(new Set(keys).size).toBe(3)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('scopes missing-cumulative fallback keys to the source file across a shared seenKeys set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-missing-total-'))
  try {
    const info = { last_token_usage: { input_tokens: 50, output_tokens: 10 } }
    const lines = [
      { type: 'session_meta', timestamp: '2026-09-01T10:00:00Z', payload: { session_id: 's', model: 'gpt-5.3-codex' } },
      { type: 'event_msg', timestamp: '2026-09-01T10:00:01Z', payload: { type: 'token_count', info } },
    ]
    const raw = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
    const pathA = join(dir, 'rollout-a.jsonl')
    const pathB = join(dir, 'rollout-b.jsonl')
    await writeFile(pathA, raw)
    await writeFile(pathB, raw)

    const provider = createCodexProvider(dir)
    const seenKeys = new Set<string>()
    const parseWith = async (path: string) => {
      const calls = []
      for await (const call of provider.createSessionParser({ path, project: 'test', provider: 'codex' }, seenKeys).parse()) calls.push(call)
      return calls
    }

    const a = await parseWith(pathA)
    const b = await parseWith(pathB)
    const aAgain = await parseWith(pathA)

    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
    expect(aAgain).toHaveLength(0)
    expect(a[0]!.deduplicationKey).toMatch(/^codex:record:/)
    expect(b[0]!.deduplicationKey).not.toBe(a[0]!.deduplicationKey)
    expect(seenKeys.size).toBe(2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
