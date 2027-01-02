import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmod, mkdtemp, mkdir, rename, writeFile, rm, stat } from 'fs/promises'
import { basename, join } from 'path'
import { tmpdir } from 'os'
import zlib from 'zlib'

import { createCodexProvider } from '../../src/providers/codex.js'
import { clearCodexMemCaches, CODEX_CACHE_VERSION, codexCacheFileName } from '../../src/codex-cache.js'
import { rolloutFileSessionId } from '../../src/launcher-homes.js'
import { readCodexThroughput } from '../../src/codex-throughput.js'
import { calculateCost, parseLiteLLMEntry, restorePricingState, snapshotPricingState } from '../../src/models.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionMeta(opts: { cwd?: string; originator?: string; session_id?: string; model?: string; forked_from_id?: string; source?: unknown; timestamp?: string } = {}) {
  return JSON.stringify({
    type: 'session_meta',
    timestamp: opts.timestamp ?? '2026-04-14T10:00:00Z',
    payload: {
      cwd: opts.cwd ?? '/Users/test/myproject',
      originator: opts.originator ?? 'codex-cli',
      session_id: opts.session_id ?? 'sess-001',
      model: opts.model ?? 'gpt-5.3-codex',
      ...(opts.forked_from_id ? { forked_from_id: opts.forked_from_id } : {}),
      ...(opts.source ? { source: opts.source } : {}),
    },
  })
}

function tokenCount(opts: {
  timestamp?: string
  last?: { input?: number; cached?: number; output?: number; reasoning?: number }
  total?: { input?: number; cached?: number; output?: number; reasoning?: number; total?: number }
  model?: string
}) {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: opts.timestamp ?? '2026-04-14T10:01:00Z',
    payload: {
      type: 'token_count',
      info: {
        model: opts.model,
        last_token_usage: opts.last ? {
          input_tokens: opts.last.input ?? 0,
          cached_input_tokens: opts.last.cached ?? 0,
          output_tokens: opts.last.output ?? 0,
          reasoning_output_tokens: opts.last.reasoning ?? 0,
          total_tokens: (opts.last.input ?? 0) + (opts.last.cached ?? 0) + (opts.last.output ?? 0) + (opts.last.reasoning ?? 0),
        } : undefined,
        total_token_usage: opts.total ? {
          input_tokens: opts.total.input ?? 0,
          cached_input_tokens: opts.total.cached ?? 0,
          output_tokens: opts.total.output ?? 0,
          reasoning_output_tokens: opts.total.reasoning ?? 0,
          total_tokens: opts.total.total ?? ((opts.total.input ?? 0) + (opts.total.cached ?? 0) + (opts.total.output ?? 0) + (opts.total.reasoning ?? 0)),
        } : undefined,
      },
    },
  })
}

function tokenUsageRecord(opts: {
  timestamp?: string
  responseId?: string
  model?: string
  usage: { input?: number; cached?: number; cacheWrite?: number; output?: number; reasoning?: number }
}) {
  return JSON.stringify({
    type: 'token_usage_record',
    timestamp: opts.timestamp ?? '2026-09-27T10:01:00Z',
    payload: {
      response_id: opts.responseId ?? 'resp-001',
      model: opts.model,
      usage: {
        input_tokens: opts.usage.input ?? 0,
        cached_input_tokens: opts.usage.cached ?? 0,
        cache_write_input_tokens: opts.usage.cacheWrite ?? 0,
        output_tokens: opts.usage.output ?? 0,
        reasoning_output_tokens: opts.usage.reasoning ?? 0,
      },
    },
  })
}

function functionCall(name: string, timestamp?: string) {
  return JSON.stringify({
    type: 'response_item',
    timestamp: timestamp ?? '2026-04-14T10:00:30Z',
    payload: { type: 'function_call', name },
  })
}

function mcpToolCallEnd(server: string, tool: string, timestamp?: string) {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: timestamp ?? '2026-04-14T10:00:30Z',
    payload: {
      type: 'mcp_tool_call_end',
      call_id: 'call-1',
      invocation: { server, tool, arguments: {} },
      duration: '1.2s',
      result: { Ok: { content: [] } },
    },
  })
}

function userMessage(text: string, timestamp?: string) {
  return JSON.stringify({
    type: 'response_item',
    timestamp: timestamp ?? '2026-04-14T10:00:00Z',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  })
}

