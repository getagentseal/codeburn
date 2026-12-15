import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  collectSessionMeta,
  collectToolResultMeta,
  compactEntry,
  dedupeStreamingMessageIds,
  emptySessionMeta,
  extractMcpInventory,
  groupIntoTurns,
  isApiRequestLine,
  parseClaudeFileFull,
  parsedTurnsToCachedTurns,
  parseJsonlLine,
  type ToolResultMeta,
} from '../src/parser.js'
import type { JournalEntry } from '../src/types.js'

const SID = 'skip-session'
const big = (n: number): string => 'z'.repeat(n)

function userLine(text: string, ts: string): string {
  return JSON.stringify({ parentUuid: null, type: 'user', sessionId: SID, timestamp: ts, cwd: '/repo', gitBranch: 'main', message: { role: 'user', content: text } })
}

function assistantLine(id: string, ts: string, pad = 0): string {
  return JSON.stringify({
    parentUuid: 'p', isSidechain: false, cwd: '/repo', sessionId: SID, version: '2.1.400', gitBranch: 'main',
    message: {
      model: 'claude-sonnet-4-5', id, type: 'message', role: 'assistant',
      content: [{ type: 'text', text: big(pad) }, { type: 'tool_use', id: `tu-${id}`, name: 'Bash', input: { command: 'git status' } }],
      stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 },
    },
    type: 'assistant', uuid: `u-${id}`, timestamp: ts,
  })
}

function toolResultLine(id: string, ts: string): string {
  return JSON.stringify({ type: 'user', sessionId: SID, timestamp: ts, cwd: '/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${id}`, content: 'ok', is_error: true }] }, toolUseResult: { stdout: 'ok', interrupted: true } })
}

// Shapes as Claude Code writes them, including a blob whose inner message is an
// assistant turn with tool use, and a replayed tool result.
function apiRequestLines(pad: number): string[] {
  return [
    JSON.stringify({ type: 'api-request', sessionId: SID, id: 'req-1', timestamp: '2026-05-01T00:00:02Z', version: '2.1.400', querySource: 'repl_main_thread', shapeHash: 'h', params: { model: 'claude-sonnet-4-5', max_tokens: 100 }, base: big(pad), keep: 1, tail: [], cacheControl: {}, requestDigest: 'd' }),
    JSON.stringify({ type: 'api-request-blob', sessionId: SID, hash: 'b1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-replayed', name: 'Bash', input: { command: 'git commit -m x' } }, { type: 'text', text: big(pad) }] } }),
    JSON.stringify({ type: 'api-request-blob', sessionId: SID, agentId: 'a1', hash: 'b2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-a', content: big(pad), is_error: true }, { type: 'text', text: 'replayed prompt' }] } }),
    JSON.stringify({ type: 'api-request-blob', sessionId: SID, hash: 'b3', message: { role: 'system', content: big(pad) } }),
    JSON.stringify({ type: 'api-request-shape', sessionId: SID, shapeHash: 'h', timestamp: '2026-05-01T00:00:02Z', version: '2.1.400', shape: { tools: [big(pad)] } }),
  ]
}

describe('api-request line skip', () => {
  it('recognizes only a line whose own first key is one of the three kinds', () => {
    for (const line of apiRequestLines(10)) expect(isApiRequestLine(line)).toBe(true)
    for (const line of [
      assistantLine('m', '2026-05-01T00:00:00Z'),
      '{"message":{"type":"api-request","role":"user"},"type":"user"}',
      '{"type":"api-request-route","sessionId":"s"}',
      '{"type":"api-requests","sessionId":"s"}',
      '{"type":"api-request"}',
      ' {"type":"api-request","sessionId":"s"}',
      '{ "type":"api-request","sessionId":"s"}',
      '{"type": "api-request","sessionId":"s"}',
      '{"type":"api-request\\u0000","sessionId":"s"}',
      userLine('{"type":"api-request",', '2026-05-01T00:00:00Z'),
    ]) expect(isApiRequestLine(line)).toBe(false)
  })

  it('no consumer of parsed entries reads a skipped kind', () => {
    const base = [
      userLine('build it', '2026-05-01T00:00:00Z'),
      assistantLine('m1', '2026-05-01T00:00:01Z'),
      toolResultLine('m1', '2026-05-01T00:00:03Z'),
      assistantLine('m2', '2026-05-01T00:00:04Z'),
    ]
    const withRequests = [base[0]!, ...apiRequestLines(40_000), base[1]!, ...apiRequestLines(10), base[2]!, ...apiRequestLines(40_000), base[3]!]
    const run = (lines: string[]) => {
      const toolResultMeta = new Map<string, ToolResultMeta>()
      const sessionMeta = emptySessionMeta()
      const entries: JournalEntry[] = []
      for (const line of lines) {
        for (const form of [line, Buffer.from(line)]) {
          const large: { entry?: JournalEntry } = {}
          const entry = parseJsonlLine(form, large)
          expect(entry).not.toBeNull()
          if (form === line) continue
          collectToolResultMeta(large.entry ?? entry!, toolResultMeta)
          collectSessionMeta(entry!, sessionMeta)
          entries.push(compactEntry(entry!))
        }
      }
      const turns = parsedTurnsToCachedTurns(groupIntoTurns(dedupeStreamingMessageIds(entries), new Set(), toolResultMeta))
      return { turns, toolResultMeta: [...toolResultMeta], sessionMeta, mcp: extractMcpInventory(entries), cwds: entries.filter(e => e.cwd).map(e => e.cwd) }
    }
    expect(run(withRequests)).toStrictEqual(run(base))
  })

  let dir: string
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'codeburn-api-skip-')) })
  afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

  const parseFile = async (name: string, lines: string[], end = '\n') => {
    const path = join(dir, name)
    await writeFile(path, lines.join('\n') + end)
    const parsed = await parseClaudeFileFull(path, new Set())
    return parsed && { ...parsed, lastCompleteLineOffset: 0 }
  }

  it('a file reads the same with its api-request lines as without them, small and large', async () => {
    const base = [
      userLine('build it', '2026-05-01T00:00:00Z'),
      assistantLine('m1', '2026-05-01T00:00:01Z', 40_000),
      toolResultLine('m1', '2026-05-01T00:00:03Z'),
      assistantLine('m2', '2026-05-01T00:00:04Z'),
    ]
    const withRequests = [...apiRequestLines(40_000), base[0]!, ...apiRequestLines(10), base[1]!, base[2]!, ...apiRequestLines(200_000), base[3]!, ...apiRequestLines(40_000)]
    const without = await parseFile('without.jsonl', base)
    expect(without?.turns.length).toBe(1)
    expect(await parseFile('with.jsonl', withRequests)).toStrictEqual(without)
    expect(await parseFile('with-open-end.jsonl', withRequests, '')).toStrictEqual(without)
  })

  it('a file of only api-request lines still yields a parse, and one of only a cut line still yields none', async () => {
    const only = await parseFile('only.jsonl', apiRequestLines(40_000))
    expect(only).not.toBeNull()
    expect(only?.turns).toEqual([])
    const whole = apiRequestLines(40_000)[0]!
    const cut = whole.slice(0, whole.length - 10)
    expect(await parseFile('cut-large.jsonl', [cut], '')).toBeNull()
    expect(await parseFile('cut-small.jsonl', [cut.slice(0, 500)], '')).toBeNull()
  })
})
