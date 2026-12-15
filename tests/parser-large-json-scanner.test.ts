import { describe, expect, it } from 'vitest'

import { collectToolResultMeta, compactEntry, parseApiCall, parseJsonlLine, type ToolResultMeta } from '../src/parser.js'
import type { JournalEntry } from '../src/types.js'

function largeUserLine(): string {
  return JSON.stringify({
    type: 'user',
    sessionId: 's1',
    timestamp: '2026-05-01T00:00:00Z',
    cwd: '/repo',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { data: 'x'.repeat(40_000) } },
        { type: 'text', text: 'hello ' + 'a'.repeat(3000) },
      ],
    },
  })
}

function largeAssistantLine(): string {
  return JSON.stringify({
    type: 'assistant',
    isSidechain: true,
    sessionId: 's1',
    timestamp: '2026-05-01T00:00:01Z',
    cwd: '/repo',
    message: {
      id: 'm1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'text', text: 'x'.repeat(40_000) },
        { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: '/tmp/file.ts', content: 'drop me' } },
        { type: 'tool_use', id: 'agent1', name: 'Agent', input: { subagent_type: 'reviewer', prompt: 'drop me' } },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 300,
      },
    },
  })
}

// The fields sit either side of the message that makes the line large, which
// is where a generated prompt puts them in the wild.
function largeMachineWrittenLine(): string {
  return JSON.stringify({
    isSidechain: true,
    type: 'user',
    message: { role: 'user', content: 'brief ' + 'x'.repeat(40_000) },
    timestamp: '2026-05-01T00:00:00Z',
    promptSource: 'sdk',
  })
}

