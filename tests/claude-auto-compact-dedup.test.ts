import { afterEach, describe, expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { clearSessionCache as clearParsed, dedupeStreamingMessageIds, parseAllSessions, parseApiCall, parseJsonlLine } from '../src/parser.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import { computeSessionUsage, emptyCache } from '../src/guard/usage.js'
import type { DateRange, JournalEntry } from '../src/types.js'
import { setHome } from './setup/home.js'

const CLEANUP_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CONFIG_DIRS',
  'CODEBURN_DESKTOP_SESSIONS_DIR',
  'CODEBURN_CACHE_DIR',
  'CODEBURN_PARSE_WORKERS',
] as const

const RANGE: DateRange = {
  start: new Date('2026-07-10T00:00:00.000Z'),
  end: new Date('2026-07-10T23:59:59.999Z'),
}

// What a new process starts with: only the files on disk.
function clearSessionCache(): void {
  clearParsed()
  clearLoadCacheMemo()
  clearShardMemo()
}

function userLine(ts: string, text: string, cwd = '/tmp/compact-proj', branch?: string): string {
  return JSON.stringify({
    type: 'user',
    sessionId: 'sess-compact',
    timestamp: ts,
    cwd,
    ...(branch ? { gitBranch: branch } : {}),
    message: { role: 'user', content: text },
  })
}

function assistantLine(
  id: string,
  ts: string,
  usage: Record<string, unknown>,
  opts: { sessionId?: string; cwd?: string; branch?: string; content?: Array<Record<string, unknown>> } = {},
): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: opts.sessionId ?? 'sess-compact',
    timestamp: ts,
    cwd: opts.cwd ?? '/tmp/compact-proj',
    ...(opts.branch ? { gitBranch: opts.branch } : {}),
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: opts.content ?? [{ type: 'text', text: 'done' }],
      usage,
    },
  })
}

const ORIGINAL_USAGE = {
  input_tokens: 120,
  output_tokens: 480,
  cache_creation_input_tokens: 2_000,
  cache_read_input_tokens: 294_000,
  cache_creation: {
    ephemeral_5m_input_tokens: 0,
    ephemeral_1h_input_tokens: 2_000,
  },
}

// Auto-compact copy: all four top-level counters zeroed, only 1h nested field set.
const AUTO_COMPACT_ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: {
    ephemeral_1h_input_tokens: 2_000,
  },
}

