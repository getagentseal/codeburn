// Codex rollouts are append-only and the active ones are huge, so a run that
// re-read a grown session from byte 0 paid for the whole file to pick up a few
// KB. The parser now restarts from the last task boundary it recorded. What has
// to hold: the resumed decode is byte-identical to a full re-parse, and it
// really does start at an offset rather than quietly re-reading everything.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

const readLineCalls: Array<{ filePath: string; startByteOffset?: number }> = []
vi.mock('../../src/fs-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/fs-utils.js')>()
  return {
    ...actual,
    readSessionLines: (filePath: string, skip?: unknown, options?: { startByteOffset?: number }) => {
      readLineCalls.push({ filePath, startByteOffset: options?.startByteOffset })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (actual.readSessionLines as any)(filePath, skip, options)
    },
  }
})

import { clearCodexMemCaches, flushCodexCache, withCodexCacheDirectory } from '../../src/codex-cache.js'
import { createCodexProvider } from '../../src/providers/codex.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string
let sessionPath: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-resume-'))
  readLineCalls.length = 0
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function meta(): string {
  return JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-04-14T10:00:00Z',
    payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-1', model: 'gpt-5.3-codex' },
  })
}

// One complete task: user turn, tools, an edit, an MCP call, usage, completion.
function task(n: number, cumulative: { input: number; cached: number; output: number; reasoning: number }): string[] {
  const at = (s: number) => `2026-04-14T10:${String(n).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`
  return [
    JSON.stringify({ type: 'event_msg', timestamp: at(0), payload: { type: 'task_started' } }),
    JSON.stringify({
      type: 'response_item', timestamp: at(1),
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `task ${n}` }] },
    }),
    JSON.stringify({
      type: 'response_item', timestamp: at(2),
      payload: { type: 'function_call', name: 'shell', call_id: `c${n}`, arguments: JSON.stringify({ command: `ls ${n}` }) },
    }),
    JSON.stringify({
      type: 'response_item', timestamp: at(3),
      payload: { type: 'function_call_output', call_id: `c${n}` },
    }),
    JSON.stringify({
      type: 'event_msg', timestamp: at(4),
      payload: {
        type: 'patch_apply_end', success: n % 2 === 0,
        changes: { [`/Users/test/proj/f${n}.ts`]: { unified_diff: '@@ -1 +1,2 @@\n-old\n+new\n+extra\n' } },
      },
    }),
    JSON.stringify({
      type: 'event_msg', timestamp: at(5),
      payload: { type: 'mcp_tool_call_end', call_id: `m${n}`, invocation: { server: 'github', tool: 'list' }, duration_ms: 120, result: { Ok: {} } },
    }),
    JSON.stringify({
      type: 'response_item', timestamp: at(6),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(40) }] },
    }),
    JSON.stringify({
      type: 'event_msg', timestamp: at(7),
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 180 },
          total_token_usage: {
            input_tokens: cumulative.input, cached_input_tokens: cumulative.cached,
            output_tokens: cumulative.output, reasoning_output_tokens: cumulative.reasoning,
            total_tokens: cumulative.input + cumulative.output + cumulative.reasoning,
          },
        },
      },
    }),
    JSON.stringify({ type: 'event_msg', timestamp: at(8), payload: { type: 'task_complete', duration_ms: 5000 } }),
  ]
}

function tasks(from: number, to: number): string[] {
  const lines: string[] = []
  for (let n = from; n <= to; n++) {
    lines.push(...task(n, { input: 100 * n, cached: 20 * n, output: 50 * n, reasoning: 10 * n }))
  }
  return lines
}

async function writeRollout(lines: string[]): Promise<string> {
  const dir = join(tmpDir, 'sessions', '2026', '04', '14')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'rollout-sess-1.jsonl')
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

async function parse(cacheDir: string, codexDir = tmpDir): Promise<ParsedProviderCall[]> {
  clearCodexMemCaches()
  return withCodexCacheDirectory(cacheDir, async () => {
    const provider = createCodexProvider(codexDir)
    const sources = await provider.discoverSessions()
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const source of sources) {
      for await (const call of provider.createSessionParser!(source, seenKeys).parse()) calls.push(call)
    }
    await flushCodexCache()
    clearCodexMemCaches()
    return calls
  })
}

