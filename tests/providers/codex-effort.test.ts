import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { createCodexProvider } from '../../src/providers/codex.js'
import { clearCodexMemCaches, flushCodexCache, withCodexCacheDirectory } from '../../src/codex-cache.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-effort-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionMeta(sessionId = 'sess-effort') {
  return JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-04-14T10:00:00Z',
    payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: sessionId, model: 'gpt-5.3-codex' },
  })
}

function turnContext(opts: { turnId?: string; model?: string; effort?: unknown; timestamp?: string }) {
  return JSON.stringify({
    type: 'turn_context',
    timestamp: opts.timestamp ?? '2026-04-14T10:00:01Z',
    payload: {
      ...(opts.turnId ? { turn_id: opts.turnId } : {}),
      model: opts.model ?? 'gpt-5.3-codex',
      ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
    },
  })
}

function tokenUsageRecord(opts: { turnId?: string; responseId?: string; model?: string; timestamp?: string }) {
  return JSON.stringify({
    type: 'token_usage_record',
    timestamp: opts.timestamp ?? '2026-04-14T10:01:00Z',
    payload: {
      response_id: opts.responseId ?? 'resp-1',
      ...(opts.turnId ? { turn_id: opts.turnId } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 },
    },
  })
}

function tokenCount(opts: { timestamp?: string; input?: number; output?: number; total?: number } = {}) {
  const input = opts.input ?? 100
  const output = opts.output ?? 50
  return JSON.stringify({
    type: 'event_msg',
    timestamp: opts.timestamp ?? '2026-04-14T10:01:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output },
        total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: opts.total ?? input + output },
      },
    },
  })
}