async function writeSession(dir: string, date: string, filename: string, lines: string[]) {
  const [year, month, day] = date.split('-')
  const sessionDir = join(dir, 'sessions', year!, month!, day!)
  await mkdir(sessionDir, { recursive: true })
  const filePath = join(sessionDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

async function writeArchivedSession(dir: string, filename: string, lines: string[]) {
  const archivedDir = join(dir, 'archived_sessions')
  await mkdir(archivedDir, { recursive: true })
  const filePath = join(archivedDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

describe('codex provider - model display names', () => {
  it('maps gpt-5.3-codex-spark to its own label', () => {
    const provider = createCodexProvider(tmpDir)
    const name = provider.modelDisplayName('gpt-5.3-codex-spark')
    expect(name).not.toBe('GPT-5.3 Codex')
    expect(name).toBe('GPT-5.3 Codex Spark')
  })

  it('maps gpt-5.3-codex reasoning suffixes to the base label', () => {
    const provider = createCodexProvider(tmpDir)
    expect(provider.modelDisplayName('gpt-5.3-codex-high')).toBe('GPT-5.3 Codex')
    expect(provider.modelDisplayName('gpt-5.3-codex-low')).toBe('GPT-5.3 Codex')
  })
})

describe('codex provider - session discovery', () => {
  it('discovers sessions in YYYY/MM/DD structure', async () => {
    await writeSession(tmpDir, '2026-04-14', 'rollout-abc123.jsonl', [
      sessionMeta({ cwd: '/Users/test/myproject' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('codex')
    expect(sessions[0]!.project).toBe('Users-test-myproject')
    expect(sessions[0]!.path).toContain('rollout-abc123.jsonl')
  })

  it('discovers sessions moved to the flat archived_sessions directory', async () => {
    const filePath = await writeArchivedSession(tmpDir, 'rollout-archived.jsonl', [
      sessionMeta({ cwd: '/Users/test/archived' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toEqual([{
      path: filePath,
      project: 'Users-test-archived',
      provider: 'codex',
    }])
  })

  it('deduplicates the same session_id across active and archived roots', async () => {
    const sharedLines = [
      sessionMeta({ cwd: '/Users/test/shared', session_id: 'sess-shared' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ]
    const activePath = await writeSession(tmpDir, '2026-04-14', 'rollout-shared.jsonl', sharedLines)
    const archivedCopyPath = await writeArchivedSession(tmpDir, 'rollout-shared.jsonl', sharedLines)
    const distinctPath = await writeArchivedSession(tmpDir, 'rollout-distinct.jsonl', [
      sessionMeta({ cwd: '/Users/test/distinct', session_id: 'sess-distinct' }),
      tokenCount({ last: { input: 200, output: 50 }, total: { total: 250 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    const paths = sessions.map(session => session.path)

    expect(sessions).toHaveLength(2)
    expect(paths).toEqual(expect.arrayContaining([activePath, distinctPath]))
    expect(paths).not.toContain(archivedCopyPath)
  })

  it('does not double-count usage for an archived copy while counting distinct sessions', async () => {
    const sharedLines = [
      sessionMeta({ session_id: 'sess-shared' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ]
    await writeSession(tmpDir, '2026-04-14', 'rollout-shared.jsonl', sharedLines)
    await writeArchivedSession(tmpDir, 'rollout-shared-copy.jsonl', sharedLines)
    await writeArchivedSession(tmpDir, 'rollout-distinct.jsonl', [
      sessionMeta({ session_id: 'sess-distinct' }),
      tokenCount({ last: { input: 200, output: 50 }, total: { total: 250 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const session of sessions) {
      for await (const call of provider.createSessionParser(session, seenKeys).parse()) {
        calls.push(call)
      }
    }

    expect(calls.map(call => call.sessionId).sort()).toEqual(['sess-distinct', 'sess-shared'])
    expect(calls.reduce(
      (total, call) => total + call.inputTokens + call.cachedInputTokens + call.outputTokens + call.reasoningTokens,
      0,
    )).toBe(400)
  })

  it('returns empty for non-existent directory', async () => {
    const provider = createCodexProvider('/nonexistent/path/that/does/not/exist')
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('accepts case-insensitive originator (Codex Desktop)', async () => {
    await writeSession(tmpDir, '2026-04-14', 'rollout-desktop.jsonl', [
      sessionMeta({ originator: 'Codex Desktop' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
  })

  it('accepts a third-party frontend originator (t3code_desktop)', async () => {
    // Any client driving `codex app-server` writes structurally identical
    // rollouts under ~/.codex/sessions with its own originator string.
    // Discovery must be structural, not a per-client allowlist (issue #873).
    await writeSession(tmpDir, '2026-04-14', 'rollout-t3code.jsonl', [
      sessionMeta({ originator: 't3code_desktop', session_id: 'sess-t3code', cwd: '/Users/test/t3code' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.path).toContain('rollout-t3code.jsonl')
    expect(sessions[0]!.project).toBe('Users-test-t3code')
  })

  it('accepts the JetBrains plugin originator (issue #626)', async () => {
    await writeSession(tmpDir, '2026-04-14', 'rollout-jetbrains.jsonl', [
      sessionMeta({ originator: 'JetBrains.IntelliJ IDEA', session_id: 'sess-jb', cwd: '/Users/test/jb' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.path).toContain('rollout-jetbrains.jsonl')
    expect(sessions[0]!.project).toBe('Users-test-jb')
  })

  it('accepts a rollout with no originator field at all', async () => {
    // Proves the gate is structural rather than string-matching: a rollout that
    // omits `originator` entirely is still a valid Codex session.
    const [year, month, day] = '2026-04-14'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(
      join(sessionDir, 'rollout-no-originator.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-14T10:00:00Z',
        payload: {
          cwd: '/Users/test/anon',
          session_id: 'sess-anon',
          model: 'gpt-5.5',
        },
      }) + '\n' +
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }) + '\n',
    )

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.project).toBe('Users-test-anon')
  })

  it('accepts an archived rollout from a third-party frontend', async () => {
    await writeArchivedSession(tmpDir, 'rollout-archived-t3code.jsonl', [
      sessionMeta({ originator: 't3code_desktop', session_id: 'sess-arch-t3', cwd: '/Users/test/arch' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.project).toBe('Users-test-arch')
  })

  it('still rejects foreign and malformed first lines regardless of originator', async () => {
    const [year, month, day] = '2026-04-14'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    // Wrong entry type, even with a codex-looking originator.
    await writeFile(
      join(sessionDir, 'rollout-wrong-type.jsonl'),
      JSON.stringify({ type: 'other', payload: { originator: 'codex-cli', cwd: '/x' } }) + '\n',
    )
    // session_meta with no payload at all.
    await writeFile(
      join(sessionDir, 'rollout-no-payload.jsonl'),
      JSON.stringify({ type: 'session_meta', timestamp: '2026-04-14T10:00:00Z' }) + '\n',
    )
    // session_meta with a non-object payload.
    await writeFile(
      join(sessionDir, 'rollout-scalar-payload.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: 'codex-cli' }) + '\n',
    )
    // session_meta with an array payload.
    await writeFile(
      join(sessionDir, 'rollout-array-payload.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: [] }) + '\n',
    )
    // Not JSON at all.
    await writeFile(join(sessionDir, 'rollout-not-json.jsonl'), 'not json at all\n')

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('survives a non-string cwd instead of zeroing out the whole provider', async () => {
    // Structural discovery admits rollouts from clients whose schema conformance
    // is unverified, so a payload field can hold anything JSON can express.
    // `cwd` is declared `string` but reaches sanitizeProject straight off
    // JSON.parse: a number/object/array/bool used to throw
    // "cwd.replace is not a function", escape discoverSessions, and get caught
    // by safeDiscoverSessions — which returns [] for the ENTIRE codex provider,
    // so one malformed file made every Codex report read zero.
    const [year, month, day] = '2026-04-14'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    const badCwds: Array<[string, unknown]> = [
      ['number', 123],
      ['object', { path: '/Users/test/obj' }],
      ['array', ['/Users/test/arr']],
      ['bool', true],
      ['null', null],
      ['empty', ''],
    ]
    for (const [label, cwd] of badCwds) {
      await writeFile(
        join(sessionDir, `rollout-badcwd-${label}.jsonl`),
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-04-14T10:00:00Z',
          payload: { cwd, session_id: `sess-${label}`, originator: 'codex-cli' },
        }) + '\n' +
        tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }) + '\n',
      )
    }
    // A healthy sibling: proves the provider is not zeroed out by the bad ones.
    await writeSession(tmpDir, '2026-04-14', 'rollout-good.jsonl', [
      sessionMeta({ cwd: '/Users/test/good', session_id: 'sess-good' }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(badCwds.length + 1)
    for (const s of sessions) expect(typeof s.project).toBe('string')
    const byName = new Map(sessions.map(s => [basename(s.path), s.project]))
    for (const [label] of badCwds) {
      expect(byName.get(`rollout-badcwd-${label}.jsonl`)).toBe('unknown')
    }
    expect(byName.get('rollout-good.jsonl')).toBe('Users-test-good')
  })

  it('does not leak a non-string cwd into projectPath/workingDirectory', async () => {
    // Same unchecked cast on the parse side: sessionCwd feeds projectPath and
    // workingDirectory, which the parser's path helpers call string methods on.
    const [year, month, day] = '2026-04-14'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(
      join(sessionDir, 'rollout-badcwd-parse.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-14T10:00:00Z',
        payload: { cwd: 123, session_id: 'sess-badcwd', model: 'gpt-5.5', originator: 'codex-cli' },
      }) + '\n' +
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }) + '\n',
    )

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)

    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(sessions[0]!, new Set()).parse()) calls.push(call)

    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call.projectPath === undefined || typeof call.projectPath === 'string').toBe(true)
      expect(call.workingDirectory === undefined || typeof call.workingDirectory === 'string').toBe(true)
    }
  })

  it('counts a forked rollout whose timestamp is unparseable instead of throwing it to zero', async () => {
    // A forked session with a garbage (or non-string) timestamp used to make the
    // fork-cutoff `new Date(NaN).toISOString()` throw RangeError, sinking the
    // whole session's usage to zero. Same unchecked-JSON.parse class as cwd.
    await writeSession(tmpDir, '2026-04-14', 'rollout-forked-badts.jsonl', [
      JSON.stringify({
        type: 'session_meta',
        timestamp: 'not-a-real-timestamp',
        payload: { cwd: '/Users/test/fork', session_id: 'sess-fork', model: 'gpt-5.5', originator: 't3code_desktop', forked_from_id: 'parent-1' },
      }),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)

    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(sessions[0]!, new Set()).parse()) calls.push(call)
    expect(calls.length).toBeGreaterThan(0)
  })

  it('counts a rollout with a non-string model via the fallback instead of throwing', async () => {
    // A non-string `model` used to ride sessionModel into calculateCost, which
    // calls `.replace()` on it -> "model.replace is not a function" -> the whole
    // session reads zero. It should fall back to a real model and be counted.
    await writeSession(tmpDir, '2026-04-14', 'rollout-badmodel.jsonl', [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-14T10:00:00Z',
        payload: { cwd: '/Users/test/m', session_id: 'sess-badmodel', model: { name: 'gpt-5.5' }, originator: 't3code_desktop' },
      }),
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)

    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(sessions[0]!, new Set()).parse()) calls.push(call)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(typeof call.model).toBe('string')
      expect(Number.isFinite(call.costUSD)).toBe(true)
    }
  })

  it('accepts session_meta lines larger than 16 KB (Codex CLI 0.128+)', async () => {
    // Codex CLI 0.128+ embeds the full base_instructions / system prompt in the
    // first session_meta line, often pushing it past 20 KB. Regression guard
    // against a fixed-size buffer in readFirstLine.
    const bigPayload = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-05-02T00:00:00Z',
      payload: {
        cwd: '/Users/test/big',
        originator: 'codex-tui',
        session_id: 'sess-big',
        model: 'gpt-5.5',
        base_instructions: { text: 'x'.repeat(40_000) },
      },
    })
    await writeSession(tmpDir, '2026-05-02', 'rollout-big.jsonl', [
      bigPayload,
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.path).toContain('rollout-big.jsonl')
    // Confirm the large meta line was actually parsed (cwd extracted),
    // not just that some path was registered.
    expect(sessions[0]!.project).toBe('Users-test-big')
  })

  it('handles a session_meta line without trailing newline', async () => {
    const [year, month, day] = '2026-05-02'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    // Write a single session_meta line, deliberately without a trailing \n.
    await writeFile(
      join(sessionDir, 'rollout-no-nl.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-05-02T00:00:00Z',
        payload: {
          cwd: '/Users/test/nonl',
          originator: 'codex-tui',
          session_id: 'sess-nonl',
          model: 'gpt-5.5',
        },
      }),
    )
    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.project).toBe('Users-test-nonl')
  })

  it('handles a session_meta line that spans multiple stream chunks', async () => {
    // createReadStream defaults to a 64 KiB highWaterMark, so a >64 KiB first
    // line forces readline to assemble the line across chunk boundaries.
    const bigPayload = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-05-02T00:00:00Z',
      payload: {
        cwd: '/Users/test/multichunk',
        originator: 'codex-tui',
        session_id: 'sess-multichunk',
        model: 'gpt-5.5',
        base_instructions: { text: 'y'.repeat(120_000) },
      },
    })
    await writeSession(tmpDir, '2026-05-02', 'rollout-multichunk.jsonl', [
      bigPayload,
      tokenCount({ last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])
    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.project).toBe('Users-test-multichunk')
  })

  it('rejects truncated/torn first-line writes without throwing', async () => {
    // Simulate a partial write where Codex started the session_meta object
    // but hasn't flushed the rest yet (no closing brace, no newline).
    const [year, month, day] = '2026-05-02'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(
      join(sessionDir, 'rollout-torn.jsonl'),
      '{"type":"session_meta","timestamp":"2026-05-02T00:00:00Z","payload":{"cwd":"/x","originator":"codex-tui","session_id":"s","model":"gpt',
    )
    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(0)
  })

  it('returns no sessions for an empty rollout file', async () => {
    const [year, month, day] = '2026-05-02'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'rollout-empty.jsonl'), '')
    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(0)
  })

  it('skips files without codex session_meta', async () => {
    const [year, month, day] = '2026-04-14'.split('-')
    const sessionDir = join(tmpDir, 'sessions', year!, month!, day!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(
      join(sessionDir, 'rollout-bad.jsonl'),
      JSON.stringify({ type: 'other', payload: {} }) + '\n',
    )

    const provider = createCodexProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })
})

describe('codex provider - JSONL parsing', () => {
  it('does not treat a nested session_meta model as the active turn model', async () => {
    const largeSessionMeta = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-04-14T10:00:00Z',
      payload: {
        cwd: '/Users/test/model-switch',
        originator: 'codex-cli',
        session_id: 'sess-model-switch',
        base_instructions: {
          provenance: { type: 'model', model: 'gpt-5.6-sol' },
          text: 'x'.repeat(40_000),
        },
      },
    })
    const turnContext = JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-04-14T10:00:01Z',
      payload: { model: 'gpt-5.6-luna' },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-model-switch.jsonl', [
      largeSessionMeta,
      turnContext,
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 100, output: 50 }, total: { total: 150 } }),
      largeSessionMeta,
      tokenCount({ timestamp: '2026-04-14T10:00:03Z', last: { input: 200, output: 100 }, total: { total: 450 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls.map(call => call.model)).toEqual(['gpt-5.6-luna', 'gpt-5.6-luna'])
  })

  it('reads session_meta cwd/session_id/originator at payload depth 1, not the first nested same-name key', async () => {
    const largeSessionMeta = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-04-14T10:00:00Z',
      payload: {
        dynamic_tools: [{
          name: 'shadow-tool',
          cwd: '/shadow/cwd',
          originator: 'shadow-originator',
          session_id: 'shadow-session',
          forked_from_id: 'shadow-fork',
          model_provider: 'shadow-provider',
        }],
        base_instructions: { text: 'x'.repeat(40_000) },
        cwd: '/Users/test/real-project',
        originator: 'codex-cli',
        session_id: 'sess-real',
        model: 'gpt-5.6-luna',
        model_provider: 'openai',
        name: 'real-session-name',
      },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-nested-keys.jsonl', [
      largeSessionMeta,
      functionCall('exec_command'),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 100, output: 50 }, total: { total: 150 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.sessionId).toBe('sess-real')
    expect(calls[0]!.workingDirectory).toBe('/Users/test/real-project')
    expect(calls[0]!.projectPath).toBe('/Users/test/real-project')
    expect(calls[0]!.model).toBe('gpt-5.6-luna')
    expect(calls[0]!.tools).toEqual(['Bash'])
  })

  it('extracts token usage from last_token_usage', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-parse.jsonl', [
      sessionMeta({ session_id: 'sess-parse', model: 'gpt-5.3-codex' }),
      userMessage('fix the bug'),
      functionCall('exec_command'),
      functionCall('read_file'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 500, cached: 100, output: 200, reasoning: 50 },
        total: { total: 850 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('codex')
    expect(call.model).toBe('gpt-5.3-codex')
    expect(call.inputTokens).toBe(400)
    expect(call.cachedInputTokens).toBe(100)
    expect(call.cacheReadInputTokens).toBe(100)
    expect(call.outputTokens).toBe(200)
    expect(call.reasoningTokens).toBe(50)
    expect(call.tools).toEqual(['Bash', 'Read'])
    expect(call.userMessage).toBe('fix the bug')
    expect(call.sessionId).toBe('sess-parse')
    expect(call.costUSD).toBeGreaterThan(0)
    expect(call.deduplicationKey).toContain('codex:')
  })

  it('parses large rollout lines and computes active timing for custom tool calls', async () => {
    const largeTokenLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:01:10Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 220 },
          total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 220 },
        },
        rate_limits: { filler: 'x'.repeat(40_000) },
      },
    })
    const largeCompleteLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:01:11Z',
      payload: { type: 'task_complete', last_agent_message: 'x'.repeat(40_000), duration_ms: 10_000 },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-timing.jsonl', [
      sessionMeta({ session_id: 'sess-timing', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started', turn_id: 'turn-1' } }),
      userMessage('run the tool'),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:02Z', payload: { type: 'custom_tool_call', call_id: 'call-1', name: 'exec' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:05Z', payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'done' } }),
      largeTokenLine,
      largeCompleteLine,
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      outputTokens: 100,
      reasoningTokens: 20,
      tools: ['Bash'],
      activeDurationMs: 7000,
      // Reasoning (20) is a subset of output_tokens (100), not additive
      // (#1075/#1078/#1079): the billable/throughput numerator is 100, not 120.
      activeGeneratedTokens: 100,
      toolWaitMs: 3000,
    })
  })

  it('REGRESSION (#1088 BUG-1): excludes the task_started -> first request-context gap from active time', async () => {
    // Codex fires task_started before it assembles the request; the 7s gap to
    // the first request-context event (here, the user message) is CLI/harness
    // startup, not model wait, and must not count toward active time. If this
    // ever reverts to windowStart = taskStartedAt, activeDurationMs becomes
    // 20000 (the full duration_ms) instead of 13000 (20000 - the 7s gap).
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-startup-gap.jsonl', [
      sessionMeta({ session_id: 'sess-startup-gap', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('run the tool', '2026-04-14T10:00:07Z'),
      tokenCount({ timestamp: '2026-04-14T10:00:20Z', last: { output: 100 }, total: { output: 100, total: 100 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:20Z', payload: { type: 'task_complete', duration_ms: 20_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ activeGeneratedTokens: 100, activeDurationMs: 13_000, toolWaitMs: 0 })
  })

  it('#1088 BUG-8: reads a task_complete duration reported as {secs,nanos}, not only a plain number', async () => {
    // mcp_tool_call_end already tolerates {secs,nanos} and string durations
    // (durationValueMs); task_complete only read the plain-number duration_ms
    // field, so a task_complete reported the object form was silently dropped
    // (no active timing at all) instead of parsed.
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-object-duration.jsonl', [
      sessionMeta({ session_id: 'sess-object-duration', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('run the tool', '2026-04-14T10:00:00Z'),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', last: { output: 100 }, total: { output: 100, total: 100 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'task_complete', duration: { secs: 10, nanos: 0 } } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ activeGeneratedTokens: 100, activeDurationMs: 10_000 })
  })

  it('keeps estimated output parsing for large token lines without usage info', async () => {
    // Some rollout variants put token_count metadata beyond the compact head
    // or omit `info` entirely. The line must still reach the character-based
    // estimate path rather than being interpreted as an empty usage object.
    const largeTokenLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:01:10Z',
      payload: { type: 'token_count' },
      filler: 'x'.repeat(40_000),
    })
    const assistantLine = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:01:05Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'generated response '.repeat(100) }],
      },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-estimated-large.jsonl', [
      sessionMeta({ session_id: 'sess-estimated-large', model: 'gpt-5.5' }),
      userMessage('summarize the result'),
      assistantLine,
      largeTokenLine,
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      model: 'gpt-5.5',
      costIsEstimated: true,
    })
    expect(calls[0]!.outputTokens).toBeGreaterThan(0)
  })

  it('reads a cumulative-only total that drops as a counter restart, never as negative usage', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-cumulative-reset.jsonl', [
      sessionMeta({ session_id: 'sess-reset', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', total: { input: 8_000, output: 800 } }),
      tokenCount({ timestamp: '2026-04-14T10:10:10Z', total: { input: 300, output: 30 } }),
      tokenCount({ timestamp: '2026-04-14T10:10:20Z', total: { input: 600, output: 60 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[8_000, 800], [300, 30], [300, 30]])
  })

  it('counts a cumulative state repeated after a restart as a new call', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-cumulative-restart-repeat.jsonl', [
      sessionMeta({ session_id: 'sess-restart-repeat', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', total: { input: 1_000, output: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:20Z', total: { input: 50, output: 5 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:30Z', total: { input: 1_000, output: 100 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[1_000, 100], [50, 5], [950, 95]])
  })

  it('restarts every counter on a restart, including one the restart record omits', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-cumulative-restart-omitted.jsonl', [
      sessionMeta({ session_id: 'sess-restart-omitted', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', total: { input: 8_000, output: 800 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:20Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 300, total_tokens: 300 } } } }),
      tokenCount({ timestamp: '2026-04-14T10:00:30Z', total: { input: 600, output: 30 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[8_000, 800], [300, 0], [300, 30]])
  })

  it('detects a counter restart when last_token_usage is present so repeated post-restart totals are kept', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-last-restart-repeat.jsonl', [
      sessionMeta({ session_id: 'sess-last-restart-repeat', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', last: { input: 1_000, output: 100 }, total: { input: 1_000, output: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:20Z', last: { input: 50, output: 5 }, total: { input: 50, output: 5 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:30Z', last: { input: 950, output: 95 }, total: { input: 1_000, output: 100 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[1_000, 100], [50, 5], [950, 95]])
  })

  it('zeroes omitted cumulative counters on a restart even when last_token_usage is present', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-last-restart-omitted.jsonl', [
      sessionMeta({ session_id: 'sess-last-restart-omitted', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', last: { input: 8_000, output: 800 }, total: { input: 8_000, output: 800 } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-04-14T10:00:20Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 300, total_tokens: 300 },
            total_token_usage: { input_tokens: 300, total_tokens: 300 },
          },
        },
      }),
      tokenCount({ timestamp: '2026-04-14T10:00:30Z', total: { input: 600, output: 30 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[8_000, 800], [300, 0], [300, 30]])
  })

  it('keys an omitted cumulative field like the same value written out', async () => {
    const total = (timestamp: string, usage: Record<string, number>) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: usage } },
    })
    const keys: string[][] = []
    for (const [name, second] of [['omitted', { input_tokens: 150, total_tokens: 160 }], ['explicit', { input_tokens: 150, output_tokens: 10, total_tokens: 160 }]] as const) {
      const filePath = await writeSession(tmpDir, '2026-04-14', `rollout-key-${name}.jsonl`, [
        sessionMeta({ session_id: 'sess-key-form', model: 'gpt-5.5' }),
        total('2026-04-14T10:00:10Z', { input_tokens: 100, output_tokens: 10, total_tokens: 110 }),
        total('2026-04-14T10:00:20Z', second),
      ])
      const calls: ParsedProviderCall[] = []
      for await (const call of createCodexProvider(tmpDir).createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)
      keys.push(calls.map(c => c.deduplicationKey))
    }

    expect(keys[0]).toHaveLength(2)
    expect(keys[0]).toEqual(keys[1])
  })

  for (const [input, output] of [[7_900, 790], [4_000, 400]]) {
    it(`reads a drop of every field to ${input}/${output} as a correction, not a restart`, async () => {
      const filePath = await writeSession(tmpDir, '2026-04-14', `rollout-cumulative-downward-${input}.jsonl`, [
        sessionMeta({ session_id: 'sess-downward', model: 'gpt-5.5' }),
        tokenCount({ timestamp: '2026-04-14T10:00:10Z', total: { input: 8_000, output: 800 } }),
        tokenCount({ timestamp: '2026-04-14T10:00:20Z', total: { input, output } }),
      ])

      const provider = createCodexProvider(tmpDir)
      const calls: ParsedProviderCall[] = []
      for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

      expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[8_000, 800]])
    })
  }

  it('reads one falling field under a rising total as a correction, not a restart', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-cumulative-correction.jsonl', [
      sessionMeta({ session_id: 'sess-correction', model: 'gpt-5.5' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', total: { input: 8_000, output: 800 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:20Z', total: { input: 9_000, output: 790, total: 9_790 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[8_000, 800], [1_000, 0]])
  })

  it('reads a cumulative field the record omits as unchanged', async () => {
    const total = (timestamp: string, usage: Record<string, number>) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: usage } },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-cumulative-omitted.jsonl', [
      sessionMeta({ session_id: 'sess-omitted', model: 'gpt-5.5' }),
      total('2026-04-14T10:00:10Z', { input_tokens: 100, output_tokens: 10, total_tokens: 110 }),
      total('2026-04-14T10:00:20Z', { input_tokens: 150, total_tokens: 160 }),
      total('2026-04-14T10:00:30Z', { input_tokens: 200, output_tokens: 20, total_tokens: 220 }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls.map(c => [c.inputTokens, c.outputTokens])).toEqual([[100, 10], [50, 0], [50, 10]])
  })

  describe('a null-info ping after assistant output', () => {
    const textThenPing = (s: string) => [
      JSON.stringify({ type: 'response_item', timestamp: `2026-04-14T10:00:0${s}Z`, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'looking at the test now' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: `2026-04-14T10:00:0${s}.5Z`, payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 3 } } } }),
    ]
    const lines = (measured: boolean, pings: number) => [
      sessionMeta({ session_id: 'sess-ping-output', model: 'gpt-5.5' }),
      userMessage('fix the failing test'),
      ...textThenPing('3'),
      ...(pings > 1 ? textThenPing('4') : []),
      ...(measured ? [tokenCount({ timestamp: '2026-04-14T10:00:05Z', last: { input: 5_000, output: 200 }, total: { input: 5_000, output: 200 } })] : []),
    ]
    const parse = async (measured: boolean, pings = 1) => {
      const filePath = await writeSession(tmpDir, '2026-04-14', `rollout-ping-output-${measured}-${pings}.jsonl`, lines(measured, pings))
      const calls: ParsedProviderCall[] = []
      for await (const call of createCodexProvider(tmpDir).createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)
      return calls
    }

    it('yields to measured usage later in the same turn', async () => {
      const calls = await parse(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ inputTokens: 5_000, outputTokens: 200, userMessage: 'fix the failing test' })
      expect(calls[0]!.costIsEstimated).toBeUndefined()
    })

    it('yields every ping estimate of the turn to the measured usage', async () => {
      const calls = await parse(true, 2)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ inputTokens: 5_000, outputTokens: 200, userMessage: 'fix the failing test' })
    })

    it('keeps a tool-only turn that ends without measured usage as one estimated call', async () => {
      const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-ping-tool-only.jsonl', [
        sessionMeta({ session_id: 'sess-ping-tool-only', model: 'gpt-5.5' }),
        userMessage('run the test suite'),
        JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:03Z', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: 'call-1' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:04Z', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 3 } } } }),
      ])
      const calls: ParsedProviderCall[] = []
      for await (const call of createCodexProvider(tmpDir).createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ costIsEstimated: true, tools: ['Bash'], userMessage: 'run the test suite' })
      expect(calls[0]!.outputTokens).toBeGreaterThan(0)
    })

    it('stays an estimated call when the turn ends without measured usage', async () => {
      const calls = await parse(false)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ costIsEstimated: true, userMessage: 'fix the failing test' })
    })
  })

  it('treats a turn-start rate-limit ping with no usage info as no call and keeps the prompt', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-rate-limit-ping.jsonl', [
      sessionMeta({ session_id: 'sess-ping', model: 'gpt-5.5' }),
      userMessage('fix the failing test in src/foo.ts please, and run the suite after'),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:02Z', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 3 } } } }),
      tokenCount({ timestamp: '2026-04-14T10:00:05Z', last: { input: 5_000, output: 200 }, total: { input: 5_000, output: 200 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ inputTokens: 5_000, outputTokens: 200, userMessage: 'fix the failing test in src/foo.ts please, and run the suite after' })
    expect(calls[0]!.costIsEstimated).toBeUndefined()
  })

  it('attributes MCP calls emitted as event_msg/mcp_tool_call_end', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp.jsonl', [
      sessionMeta({ session_id: 'sess-mcp', model: 'gpt-5.5' }),
      userMessage('look up the issue'),
      mcpToolCallEnd('github', 'get_issue'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 300, output: 100 },
        total: { total: 400 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    expect(calls[0]!.tools).toEqual(['mcp__github__get_issue'])
  })

  it('subtracts native MCP wait time from active timing', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-timing.jsonl', [
      sessionMeta({ session_id: 'sess-mcp-timing', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('look up the issue'),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-04-14T10:00:05Z',
        payload: {
          type: 'mcp_tool_call_end',
          call_id: 'mcp-1',
          invocation: { server: 'github', tool: 'get_issue', arguments: {} },
          duration: { secs: 3, nanos: 0 },
        },
      }),
      tokenCount({
        timestamp: '2026-04-14T10:00:08Z',
        last: { input: 300, output: 100 },
        total: { total: 400 },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'task_complete', duration_ms: 10_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ activeDurationMs: 7000, toolWaitMs: 3000 })
  })

  it('keeps MCP attribution on large result lines', async () => {
    const largeMcpLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:00:05Z',
      payload: {
        type: 'mcp_tool_call_end',
        call_id: 'mcp-large',
        invocation: { server: 'github', tool: 'get_issue', arguments: { duration: '1s', body: 'x'.repeat(100_000) } },
        duration: { secs: 3, nanos: 0 },
        result: { Ok: { content: [{ type: 'text', text: 'x'.repeat(40_000) }] } },
      },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-large.jsonl', [
      sessionMeta({ session_id: 'sess-mcp-large', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('look up the issue'),
      largeMcpLine,
      tokenCount({ timestamp: '2026-04-14T10:00:08Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'task_complete', duration_ms: 10_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ tools: ['mcp__github__get_issue'], activeDurationMs: 7000, toolWaitMs: 3000 })
  })

  it('prefers payload-level duration over a nested duration_ms in large mcp_tool_call_end lines', async () => {
    // Regression guard: a naive first-match regex would pick up the
    // `duration_ms: 9999` inside invocation.arguments instead of the payload-level
    // `duration: { secs: 3 }`. The depth-aware payload scan must win.
    const largeMcpLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:00:05Z',
      payload: {
        type: 'mcp_tool_call_end',
        call_id: 'mcp-duration-collision',
        invocation: { server: 'github', tool: 'get_issue', arguments: { duration_ms: 9999, body: 'x'.repeat(40_000) } },
        duration: { secs: 3, nanos: 0 },
        result: { Ok: { content: [{ type: 'text', text: 'x'.repeat(40_000) }] } },
      },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-duration-collision.jsonl', [
      sessionMeta({ session_id: 'sess-mcp-duration-collision', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('look up the issue'),
      largeMcpLine,
      tokenCount({ timestamp: '2026-04-14T10:00:08Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'task_complete', duration_ms: 10_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ tools: ['mcp__github__get_issue'], activeDurationMs: 7000, toolWaitMs: 3000 })
  })

  it('attributes a task_complete over everything since the last task_started, even across a suppressed one', async () => {
    // A mid-file session_meta carrying forked_from_id re-arms replay tracking,
    // which swallows the task_started right behind it while its
    // task_complete lands past the replay burst. Attribution then has to span both
    // turns, exactly as it did before calls were buffered per task.
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-suppressed-task-start.jsonl', [
      sessionMeta({ session_id: 'sess-suppressed-start', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('first ask'),
      tokenCount({ timestamp: '2026-04-14T10:00:05Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'task_complete', duration_ms: 10_000 } }),
      sessionMeta({ timestamp: '2026-04-14T10:00:11Z', session_id: 'sess-suppressed-start', model: 'gpt-5.5', forked_from_id: 'sess-parent' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:12Z', payload: { type: 'task_started' } }),
      userMessage('second ask', '2026-04-14T10:00:18Z'),
      tokenCount({ timestamp: '2026-04-14T10:00:20Z', last: { input: 300, output: 300 }, total: { total: 1000 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:25Z', payload: { type: 'task_complete', duration_ms: 5_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(2)
    // The second task_complete re-attributes the first turn too, so the 5s
    // window is split across both by generated tokens rather than leaving the
    // first turn pinned to its own 10s window.
    expect(calls[0]!.activeDurationMs).toBeCloseTo(1250, 6)
    expect(calls[1]!.activeDurationMs).toBeCloseTo(3750, 6)
    expect(calls[0]!.activeDurationMs! + calls[1]!.activeDurationMs!).toBeCloseTo(5000, 6)
  })

  it('omits active timing when recorded tool wait consumes the task duration', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-degenerate-timing.jsonl', [
      sessionMeta({ session_id: 'sess-degenerate-timing', model: 'gpt-5.5' }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'task_started' } }),
      userMessage('wait for the tool'),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'custom_tool_call', call_id: 'call-1', name: 'exec' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'done' } }),
      tokenCount({ timestamp: '2026-04-14T10:00:12Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:13Z', payload: { type: 'task_complete', duration_ms: 10_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.activeDurationMs).toBeUndefined()
    expect(calls[0]!.toolWaitMs).toBeUndefined()
  })

  it('attributes CLI-wrapped MCP calls (mcp-cli call server tool) to MCP + Bash', async () => {
    const execStr = (command: string) => JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:00:30Z',
      payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command }) },
    })
    // command as an array (Codex sometimes logs argv form).
    const execArr = (command: string[]) => JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:00:30Z',
      payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command }) },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcpcli.jsonl', [
      sessionMeta({ session_id: 'sess-mcpcli', model: 'gpt-5.5' }),
      userMessage('look up an issue via the MCP CLI'),
      // Real invocation forms that MUST attribute to MCP:
      execStr("bash -lc \"mcp-cli call github get_issue '{\\\"id\\\": 5}'\""),   // bash -lc wrapper
      execStr('mcp-cli -c ./mcp.json call linear list_issues'),                 // flags before subcommand
      execArr(['mcp-cli', 'call', 'slack', 'post_message', '{}']),              // argv array form
      // Lookups and unrelated commands that must NOT attribute:
      execStr('mcp-cli info github'),
      execStr('mcp-cli grep "*issue*"'),
      execStr('my-mcp-cli-wrapper call github get_issue'),                       // not the mcp-cli binary
      execStr('ls -la'),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    const tools = calls[0]!.tools
    // Every exec still counts as Bash (7 exec_commands total).
    expect(tools.filter(t => t === 'Bash')).toHaveLength(7)
    // Exactly the three `call` invocations attribute to MCP; info/grep/wrapper/ls do not.
    expect(tools.filter(t => t.startsWith('mcp__')).sort()).toEqual([
      'mcp__github__get_issue',
      'mcp__linear__list_issues',
      'mcp__slack__post_message',
    ])
  })

  it('attributes mcp-cli only when it is the command being run', async () => {
    const execStr = (command: string) => JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:00:30Z',
      payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command }) },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcpcli-position.jsonl', [
      sessionMeta({ session_id: 'sess-mcpcli-position', model: 'gpt-5.5' }),
      userMessage('mention the MCP CLI without running it'),
      execStr('git commit -m "mcp-cli call orion-merger initech-term-sheet"'),
      execStr('echo mcp-cli call a b'),
      execStr('ls -la # mcp-cli call a b'),
      execStr('grep -rn "run mcp-cli call github get_issue to fetch" docs/'),
      execStr('mcp-cli call "orion merger" initech'),
      execStr('cd repo && mcp-cli call linear list_issues'),
      execStr('./mcp-cli call github get_issue'),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    const tools = calls[0]!.tools
    expect(tools.filter(t => t === 'Bash')).toHaveLength(7)
    expect(tools.filter(t => t.startsWith('mcp__')).sort()).toEqual([
      'mcp__github__get_issue',
      'mcp__linear__list_issues',
    ])
  })

  // #478 follow-up: the shapes the `function_call` path never reached. Fixtures
  // are synthesized from the real shapes seen in Codex rollouts (a `custom_tool_call`
  // whose payload is an `input` JS program, and an item-model `item_completed`
  // carrying a `CommandExecution` item with an argv `command`); no real session
  // content is used.
  it('attributes MCP + Skill usage from the exec custom tool and the item model', async () => {
    const customExec = (input: string, callId: string) => JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:00:30Z',
      payload: { type: 'custom_tool_call', call_id: callId, name: 'exec', input },
    })
    const commandExecutionItem = (command: string[]) => JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-04-14T10:00:40Z',
      payload: { type: 'item_completed', item: { type: 'CommandExecution', command, exit_code: 0 } },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-exec-items.jsonl', [
      sessionMeta({ session_id: 'sess-exec-items', model: 'gpt-5.5' }),
      userMessage('use the MCP CLI and load a skill'),
      // custom-tool transport: MCP call and a skill read, both inside the JS program.
      customExec('const r = await tools.exec_command({cmd:"mcp-cli call github get_issue \'{}\'"}); text(r.output);', 'c1'),
      customExec('const r = await tools.exec_command({cmd:"sed -n \'1,200p\' /Users/x/.codex/skills/control-in-app-browser/SKILL.md"}); text(r.output);', 'c2'),
      // Negatives: a lookup subcommand, and a grep that merely mentions a SKILL.md.
      customExec('const r = await tools.exec_command({cmd:"mcp-cli info github"}); text(r.output);', 'c3'),
      customExec('const r = await tools.exec_command({cmd:"grep -rn TODO /Users/x/.codex/skills/deploy/SKILL.md"}); text(r.output);', 'c4'),
      // item model, no matching response item: must attribute on its own.
      commandExecutionItem(['/bin/zsh', '-lc', "mcp-cli call optimizely-cms-mcp help '{}'"]),
      commandExecutionItem(['/bin/zsh', '-lc', 'cat /Users/x/.codex/skills/graphify/SKILL.md']),
      commandExecutionItem(['/bin/zsh', '-lc', 'ls -la']),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    const tools = calls[0]!.tools
    // Attribution only: the four custom-tool execs stay Bash, and the item-model
    // entries add no tool of their own, so the Bash count is unchanged at 4.
    expect(tools.filter(t => t === 'Bash')).toHaveLength(4)
    expect(tools.filter(t => t.startsWith('mcp__')).sort()).toEqual([
      'mcp__github__get_issue',
      'mcp__optimizely-cms-mcp__help',
    ])
    expect(calls[0]!.skills?.slice().sort()).toEqual(['control-in-app-browser', 'graphify'])
    expect(tools.filter(t => t === 'Skill')).toHaveLength(2)
  })

  it('counts a command carried by BOTH the response item and the item model once', async () => {
    const cmd = "mcp-cli call github get_issue '{}'"
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-both-shapes.jsonl', [
      sessionMeta({ session_id: 'sess-both-shapes', model: 'gpt-5.5' }),
      userMessage('call it twice'),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:30Z', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd }) } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:31Z', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', cmd] } } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-04-14T10:00:32Z', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd }) } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-04-14T10:00:33Z', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', cmd] } } }),
      tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 300, output: 100 }, total: { total: 400 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)

    expect(calls).toHaveLength(1)
    // Two execs, two MCP attributions - not four.
    expect(calls[0]!.tools.filter(t => t === 'Bash')).toHaveLength(2)
    expect(calls[0]!.tools.filter(t => t === 'mcp__github__get_issue')).toHaveLength(2)
  })

  it('normalizes a Codex subagent spawn to Agent, not its wait or close', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-agent.jsonl', [
      sessionMeta({ session_id: 'sess-agent', model: 'gpt-5.5' }),
      userMessage('delegate the review'),
      functionCall('spawn_agent'),
      functionCall('wait_agent'),
      functionCall('close_agent'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 300, output: 100 },
        total: { total: 400 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    expect(calls[0]!.tools).toEqual(['Agent', 'wait_agent', 'close_agent'])
  })

  it('skips duplicate token_count events', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-dedup.jsonl', [
      sessionMeta(),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 500, output: 200 },
        total: { total: 700 },
      }),
      tokenCount({
        timestamp: '2026-04-14T10:01:01Z',
        last: { input: 500, output: 200 },
        total: { total: 700 },
      }),
      tokenCount({
        timestamp: '2026-04-14T10:02:00Z',
        last: { input: 300, output: 100 },
        total: { total: 1100 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(2)
    expect(calls[0]!.inputTokens).toBe(500)
    expect(calls[1]!.inputTokens).toBe(300)
  })

  it('does not drop the first event when total_token_usage is omitted (cumulativeTotal=0)', async () => {
    // Regression for the prevCumulativeTotal-initialized-to-0 bug. Sessions
    // that emit only last_token_usage (no total_token_usage) report
    // cumulativeTotal=0 on every event. With a 0-initialized prev, the first
    // event matched the dedup guard and was silently dropped, losing the
    // session's opening turn. The null sentinel fixes this.
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-zero-total.jsonl', [
      sessionMeta(),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 500, output: 200 },
        // No `total` — info.total_token_usage will be undefined.
      }),
      tokenCount({
        timestamp: '2026-04-14T10:01:01Z',
        last: { input: 100, output: 50 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    // Both events should produce calls — the first with input=500, second
    // with input=100. With the buggy 0-init, only the second would survive
    // (or neither, depending on equality timing).
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(calls[0]!.inputTokens).toBe(500)
  })

  it('still dedups consecutive zero-cumulative duplicates', async () => {
    // The other half of the regression: two consecutive events with the
    // same cumulativeTotal (here both 0 because total_token_usage is
    // omitted) and identical last_token_usage must NOT both ingest. The
    // second is a duplicate.
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-zero-dup.jsonl', [
      sessionMeta(),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 500, output: 200 },
      }),
      tokenCount({
        timestamp: '2026-04-14T10:01:01Z',
        last: { input: 500, output: 200 },
      }),
    ])

    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const parser = provider.createSessionParser(source, new Set())
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
  })
})