describe('codex incremental resume', () => {
  it('preserves native-tool identity and last-turn attachment across an appended tail', async () => {
    const warmCache = join(tmpDir, 'cache-warm-native-tools')
    const coldCache = join(tmpDir, 'cache-cold-native-tools')
    const started = (timestamp: string) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'task_started' },
    })
    const record = (timestamp: string, responseId: string, input: number, output: number) => JSON.stringify({
      type: 'token_usage_record', timestamp,
      payload: { response_id: responseId, usage: { input_tokens: input, output_tokens: output } },
    })
    const responseSearch = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:03Z',
      payload: { type: 'web_search_call', id: 'ws-resume', status: 'completed', action: { type: 'search', query: 'fixture' } },
    })

    sessionPath = await writeRollout([
      meta(),
      started('2026-04-14T10:00:00Z'),
      record('2026-04-14T10:00:02Z', 'resp-native-1', 100, 20),
      responseSearch,
      started('2026-04-14T10:01:00Z'),
    ])
    const first = await parse(warmCache)
    expect(first).toHaveLength(1)
    expect(first[0]?.tools).toEqual(['WebSearch'])

    await appendFile(sessionPath, [
      JSON.stringify({
        type: 'event_msg', timestamp: '2026-04-14T10:01:01Z',
        payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-resume', results: [] } },
      }),
      record('2026-04-14T10:01:02Z', 'resp-native-2', 60, 10),
    ].join('\n') + '\n')

    readLineCalls.length = 0
    const resumed = await parse(warmCache)
    const resumeReads = readLineCalls.filter(c => c.filePath === sessionPath)
    expect(resumeReads.length).toBeGreaterThan(0)
    expect(resumeReads.every(c => (c.startByteOffset ?? 0) > 0)).toBe(true)
    expect(resumed).toHaveLength(2)
    expect(resumed.map(call => call.tools)).toEqual([['WebSearch'], []])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parse(coldCache)))
  })

  it('keeps the usage-record handover when an appended tail resumes at a task boundary', async () => {
    const warmCache = join(tmpDir, 'cache-warm')
    const coldCache = join(tmpDir, 'cache-cold')
    const started = (timestamp: string) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'task_started' },
    })
    const record = (timestamp: string, responseId: string, input: number, output: number) => JSON.stringify({
      type: 'token_usage_record', timestamp,
      payload: { response_id: responseId, usage: { input_tokens: input, output_tokens: output } },
    })
    const tokenCount = (timestamp: string, input: number, output: number) => JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: output } } },
    })

    sessionPath = await writeRollout([
      meta(),
      started('2026-04-14T10:01:00Z'),
      record('2026-04-14T10:01:01Z', 'resp-1', 100, 20),
      tokenCount('2026-04-14T10:01:02Z', 0, 0),
      started('2026-04-14T10:02:00Z'),
    ])
    expect(await parse(warmCache)).toHaveLength(1)

    await appendFile(sessionPath, [
      tokenCount('2026-04-14T10:02:01Z', 999, 0),
      record('2026-04-14T10:02:02Z', 'resp-2', 60, 10),
      tokenCount('2026-04-14T10:02:03Z', 60, 10),
    ].join('\n') + '\n')

    readLineCalls.length = 0
    const resumed = await parse(warmCache)
    const resumeReads = readLineCalls.filter(c => c.filePath === sessionPath)
    expect(resumeReads.length).toBeGreaterThan(0)
    expect(resumeReads.every(c => (c.startByteOffset ?? 0) > 0)).toBe(true)
    expect(resumed).toHaveLength(2)
    expect(resumed.reduce((sum, call) => sum + call.inputTokens + call.outputTokens, 0)).toBe(190)
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parse(coldCache)))
  })

  it('persists byte-identity of missing-cumulative info across a task-boundary resume (#1264)', async () => {
    const warmCache = join(tmpDir, 'cache-warm-missing-cum')
    const coldCache = join(tmpDir, 'cache-cold-missing-cum')
    const started = (timestamp: string) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'task_started' },
    })
    const tokenCount = (timestamp: string, input: number, output: number) => JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: output } } },
    })

    sessionPath = await writeRollout([
      meta(),
      started('2026-04-14T10:01:00Z'),
      tokenCount('2026-04-14T10:01:05Z', 50, 10),
      started('2026-04-14T10:02:00Z'),
    ])
    expect(await parse(warmCache)).toHaveLength(1)

    await appendFile(sessionPath, [
      tokenCount('2026-04-14T10:02:05Z', 50, 10),
      tokenCount('2026-04-14T10:02:06Z', 70, 20),
    ].join('\n') + '\n')

    readLineCalls.length = 0
    const resumed = await parse(warmCache)
    const resumeReads = readLineCalls.filter(c => c.filePath === sessionPath)
    expect(resumeReads.length).toBeGreaterThan(0)
    expect(resumeReads.every(c => (c.startByteOffset ?? 0) > 0)).toBe(true)
    expect(resumed).toHaveLength(2)
    expect(resumed.map(call => [call.inputTokens, call.outputTokens])).toEqual([[50, 10], [70, 20]])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parse(coldCache)))
  })

  it('resumes at a task boundary and matches a full re-parse exactly', async () => {
    const warmCache = join(tmpDir, 'cache-warm')
    const coldCache = join(tmpDir, 'cache-cold')

    sessionPath = await writeRollout([meta(), ...tasks(1, 3)])
    const first = await parse(warmCache)
    expect(first.length).toBe(3)

    await appendFile(sessionPath, tasks(4, 6).join('\n') + '\n')

    readLineCalls.length = 0
    const resumed = await parse(warmCache)
    const resumeReads = readLineCalls.filter(c => c.filePath === sessionPath)
    // The parse re-entered the file at a boundary rather than at byte 0.
    expect(resumeReads.some(c => (c.startByteOffset ?? 0) > 0)).toBe(true)
    expect(resumeReads.every(c => (c.startByteOffset ?? 0) > 0)).toBe(true)

    // Byte-for-byte agreement with a decode that never saw a cache.
    const full = await parse(coldCache)
    expect(resumed.length).toBe(6)
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(full))
  })

  it('stays exact across successive appends, resuming from a resumed state', async () => {
    const warmCache = join(tmpDir, 'cache-warm')

    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    await parse(warmCache)
    await appendFile(sessionPath, tasks(3, 4).join('\n') + '\n')
    await parse(warmCache)
    // A tail with no task boundary at all: the next run restarts from the same
    // boundary and re-decodes the open task.
    await appendFile(sessionPath, tasks(5, 5).slice(1).join('\n') + '\n')
    const resumed = await parse(warmCache)

    const full = await parse(join(tmpDir, 'cache-cold'))
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(full))
  })

  it('serves an unchanged file from the cache without reading it', async () => {
    const cacheDir = join(tmpDir, 'cache')
    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    const first = await parse(cacheDir)

    readLineCalls.length = 0
    const second = await parse(cacheDir)
    expect(readLineCalls.filter(c => c.filePath === sessionPath)).toHaveLength(0)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('falls back to a full re-parse when the stored resume state is unusable', async () => {
    const cacheDir = join(tmpDir, 'cache')
    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    await parse(cacheDir)

    const { codexCacheFileName } = await import('../../src/codex-cache.js')
    const cachePath = join(cacheDir, codexCacheFileName())
    const { readFile } = await import('fs/promises')
    const raw = JSON.parse(await readFile(cachePath, 'utf-8'))
    raw.files[sessionPath].resumeState = { garbage: true }
    await writeFile(cachePath, JSON.stringify(raw))
    const { clearCodexMemCaches } = await import('../../src/codex-cache.js')
    clearCodexMemCaches()

    await appendFile(sessionPath, tasks(3, 3).join('\n') + '\n')
    readLineCalls.length = 0
    const resumed = await parse(cacheDir)
    expect(readLineCalls.filter(c => c.filePath === sessionPath).every(c => (c.startByteOffset ?? 0) === 0)).toBe(true)

    const full = await parse(join(tmpDir, 'cache-cold'))
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(full))
  })
})