async function writeSession(filename: string, lines: string[]) {
  const sessionDir = join(tmpDir, 'sessions', '2026', '04', '14')
  await mkdir(sessionDir, { recursive: true })
  const filePath = join(sessionDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

async function parseFile(filePath: string): Promise<ParsedProviderCall[]> {
  const provider = createCodexProvider(tmpDir)
  const source = { path: filePath, project: 'test', provider: 'codex' }
  const calls: ParsedProviderCall[] = []
  for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)
  return calls
}

describe('codex recorded effort', () => {
  it('binds effort to a usage record by turn_id', async () => {
    const filePath = await writeSession('rollout-effort-modern.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1', effort: 'xhigh' }),
      tokenUsageRecord({ turnId: 'turn-1' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.effort).toBe('xhigh')
  })

  it('keeps a forked session own effort when its context lands inside the replay window', async () => {
    const filePath = await writeSession('rollout-effort-fork.jsonl', [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-14T10:00:00Z',
        payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-fork', model: 'gpt-5.3-codex', forked_from_id: 'parent-1' },
      }),
      turnContext({ turnId: 'turn-own', effort: 'high', timestamp: '2026-04-14T10:00:00.300Z' }),
      tokenUsageRecord({ turnId: 'turn-own', timestamp: '2026-04-14T10:01:00Z' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.effort).toBe('high')
  })

  it('prefers the fork own effort over a different replayed parent effort', async () => {
    const filePath = await writeSession('rollout-effort-fork-replay.jsonl', [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-14T10:00:00Z',
        payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-fork2', model: 'gpt-5.3-codex', forked_from_id: 'parent-1' },
      }),
      turnContext({ turnId: 'turn-parent', effort: 'low', timestamp: '2026-04-14T10:00:00.100Z' }),
      turnContext({ turnId: 'turn-own', effort: 'high', timestamp: '2026-04-14T10:00:00.300Z' }),
      tokenUsageRecord({ turnId: 'turn-own', timestamp: '2026-04-14T10:01:00Z' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.effort).toBe('high')
  })

  it('binds the active context on the legacy token_count path', async () => {
    const filePath = await writeSession('rollout-effort-legacy.jsonl', [
      sessionMeta(),
      turnContext({ effort: 'high' }),
      tokenCount(),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.effort).toBe('high')
  })

  it('does not inherit effort across a model mismatch', async () => {
    const filePath = await writeSession('rollout-effort-mismatch.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1', model: 'gpt-5.3-codex', effort: 'max' }),
      tokenUsageRecord({ turnId: 'turn-1', model: 'gpt-5.4' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('gpt-5.4')
    expect(calls[0]!.effort).toBeUndefined()
  })

  it('clears the active setting when a context records no usable level', async () => {
    const filePath = await writeSession('rollout-effort-clear.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1', effort: 'max', timestamp: '2026-04-14T10:00:01Z' }),
      tokenUsageRecord({ turnId: 'turn-1', responseId: 'resp-1', timestamp: '2026-04-14T10:01:00Z' }),
      turnContext({ turnId: 'turn-2', effort: 'turbo', timestamp: '2026-04-14T10:02:01Z' }),
      tokenUsageRecord({ turnId: 'turn-2', responseId: 'resp-2', timestamp: '2026-04-14T10:03:00Z' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls.map(c => c.effort)).toEqual(['max', undefined])
  })

  it('records nothing when no context was seen or the level is unknown', async () => {
    const noContext = await writeSession('rollout-effort-none.jsonl', [
      sessionMeta(),
      tokenUsageRecord({}),
    ])
    expect((await parseFile(noContext))[0]!.effort).toBeUndefined()

    const unknown = await writeSession('rollout-effort-unknown.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1', effort: 'ludicrous' }),
      tokenUsageRecord({ turnId: 'turn-1' }),
    ])
    expect((await parseFile(unknown))[0]!.effort).toBeUndefined()
  })

  it('does not change tokens or cost', async () => {
    const withEffort = await writeSession('rollout-effort-cost.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1', effort: 'max' }),
      tokenUsageRecord({ turnId: 'turn-1' }),
    ])
    const without = await writeSession('rollout-effort-cost-plain.jsonl', [
      sessionMeta(),
      turnContext({ turnId: 'turn-1' }),
      tokenUsageRecord({ turnId: 'turn-1' }),
    ])
    const a = (await parseFile(withEffort))[0]!
    const b = (await parseFile(without))[0]!
    expect(a.effort).toBe('max')
    expect(b.effort).toBeUndefined()
    expect(a.inputTokens).toBe(b.inputTokens)
    expect(a.outputTokens).toBe(b.outputTokens)
    expect(a.costUSD).toBe(b.costUSD)
    expect(a.deduplicationKey).toBe(b.deduplicationKey)
  })

  it('reads effort through the compact-head decoder on oversized lines', async () => {
    const bigContext = JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-04-14T10:00:01Z',
      payload: {
        turn_id: 'turn-big',
        model: 'gpt-5.3-codex',
        effort: 'medium',
        bulk: 'x'.repeat(40_000),
      },
    })
    const filePath = await writeSession('rollout-effort-big.jsonl', [
      sessionMeta(),
      bigContext,
      tokenUsageRecord({ turnId: 'turn-big' }),
    ])
    const calls = await parseFile(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.effort).toBe('medium')
  })

  it('reads the payload-level effort past the compact head and past nested effort keys', async () => {
    const big = (payload: Record<string, unknown>) => JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-04-14T10:00:01Z',
      payload: { turn_id: 'turn-big', model: 'gpt-5.3-codex', ...payload },
    })
    const cases: Array<[string, Record<string, unknown>, string | undefined]> = [
      ['late', { bulk: 'x'.repeat(100_000), effort: 'high' }, 'high'],
      ['nested', { nested: { effort: 'low' }, bulk: 'x'.repeat(40_000), effort: 'high' }, 'high'],
      ['both', { nested: { effort: 'low' }, bulk: 'x'.repeat(100_000), effort: 'high' }, 'high'],
      ['nested-only', { nested: { effort: 'low' }, bulk: 'x'.repeat(40_000) }, undefined],
      ['none', { bulk: 'x'.repeat(100_000) }, undefined],
      ['null-then-nested', { bulk: 'x'.repeat(100_000), effort: null, nested: { effort: 'high' } }, undefined],
    ]
    for (const [name, payload, expected] of cases) {
      const filePath = await writeSession(`rollout-effort-${name}.jsonl`, [
        sessionMeta(),
        big(payload),
        tokenUsageRecord({ turnId: 'turn-big' }),
      ])
      const calls = await parseFile(filePath)
      expect(calls, name).toHaveLength(1)
      expect(calls[0]!.effort, name).toBe(expected)
    }
  }, 30_000)

  it('reads payload-level model and turn_id past the compact head and past nested keys on oversized turn_context', async () => {
    const cases: Array<[string, Record<string, unknown>, string, string | undefined]> = [
      ['late', { bulk: 'x'.repeat(100_000), turn_id: 'turn-late', model: 'gpt-5.4', effort: 'high' }, 'gpt-5.4', 'high'],
      ['nested', { nested: { model: 'wrong-nested-model', turn_id: 'wrong-nested-turn' }, bulk: 'x'.repeat(40_000), turn_id: 'turn-late', model: 'gpt-5.4', effort: 'high' }, 'gpt-5.4', 'high'],
      ['both', { nested: { model: 'wrong-nested-model', turn_id: 'wrong-nested-turn' }, bulk: 'x'.repeat(100_000), turn_id: 'turn-late', model: 'gpt-5.4', effort: 'high' }, 'gpt-5.4', 'high'],
      ['nested-only', { nested: { model: 'wrong-nested-model', turn_id: 'wrong-nested-turn' }, bulk: 'x'.repeat(40_000) }, 'gpt-5.3-codex', undefined],
    ]
    for (const [name, payload, expectedModel, expectedEffort] of cases) {
      const filePath = await writeSession(`rollout-turn-context-fields-${name}.jsonl`, [
        sessionMeta(),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-04-14T10:00:01Z',
          payload,
        }),
        tokenUsageRecord({ turnId: 'turn-late' }),
      ])
      const calls = await parseFile(filePath)
      expect(calls, name).toHaveLength(1)
      expect(calls[0]!.model, name).toBe(expectedModel)
      expect(calls[0]!.effort, name).toBe(expectedEffort)
    }
  }, 30_000)

  it('keeps effort identical across an append resume', async () => {
    const cacheDir = join(tmpDir, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const filePath = await writeSession('rollout-effort-resume.jsonl', [
      sessionMeta(),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      turnContext({ turnId: 'turn-1', effort: 'high', timestamp: '2026-04-14T10:00:01Z' }),
      tokenUsageRecord({ turnId: 'turn-1', responseId: 'resp-1', timestamp: '2026-04-14T10:01:00Z' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:02:00Z', payload: { type: 'task_complete' } }),
    ])

    await withCodexCacheDirectory(cacheDir, async () => {
      clearCodexMemCaches()
      const first = await parseFile(filePath)
      expect(first.map(c => c.effort)).toEqual(['high'])
      await flushCodexCache()

      await appendFile(filePath, [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:03:00Z', payload: { type: 'task_started' } }),
        turnContext({ turnId: 'turn-2', effort: 'low', timestamp: '2026-04-14T10:03:01Z' }),
        tokenUsageRecord({ turnId: 'turn-2', responseId: 'resp-2', timestamp: '2026-04-14T10:04:00Z' }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:05:00Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n')

      const resumed = await parseFile(filePath)
      expect(resumed.map(c => c.effort)).toEqual(['high', 'low'])
      expect(resumed.map(c => c.deduplicationKey)).toEqual(first.map(c => c.deduplicationKey).concat(resumed[1]!.deduplicationKey))
    })
  })
})