describe('codex provider - forked session dedupe', () => {
  // Aggregate every discovered session through ONE shared seenKeys, exactly as
  // the real provider report does, then sum the global token total.
  async function aggregateTokens(dir: string): Promise<{ tokens: number; calls: number }> {
    const provider = createCodexProvider(dir)
    const sessions = (await provider.discoverSessions()).sort((a, b) => (a.path < b.path ? -1 : 1))
    const seenKeys = new Set<string>()
    let tokens = 0
    let calls = 0
    for (const s of sessions) {
      for await (const c of provider.createSessionParser(s, seenKeys).parse()) {
        calls++
        tokens += c.inputTokens + c.outputTokens + c.cachedInputTokens + c.reasoningTokens
      }
    }
    return { tokens, calls }
  }

  it('does not double-count a fork that replays the parent after the replay burst', async () => {
    // Parent does 1100 tokens of real work. The fork replays both events after
    // the burst boundary, then adds one genuine event
    // (+400). The replays must collide with the parent and drop, so the global
    // total is 1500 -- not 2600 (which keying on the fork's own session id would
    // produce by double-counting the replayed history).
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 400 }, total: { total: 1100 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-fork.jsonl', [
      sessionMeta({ session_id: 'sess-fork', forked_from_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:11Z', last: { input: 400 }, total: { total: 1100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:12Z', last: { input: 400 }, total: { total: 1500 } }),
    ])

    const { tokens } = await aggregateTokens(tmpDir)
    expect(tokens).toBe(1500)
  })

  it('does not double-count a spawned sub-agent that replays its parent with the original timestamps', async () => {
    // A MultiAgent sub-agent rollout names its parent under
    // source.subagent.thread_spawn.parent_thread_id, never forked_from_id, and
    // replays the parent's token_count events with their ORIGINAL timestamps,
    // then adds its own work (+400). Parent 1100 + child 400 = 1500, not 2600.
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 400 }, total: { total: 1100 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-subagent.jsonl', [
      sessionMeta({
        session_id: 'sess-child',
        timestamp: '2026-04-14T10:00:30Z',
        source: { subagent: { thread_spawn: { parent_thread_id: 'sess-parent', agent_role: 'explorer' } } },
      }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 400 }, total: { total: 1100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:40Z', last: { input: 400 }, total: { total: 400 } }),
    ])
    const { tokens } = await aggregateTokens(tmpDir)
    expect(tokens).toBe(1500)
  })

  it('keeps a genuine divergent fork event that shares a cumulative total with the parent', async () => {
    // Parent reaches cumulative 1600 via input (last input 500). The fork replays
    // 700 and 1100, then does genuinely different work that also reaches
    // cumulative 1600 but via OUTPUT (last output 500). Keying on cumulativeTotal
    // alone would collide the fork's 1600 with the parent's 1600 and drop it
    // (undercount, losing 500). The content-addressed key keeps both.
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 400 }, total: { total: 1100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:03Z', last: { input: 500 }, total: { input: 1600, total: 1600 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-fork.jsonl', [
      sessionMeta({ session_id: 'sess-fork', forked_from_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10Z', last: { input: 700 }, total: { total: 700 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:11Z', last: { input: 400 }, total: { total: 1100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:12Z', last: { output: 500 }, total: { input: 1100, output: 500, total: 1600 } }),
    ])

    const { tokens } = await aggregateTokens(tmpDir)
    // parent 1600 + fork's genuine +500 = 2100; replays (700, 1100) dropped.
    expect(tokens).toBe(2100)
  })

  it('does not overcount total-only parent snapshots replayed after the burst', async () => {
    // The first snapshot is inside the replay burst. Later copied snapshots
    // arrive after the burst and rely on the shared cumulative key to collide
    // with the parent. Parent does 300 tokens; the fork is a pure replay, so
    // the global total stays 300.
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', total: { input: 100, total: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', total: { input: 200, total: 200 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:03Z', total: { input: 300, total: 300 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-fork.jsonl', [
      sessionMeta({ session_id: 'sess-fork', forked_from_id: 'sess-parent' }),
      // 10:00:01 is inside the replay burst -> skipped for call emission.
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', total: { input: 100, total: 100 } }),
      // These land after the burst and replay the parent's cumulative totals.
      tokenCount({ timestamp: '2026-04-14T10:00:08Z', total: { input: 200, total: 200 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:09Z', total: { input: 300, total: 300 } }),
    ])

    const { tokens } = await aggregateTokens(tmpDir)
    expect(tokens).toBe(300)
  })

  it('counts the first total-only fork usage after a replay burst before five seconds', async () => {
    // The fork copies cumulative snapshots in a tight burst, then does real
    // work 3.8s after its last replay. The replay totals must seed the delta
    // baseline, while the first new cumulative total must survive the old 5s
    // cutoff. Parent usage is 200; the fork adds 300.
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', total: { input: 100, total: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', total: { input: 200, total: 200 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-fork.jsonl', [
      sessionMeta({ session_id: 'sess-fork', forked_from_id: 'sess-parent', timestamp: '2026-04-14T10:00:10Z' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10.100Z', total: { input: 100, total: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:10.200Z', total: { input: 200, total: 200 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:14Z', total: { input: 500, total: 500 } }),
    ])

    const { tokens } = await aggregateTokens(tmpDir)
    expect(tokens).toBe(500)
  })

  it('keeps skipping no-cumulative replay records while accepting work after the burst', async () => {
    // No cross-session cumulative key is available here, so the replay burst
    // boundary itself must suppress the copied parent calls. The first real
    // call arrives at +4s and must still be counted.
    await writeSession(tmpDir, '2026-04-14', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent' }),
      tokenCount({ timestamp: '2026-04-14T10:00:01Z', last: { input: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:02Z', last: { input: 50 } }),
    ])
    await writeSession(tmpDir, '2026-04-14', 'rollout-2-fork-no-total.jsonl', [
      sessionMeta({ session_id: 'sess-fork-no-total', forked_from_id: 'sess-parent', timestamp: '2026-04-14T10:00:10Z' }),
      // The parent's own start line opens the copy.
      sessionMeta({ session_id: 'sess-parent', timestamp: '2026-04-14T10:00:10.050Z' }),
      tokenCount({ timestamp: '2026-04-14T10:00:10.100Z', last: { input: 100 } }),
      tokenCount({ timestamp: '2026-04-14T10:00:10.200Z', last: { input: 50 } }),
      // Identical usage info can still be a genuine request after divergence.
      tokenCount({ timestamp: '2026-04-14T10:00:14Z', last: { input: 50 } }),
    ])

    const { tokens } = await aggregateTokens(tmpDir)
    expect(tokens).toBe(200)
  })

  // Older Codex builds name the thread only as payload.id; a parent can also
  // carry a session_id that differs from the id forks reference. Oversized
  // metas take the compact decoder, so pad one past the large-line threshold too.
  for (const [padded, parentSessionId] of [[false, undefined], [true, undefined], [false, 'rollout-A']] as const) {
    it(`drops a fork replay past the burst when the fork names the parent's payload.id${padded ? ' (oversized meta)' : ''}${parentSessionId ? ' (parent also carries a different session_id)' : ''}`, async () => {
      const parentId = '0199aaaa-0000-7000-8000-000000000001'
      const meta = (id: string, timestamp: string, extra: Record<string, unknown> = {}) => JSON.stringify({
        type: 'session_meta',
        timestamp,
        payload: { id, cwd: '/x', model: 'gpt-5.5', ...extra, ...(padded ? { base_instructions: { text: 'x'.repeat(40_000) } } : {}) },
      })
      await writeSession(tmpDir, '2026-10-01', `rollout-2026-10-01T09-00-00-${parentId}.jsonl`, [
        meta(parentId, '2026-10-01T09:00:00Z', parentSessionId ? { session_id: parentSessionId } : {}),
        tokenUsageRecord({ timestamp: '2026-10-01T09:00:10Z', responseId: 'resp_1', usage: { input: 10_000, output: 1_000 } }),
      ])
      const forkId = '0199bbbb-0000-7000-8000-000000000002'
      await writeSession(tmpDir, '2026-10-01', `rollout-2026-10-01T10-00-00-${forkId}.jsonl`, [
        meta(forkId, '2026-10-01T10:00:00.000Z', { forked_from_id: parentId }),
        tokenUsageRecord({ timestamp: '2026-10-01T10:00:01.600Z', responseId: 'resp_1', usage: { input: 10_000, output: 1_000 } }),
      ])

      expect(await aggregateTokens(tmpDir)).toEqual({ tokens: 11_000, calls: 1 })
    })
  }
})

describe('codex provider - ping estimate against a replayed measured record', () => {
  it('drops the ping estimate when the turn\'s measured record is a fork replay already counted', async () => {
    const parentId = '0199aaaa-0000-7000-8000-000000000011'
    const forkId = '0199bbbb-0000-7000-8000-000000000012'
    const meta = (id: string, timestamp: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'session_meta', timestamp, payload: { id, cwd: '/x', model: 'gpt-5.5', ...extra } })
    await writeSession(tmpDir, '2026-10-01', `rollout-2026-10-01T09-00-00-${parentId}.jsonl`, [
      meta(parentId, '2026-10-01T09:00:00Z'),
      tokenUsageRecord({ timestamp: '2026-10-01T09:00:10Z', responseId: 'resp_1', usage: { input: 10_000, output: 1_000 } }),
    ])
    await writeSession(tmpDir, '2026-10-01', `rollout-2026-10-01T10-00-00-${forkId}.jsonl`, [
      meta(forkId, '2026-10-01T10:00:00.000Z', { forked_from_id: parentId }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-10-01T10:00:01.600Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'replayed answer text' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:00:01.700Z', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 3 } } } }),
      tokenUsageRecord({ timestamp: '2026-10-01T10:00:01.800Z', responseId: 'resp_1', usage: { input: 10_000, output: 1_000 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = (await provider.discoverSessions()).sort((a, b) => (a.path < b.path ? -1 : 1))
    const seen = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const s of sessions) for await (const c of provider.createSessionParser(s, seen).parse()) calls.push(c)

    expect(calls.map(c => [c.inputTokens, c.outputTokens, c.costIsEstimated ?? false])).toEqual([[10_000, 1_000, false]])
  })
})

describe('codex provider - fork replay masking against the parent rollout', () => {
  const PARENT = '019e0000-0000-7000-8000-000000000001'
  const CHILD = '019e0000-0000-7000-8000-000000000002'
  const GRANDCHILD = '019e0000-0000-7000-8000-000000000003'
  const rollout = (id: string, lines: string[]) =>
    writeSession(tmpDir, '2026-04-14', `rollout-2026-04-14T10-00-00-${id}.jsonl`, lines)
  const at = (s: string) => `2026-04-14T10:${s}Z`
  type U = { input?: number; output?: number }
  const cumulative: Record<string, U> = {}
  // Each call advances that rollout's running total by its own usage.
  const call = (rolloutId: string, ts: string, last: U) => {
    const t = (cumulative[rolloutId] ??= { input: 0, output: 0 })
    t.input! += last.input ?? 0
    t.output! += last.output ?? 0
    return tokenCount({ timestamp: at(ts), model: 'gpt-5.5', last, total: { input: t.input, output: t.output } })
  }
  const cost = (u: U) => calculateCost('gpt-5.5', u.input ?? 0, u.output ?? 0, 0, 0, 0, 'standard', 0, 'codex')

  async function parseFile(path: string, seenKeys = new Set<string>()): Promise<ParsedProviderCall[]> {
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const c of provider.createSessionParser({ path, project: 'test', provider: 'codex' }, seenKeys).parse()) calls.push(c)
    return calls
  }

  beforeEach(() => {
    for (const k of Object.keys(cumulative)) delete cumulative[k]
  })

  it('counts fork-only burst calls one by one through a parent -> child -> grandchild chain', async () => {
    const p = [call(PARENT, '00:01', { input: 1_000 }), call(PARENT, '00:02', { input: 2_000 })]
    cumulative[CHILD] = { ...cumulative[PARENT] }
    const longContext: U = { input: 300_000, output: 100 }
    const c = [
      call(CHILD, '01:00.020', longContext),
      call(CHILD, '01:00.030', { input: 500, output: 50 }),
      call(CHILD, '01:30', { input: 700 }),
    ]
    cumulative[GRANDCHILD] = { ...cumulative[CHILD] }
    const g = call(GRANDCHILD, '02:30', { input: 900 })
    const retime = (line: string, ts: string) => line.replace(/"timestamp":"[^"]*"/, `"timestamp":"${at(ts)}"`)

    const parentPath = await rollout(PARENT, [sessionMeta({ session_id: PARENT, model: 'gpt-5.5' }), ...p])
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, model: 'gpt-5.5', timestamp: at('01:00') }),
      retime(p[0]!, '01:00.005'), retime(p[1]!, '01:00.010'),
      ...c,
    ])
    const grandchildPath = await rollout(GRANDCHILD, [
      sessionMeta({ session_id: GRANDCHILD, forked_from_id: CHILD, model: 'gpt-5.5', timestamp: at('02:00') }),
      ...[...p, ...c].map((line, i) => retime(line, `02:00.${String(i + 1).padStart(3, '0')}`)),
      g,
    ])

    const seen = new Set<string>()
    const parent = await parseFile(parentPath, seen)
    const child = await parseFile(childPath, seen)
    const grandchild = await parseFile(grandchildPath, seen)

    expect(parent.map(x => x.costUSD)).toEqual([cost({ input: 1_000 }), cost({ input: 2_000 })])
    expect(child.map(x => x.costUSD)).toEqual([cost(longContext), cost({ input: 500, output: 50 }), cost({ input: 700 })])
    expect(grandchild.map(x => x.costUSD)).toEqual([cost({ input: 900 })])
    // The long-context tier applies to the one call that crossed it.
    expect(child[0]!.costUSD).toBeGreaterThan(calculateCost('gpt-5.5', 300_000, 100, 0, 0, 0))
  })

  // The parent may have been deleted after the child copied it, and its own
  // parent may still be counted: an undercount, never a double count.
  it('drops the burst when the parent rollout is not on disk', async () => {
    const p = [call(PARENT, '00:01', { input: 1_000 })]
    cumulative[CHILD] = { ...cumulative[PARENT] }
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      p[0]!.replace(at('00:01'), at('01:00.005')),
      call(CHILD, '01:00.010', { input: 500 }),
      call(CHILD, '01:30', { input: 700 }),
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([700])
  })

  describe('a parent rollout that moves or arrives while the process runs', () => {
    const PARENT_NAME = `rollout-2026-04-14T10-00-00-${PARENT}.jsonl`
    const parentLines = () => [sessionMeta({ session_id: PARENT }), call(PARENT, '00:01', { input: 1_000 })]
    // The child copies the parent's call in its opening burst, then makes one of its own.
    const childLines = (copied: string, childId: string) => {
      cumulative[childId] = { ...cumulative[PARENT] }
      return [
        sessionMeta({ session_id: childId, forked_from_id: PARENT, timestamp: at('01:00') }),
        copied.replace(at('00:01'), at('01:00.005')),
        call(childId, '01:00.010', { input: 500 }),
        call(childId, '01:30', { input: 700 }),
      ]
    }
    const SIBLING = '019e0000-0000-7000-8000-000000000004'

    it('finds the parent again after Codex archives it', async () => {
      const p = parentLines()
      const parentPath = await rollout(PARENT, p)
      const childPath = await rollout(CHILD, childLines(p[1]!, CHILD))
      expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500, 700])
      const archived = join(tmpDir, 'archived_sessions')
      await mkdir(archived, { recursive: true })
      await rename(parentPath, join(archived, PARENT_NAME))
      const siblingPath = await rollout(SIBLING, childLines(p[1]!, SIBLING))
      expect((await parseFile(siblingPath)).map(x => x.inputTokens)).toEqual([500, 700])
    })

    it('finds the parent again after it is compressed to .zst', async () => {
      const p = parentLines()
      const parentPath = await rollout(PARENT, p)
      const childPath = await rollout(CHILD, childLines(p[1]!, CHILD))
      expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500, 700])
      await writeFile(`${parentPath}.zst`, zlib.zstdCompressSync(Buffer.from(p.join('\n') + '\n')))
      await rm(parentPath)
      const siblingPath = await rollout(SIBLING, childLines(p[1]!, SIBLING))
      expect((await parseFile(siblingPath)).map(x => x.inputTokens)).toEqual([500, 700])
    })

    it('agrees warm and full when a read ended inside the burst and the parent then moved', async () => {
      const p = parentLines()
      const parentPath = await rollout(PARENT, p)
      const lines = childLines(p[1]!, CHILD)
      const childPath = await rollout(CHILD, lines.slice(0, 2))
      expect(await parseFile(childPath)).toEqual([])
      const archived = join(tmpDir, 'archived_sessions')
      await mkdir(archived, { recursive: true })
      await rename(parentPath, join(archived, PARENT_NAME))
      await rollout(CHILD, lines)
      const warm = (await parseFile(childPath)).map(x => x.inputTokens)
      const fullPath = await rollout(SIBLING, lines)
      expect(warm).toEqual([500, 700])
      expect((await parseFile(fullPath)).map(x => x.inputTokens)).toEqual(warm)
    })

    it('masks against a parent seen missing once it arrives, after the next discovery', async () => {
      const p = parentLines()
      const childPath = await rollout(CHILD, childLines(p[1]!, CHILD))
      expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([700])
      await rollout(PARENT, p)
      const siblingPath = await rollout(SIBLING, childLines(p[1]!, SIBLING))
      await createCodexProvider(tmpDir).discoverSessions()
      expect((await parseFile(siblingPath)).map(x => x.inputTokens)).toEqual([500, 700])
    })
  })

  it.skipIf(process.platform === 'win32')('drops the burst when the parent rollout exists but cannot be read', async () => {
    const p = [call(PARENT, '00:01', { input: 1_000 })]
    const parentPath = await rollout(PARENT, [sessionMeta({ session_id: PARENT }), ...p])
    cumulative[CHILD] = { ...cumulative[PARENT] }
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      p[0]!.replace(at('00:01'), at('01:00.005')),
      call(CHILD, '01:00.010', { input: 500 }),
      call(CHILD, '01:30', { input: 700 }),
    ])
    await chmod(parentPath, 0o000)
    try {
      expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([700])
    } finally {
      await chmod(parentPath, 0o644)
    }
  })

  it('counts the whole burst when the parent recorded no usage before the fork', async () => {
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), call(PARENT, '05:00', { input: 1_000 })])
    cumulative[CHILD] = { input: 5, output: 0 }
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      call(CHILD, '01:00.005', { input: 500 }),
      call(CHILD, '01:30', { input: 700 }),
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500, 700])
  })

  it('drops a burst while the file ends inside it, and settles once the file goes on', async () => {
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), call(PARENT, '00:01', { input: 1_000 })])
    cumulative[CHILD] = { input: 5, output: 0 }
    const meta = sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') })
    const childPath = await rollout(CHILD, [meta, JSON.stringify({ type: 'event_msg', timestamp: at('01:00.002'), payload: { type: 'task_started', turn_id: 'c1' } })])
    expect(await parseFile(childPath)).toEqual([])
    await rollout(CHILD, [meta, JSON.stringify({ type: 'event_msg', timestamp: at('01:00.002'), payload: { type: 'task_started', turn_id: 'c1' } }), call(CHILD, '01:00.005', { input: 500 })])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500])
  })

  it('counts the whole burst when its first record is not in the parent: nothing was copied', async () => {
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), call(PARENT, '00:01', { input: 1_000 })])
    cumulative[CHILD] = { input: 5, output: 0 }
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      call(CHILD, '01:00.005', { input: 500 }),
      call(CHILD, '01:30', { input: 700 }),
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500, 700])
  })

  it('drops a burst that opens with the parent\'s start line, even when its first record is not in the parent', async () => {
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), call(PARENT, '00:01', { input: 1_000 })])
    cumulative[CHILD] = { input: 5, output: 0 }
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      sessionMeta({ session_id: PARENT, timestamp: at('01:00.001') }),
      call(CHILD, '01:00.005', { input: 500 }),
      call(CHILD, '01:30', { input: 700 }),
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([700])
  })

  it('does not mask with parent records written after the fork', async () => {
    const p1 = call(PARENT, '00:01', { input: 1_000 })
    cumulative[CHILD] = { ...cumulative[PARENT] }
    const forkOnly = call(CHILD, '01:00.010', { input: 500 })
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), p1, forkOnly.replace(at('01:00.010'), at('05:00'))])
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      p1.replace(at('00:01'), at('01:00.005')),
      forkOnly,
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500])
  })

  it('masks replayed response records and counts a fork-only one once', async () => {
    const record = (ts: string, responseId: string, input: number) =>
      tokenUsageRecord({ timestamp: at(ts), responseId, usage: { input } })
    const p = [record('00:01', 'resp-1', 1_000), tokenCount({ timestamp: at('00:01'), last: { input: 1_000 }, total: { input: 1_000 } })]
    await rollout(PARENT, [sessionMeta({ session_id: PARENT }), ...p])
    const childPath = await rollout(CHILD, [
      sessionMeta({ session_id: CHILD, forked_from_id: PARENT, timestamp: at('01:00') }),
      ...p.map(line => line.replace(at('00:01'), at('01:00.005'))),
      record('01:00.010', 'resp-2', 500),
      tokenCount({ timestamp: at('01:00.010'), last: { input: 500 }, total: { input: 1_500 } }),
    ])
    expect((await parseFile(childPath)).map(x => x.inputTokens)).toEqual([500])
  })
})
describe('codex provider - native tool events', () => {
  function nativeResponseItem(type: string, item: Record<string, unknown>, timestamp: string) {
    return JSON.stringify({ type: 'response_item', timestamp, payload: { type, ...item } })
  }

  function completedWebSearch(id: string, timestamp: string) {
    return JSON.stringify({
      type: 'event_msg', timestamp,
      payload: {
        type: 'item_completed',
        item: { type: 'WebSearch', id, query: 'fixture query', results: [] },
      },
    })
  }

  function completedExtension(kind: string, id: string, timestamp: string, results: unknown[] = []) {
    return JSON.stringify({
      type: 'event_msg', timestamp,
      payload: {
        type: 'item_completed',
        item: { type: 'Extension', results, id, action: { type: 'search' }, kind, query: 'fixture query' },
      },
    })
  }

  async function parseFile(filePath: string): Promise<ParsedProviderCall[]> {
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    return calls
  }

  it('attributes built-in response tools and prices the search at its published rate', async () => {
    const nativePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-tools.jsonl', [
      sessionMeta({ session_id: 'sess-native-tools' }),
      userMessage('use the built-in tools'),
      nativeResponseItem('web_search_call', { id: 'ws-1', status: 'completed', action: { type: 'search', query: 'fixture' } }, '2026-04-14T10:00:10Z'),
      nativeResponseItem('tool_search_call', { id: 'ts-1', call_id: 'search-1', status: 'completed', execution: 'server', arguments: { query: 'fixture' } }, '2026-04-14T10:00:11Z'),
      nativeResponseItem('image_generation_call', { id: 'ig-1', status: 'completed', result: 'fixture-image-result' }, '2026-04-14T10:00:12Z'),
      tokenUsageRecord({ responseId: 'resp-native-tools', usage: { input: 1000, cached: 200, output: 100 } }),
    ])
    const controlPath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-control.jsonl', [
      sessionMeta({ session_id: 'sess-native-control' }),
      tokenUsageRecord({ responseId: 'resp-native-control', usage: { input: 1000, cached: 200, output: 100 } }),
    ])

    const [native] = await parseFile(nativePath)
    const [control] = await parseFile(controlPath)

    expect(native).toBeDefined()
    expect(native!.tools).toEqual(['WebSearch', 'ToolSearch', 'ImageGeneration'])
    expect(native!.toolSequence?.map(step => step[0]?.tool)).toEqual(native!.tools)
    expect(native).toMatchObject({ inputTokens: 800, cachedInputTokens: 200, outputTokens: 100, webSearchRequests: 1 })
    expect(native!.costUSD).toBeCloseTo(control!.costUSD + calculateCost('gpt-5.3-codex', 0, 0, 0, 0, 1, 'standard', 0, 'codex'), 12)
    expect(native!.costUSD).toBeGreaterThan(control!.costUSD)
  })

  it('deduplicates partial, completed, and mirrored WebSearch events by item identity', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-dedup.jsonl', [
      sessionMeta({ session_id: 'sess-native-dedup' }),
      nativeResponseItem('web_search_call', { id: 'ws-shared', status: 'searching', action: { type: 'search', query: 'fixture' } }, '2026-04-14T10:00:10Z'),
      nativeResponseItem('web_search_call', { id: 'ws-shared', status: 'completed', action: { type: 'search', query: 'fixture' } }, '2026-04-14T10:00:11Z'),
      completedWebSearch('ws-shared', '2026-04-14T10:00:12Z'),
      completedWebSearch('ws-item-only', '2026-04-14T10:00:13Z'),
      tokenUsageRecord({ responseId: 'resp-native-dedup', usage: { input: 100, output: 20 } }),
    ])

    const [call] = await parseFile(filePath)

    expect(call?.tools).toEqual(['WebSearch', 'WebSearch'])
    expect(call?.toolSequence?.map(step => step[0]?.tool)).toEqual(['WebSearch', 'WebSearch'])
  })

  it('counts an id-less web_search_call written right after its item once', async () => {
    const action = { type: 'search', query: 'fixture query' }
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-idless-mirror.jsonl', [
      sessionMeta({ session_id: 'sess-native-idless-mirror' }),
      completedWebSearch('ws-a', '2026-04-14T10:00:10.000Z'),
      nativeResponseItem('web_search_call', { status: 'completed', action }, '2026-04-14T10:00:10.002Z'),
      completedWebSearch('ws-b', '2026-04-14T10:00:11.000Z'),
      nativeResponseItem('web_search_call', { status: 'completed', action }, '2026-04-14T10:00:11.001Z'),
      nativeResponseItem('web_search_call', { status: 'completed', action }, '2026-04-14T10:00:12.000Z'),
      tokenUsageRecord({ responseId: 'resp-native-idless-mirror', usage: { input: 100, output: 20 } }),
    ])

    const [call] = await parseFile(filePath)

    expect(call?.tools).toEqual(['WebSearch', 'WebSearch', 'WebSearch'])
  })

  it('recognizes only Extension items with the explicit web.search kind', async () => {
    const largeResults = [{ body: 'fixture result body '.repeat(3_000) }]
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-extension-search.jsonl', [
      sessionMeta({ session_id: 'sess-native-extension-search' }),
      completedExtension('web.search', 'ext-search', '2026-04-14T10:00:10Z', largeResults),
      completedExtension('file.search', 'ext-other', '2026-04-14T10:00:11Z'),
      tokenUsageRecord({ responseId: 'resp-native-extension-search', usage: { input: 100, output: 20 } }),
    ])

    const [call] = await parseFile(filePath)

    expect(call?.tools).toEqual(['WebSearch'])
  })

  it('attaches native tool events after the final usage record to that turn', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-trailing.jsonl', [
      sessionMeta({ session_id: 'sess-native-trailing' }),
      tokenUsageRecord({ responseId: 'resp-native-trailing', usage: { input: 100, output: 20 } }),
      completedWebSearch('ws-trailing', '2026-04-14T10:01:00Z'),
    ])

    const calls = await parseFile(filePath)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.tools).toEqual(['WebSearch'])
  })

  it('suppresses native tool events replayed by a fork while keeping divergent work', async () => {
    const parentPath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-parent.jsonl', [
      sessionMeta({ session_id: 'sess-native-parent' }),
      nativeResponseItem('web_search_call', { id: 'ws-parent', status: 'completed' }, '2026-04-14T10:00:01Z'),
      tokenUsageRecord({ timestamp: '2026-04-14T10:00:02Z', responseId: 'resp-parent', usage: { input: 100, output: 20 } }),
    ])
    const forkPath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-fork.jsonl', [
      sessionMeta({ session_id: 'sess-native-fork', forked_from_id: 'sess-native-parent', timestamp: '2026-04-14T10:00:10Z' }),
      sessionMeta({ session_id: 'sess-native-parent', timestamp: '2026-04-14T10:00:10.050Z' }),
      nativeResponseItem('web_search_call', { id: 'ws-parent', status: 'completed' }, '2026-04-14T10:00:10.100Z'),
      tokenUsageRecord({ timestamp: '2026-04-14T10:00:10.200Z', responseId: 'resp-parent', usage: { input: 100, output: 20 } }),
      completedWebSearch('ws-parent', '2026-04-14T10:00:10.300Z'),
      nativeResponseItem('web_search_call', { id: 'ws-fork', status: 'completed' }, '2026-04-14T10:00:14Z'),
      tokenUsageRecord({ timestamp: '2026-04-14T10:00:14.100Z', responseId: 'resp-fork', usage: { input: 80, output: 15 } }),
    ])

    const parentCalls = await parseFile(parentPath)
    const forkCalls = await parseFile(forkPath)

    expect(parentCalls[0]?.tools).toEqual(['WebSearch'])
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0]?.tools).toEqual(['WebSearch'])
  })

  it('keeps a fork-only native identity before replay usage anchors and suppresses parent item ids', async () => {
    const largeParentImage = ` \t${JSON.stringify({
      type: 'response_item',
      timestamp: '2026-10-17T10:00:01.500Z',
      payload: { type: 'image_generation_call', status: 'completed', result: 'x'.repeat(128 * 1024), id: 'ig-parent' },
    })}`
    const parentPath = await writeSession(tmpDir, '2026-10-17', 'rollout-2026-10-17T10-00-00-sess-native-parent.jsonl', [
      sessionMeta({ session_id: 'sess-native-parent', timestamp: '2026-10-17T10:00:00Z' }),
      nativeResponseItem('web_search_call', { id: 'ws-parent', status: 'completed' }, '2026-10-17T10:00:01Z'),
      completedExtension('web.search', 'ext-parent', '2026-10-17T10:00:01.250Z', [{ body: 'parent extension body '.repeat(3_000) }]),
      largeParentImage,
      tokenUsageRecord({ timestamp: '2026-10-17T10:00:02Z', responseId: 'resp-parent', usage: { input: 100, output: 20 } }),
    ])
    const forkPath = await writeSession(tmpDir, '2026-10-17', 'rollout-2026-10-17T10-00-10-sess-native-fork.jsonl', [
      sessionMeta({ session_id: 'sess-native-fork', forked_from_id: 'sess-native-parent', timestamp: '2026-10-17T10:00:10Z' }),
      nativeResponseItem('web_search_call', { id: 'ws-fork', status: 'completed' }, '2026-10-17T10:00:10.100Z'),
      nativeResponseItem('web_search_call', { id: 'ws-parent', status: 'completed' }, '2026-10-17T10:00:10.200Z'),
      nativeResponseItem('image_generation_call', { id: 'ig-parent', status: 'completed', result: 'small' }, '2026-10-17T10:00:10.250Z'),
      completedExtension('web.search', 'ext-parent', '2026-10-17T10:00:10.275Z'),
      tokenUsageRecord({ timestamp: '2026-10-17T10:00:10.300Z', responseId: 'resp-parent', usage: { input: 100, output: 20 } }),
      tokenUsageRecord({ timestamp: '2026-10-17T10:00:10.400Z', responseId: 'resp-fork', usage: { input: 80, output: 15 } }),
    ])

    const parentCalls = await parseFile(parentPath)
    const forkCalls = await parseFile(forkPath)

    expect(parentCalls[0]?.tools).toEqual(['WebSearch', 'WebSearch', 'ImageGeneration'])
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0]?.tools).toEqual(['WebSearch'])
    expect(forkCalls[0]?.inputTokens).toBe(80)
  })

  it('keeps direct native identities in large lines without reading nested or sibling ids', async () => {
    const largeImage = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:10Z',
      payload: { type: 'image_generation_call', status: 'completed', revised_prompt: 'fixture', result: 'a'.repeat(2 * 1024 * 1024), id: 'ig-late' },
    })
    const duplicateImage = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:11Z',
      payload: { type: 'image_generation_call', id: 'ig-late', status: 'completed', result: 'small' },
    })
    const imageWithoutId = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:12Z',
      payload: { type: 'image_generation_call', status: 'completed', result: 'b'.repeat(128 * 1024) },
      metadata: { id: 'ig-sibling' },
    })
    const imageSiblingControl = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:13Z',
      payload: { type: 'image_generation_call', id: 'ig-sibling', status: 'completed', result: 'small' },
    })
    const largeToolSearch = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:14Z',
      payload: { type: 'tool_search_call', arguments: { filler: 'c'.repeat(128 * 1024) }, call_id: 'ts-late' },
    })
    const duplicateToolSearch = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:15Z',
      payload: { type: 'tool_search_call', call_id: 'ts-late', arguments: {} },
    })
    const toolSearchWithoutId = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:16Z',
      payload: { type: 'tool_search_call', arguments: { filler: 'd'.repeat(128 * 1024) } },
      metadata: { call_id: 'ts-sibling' },
    })
    const toolSearchSiblingControl = JSON.stringify({
      type: 'response_item', timestamp: '2026-04-14T10:00:17Z',
      payload: { type: 'tool_search_call', call_id: 'ts-sibling', arguments: {} },
    })
    const largeItemCompleted = JSON.stringify({
      type: 'event_msg', timestamp: '2026-04-14T10:00:18Z',
      payload: {
        type: 'item_completed',
        item: {
          results: [{ type: 'NestedResult', id: 'nested-result', body: 'e'.repeat(128 * 1024) }],
          action: { type: 'search', id: 'nested-action' },
          type: 'WebSearch',
          id: 'ws-late',
        },
      },
    })
    const duplicateItemCompleted = JSON.stringify({
      type: 'event_msg', timestamp: '2026-04-14T10:00:19Z',
      payload: { type: 'item_completed', item: { results: [], type: 'WebSearch', id: 'ws-late' } },
    })
    const itemWithoutId = JSON.stringify({
      type: 'event_msg', timestamp: '2026-04-14T10:00:20Z',
      payload: { type: 'item_completed', item: { results: [{ type: 'NestedResult', id: 'nested-result' }], type: 'WebSearch' } },
      metadata: { item: { type: 'WebSearch', id: 'ws-sibling' } },
    })
    const itemSiblingControl = JSON.stringify({
      type: 'event_msg', timestamp: '2026-04-14T10:00:21Z',
      payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-sibling' } },
    })
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-large-image.jsonl', [
      sessionMeta({ session_id: 'sess-native-large-image' }),
      largeImage,
      duplicateImage,
      imageWithoutId,
      imageSiblingControl,
      largeToolSearch,
      duplicateToolSearch,
      toolSearchWithoutId,
      toolSearchSiblingControl,
      largeItemCompleted,
      duplicateItemCompleted,
      itemWithoutId,
      itemSiblingControl,
      tokenUsageRecord({ responseId: 'resp-native-large-image', usage: { input: 100, output: 20 } }),
    ])

    const calls = await parseFile(filePath)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.tools).toEqual([
      'ImageGeneration', 'ImageGeneration', 'ImageGeneration',
      'ToolSearch', 'ToolSearch', 'ToolSearch',
      'WebSearch', 'WebSearch', 'WebSearch',
    ])
  })

  it('does not classify a large compact line from a nested metadata payload', async () => {
    const misleadingPayload = ` \t${JSON.stringify({
      type: 'response_item',
      timestamp: '2026-04-14T10:00:10Z',
      metadata: { payload: { type: 'image_generation_call', id: 'ig-decoy' } },
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'large message body '.repeat(5_000) }],
      },
    })}`
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-native-nested-payload.jsonl', [
      sessionMeta({ session_id: 'sess-native-nested-payload' }),
      misleadingPayload,
      tokenUsageRecord({ responseId: 'resp-native-nested-payload', usage: { input: 100, output: 20 } }),
    ])

    const calls = await parseFile(filePath)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.tools).toEqual([])
  })
})