// Entries written before keys followed every start line (codex cache v36 and
// older) may hold keys a full read no longer gives: never served or resumed.
describe('codex cache entries written before 0.9.29 keys were restored', () => {
  it('never serves an entry from the v36 cache', async () => {
    const cacheDir = join(tmpDir, 'cache')
    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    const full = await parse(cacheDir)
    const { codexCacheFileName } = await import('../../src/codex-cache.js')
    const { readFile } = await import('fs/promises')
    const raw = JSON.parse(await readFile(join(cacheDir, codexCacheFileName()), 'utf-8'))
    raw.version = 36
    for (const call of raw.files[sessionPath].calls) call.deduplicationKey = `stale:${call.deduplicationKey}`
    await rm(join(cacheDir, codexCacheFileName()))
    await writeFile(join(cacheDir, codexCacheFileName(36)), JSON.stringify(raw))
    expect((await parse(cacheDir)).map(call => call.deduplicationKey)).toEqual(full.map(call => call.deduplicationKey))
  })

  it('never resumes from a state that lacks the key thread', async () => {
    const cacheDir = join(tmpDir, 'cache')
    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    await parse(cacheDir)
    const { codexCacheFileName } = await import('../../src/codex-cache.js')
    const { readFile } = await import('fs/promises')
    const cachePath = join(cacheDir, codexCacheFileName())
    const raw = JSON.parse(await readFile(cachePath, 'utf-8'))
    expect(raw.files[sessionPath].resumeState.keyThread).toBeDefined()
    delete raw.files[sessionPath].resumeState.keyThread
    delete raw.files[sessionPath].resumeState.keySessionId
    await writeFile(cachePath, JSON.stringify(raw))

    await appendFile(sessionPath, tasks(3, 3).join('\n') + '\n')
    readLineCalls.length = 0
    const resumed = await parse(cacheDir)
    expect(readLineCalls.filter(c => c.filePath === sessionPath).every(c => (c.startByteOffset ?? 0) === 0)).toBe(true)
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parse(join(tmpDir, 'cache-cold'))))
  })
})