describe('large JSONL compact scanner', () => {
  it('keeps the flags marking a program-written prompt', () => {
    const parsed = parseJsonlLine(largeMachineWrittenLine())
    expect(parsed?.promptSource).toBe('sdk')
    expect(parsed?.isSidechain).toBe(true)
  })

  it('extracts user text from array content without full JSON.parse', () => {
    const parsed = parseJsonlLine(largeUserLine())
    expect(parsed?.type).toBe('user')
    const content = parsed?.message?.role === 'user' ? parsed.message.content : ''
    expect(content).toBeTypeOf('string')
    expect((content as string).startsWith('hello ')).toBe(true)
    expect((content as string).length).toBe(2000)
  })

  it('extracts capped tool inputs needed by optimize', () => {
    const parsed = parseJsonlLine(Buffer.from(largeAssistantLine()))
    expect(parsed?.isSidechain).toBe(true)
    const msg = parsed?.message
    expect(msg?.role).toBe('assistant')
    if (msg?.role !== 'assistant') return
    expect(msg.usage.input_tokens).toBe(100)
    expect(msg.usage.output_tokens).toBe(20)
    expect(msg.usage.cache_read_input_tokens).toBe(300)
    expect(msg.content).toEqual([
      { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: '/tmp/file.ts' } },
      { type: 'tool_use', id: 'agent1', name: 'Agent', input: { subagent_type: 'reviewer' } },
    ])
  })

  it('extracts deferred MCP inventory from large attachment lines', () => {
    const line = JSON.stringify({
      type: 'attachment',
      sessionId: 's1',
      timestamp: '2026-05-01T00:00:02Z',
      padding: 'x'.repeat(40_000),
      attachment: {
        type: 'deferred_tools_delta',
        addedNames: ['Bash', 'mcp__svc__tool'],
      },
    })
    const parsed = parseJsonlLine(Buffer.from(line)) as Record<string, unknown>
    expect(parsed['attachment']).toEqual({
      type: 'deferred_tools_delta',
      addedNames: ['Bash', 'mcp__svc__tool'],
    })
  })
  it('stores a shell command up to 16,000 characters, the same in the normal and the large-line path', () => {
    const commit = 'cd /repo && git commit -m "feat: late in a long command"'
    const command = 'echo ' + 'y'.repeat(5_200) + ' && ' + commit + ' && echo ' + 'z'.repeat(3_800)
    const huge = 'echo ' + 'w'.repeat(40_000)
    const line = (padding: string) => JSON.stringify({
      type: 'assistant', sessionId: 's1', timestamp: '2026-05-01T00:00:01Z', cwd: '/repo',
      message: {
        id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: padding },
          { type: 'tool_use', id: 'b1', name: 'Bash', input: { command } },
          { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: huge } },
          { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/tmp/' + 'p'.repeat(3_000) } },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    })
    const inputs = (raw: string | Buffer) => {
      const msg = parseJsonlLine(raw)?.message
      return msg?.role === 'assistant' ? (msg.content as Array<{ input: Record<string, string> }>).flatMap(b => b.input ? [b.input] : []) : []
    }
    const normal = inputs(line('short'))
    const large = inputs(Buffer.from(line('x'.repeat(40_000))))

    expect(command.length).toBeGreaterThan(9_000)
    expect(command.indexOf(commit)).toBeGreaterThan(5_000)
    for (const found of [normal, large]) {
      expect(found[0]!['command']).toBe(command)
      expect(found[1]!['command']).toBe(huge.slice(0, 16_000))
      expect(found[2]!['file_path']).toHaveLength(2_000)
    }
  })

  it('keeps the commit ids, error and interrupt of a tool result, the same in the normal and the large-line path', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const line = (padding: string) => JSON.stringify({
      type: 'user', sessionId: 's1', timestamp: '2026-05-01T00:00:02Z', cwd: '/repo',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: padding, is_error: true }] },
      toolUseResult: { stdout: padding + '\n[main 0f1e2d3] feat: x\nsecret output text', stderr: '', interrupted: true, gitOperation: { commit: { sha } } },
    })
    const meta = (raw: string | Buffer) => {
      const map = new Map<string, ToolResultMeta>()
      const large: { entry?: JournalEntry } = {}
      const entry = parseJsonlLine(raw, large)!
      collectToolResultMeta(large.entry ?? entry, map)
      return map.get('b1')
    }
    const normal = meta(line('short'))
    expect(normal).toMatchObject({ commits: [sha, '0f1e2d3'], isError: true, interrupted: true })
    expect(meta(line('x'.repeat(40_000)))).toEqual(normal)
    expect(meta(Buffer.from(line('x'.repeat(40_000))))).toEqual(normal)
    expect(parseJsonlLine(Buffer.from(line('x'.repeat(40_000))))).toEqual({ type: 'user', sessionId: 's1', timestamp: '2026-05-01T00:00:02Z', cwd: '/repo' })
  })

  it('keeps the capped file path of a MultiEdit and a notebook edit, the same in the normal and the large-line path', () => {
    const long = '/tmp/' + 'p'.repeat(3_000)
    const line = (padding: string) => JSON.stringify({
      type: 'assistant', sessionId: 's1', timestamp: '2026-05-01T00:00:01Z', cwd: '/repo',
      message: {
        id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: padding },
          { type: 'tool_use', id: 'e1', name: 'MultiEdit', input: { file_path: '/repo/a.ts', edits: [{ old_string: 'drop me', new_string: 'x' }] } },
          { type: 'tool_use', id: 'n1', name: 'NotebookEdit', input: { notebook_path: '/repo/b.ipynb', new_source: 'drop me' } },
          { type: 'tool_use', id: 'e2', name: 'MultiEdit', input: { file_path: long, edits: [] } },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    })
    const files = (raw: string | Buffer) => parseApiCall(compactEntry(parseJsonlLine(raw)!))!.toolSequence!.flat().map(t => t.file)
    const expected = ['/repo/a.ts', '/repo/b.ipynb', long.slice(0, 2_000)]
    expect(files(line('short'))).toEqual(expected)
    expect(files(Buffer.from(line('x'.repeat(40_000))))).toEqual(expected)
    expect(JSON.stringify(compactEntry(parseJsonlLine(line('short'))!))).not.toContain('drop me')
  })
})
