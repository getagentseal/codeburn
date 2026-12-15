import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { createCodexProvider, countUnifiedDiffLoc } from '../src/providers/codex.js'
import type { ParsedProviderCall } from '../src/providers/types.js'

// ── unified-diff LOC counting ──────────────────────────────────────────

describe('countUnifiedDiffLoc', () => {
  it('counts +/- content lines and ignores @@ / +++ / --- headers', () => {
    // Shape copied from a real ~/.codex patch_apply_end change (sanitized).
    const diff = '@@ -83,3 +83,3 @@\n \n-SCHEMA_VERSION = 12\n+SCHEMA_VERSION = 13\n # cap\n@@ -107,2 +107,6 @@\n \n+class NewError(AssertionError):\n+    pass\n'
    expect(countUnifiedDiffLoc(diff)).toEqual({ added: 3, removed: 1 })
  })

  it('excludes git-style file headers', () => {
    const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n'
    expect(countUnifiedDiffLoc(diff)).toEqual({ added: 1, removed: 1 })
  })

  it('returns zero for non-string input', () => {
    expect(countUnifiedDiffLoc(undefined)).toEqual({ added: 0, removed: 0 })
    expect(countUnifiedDiffLoc(null)).toEqual({ added: 0, removed: 0 })
  })
})

// ── parser-level: patch_apply_end LOC + failed-edit attribution ─────────

let tmpDir: string
beforeEach(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'codex-rich-')) })
afterEach(async () => { await rm(tmpDir, { recursive: true, force: true }) })

function line(obj: unknown): string { return JSON.stringify(obj) }

async function writeSession(dir: string, date: string, filename: string, lines: string[]): Promise<string> {
  const [year, month, day] = date.split('-')
  const sessionDir = join(dir, 'sessions', year!, month!, day!)
  await mkdir(sessionDir, { recursive: true })
  const filePath = join(sessionDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

async function parseAll(filePath: string): Promise<ParsedProviderCall[]> {
  const provider = createCodexProvider(tmpDir)
  const source = { path: filePath, project: 'test', provider: 'codex' }
  const parser = provider.createSessionParser(source, new Set())
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls
}

const patchApplyEnd = (opts: { changes: Record<string, string>; success?: boolean }) => line({
  type: 'event_msg',
  timestamp: '2026-04-14T10:00:30Z',
  payload: {
    type: 'patch_apply_end',
    success: opts.success ?? true,
    changes: Object.fromEntries(Object.entries(opts.changes).map(([f, d]) => [f, { type: 'update', unified_diff: d, move_path: null }])),
  },
})

const tokenCount = () => line({
  type: 'event_msg',
  timestamp: '2026-04-14T10:01:00Z',
  payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 }, total_token_usage: { total_tokens: 150 } } },
})

describe('codex parser - patch_apply_end capture', () => {
  it('attaches locAdded/locRemoved summed across changed files', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-loc.jsonl', [
      line({ type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { cwd: '/Users/t/p', originator: 'codex-cli', session_id: 'sx', model: 'gpt-5.3-codex' } }),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'edit files' }] } }),
      patchApplyEnd({ changes: {
        '/Users/t/p/a.ts': '@@ -1 +1,2 @@\n-old\n+new\n+extra\n',
        '/Users/t/p/b.ts': '@@ -1,2 +1 @@\n-x\n-y\n+z\n',
      } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.locAdded).toBe(3)
    expect(calls[0]!.locRemoved).toBe(3)
    expect(calls[0]!.editFailed).toBeUndefined()
  })

  it('counts a failed patch application', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fail.jsonl', [
      line({ type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { cwd: '/Users/t/p', originator: 'codex-cli', session_id: 'sy', model: 'gpt-5.3-codex' } }),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'edit' }] } }),
      patchApplyEnd({ success: false, changes: { '/Users/t/p/a.ts': '@@ -1 +1 @@\n-old\n+new\n' } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.editFailed).toBe(1)
    expect(calls[0]!.locAdded).toBe(1)
    expect(calls[0]!.locRemoved).toBe(1)
  })

  it('omits LOC fields for a turn with no patch', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-nopatch.jsonl', [
      line({ type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { cwd: '/Users/t/p', originator: 'codex-cli', session_id: 'sz', model: 'gpt-5.3-codex' } }),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.locAdded).toBeUndefined()
    expect(calls[0]!.locRemoved).toBeUndefined()
    expect(calls[0]!.editFailed).toBeUndefined()
  })
})

