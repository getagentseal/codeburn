import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearSessionCache, parseAllSessions } from '../../src/parser.js'
import { createGeminiProvider } from '../../src/providers/gemini.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'
import { setHome } from '../setup/home.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'gemini-provider-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

async function parseFixture(messages: unknown[]): Promise<ParsedProviderCall[]> {
  const filePath = join(tmpDir, 'session-gemini.json')
  await writeFile(filePath, JSON.stringify({
    sessionId: 'gemini-session-1',
    startTime: '2026-05-16T10:00:00.000Z',
    messages,
  }))

  const provider = createGeminiProvider()
  const calls: ParsedProviderCall[] = []
  for await (const call of provider.createSessionParser({ path: filePath, project: 'gemini-project', provider: 'gemini' }, new Set()).parse()) {
    calls.push(call)
  }
  return calls
}

describe('gemini provider', () => {
  it('emits one provider call per Gemini message with token usage', async () => {
    const calls = await parseFixture([
      {
        id: 'u1',
        timestamp: '2026-05-16T10:00:00.000Z',
        type: 'user',
        content: 'inspect the repo',
      },
      {
        id: 'g1',
        timestamp: '2026-05-16T10:00:05.000Z',
        type: 'gemini',
        content: 'reading files',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 120, cached: 20, output: 30, thoughts: 5 },
        toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'src/index.ts' } }],
      },
      {
        id: 'u2',
        timestamp: '2026-05-16T10:01:00.000Z',
        type: 'user',
        content: [{ text: 'run tests' }],
      },
      {
        id: 'g2',
        timestamp: '2026-05-16T10:01:10.000Z',
        type: 'gemini',
        content: 'running tests',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 80, cached: 10, output: 25 },
        toolCalls: [{ id: 't2', name: 'run_command', args: { command: 'npm test' } }],
      },
    ])

    expect(calls).toHaveLength(2)
    expect(calls.map(c => c.deduplicationKey)).toEqual([
      'gemini:gemini-session-1:g1',
      'gemini:gemini-session-1:g2',
    ])
    expect(calls.map(c => c.timestamp)).toEqual([
      '2026-05-16T10:00:05.000Z',
      '2026-05-16T10:01:10.000Z',
    ])
    expect(calls.map(c => c.userMessage)).toEqual(['inspect the repo', 'run tests'])
    expect(calls[0]!.inputTokens).toBe(100)
    expect(calls[0]!.cacheReadInputTokens).toBe(20)
    expect(calls[0]!.reasoningTokens).toBe(5)
    expect(calls[0]!.tools).toEqual(['Read'])
    expect(calls[1]!.inputTokens).toBe(70)
    expect(calls[1]!.cacheReadInputTokens).toBe(10)
    expect(calls[1]!.tools).toEqual(['Bash'])
    expect(calls[1]!.bashCommands).toEqual(['npm'])
  })

  it('keeps aggregate token totals when splitting a Gemini session into calls', async () => {
    const calls = await parseFixture([
      { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: 'work' },
      {
        id: 'g1',
        timestamp: '2026-05-16T10:00:05.000Z',
        type: 'gemini',
        content: 'first',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 120, cached: 20, output: 30, thoughts: 5 },
      },
      {
        id: 'g2',
        timestamp: '2026-05-16T10:00:10.000Z',
        type: 'gemini',
        content: 'second',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 80, cached: 10, output: 25, thoughts: 0 },
      },
    ])

    expect(calls).toHaveLength(2)
    expect(calls.reduce((sum, call) => sum + call.inputTokens, 0)).toBe(170)
    expect(calls.reduce((sum, call) => sum + call.cacheReadInputTokens, 0)).toBe(30)
    expect(calls.reduce((sum, call) => sum + call.outputTokens, 0)).toBe(55)
    expect(calls.reduce((sum, call) => sum + call.reasoningTokens, 0)).toBe(5)
  })

  it('skips Gemini messages without token usage', async () => {
    const calls = await parseFixture([
      { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: 'work' },
      {
        id: 'info',
        timestamp: '2026-05-16T10:00:05.000Z',
        type: 'gemini',
        content: 'tool-only notice',
        model: 'gemini-3.1-pro-preview',
      },
    ])

    expect(calls).toEqual([])
  })

  it('uses a deterministic ordinal key when Gemini message ids are missing', async () => {
    const messages = [
      { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: 'work' },
      {
        timestamp: '2026-05-16T10:00:05.000Z',
        type: 'gemini',
        content: 'first',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 10, output: 5 },
      },
      {
        timestamp: '2026-05-16T10:00:10.000Z',
        type: 'gemini',
        content: 'second',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 12, output: 6 },
      },
    ]

    const first = await parseFixture(messages)
    const second = await parseFixture(messages)

    expect(first.map(c => c.deduplicationKey)).toEqual([
      'gemini:gemini-session-1:idx-0',
      'gemini:gemini-session-1:idx-1',
    ])
    expect(second.map(c => c.deduplicationKey)).toEqual(first.map(c => c.deduplicationKey))
  })

  it('does not poison seenKeys when a Gemini message timestamp is invalid', async () => {
    const filePath = join(tmpDir, 'session-gemini.json')
    await writeFile(filePath, JSON.stringify({
      sessionId: 'gemini-session-1',
      startTime: '2026-05-16T10:00:00.000Z',
      messages: [
        { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: 'work' },
        {
          id: 'g1',
          timestamp: 'not-a-date',
          type: 'gemini',
          content: 'first',
          model: 'gemini-3.1-pro-preview',
          tokens: { input: 10, output: 5 },
        },
      ],
    }))

    const provider = createGeminiProvider()
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(
      { path: filePath, project: 'gemini-project', provider: 'gemini' },
      seenKeys,
    ).parse()) {
      calls.push(call)
    }

    expect(calls).toEqual([])
    expect(seenKeys.has('gemini:gemini-session-1:g1')).toBe(false)
  })

  // Records in the order Gemini CLI appends them: a model message with its tokens, the same message again
  // with its tool call, once more with the tool's result, then the result as a user message.
  it('reads the last copy of a JSONL message and keeps tool results in the turn of the prompt', async () => {
    const edit = { id: 'g1', timestamp: '2026-05-16T10:00:05.000Z', type: 'gemini', content: 'fixing it', thoughts: [], tokens: { input: 120, cached: 20, output: 30, thoughts: 5 }, model: 'gemini-3.1-pro-preview' }
    const run = { id: 'g2', timestamp: '2026-05-16T10:00:20.000Z', type: 'gemini', content: '', thoughts: [], tokens: { input: 200, cached: 100, output: 10 }, model: 'gemini-3.1-pro-preview' }
    const editCall = { id: 't1', name: 'replace', displayName: 'Edit', args: { file_path: 'src/index.ts' } }
    const runCall = { id: 't2', name: 'run_shell_command', displayName: 'Shell', args: { command: 'npm test' } }
    const filePath = join(tmpDir, 'session-gemini.jsonl')
    await writeFile(filePath, [
      { sessionId: 'gemini-session-1', projectHash: 'hash', startTime: '2026-05-16T10:00:00.000Z', kind: 'main' },
      { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: [{ text: 'fix the bug' }] },
      edit,
      { $set: { lastUpdated: '2026-05-16T10:00:05.000Z' } },
      { ...edit, toolCalls: [{ ...editCall, status: 'scheduled' }] },
      { ...edit, toolCalls: [{ ...editCall, status: 'success', result: [] }] },
      { id: 'u2', timestamp: '2026-05-16T10:00:10.000Z', type: 'user', content: [{ functionResponse: { id: 't1', name: 'replace', response: { output: 'ok' } } }] },
      run,
      { ...run, toolCalls: [{ ...runCall, status: 'scheduled' }] },
      { ...run, toolCalls: [{ ...runCall, status: 'success', result: [] }] },
      { id: 'u3', timestamp: '2026-05-16T10:00:30.000Z', type: 'user', content: [{ functionResponse: { id: 't2', name: 'run_shell_command', response: { output: 'ok' } } }] },
      { id: 'u4', timestamp: '2026-05-16T10:01:00.000Z', type: 'user', content: [{ text: 'thanks' }] },
      { id: 'g3', timestamp: '2026-05-16T10:01:05.000Z', type: 'gemini', content: 'done', thoughts: [], tokens: { input: 210, output: 2 }, model: 'gemini-3.1-pro-preview' },
    ].map(record => JSON.stringify(record)).join('\n') + '\n')

    const calls: ParsedProviderCall[] = []
    for await (const call of createGeminiProvider().createSessionParser({ path: filePath, project: 'gemini-project', provider: 'gemini' }, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls.map(c => c.deduplicationKey)).toEqual([
      'gemini:gemini-session-1:g1',
      'gemini:gemini-session-1:g2',
      'gemini:gemini-session-1:g3',
    ])
    expect(calls.map(c => c.tools)).toEqual([['Edit'], ['Bash'], []])
    expect(calls.map(c => c.bashCommands)).toEqual([[], ['npm'], []])
    expect(calls.map(c => c.userMessage)).toEqual(['fix the bug', 'fix the bug', 'thanks'])
    expect(calls[1]!.turnId).toBe(calls[0]!.turnId)
    expect(calls[2]!.turnId).not.toBe(calls[0]!.turnId)
    expect(calls.map(c => c.inputTokens)).toEqual([100, 100, 210])
    expect(calls.map(c => c.cacheReadInputTokens)).toEqual([20, 100, 0])
  })

  it('keeps the tokens, the model and the time of a JSONL message when a later copy comes without them', async () => {
    const paid = { id: 'g1', timestamp: '2026-05-16T10:00:05.000Z', type: 'gemini', content: 'fixing it', tokens: { input: 120, cached: 20, output: 30 }, model: 'gemini-3.1-pro-preview', toolCalls: [{ id: 't1', name: 'replace', displayName: 'Edit', args: {} }] }
    const filePath = join(tmpDir, 'session-gemini.jsonl')
    await writeFile(filePath, [
      { sessionId: 'gemini-session-1', projectHash: 'hash', startTime: '2026-05-16T10:00:00.000Z', kind: 'main' },
      { id: 'u1', timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: [{ text: 'fix the bug' }] },
      paid,
      { id: 'g1', timestamp: '2026-05-18T09:00:00.000Z', type: 'gemini', content: [{ text: 'fixing it' }], tokens: null },
      { ...paid, tokens: { input: 0, output: 0 }, model: '' },
    ].map(record => JSON.stringify(record)).join('\n') + '\n')

    const calls: ParsedProviderCall[] = []
    for await (const call of createGeminiProvider().createSessionParser({ path: filePath, project: 'gemini-project', provider: 'gemini' }, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ model: 'gemini-3.1-pro-preview', inputTokens: 100, outputTokens: 30, cacheReadInputTokens: 20, tools: ['Edit'], timestamp: '2026-05-16T10:00:05.000Z' })
  })
})