// The resume snapshot has to carry EVERY field the decode reads from an earlier
// line. Missing one shows up only when the split lands between the line that
// sets it and the line that reads it — so split at every line boundary and
// require the resumed decode to equal a full one each time.
const J = (o: unknown) => JSON.stringify(o)
const ts = (n: number, s: number) => `2026-04-14T${String(10 + Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`

function richTask(n: number, opts: { tokens?: false | 'empty'; reasoning?: number; model?: string; noComplete?: boolean } = {}): string[] {
  const lines: string[] = [J({ type: 'event_msg', timestamp: ts(n, 0), payload: { type: 'task_started' } })]
  if (opts.model) lines.push(J({ type: 'turn_context', timestamp: ts(n, 0), payload: { model: opts.model } }))
  lines.push(
    J({ type: 'response_item', timestamp: ts(n, 1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `please do task ${n} with some length` }] } }),
    J({ type: 'response_item', timestamp: ts(n, 2), payload: { type: 'function_call', name: 'shell', call_id: `c${n}`, arguments: J({ command: `ls ${n}` }) } }),
    J({ type: 'response_item', timestamp: ts(n, 3), payload: { type: 'function_call_output', call_id: `c${n}` } }),
    J({ type: 'event_msg', timestamp: ts(n, 4), payload: { type: 'patch_apply_end', success: n % 3 !== 0, changes: { [`/Users/test/proj/f${n}.ts`]: { unified_diff: '@@ -1 +1,2 @@\n-old\n+new\n+extra\n' } } } }),
    J({ type: 'event_msg', timestamp: ts(n, 5), payload: { type: 'mcp_tool_call_end', call_id: `m${n}`, invocation: { server: 'github', tool: 'list' }, duration_ms: 120, result: { Ok: {} } } }),
    J({ type: 'response_item', timestamp: ts(n, 6), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'y'.repeat(120) }] } }),
  )
  if (opts.tokens === 'empty') {
    // No `info`: the estimated-usage path, which advances estCounter.
    lines.push(J({ type: 'event_msg', timestamp: ts(n, 7), payload: { type: 'token_count' } }))
  } else if (opts.tokens !== false) {
    const c = { input: 100 * n, cached: 20 * n, output: 50 * n, reasoning: (opts.reasoning ?? 10) * n }
    lines.push(J({ type: 'event_msg', timestamp: ts(n, 7), payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: opts.reasoning ?? 10, total_tokens: 180 },
      total_token_usage: { input_tokens: c.input, cached_input_tokens: c.cached, output_tokens: c.output, reasoning_output_tokens: c.reasoning, total_tokens: c.input + c.output + c.reasoning },
    } } }))
  }
  if (!opts.noComplete) lines.push(J({ type: 'event_msg', timestamp: ts(n, 8), payload: { type: 'task_complete', duration_ms: 5000 } }))
  return lines
}