describe('codex provider - token_usage_record accounting', () => {
  async function parseCalls(lines: string[]): Promise<ParsedProviderCall[]> {
    const filePath = await writeSession(tmpDir, '2026-09-27', 'rollout-usage-record.jsonl', lines)
    const provider = createCodexProvider(tmpDir)
    const source = { path: filePath, project: 'test', provider: 'codex' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)
    return calls
  }

  it('uses the response usage record when compaction leaves a zero token_count twin', async () => {
    const calls = await parseCalls([
      sessionMeta({ timestamp: '2026-09-27T10:00:00Z' }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:01:00Z',
        responseId: 'resp-compaction',
        model: 'gpt-5.5',
        usage: { input: 1200, cached: 300, cacheWrite: 200, output: 180, reasoning: 60 },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-09-27T10:01:01Z', payload: { type: 'compacted' } }),
      tokenCount({
        timestamp: '2026-09-27T10:01:02Z',
        last: {},
        total: { input: 0, output: 0, total: 0 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      model: 'gpt-5.5',
      inputTokens: 900,
      cacheCreationInputTokens: 0,
      cachedInputTokens: 300,
      outputTokens: 180,
      reasoningTokens: 60,
    })
  })

  it('keeps token_count as the source for older rollouts', async () => {
    const calls = await parseCalls([
      sessionMeta(),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 800, cached: 100, output: 150, reasoning: 25 },
        total: { input: 800, cached: 100, output: 150, reasoning: 25, total: 1075 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      inputTokens: 700,
      cachedInputTokens: 100,
      outputTokens: 150,
      reasoningTokens: 25,
    })
  })

  it('keeps token_count fallback when a usage record has no recognized counters', async () => {
    const calls = await parseCalls([
      sessionMeta({ timestamp: '2026-09-27T10:00:00Z' }),
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: '2026-09-27T10:00:01Z',
        payload: { response_id: 'resp-empty', usage: {} },
      }),
      tokenCount({
        timestamp: '2026-09-27T10:00:02Z',
        last: { input: 500, output: 80 },
        total: { input: 500, output: 80, total: 580 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens + calls[0]!.outputTokens).toBe(580)
  })

  it('does not switch usage sources because of a fork replay record', async () => {
    const calls = await parseCalls([
      sessionMeta({
        timestamp: '2026-09-27T10:00:00Z',
        session_id: 'sess-fork',
        forked_from_id: 'sess-parent',
      }),
      sessionMeta({ timestamp: '2026-09-27T10:00:00.500Z', session_id: 'sess-parent' }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:00:01Z',
        responseId: 'resp-replayed',
        usage: { input: 500 },
      }),
      tokenCount({
        timestamp: '2026-09-27T10:00:06Z',
        last: { input: 200, output: 40 },
        total: { input: 200, output: 40, total: 240 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens + calls[0]!.outputTokens).toBe(240)
  })

  it('counts a real fork response record before the old five-second cutoff', async () => {
    const calls = await parseCalls([
      sessionMeta({
        timestamp: '2026-09-27T10:00:10Z',
        session_id: 'sess-fork',
        forked_from_id: 'sess-parent',
      }),
      sessionMeta({ timestamp: '2026-09-27T10:00:10.050Z', session_id: 'sess-parent' }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:00:10.100Z',
        responseId: 'resp-replayed',
        usage: { input: 500 },
      }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:00:12Z',
        responseId: 'resp-real',
        usage: { input: 200, output: 40 },
      }),
      tokenCount({
        timestamp: '2026-09-27T10:00:12.100Z',
        last: { input: 200, output: 40 },
        total: { input: 200, output: 40, total: 240 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens + calls[0]!.outputTokens).toBe(240)
  })

  it('counts pre-handover token_count usage, then ignores record twins and later token_count events', async () => {
    const calls = await parseCalls([
      sessionMeta({ timestamp: '2026-09-27T10:00:00Z' }),
      tokenCount({
        timestamp: '2026-09-27T10:00:01Z',
        last: { input: 200, output: 100 },
        total: { input: 200, output: 100, total: 300 },
      }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:00:02Z',
        responseId: 'resp-handover',
        usage: { input: 400, output: 120 },
      }),
      tokenCount({
        timestamp: '2026-09-27T10:00:03Z',
        last: { input: 400, output: 120 },
        total: { input: 600, output: 220, total: 820 },
      }),
      tokenCount({
        timestamp: '2026-09-27T10:00:04Z',
        last: { input: 30, output: 10 },
        total: { input: 630, output: 230, total: 860 },
      }),
    ])

    expect(calls).toHaveLength(2)
    const total = calls.reduce((sum, call) => sum + call.inputTokens + call.cachedInputTokens + call.outputTokens + call.reasoningTokens, 0)
    expect(total).toBe(820)
  })

  it('deduplicates response records replayed by a fork while keeping the fork response', async () => {
    await writeSession(tmpDir, '2026-09-27', 'rollout-1-parent.jsonl', [
      sessionMeta({ session_id: 'sess-parent', timestamp: '2026-09-27T10:00:00Z' }),
      tokenUsageRecord({ timestamp: '2026-09-27T10:00:10Z', responseId: 'resp-shared', usage: { input: 500 } }),
    ])
    await writeSession(tmpDir, '2026-09-27', 'rollout-2-fork.jsonl', [
      sessionMeta({ session_id: 'sess-fork', forked_from_id: 'sess-parent', timestamp: '2026-09-27T10:00:30Z' }),
      tokenUsageRecord({ timestamp: '2026-09-27T10:00:40Z', responseId: 'resp-shared', usage: { input: 500 } }),
      tokenUsageRecord({ timestamp: '2026-09-27T10:00:41Z', responseId: 'resp-fork', usage: { input: 200 } }),
    ])

    const provider = createCodexProvider(tmpDir)
    const sessions = (await provider.discoverSessions()).sort((a, b) => a.path.localeCompare(b.path))
    const seenKeys = new Set<string>()
    let tokens = 0
    let calls = 0
    for (const source of sessions) {
      for await (const call of provider.createSessionParser(source, seenKeys).parse()) {
        calls++
        tokens += call.inputTokens + call.cachedInputTokens + call.outputTokens + call.reasoningTokens
      }
    }

    expect(calls).toBe(2)
    expect(tokens).toBe(700)
  })

  it('keeps usage from a response interrupted before token_count or task_complete', async () => {
    const calls = await parseCalls([
      sessionMeta({ timestamp: '2026-09-27T10:00:00Z' }),
      tokenUsageRecord({
        timestamp: '2026-09-27T10:01:00Z',
        responseId: 'resp-interrupted',
        usage: { input: 900, output: 240 },
      }),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens + calls[0]!.outputTokens).toBe(1140)
  })
})

describe('codex auto-review pricing (#1047)', () => {
  it('prices a pre-30-Jul auto-review whose prompt crosses gpt-5.4\'s above-272k tier at the tier (#1076)', async () => {
    // End-to-end through the codex provider path: the gate is keyed on the
    // provider string threaded from codex.ts, so a typo there would leave the
    // call at base rates and fail this. 400k input puts the prompt well past
    // 272,000 with no cache needed.
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-auto-review-tier.jsonl', [
      sessionMeta({ session_id: 'sess-auto-tier', model: 'codex-auto-review' }),
      userMessage('review the PR'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 400_000, output: 1_000 },
        total: { total: 401_000 },
      }),
    ])
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
    // gpt-5.4 tier (bundled): input 5e-6, output 2.25e-5 - explicit arithmetic,
    // not just self-consistency with calculateCost.
    expect(calls[0]!.costUSD).toBeCloseTo(400_000 * 5e-6 + 1_000 * 2.25e-5, 12)
    expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.4', 400_000, 1_000, 0, 0, 0, 'standard', 0, 'codex'))
    // The same call without the codex provider stays at base rates (the
    // bundle's gpt-5.4 base is 2.5e-6/1.5e-5) - the gate that keeps the
    // real Copilot billing of tests/parser.test.ts (c4) intact.
    expect(calculateCost('gpt-5.4', 400_000, 1_000, 0, 0, 0)).toBeCloseTo(400_000 * 2.5e-6 + 1_000 * 1.5e-5, 12)
  })
  it('parses auto-review as itself and prices it as GPT-5.4 before 30 Jul 2026', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-auto-review.jsonl', [
      sessionMeta({ session_id: 'sess-auto', model: 'codex-auto-review' }),
      userMessage('review the PR'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 1_000_000, output: 1_000_000 },
        total: { total: 2_000_000 },
      }),
    ])
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('codex-auto-review')
    expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.4', 1_000_000, 1_000_000, 0, 0, 0, 'standard', 0, 'codex'))
  })

  it('prices auto-review from 30 Jul 2026 as GPT-5.6 Luna', async () => {
    const filePath = await writeSession(tmpDir, '2026-07-30', 'rollout-auto-review-luna.jsonl', [
      sessionMeta({ session_id: 'sess-auto-luna', model: 'codex-auto-review' }),
      userMessage('review the PR'),
      tokenCount({
        timestamp: '2026-07-30T00:00:00Z',
        last: { input: 100_000, output: 100_000 },
        total: { total: 200_000 },
      }),
    ])
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('codex-auto-review')
    // Luna base (bundled): input 2e-7, output 1.2e-6.
    expect(calls[0]!.costUSD).toBeCloseTo(100_000 * 2e-7 + 100_000 * 1.2e-6, 12)
    expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.6-luna', 100_000, 100_000, 0, 0, 0, 'standard', 0, 'codex'))
  })

  it('prices a recorded gpt-5.6-luna as recorded, whatever the date', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-auto-review-recorded.jsonl', [
      sessionMeta({ session_id: 'sess-auto-recorded', model: 'codex-auto-review' }),
      JSON.stringify({ type: 'turn_context', timestamp: '2026-04-14T10:00:30Z', payload: { model: 'gpt-5.6-luna' } }),
      userMessage('review the PR'),
      tokenCount({
        timestamp: '2026-04-14T10:01:00Z',
        last: { input: 1_000_000, output: 1_000_000 },
        total: { total: 2_000_000 },
      }),
    ])
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('gpt-5.6-luna')
    expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.6-luna', 1_000_000, 1_000_000, 0, 0, 0, 'standard', 0, 'codex'))
  })

  it('discards a warm v11 versioned $0 exact hit so unchanged rollouts reprice', async () => {
    const cacheDir = join(tmpDir, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const prev = process.env['CODEBURN_CACHE_DIR']
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    try {
      const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-stale-auto.jsonl', [
        sessionMeta({ session_id: 'sess-stale-auto', model: 'codex-auto-review' }),
        userMessage('review the PR'),
        tokenCount({
          timestamp: '2026-04-14T10:01:00Z',
          last: { input: 1_000_000, output: 1_000_000 },
          total: { total: 2_000_000 },
        }),
      ])
      const st = await stat(filePath)
      // Main's #1075 already owns v11. A colliding v11 $0 file must not be
      // treated as current after this PR takes v12.
      expect(CODEX_CACHE_VERSION).toBeGreaterThan(11)
      await writeFile(join(cacheDir, codexCacheFileName(11)), JSON.stringify({
        version: 11,
        files: {
          [filePath]: {
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            project: 'test',
            calls: [{
              model: 'codex-auto-review',
              costUSD: 0,
              inputTokens: 1_000_000,
              outputTokens: 1_000_000,
              deduplicationKey: 'stale',
            }],
          },
        },
      }))
      clearCodexMemCaches()
      const provider = createCodexProvider(tmpDir)
      const calls: ParsedProviderCall[] = []
      for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
        calls.push(call)
      }
      expect(calls).toHaveLength(1)
      expect(calls[0]!.costUSD).toBeGreaterThan(0)
      expect(calls[0]!.costUSD).toBe(calculateCost('gpt-5.4', 1_000_000, 1_000_000, 0, 0, 0, 'standard', 0, 'codex'))
    } finally {
      clearCodexMemCaches()
      if (prev === undefined) delete process.env['CODEBURN_CACHE_DIR']
      else process.env['CODEBURN_CACHE_DIR'] = prev
    }
  })
})