describe('gemini helper sessions', () => {
  const PARENT = '1111aaaa-0000-4000-8000-000000000001'
  const HELPER = '2222bbbb-0000-4000-8000-000000000002'
  const OLD_HELPER = '3333cccc-0000-4000-8000-000000000003'

  const session = (sessionId: string, kind: string, input: number) => [
    { sessionId, projectHash: 'hash', startTime: '2026-05-16T10:00:00.000Z', kind },
    { id: `${kind}-u1`, timestamp: '2026-05-16T10:00:00.000Z', type: 'user', content: [{ text: 'find the bug' }] },
    { id: `${kind}-g1`, timestamp: '2026-05-16T10:00:05.000Z', type: 'gemini', content: 'looking', model: 'gemini-3.1-pro-preview', tokens: { input, cached: 0, output: 10, thoughts: 0 } },
  ].map(line => JSON.stringify(line)).join('\n')

  beforeEach(async () => {
    setHome(tmpDir)
    process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
    clearSessionCache()
    const chats = join(tmpDir, '.gemini', 'tmp', 'my-project', 'chats')
    await mkdir(join(chats, PARENT), { recursive: true })
    await writeFile(join(chats, 'session-2026-05-16T10-00-1111aaaa.jsonl'), session(PARENT, 'main', 100))
    await writeFile(join(chats, PARENT, `${HELPER}.jsonl`), session(HELPER, 'subagent', 700))
    await writeFile(join(chats, PARENT, `${OLD_HELPER}.json`), JSON.stringify({ sessionId: OLD_HELPER, startTime: '2026-05-16T10:00:00.000Z', kind: 'subagent', messages: [{ id: 'old-g1', timestamp: '2026-05-16T10:00:05.000Z', type: 'gemini', model: 'gemini-3.1-pro-preview', tokens: { input: 900, cached: 0, output: 10 } }] }))
    await writeFile(join(chats, PARENT, 'session-2026-05-16T10-00-1111aaaa.jsonl'), session(PARENT, 'main', 100))
    await writeFile(join(chats, PARENT, 'notes.txt'), 'not a session')
    await writeFile(join(chats, 'logs.json'), '{}')
  })

  it('finds the sessions in the folder of the one that started them', async () => {
    const found = (await createGeminiProvider().discoverSessions()).map(source => basename(source.path)).sort()
    expect(found).toEqual([`${HELPER}.jsonl`, `${OLD_HELPER}.json`, 'session-2026-05-16T10-00-1111aaaa.jsonl'])
  })

  it('counts their tokens and ties them to that session', async () => {
    const sessions = (await parseAllSessions(undefined, 'gemini')).flatMap(project => project.sessions)
    expect(sessions.map(s => [s.sessionId, s.totalInputTokens, s.lineage]).sort()).toEqual([
      [PARENT, 100, undefined],
      [HELPER, 700, { parentSessionId: PARENT, role: 'child', evidence: 'provider-recorded' }],
      [OLD_HELPER, 900, { parentSessionId: PARENT, role: 'child', evidence: 'provider-recorded' }],
    ])
  })
})