const RICH_LINES = [
  J({ type: 'session_meta', timestamp: ts(0, 0), payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-1', model: 'gpt-5.3-codex' } }),
  ...richTask(1),
  ...richTask(2, { tokens: 'empty' }),
  ...richTask(7, { tokens: 'empty' }),
  ...richTask(3, { model: 'gpt-5.3-codex-mini' }),
  ...richTask(4, { reasoning: 33 }),
  ...richTask(5, { noComplete: true }),
  ...richTask(6),
]

const FORK_LINES = [
  J({ type: 'session_meta', timestamp: ts(0, 0), payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-2', forked_from_id: 'sess-1', model: 'gpt-5.3-codex' } }),
  // Parent history replayed inside the 5s fork cutoff: must stay skipped across a split.
  ...richTask(0).map(l => l.replace(/2026-04-14T10:00:0\d/g, '2026-04-14T10:00:01')),
  ...richTask(11),
  ...richTask(12, { tokens: 'empty' }),
]

// #1616: the service tier changes mid-file via thread_settings_applied, so a
// resume boundary can fall on either side of a switch.
const tierEvent = (tier: string, timestamp: string) => J({
  type: 'event_msg', timestamp,
  payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.3-codex', service_tier: tier } },
})

const TIER_LINES = [
  J({ type: 'session_meta', timestamp: ts(0, 0), payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-1', model: 'gpt-5.3-codex' } }),
  tierEvent('priority', ts(0, 1)),
  ...richTask(1),
  ...richTask(2, { tokens: 'empty' }),
  tierEvent('default', ts(30, 0)),
  ...richTask(3, { model: 'gpt-5.3-codex-mini' }),
  ...richTask(4, { noComplete: true }),
  tierEvent('priority', ts(45, 0)),
  ...richTask(6),
]

const TIER_FORK_LINES = [
  J({ type: 'session_meta', timestamp: ts(0, 0), payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-2', forked_from_id: 'sess-1', model: 'gpt-5.3-codex' } }),
  // The parent's own start line opens the copy.
  J({ type: 'session_meta', timestamp: ts(0, 0), payload: { cwd: '/Users/test/proj', originator: 'codex-cli', session_id: 'sess-1', model: 'gpt-5.3-codex' } }),
  // The parent's tier setting is part of the replayed history: the fork's own
  // first turn must inherit it, not fall back to standard.
  tierEvent('priority', '2026-04-14T10:00:01Z'),
  ...richTask(0).map(l => l.replace(/2026-04-14T10:00:0\d/g, '2026-04-14T10:00:01')),
  ...richTask(11),
  ...richTask(12, { tokens: 'empty' }),
]

describe('codex resume differential', () => {
  async function rollout(lines: string[]): Promise<{ codexDir: string; path: string }> {
    const codexDir = await mkdtemp(join(tmpdir(), 'codex-split-'))
    const dir = join(codexDir, 'sessions', '2026', '04', '14')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'rollout-sess-1.jsonl')
    await writeFile(path, lines.join('\n') + '\n')
    return { codexDir, path }
  }

  async function assertEverySplitMatches(lines: string[]): Promise<void> {
    const base = await rollout(lines)
    const full = await parse(await mkdtemp(join(tmpdir(), 'codex-c-')), base.codexDir)
    expect(full.length).toBeGreaterThan(0)

    for (let k = 1; k < lines.length; k++) {
      const split = await rollout(lines.slice(0, k))
      const cacheDir = await mkdtemp(join(tmpdir(), 'codex-c-'))
      await parse(cacheDir, split.codexDir)
      await appendFile(split.path, lines.slice(k).join('\n') + '\n')
      const resumed = await parse(cacheDir, split.codexDir)
      expect(JSON.stringify(resumed), `split after line ${k}: ${lines[k - 1]!.slice(0, 80)}`).toBe(JSON.stringify(full))
    }
  }

  it('matches a full re-parse at every line boundary of a rich session', async () => {
    await assertEverySplitMatches(RICH_LINES)
  }, 60_000)

  it('matches a full re-parse at every line boundary of a forked session', async () => {
    await assertEverySplitMatches(FORK_LINES)
  }, 60_000)

  it('matches a full re-parse at every line boundary of a tier-switching session (#1616)', async () => {
    await assertEverySplitMatches(TIER_LINES)
    // The fixture really does straddle both tiers, so the differential above is
    // about tier state and not about five identical standard calls.
    const base = await rollout(TIER_LINES)
    const full = await parse(await mkdtemp(join(tmpdir(), 'codex-c-')), base.codexDir)
    expect(full.map(call => call.speed)).toEqual(['fast', 'fast', 'standard', 'standard', 'fast'])
  }, 60_000)

  it('a fork inherits the parent tier from the replayed settings, at every split (#1616)', async () => {
    await assertEverySplitMatches(TIER_FORK_LINES)
    // The fork's own two tasks must price as Fast: the replayed parent event
    // set the tier, and the burst's end did not reset it.
    const base = await rollout(TIER_FORK_LINES)
    const full = await parse(await mkdtemp(join(tmpdir(), 'codex-c-')), base.codexDir)
    expect(full.map(call => call.speed)).toEqual(['fast', 'fast'])
  }, 60_000)
})

// #1616: the thread's service tier is state the decode reads from a PRIOR
// line, so it has to ride CodexResumeState — otherwise an append that lands
// after a priority switch silently re-prices the tail at standard rates.
describe('codex incremental resume across a service-tier change (#1616)', () => {
  it('keeps the priority tier across an append and matches a full re-parse', async () => {
    const warmCache = join(tmpDir, 'cache-warm')
    const coldCache = join(tmpDir, 'cache-cold')

    sessionPath = await writeRollout([meta(), tierEvent('priority', '2026-04-14T10:00:01Z'), ...tasks(1, 2)])
    const first = await parse(warmCache)
    expect(first.map(call => call.speed)).toEqual(['fast', 'fast'])

    // The switch back lands in the appended tail, after the resume boundary.
    await appendFile(sessionPath, [tierEvent('default', '2026-04-14T10:30:00Z'), ...tasks(3, 4)].join('\n') + '\n')

    readLineCalls.length = 0
    const resumed = await parse(warmCache)
    const resumeReads = readLineCalls.filter(c => c.filePath === sessionPath)
    expect(resumeReads.some(c => (c.startByteOffset ?? 0) > 0)).toBe(true)
    expect(resumed.map(call => call.speed)).toEqual(['fast', 'fast', 'standard', 'standard'])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parse(coldCache)))
  })

  it('picks the tier up mid-file when the resume boundary predates the switch', async () => {
    const warmCache = join(tmpDir, 'cache-warm')

    sessionPath = await writeRollout([meta(), ...tasks(1, 2)])
    await parse(warmCache)
    // A tier switch followed by a tail with no task boundary of its own: the
    // next resume restarts at the last boundary and re-reads the switch.
    await appendFile(sessionPath, [tierEvent('priority', '2026-04-14T10:30:00Z'), ...tasks(3, 3).slice(1)].join('\n') + '\n')

    const resumed = await parse(warmCache)
    const full = await parse(join(tmpDir, 'cache-cold'))
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(full))
    expect(resumed.map(call => call.speed)).toEqual(['standard', 'standard', 'fast'])
  })
})