// ── item model: FileChange lines and McpToolCall names ───────────────────

const meta = (sessionId: string) => line({ type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { cwd: '/Users/t/p', originator: 'codex-cli', session_id: sessionId, model: 'gpt-5.3-codex' } })
const userMsg = () => line({ type: 'response_item', timestamp: '2026-04-14T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } })
const fileChange = (id: string, changes: Record<string, unknown>, status = 'completed') => line({
  type: 'event_msg',
  timestamp: '2026-04-14T10:00:31Z',
  payload: { type: 'item_completed', thread_id: 'th', turn_id: 'tu', item: { type: 'FileChange', id, changes, status, stdout: '' }, completed_at_ms: 1 },
})
const mcpItem = (id: string, server: string, tool: string, status = 'completed') => line({
  type: 'event_msg',
  timestamp: '2026-04-14T10:00:31Z',
  payload: {
    type: 'item_completed', thread_id: 'th', turn_id: 'tu',
    item: { type: 'McpToolCall', id, server, tool, arguments: { q: 'x' }, status, result: { content: [{ type: 'text', text: 'ok' }], isError: status === 'failed' }, duration: { secs: 0, nanos: 5000000 } },
  },
})
const mcpFunctionCall = (callId: string, namespace: string, name: string) => line({
  type: 'response_item',
  timestamp: '2026-04-14T10:00:20Z',
  payload: { type: 'function_call', name, namespace, arguments: '{"q":"x"}', call_id: callId },
})

describe('codex parser - item_completed FileChange lines', () => {
  it('counts added and removed lines for add, update and delete', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fc.jsonl', [
      meta('fc1'), userMsg(),
      fileChange('call_a', {
        '/Users/t/p/new.ts': { type: 'add', content: 'a\nb\nc\n' },
        '/Users/t/p/mod.ts': { type: 'update', unified_diff: '@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n+more\n', move_path: null },
        '/Users/t/p/gone.ts': { type: 'delete', content: 'x\ny\n' },
      }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.locAdded).toBe(5)
    expect(calls[0]!.locRemoved).toBe(3)
    expect(calls[0]!.editFailed).toBeUndefined()
  })

  it('counts a file without a trailing newline and an empty file', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fc-nl.jsonl', [
      meta('fc2'), userMsg(),
      fileChange('call_b', { '/Users/t/p/a.ts': { type: 'add', content: 'one\ntwo' }, '/Users/t/p/e.ts': { type: 'add', content: '' } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.locAdded).toBe(2)
    expect(calls[0]!.locRemoved).toBeUndefined()
  })

  it('counts a failed change as a failed edit with no lines', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fc-fail.jsonl', [
      meta('fc3'), userMsg(),
      fileChange('call_c', { '/Users/t/p/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n', move_path: null } }, 'failed'),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.editFailed).toBe(1)
    expect(calls[0]!.locAdded).toBeUndefined()
    expect(calls[0]!.locRemoved).toBeUndefined()
  })

  it('counts lines once when patch_apply_end and the item record the same call', async () => {
    const diff = '@@ -1 +1,2 @@\n-old\n+new\n+extra\n'
    const patch = JSON.parse(patchApplyEnd({ changes: { '/Users/t/p/a.ts': diff } }))
    patch.payload.call_id = 'call_d'
    const item = fileChange('call_d', { '/Users/t/p/a.ts': { type: 'update', unified_diff: diff, move_path: null } })
    for (const order of [[line(patch), item], [item, line(patch)]]) {
      const filePath = await writeSession(tmpDir, '2026-04-14', `rollout-fc-both-${order[0] === item}.jsonl`, [meta(`fc4${order[0] === item}`), userMsg(), ...order, tokenCount()])
      const calls = await parseAll(filePath)
      expect(calls[0]!.locAdded).toBe(2)
      expect(calls[0]!.locRemoved).toBe(1)
    }
  })

  it('adds no tool for the item: the apply_patch call already counts the edit', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fc-tool.jsonl', [
      meta('fc5'), userMsg(),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:20Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_e', name: 'apply_patch', input: '*** Begin Patch' } }),
      fileChange('call_e', { '/Users/t/p/a.ts': { type: 'add', content: 'x\n' } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.tools).toEqual(['Edit'])
    expect(calls[0]!.locAdded).toBe(1)
  })

  it('reads lines from an item line larger than the compact-decode threshold', async () => {
    const content = 'line of text\n'.repeat(4000)
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-fc-big.jsonl', [
      meta('fc6'), userMsg(),
      fileChange('call_f', { '/Users/t/p/big.ts': { type: 'add', content } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.locAdded).toBe(4000)
  })
})