// #1616: Codex's Fast speed setting bills through the priority service tier,
// which the rollout records per thread settings change
// (event_msg/thread_settings_applied -> payload.thread_settings.service_tier),
// never per call. The setting covers every turn after it in file order.
describe('codex provider - priority service tier (#1616)', () => {
  // gpt-5.4 as quoted from LiteLLM's live table: 2.5e-6 in / 15e-6 out /
  // 2.5e-7 cached read, with the priority tier exactly 2x on all three. The
  // bundled snapshot cannot carry the derived multiplier until its next routine
  // refresh, so install the live-parsed row for the duration of a test exactly
  // as fetchAndCachePricing would.
  const GPT54 = { input: 2.5e-6, output: 15e-6, cacheRead: 2.5e-7 }

  async function withLiveGpt54<T>(run: () => Promise<T>): Promise<T> {
    const snap = snapshotPricingState()
    const pricing = new Map(snap.pricing)
    const costs = parseLiteLLMEntry({
      input_cost_per_token: GPT54.input,
      output_cost_per_token: GPT54.output,
      cache_read_input_token_cost: GPT54.cacheRead,
      input_cost_per_token_priority: 5e-6,
      output_cost_per_token_priority: 30e-6,
      cache_read_input_token_cost_priority: 5e-7,
    } as never)
    if (costs) pricing.set('gpt-5.4', costs)
    restorePricingState({ ...snap, pricing })
    try {
      return await run()
    } finally {
      restorePricingState(snap)
    }
  }

  function threadSettings(tier: string | null, timestamp: string): string {
    return JSON.stringify({
      type: 'event_msg',
      timestamp,
      payload: {
        type: 'thread_settings_applied',
        // Older builds (and a settings record that predates the tier toggle)
        // carry no service_tier at all; `null` here omits the key entirely.
        thread_settings: {
          model: 'gpt-5.4',
          ...(tier === null ? {} : { service_tier: tier }),
          cwd: '/Users/test/myproject',
        },
      },
    })
  }

  async function parseCalls(lines: string[]): Promise<ParsedProviderCall[]> {
    const filePath = await writeSession(tmpDir, '2026-09-28', 'rollout-tier.jsonl', lines)
    const provider = createCodexProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
      calls.push(call)
    }
    return calls
  }

  it('prices turns under service_tier "priority" at 2x and turns after a switch back at 1x', async () => {
    // calculateCost must run inside the injected-pricing window too, so the
    // reference values are captured alongside the parse.
    const { calls, fastRef, standardRef } = await withLiveGpt54(async () => ({
      calls: await parseCalls([
        sessionMeta({ session_id: 'sess-tier', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
        threadSettings('priority', '2026-09-28T10:00:01Z'),
        userMessage('fast turn one', '2026-09-28T10:01:00Z'),
        tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
        userMessage('fast turn two', '2026-09-28T10:02:00Z'),
        tokenCount({ timestamp: '2026-09-28T10:02:30Z', last: { input: 1200, cached: 100, output: 400 }, total: { input: 2200, cached: 300, output: 900, total: 3400 } }),
        threadSettings('default', '2026-09-28T10:03:00Z'),
        userMessage('standard turn', '2026-09-28T10:04:00Z'),
        tokenCount({ timestamp: '2026-09-28T10:04:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 3200, cached: 500, output: 1400, total: 5100 } }),
      ]),
      fastRef: calculateCost('gpt-5.4', 800, 500, 0, 200, 0, 'fast', 0, 'codex'),
      standardRef: calculateCost('gpt-5.4', 800, 500, 0, 200, 0, 'standard', 0, 'codex'),
    }))

    expect(calls.map(call => call.speed)).toEqual(['fast', 'fast', 'standard'])

    // Explicit arithmetic, not self-consistency with calculateCost: the first
    // turn is 800 uncached input + 200 cached + 500 output, and the priority
    // tier doubles every published rate.
    const standard = 800 * GPT54.input + 200 * GPT54.cacheRead + 500 * GPT54.output
    expect(calls[0]!.costUSD).toBeCloseTo(standard * 2, 12)
    expect(calls[2]!.costUSD).toBeCloseTo(standard, 12)
    expect(calls[0]!.costUSD).toBe(fastRef)
    expect(calls[2]!.costUSD).toBe(standardRef)
  })

  it('accepts service_tier "fast" as an alias of "priority" (spec: a build may write the speed name)', async () => {
    // The spec's acceptance clause: `"fast"` must bill like `"priority"`. A
    // future "simplification" of speedForServiceTier to `tier === 'priority'`
    // would silently drop the alias, so pin it with the same 2x arithmetic.
    const { calls, fastRef } = await withLiveGpt54(async () => ({
      calls: await parseCalls([
        sessionMeta({ session_id: 'sess-tier-fast-alias', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
        threadSettings('fast', '2026-09-28T10:00:01Z'),
        userMessage('aliased fast turn', '2026-09-28T10:01:00Z'),
        tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
      ]),
      fastRef: calculateCost('gpt-5.4', 800, 500, 0, 200, 0, 'fast', 0, 'codex'),
    }))

    expect(calls).toHaveLength(1)
    expect(calls[0]!.speed).toBe('fast')
    const standard = 800 * GPT54.input + 200 * GPT54.cacheRead + 500 * GPT54.output
    expect(calls[0]!.costUSD).toBeCloseTo(standard * 2, 12)
    expect(calls[0]!.costUSD).toBe(fastRef)
  })

  it('treats a settings record with no service_tier as the default tier', async () => {
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-no-tier', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
      threadSettings(null, '2026-09-28T10:00:01Z'),
      userMessage('plain turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.speed).toBe('standard')
  })

  it('prices service_tier "flex" turns at the bundled flex rates, then priority at 2x', async () => {
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-flex', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
      threadSettings('flex', '2026-09-28T10:00:01Z'),
      userMessage('flex turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
      threadSettings('priority', '2026-09-28T10:02:00Z'),
      userMessage('fast turn', '2026-09-28T10:03:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:03:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 2000, cached: 400, output: 1000, total: 3400 } }),
    ])
    expect(calls.map(call => call.speed)).toEqual(['flex', 'fast'])
    // gpt-5.4 flex: $1.25 in, $0.13 cached, $7.50 out per 1M.
    expect(calls[0]!.costUSD).toBeCloseTo(800 * 1.25e-6 + 200 * 1.3e-7 + 500 * 7.5e-6, 12)
    expect(calls[1]!.costUSD).toBeCloseTo((800 * GPT54.input + 200 * GPT54.cacheRead + 500 * GPT54.output) * 2, 12)
  })

  it('prices service_tier "ultrafast" turns at the ultrafast rates', async () => {
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-ultra', model: 'gpt-6-astra', timestamp: '2026-09-28T10:00:00Z' }),
      threadSettings('ultrafast', '2026-09-28T10:00:01Z'),
      userMessage('ultrafast turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.speed).toBe('ultrafast')
    expect(calls[0]!.costUSD).toBeCloseTo(800 * 6e-5 + 200 * 6e-6 + 500 * 3e-4, 12)
  })

  it('prices a flex turn at standard when the model publishes no flex rates', async () => {
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-flex-none', model: 'gpt-5.3-codex', timestamp: '2026-09-28T10:00:00Z' }),
      threadSettings('flex', '2026-09-28T10:00:01Z'),
      userMessage('flex turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.speed).toBe('flex')
    expect(calls[0]!.costUSD).toBeCloseTo(800 * 1.75e-6 + 200 * 1.75e-7 + 500 * 14e-6, 12)
  })

  it('marks gpt-reserve turns as estimated', async () => {
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-reserve', model: 'gpt-reserve', timestamp: '2026-09-28T10:00:00Z' }),
      userMessage('reserve turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('gpt-reserve')
    expect(calls[0]!.costIsEstimated).toBe(true)
    expect(calls[0]!.costUSD).toBeGreaterThan(0)
  })

  it('reads service_tier out of an oversized thread_settings record', async () => {
    // The compact head decoder handles rollout lines past the buffer
    // threshold; service_tier sits early in the payload, so it must survive
    // that path too. The padding sits in a later field, exactly where a fat
    // permission profile or plugin list sits in a real record. The decoy
    // same-name key in an EARLIER payload field pins the depth-aware scan: a
    // naive first-match sweep of the head would read it as the tier, while
    // the full-JSON path only ever reads thread_settings.service_tier.
    const line = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-09-28T10:00:01Z',
      payload: {
        type: 'thread_settings_applied',
        editor_context: { service_tier: 'default' },
        thread_settings: {
          model: 'gpt-5.4',
          service_tier: 'priority',
          cwd: '/Users/test/myproject',
          permission_profile: 'x'.repeat(70 * 1024),
        },
      },
    })
    const calls = await parseCalls([
      sessionMeta({ session_id: 'sess-big-tier', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
      line,
      userMessage('big settings turn', '2026-09-28T10:01:00Z'),
      tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.speed).toBe('fast')
  })

  it('discards a warm v18 exact hit so priority turns reprice (#1075 pattern)', async () => {
    const cacheDir = join(tmpDir, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const prev = process.env['CODEBURN_CACHE_DIR']
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    try {
      const filePath = await writeSession(tmpDir, '2026-09-28', 'rollout-stale-tier.jsonl', [
        sessionMeta({ session_id: 'sess-stale-tier', model: 'gpt-5.4', timestamp: '2026-09-28T10:00:00Z' }),
        threadSettings('priority', '2026-09-28T10:00:01Z'),
        userMessage('fast turn', '2026-09-28T10:01:00Z'),
        tokenCount({ timestamp: '2026-09-28T10:01:30Z', last: { input: 1000, cached: 200, output: 500 }, total: { input: 1000, cached: 200, output: 500, total: 1700 } }),
      ])
      const st = await stat(filePath)
      // Main's #1618 already owns v18, and that file holds the pre-fix
      // standard-rate cost (and speed) verbatim, so it must not be served.
      expect(CODEX_CACHE_VERSION).toBeGreaterThan(18)
      const standardCost = 800 * GPT54.input + 200 * GPT54.cacheRead + 500 * GPT54.output
      await writeFile(join(cacheDir, codexCacheFileName(18)), JSON.stringify({
        version: 18,
        files: {
          [filePath]: {
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            project: 'test',
            calls: [{
              provider: 'codex',
              model: 'gpt-5.4',
              inputTokens: 800,
              outputTokens: 500,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 200,
              cachedInputTokens: 200,
              reasoningTokens: 0,
              webSearchRequests: 0,
              costUSD: standardCost,
              tools: [],
              bashCommands: [],
              timestamp: '2026-09-28T10:01:30Z',
              speed: 'standard',
              deduplicationKey: 'stale-tier',
            }],
          },
        },
      }))
      clearCodexMemCaches()

      const calls = await withLiveGpt54(() => {
        const provider = createCodexProvider(tmpDir)
        const parsed: ParsedProviderCall[] = []
        return (async () => {
          for await (const call of provider.createSessionParser({ path: filePath, project: 'test', provider: 'codex' }, new Set()).parse()) {
            parsed.push(call)
          }
          return parsed
        })()
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.speed).toBe('fast')
      expect(calls[0]!.costUSD).toBeCloseTo(standardCost * 2, 12)
    } finally {
      clearCodexMemCaches()
      if (prev === undefined) delete process.env['CODEBURN_CACHE_DIR']
      else process.env['CODEBURN_CACHE_DIR'] = prev
    }
  })
})

describe('codex provider - Zstandard-compressed rollouts', () => {
  const lines = [
    // Larger than a stream chunk, so the first line spans several decoded chunks.
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-04-14T10:00:00Z',
      payload: { cwd: '/Users/test/zst', originator: 'codex-cli', session_id: 'sess-zst', base_instructions: { text: 'x'.repeat(100_000) } },
    }),
    functionCall('exec_command'),
    tokenCount({ timestamp: '2026-04-14T10:01:00Z', last: { input: 100, output: 50 }, total: { total: 150 } }),
    tokenCount({ timestamp: '2026-04-14T10:02:00Z', last: { input: 300, cached: 100, output: 70 }, total: { total: 620 } }),
  ]

  async function writeCompressed(path: string): Promise<string> {
    await writeFile(path, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
    return path
  }

  async function parseAll(dir: string): Promise<ParsedProviderCall[]> {
    const provider = createCodexProvider(dir)
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const session of await provider.discoverSessions()) {
      for await (const call of provider.createSessionParser(session, seenKeys).parse()) calls.push(call)
    }
    return calls
  }

  it('discovers and parses a .jsonl.zst rollout exactly like the plain one', async () => {
    const plainHome = join(tmpDir, 'plain')
    const zstHome = join(tmpDir, 'zst')
    const plainPath = await writeSession(plainHome, '2026-04-14', 'rollout-2026-04-14T10-00-00-zst.jsonl', lines)
    const zstPath = await writeCompressed((await writeSession(zstHome, '2026-04-14', 'rollout-2026-04-14T10-00-00-zst.jsonl', lines)) + '.zst')
    await rm(zstPath.slice(0, -'.zst'.length))

    const sessions = await createCodexProvider(zstHome).discoverSessions()
    expect(sessions).toEqual([{ path: zstPath, project: 'Users-test-zst', provider: 'codex' }])

    const plainCalls = await parseAll(plainHome)
    expect(plainCalls).toHaveLength(2)
    expect(await parseAll(zstHome)).toEqual(plainCalls)
    expect(rolloutFileSessionId(zstPath)).toBe('sess-zst')
    expect(await readCodexThroughput(zstPath)).toEqual(await readCodexThroughput(plainPath))
  })

  it('counts a rollout present in both forms once, from the plain file', async () => {
    const plainPath = await writeSession(tmpDir, '2026-04-14', 'rollout-2026-04-14T10-00-00-zst.jsonl', lines)
    await writeCompressed(plainPath + '.zst')

    const sessions = await createCodexProvider(tmpDir).discoverSessions()
    expect(sessions.map(s => s.path)).toEqual([plainPath])
    expect(await parseAll(tmpDir)).toHaveLength(2)
  })

  it('discovers a .jsonl.zst rollout in archived_sessions', async () => {
    const archivedDir = join(tmpDir, 'archived_sessions')
    await mkdir(archivedDir, { recursive: true })
    const zstPath = await writeCompressed(join(archivedDir, 'rollout-2026-04-14T10-00-00-zst.jsonl.zst'))

    const sessions = await createCodexProvider(tmpDir).discoverSessions()
    expect(sessions).toEqual([{ path: zstPath, project: 'Users-test-zst', provider: 'codex' }])
    expect(await parseAll(tmpDir)).toHaveLength(2)
  })
})