async function withTempClaudeEnv(fn: (ctx: { projectDir: string; cacheDir: string }) => Promise<void>): Promise<void> {
  const prevEnv = new Map<string, string | undefined>()
  for (const k of CLEANUP_ENV_KEYS) prevEnv.set(k, process.env[k])
  const home = await mkdtemp(join(tmpdir(), 'codeburn-compact-home-'))
  const cacheDir = await mkdtemp(join(tmpdir(), 'codeburn-compact-cache-'))
  try {
    setHome(home)
    const claudeDir = join(home, '.claude')
    const projectDir = join(claudeDir, 'projects', 'compact-proj')
    await mkdir(projectDir, { recursive: true })
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir
    delete process.env['CLAUDE_CONFIG_DIRS']
    delete process.env['CODEBURN_DESKTOP_SESSIONS_DIR']
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    delete process.env['CODEBURN_PARSE_WORKERS']
    clearSessionCache()
    await fn({ projectDir, cacheDir })
  } finally {
    clearSessionCache()
    for (const k of CLEANUP_ENV_KEYS) {
      const v = prevEnv.get(k)
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(home, { recursive: true, force: true })
    await rm(cacheDir, { recursive: true, force: true })
  }
}

describe('Claude auto-compact zero-usage dedup (#1992)', () => {
  afterEach(() => clearSessionCache())

  it('keeps the original record over an auto-compact copy inside one file in both orders', () => {
    const orig = parseJsonlLine(assistantLine('msg-1', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE, {
      content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/a.ts' } }],
    }))!
    const compact1h = parseJsonlLine(assistantLine('msg-1', '2026-07-10T10:01:00.000Z', AUTO_COMPACT_ZERO_USAGE, {
      content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/a.ts' } }],
    }))!
    const compact5m = parseJsonlLine(assistantLine('msg-1', '2026-07-10T10:01:00.000Z', {
      ...AUTO_COMPACT_ZERO_USAGE,
      cache_creation: { ephemeral_5m_input_tokens: 2_000 },
    }))!

    for (const pair of [
      [orig, compact1h],
      [compact1h, orig],
      [orig, compact5m],
      [compact5m, orig],
    ] as JournalEntry[][]) {
      const deduped = dedupeStreamingMessageIds(pair)
      expect(deduped).toHaveLength(1)
      const call = parseApiCall(deduped[0]!)
      expect(call).not.toBeNull()
      expect(call!.usage.inputTokens).toBe(120)
      expect(call!.usage.outputTokens).toBe(480)
      expect(call!.usage.cacheCreationInputTokens).toBe(2_000)
      expect(call!.usage.cacheReadInputTokens).toBe(294_000)
    }
  })

  it('prefers non-zero top-level usage even when a zeroed copy carries larger ephemeral_1h', () => {
    const smallOrig = parseJsonlLine(assistantLine('msg-small', '2026-07-10T10:00:01.000Z', {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 500,
    }))!
    const inflatedCompact = parseJsonlLine(assistantLine('msg-small', '2026-07-10T10:01:00.000Z', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_1h_input_tokens: 5_000 },
    }))!

    for (const pair of [[smallOrig, inflatedCompact], [inflatedCompact, smallOrig]]) {
      const call = parseApiCall(dedupeStreamingMessageIds(pair)[0]!)!
      expect(call.usage.inputTokens).toBe(100)
      expect(call.usage.outputTokens).toBe(50)
      expect(call.usage.cacheReadInputTokens).toBe(500)
    }
  })

  it('keeps the original record inside one transcript file via parseAllSessions in both orders', async () => {
    for (const order of ['orig-first', 'compact-first'] as const) {
      await withTempClaudeEnv(async ({ projectDir }) => {
        const u = userLine('2026-07-10T10:00:00.000Z', 'fix bug')
        const aOrig = assistantLine('msg-1', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE)
        const aCompact = assistantLine('msg-1', '2026-07-10T10:01:00.000Z', AUTO_COMPACT_ZERO_USAGE)
        const lines = order === 'orig-first' ? [u, aOrig, aCompact] : [u, aCompact, aOrig]
        await writeFile(join(projectDir, 'sess.jsonl'), lines.join('\n') + '\n')

        const projects = await parseAllSessions(RANGE, 'claude')
        expect(projects).toHaveLength(1)
        expect(projects[0]!.totalApiCalls).toBe(1)
        const sess = projects[0]!.sessions[0]!
        expect(sess.totalInputTokens).toBe(120)
        expect(sess.totalOutputTokens).toBe(480)
        expect(sess.totalCacheReadTokens).toBe(294_000)
        expect(sess.totalCacheWriteTokens).toBe(2_000)
      })
    }
  })

  it('keeps the record with usage across two files regardless of file discovery order and with workers', async () => {
    for (const compactFirst of [false, true]) {
      for (const workers of [undefined, '2']) {
        await withTempClaudeEnv(async ({ projectDir }) => {
          if (workers) process.env['CODEBURN_PARSE_WORKERS'] = workers
          const origPath = join(projectDir, compactFirst ? '02-orig.jsonl' : '01-orig.jsonl')
          const compactPath = join(projectDir, compactFirst ? '01-compact.jsonl' : '02-compact.jsonl')

          await writeFile(origPath, [
            userLine('2026-07-10T10:00:00.000Z', 'first task'),
            assistantLine('msg-shared', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE, { sessionId: 'sess-orig' }),
          ].join('\n') + '\n')

          // Include a second unique turn in the compact file to ensure gitBranch/cwd carry survives stripping.
          await writeFile(compactPath, [
            userLine('2026-07-10T10:01:00.000Z', 'compact replay', '/tmp/compact-other', 'feat/compact'),
            assistantLine('msg-shared', '2026-07-10T10:01:01.000Z', AUTO_COMPACT_ZERO_USAGE, {
              sessionId: 'sess-compact',
              cwd: '/tmp/compact-other',
              branch: 'feat/compact',
            }),
            userLine('2026-07-10T10:02:00.000Z', 'follow-up after compact', '/tmp/compact-other', 'feat/compact'),
            assistantLine('msg-unique', '2026-07-10T10:02:01.000Z', {
              input_tokens: 10,
              output_tokens: 20,
              cache_read_input_tokens: 0,
            }, {
              sessionId: 'sess-compact',
              cwd: '/tmp/compact-other',
              branch: 'feat/compact',
            }),
          ].join('\n') + '\n')

          const projects = await parseAllSessions(RANGE, 'claude')
          const allCalls = projects.flatMap(p => p.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls)))
          expect(allCalls).toHaveLength(2)

          const shared = allCalls.find(c => c.deduplicationKey === 'msg-shared')!
          expect(shared.usage.inputTokens).toBe(120)
          expect(shared.usage.outputTokens).toBe(480)
          expect(shared.usage.cacheReadInputTokens).toBe(294_000)

          const followUpTurn = projects.flatMap(p => p.sessions).find(s => s.sessionId === '01-compact' || s.sessionId === '02-compact')?.turns[0]
          expect(followUpTurn?.gitBranch).toBe('feat/compact')

          // Warm cache run must produce the exact same totals without double counting.
          clearSessionCache()
          const warm = await parseAllSessions(RANGE, 'claude')
          expect(warm.reduce((n, p) => n + p.totalApiCalls, 0)).toBe(2)
          expect(warm.reduce((n, p) => n + p.totalCostUSD, 0)).toBeCloseTo(
            projects.reduce((n, p) => n + p.totalCostUSD, 0),
            10,
          )
        })
      }
    }
  })

  it('counts the original when it arrives after the file with the copy was cached', async () => {
    await withTempClaudeEnv(async ({ projectDir }) => {
      const compactPath = join(projectDir, '01-compact.jsonl')
      await writeFile(compactPath, [
        userLine('2026-07-10T10:01:00.000Z', 'compact replay'),
        assistantLine('msg-late', '2026-07-10T10:01:01.000Z', AUTO_COMPACT_ZERO_USAGE),
      ].join('\n') + '\n')

      // Alone, the copy says nothing about what the message used.
      expect(await parseAllSessions(RANGE, 'claude')).toEqual([])

      // Later, the file containing the full original usage appears.
      const origPath = join(projectDir, '02-orig.jsonl')
      await writeFile(origPath, [
        userLine('2026-07-10T10:00:00.000Z', 'original session'),
        assistantLine('msg-late', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE),
      ].join('\n') + '\n')

      clearSessionCache()
      const secondPass = await parseAllSessions(RANGE, 'claude')
      expect(secondPass).toHaveLength(1)
      expect(secondPass[0]!.totalApiCalls).toBe(1)
      expect(secondPass[0]!.sessions[0]!.totalCacheReadTokens).toBe(294_000)

      clearSessionCache()
      const thirdPass = await parseAllSessions(RANGE, 'claude')
      expect(thirdPass[0]!.totalApiCalls).toBe(1)
      expect(thirdPass[0]!.sessions[0]!.totalCacheReadTokens).toBe(294_000)
    })
  })

  it('counts a resumed message once after the copy lands on a saved session while the older one is out of range', async () => {
    await withTempClaudeEnv(async ({ projectDir }) => {
      const load = async (range: DateRange) => {
        clearSessionCache()
        return parseAllSessions(range, 'claude')
      }
      const wide: DateRange = { start: new Date('2026-01-01T00:00:00.000Z'), end: RANGE.end }
      const old = [userLine('2026-05-10T10:00:00.000Z', 'old'), assistantLine('msg-old', '2026-05-10T10:00:01.000Z', ORIGINAL_USAGE)]
      await writeFile(join(projectDir, '1-old.jsonl'), old.join('\n') + '\n')
      await load(wide)

      const resumed = join(projectDir, '2-resumed.jsonl')
      await writeFile(resumed, [...old, userLine('2026-07-10T10:00:00.000Z', 'new'), assistantLine('msg-new', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE)].join('\n') + '\n')
      await load(RANGE)
      await appendFile(resumed, assistantLine('msg-new', '2026-07-10T10:01:00.000Z', AUTO_COMPACT_ZERO_USAGE) + '\n')
      await load(RANGE)

      expect((await load(wide)).reduce((sum, p) => sum + p.totalApiCalls, 0)).toBe(2)
    })
  })

  it('keeps the failure of a saved tool call when its result and the copy arrive together', async () => {
    await withTempClaudeEnv(async ({ projectDir }) => {
      const bash = { content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } }] }
      const result = JSON.stringify({
        type: 'user',
        sessionId: 'sess-compact',
        timestamp: '2026-07-10T10:00:30.000Z',
        cwd: '/tmp/compact-proj',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: true, content: 'failed' }] },
      })
      for (const order of ['result-first', 'copy-first']) {
        const file = join(projectDir, `${order}.jsonl`)
        const run = assistantLine(`msg-${order}`, '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE, bash)
        const copy = assistantLine(`msg-${order}`, '2026-07-10T10:01:00.000Z', AUTO_COMPACT_ZERO_USAGE, bash)
        await writeFile(file, [userLine('2026-07-10T10:00:00.000Z', 'run the tests'), run].join('\n') + '\n')
        clearSessionCache()
        await parseAllSessions(RANGE, 'claude')
        await appendFile(file, (order === 'result-first' ? [result, copy] : [copy, result]).join('\n') + '\n')
        clearSessionCache()
        const session = (await parseAllSessions(RANGE, 'claude'))[0]!.sessions.find(s => s.sessionId === order)!
        expect(session.turns.flatMap(t => t.assistantCalls).map(c => c.toolErrors)).toEqual([1])
      }
    })
  })

  it('still counts a call that records no tokens at all', () => {
    const row = parseJsonlLine(assistantLine('msg-none', '2026-07-10T10:00:01.000Z', {
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    }))!
    expect(dedupeStreamingMessageIds([row])).toEqual([row])
  })

  it('preserves guard session cost when an auto-compact zero-usage copy follows the original', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-guard-compact-'))
    try {
      const origOnly = join(dir, 'orig.jsonl')
      const withCompact = join(dir, 'with-compact.jsonl')
      const aOrig = assistantLine('msg-g', '2026-07-10T10:00:01.000Z', ORIGINAL_USAGE)
      const aCompact = assistantLine('msg-g', '2026-07-10T10:01:00.000Z', AUTO_COMPACT_ZERO_USAGE)
      await writeFile(origOnly, aOrig + '\n', 'utf-8')
      await writeFile(withCompact, aOrig + '\n' + aCompact + '\n', 'utf-8')

      const expected = (await computeSessionUsage(emptyCache('s1'), origOnly)).cache.costUSD
      const actual = (await computeSessionUsage(emptyCache('s2'), withCompact)).cache.costUSD
      expect(expected).toBeGreaterThan(0)
      expect(actual).toBeCloseTo(expected, 10)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