describe('codex parser - MCP calls from the item model', () => {
  it('names an McpToolCall item with no call record of its own', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-item.jsonl', [
      meta('m1'), userMsg(), mcpItem('exec-1', 'docs', 'search'), tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.tools).toEqual(['mcp__docs__search'])
  })

  it('names a namespaced function_call once, with or without the trailing separator', async () => {
    for (const namespace of ['mcp__docs__', 'mcp__docs']) {
      const filePath = await writeSession(tmpDir, '2026-04-14', `rollout-mcp-fc-${namespace.length}.jsonl`, [
        meta(`m2${namespace.length}`), userMsg(), mcpFunctionCall('call_m', namespace, 'search'), tokenCount(), mcpItem('call_m', 'docs', 'search'),
        line({ type: 'event_msg', timestamp: '2026-04-14T10:02:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, total_token_usage: { total_tokens: 165 } } } }),
      ])
      const calls = await parseAll(filePath)
      expect(calls.flatMap(c => c.tools)).toEqual(['mcp__docs__search'])
    }
  })

  it('names a call once when mcp_tool_call_end and the item record it', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-end.jsonl', [
      meta('m3'), userMsg(),
      line({ type: 'event_msg', timestamp: '2026-04-14T10:00:30Z', payload: { type: 'mcp_tool_call_end', call_id: 'call_n', invocation: { server: 'docs', tool: 'search' }, duration: { secs: 0, nanos: 0 } } }),
      mcpItem('call_n', 'docs', 'search'),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.tools).toEqual(['mcp__docs__search'])
  })

  it('names an MCP item and a namespaced call whose lines exceed the compact-decode threshold', async () => {
    const big = 'y'.repeat(40 * 1024)
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-big.jsonl', [
      meta('m4'), userMsg(),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:20Z', payload: { type: 'function_call', name: 'search', namespace: 'mcp__docs__', arguments: JSON.stringify({ call_id: 'decoy', q: big }), call_id: 'call_o' } }),
      line({ type: 'event_msg', timestamp: '2026-04-14T10:00:31Z', payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'call_o', server: 'docs', tool: 'search', arguments: { q: big }, status: 'completed' } } }),
      line({ type: 'event_msg', timestamp: '2026-04-14T10:00:32Z', payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-2', server: 'web', tool: 'fetch', arguments: { q: big }, status: 'completed' } } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.tools).toEqual(['mcp__docs__search', 'mcp__web__fetch'])
  })

  it('leaves a function_call without an MCP namespace as it was', async () => {
    const filePath = await writeSession(tmpDir, '2026-04-14', 'rollout-mcp-none.jsonl', [
      meta('m5'), userMsg(),
      line({ type: 'response_item', timestamp: '2026-04-14T10:00:20Z', payload: { type: 'function_call', name: 'exec_command', namespace: 'functions', arguments: '{"cmd":"ls"}', call_id: 'call_p' } }),
      tokenCount(),
    ])
    const calls = await parseAll(filePath)
    expect(calls[0]!.tools).toEqual(['Bash'])
  })
})
