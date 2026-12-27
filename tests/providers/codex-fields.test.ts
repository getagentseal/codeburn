// Codex fields: how each tool step ended, how long it ran, the lines an edit
// changed, the session's branch, compactions, limit hits, helper runs and the
// client. None of it may move calls, tokens or cost.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

import { clearCodexMemCaches, flushCodexCache, withCodexCacheDirectory } from '../../src/codex-cache.js'
import { createCodexProvider } from '../../src/providers/codex.js'
import { codexArgvCommand, codexFileChangeLines, codexFolderPath, codexOutputOutcome, codexPromptTitle } from '../../src/codex-steps.js'
import { redact } from '../../src/secret-mask.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-fields-'))
  clock = 0
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

const T0 = Date.UTC(2026, 9, 1, 10, 0, 0)
let clock = 0
const at = () => new Date(T0 + 1000 * clock++).toISOString()

function meta(sessionId = 'sess-1', extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'session_meta', timestamp: at(),
    payload: { id: sessionId, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
}
const taskStarted = (turnId: string) => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'task_started', turn_id: turnId } })
const taskComplete = (turnId: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', turn_id: turnId, ...extra },
})
const user = (text: string) => JSON.stringify({
  type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
})
let resp = 0
const usage = (input = 100, output = 20) => JSON.stringify({
  type: 'token_usage_record', timestamp: at(),
  payload: { response_id: `resp-${++resp}`, usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } },
})
const fnCall = (name: string, callId: string, args: unknown = {}, namespace?: string) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'function_call', name, ...(namespace ? { namespace } : {}), call_id: callId, arguments: JSON.stringify(args) },
})
const fnOut = (callId: string, output: string) => JSON.stringify({
  type: 'response_item', timestamp: at(), payload: { type: 'function_call_output', call_id: callId, output },
})
const customCall = (name: string, callId: string, input: string) => JSON.stringify({
  type: 'response_item', timestamp: at(), payload: { type: 'custom_tool_call', name, call_id: callId, input },
})
const customOut = (callId: string, output: unknown) => JSON.stringify({
  type: 'response_item', timestamp: at(), payload: { type: 'custom_tool_call_output', call_id: callId, output },
})
const item = (it: Record<string, unknown>) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: it },
})
const tokenCount = (rateLimits: Record<string, unknown>) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: null, rate_limits: rateLimits },
})
const exited = (code: number, body = 'done') => `Chunk ID: a1\nWall time: 0.2 seconds\nProcess exited with code ${code}\nOriginal token count: 3\nOutput:\n${body}`
const running = (id: number) => `Chunk ID: a2\nWall time: 1.0 seconds\nProcess running with session ID ${id}\nOriginal token count: 3\nOutput:\nstarted`

// Named by the thread id, as Codex names rollouts, so a child finds its parent.
async function writeRollout(name: string, lines: string[]): Promise<string> {
  const dir = join(tmpDir, 'sessions', '2026', '10', '01')
  await mkdir(dir, { recursive: true })
  const first = JSON.parse(lines[0] ?? '{}') as { type?: string; payload?: { id?: string; session_id?: string } }
  const threadId = first.type === 'session_meta' ? first.payload?.id ?? first.payload?.session_id : undefined
  const path = join(dir, `rollout-2026-10-01T10-00-00-${threadId ?? name}.jsonl`)
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

async function parseAll(cacheDir = join(tmpDir, 'cache')): Promise<ParsedProviderCall[]> {
  clearCodexMemCaches()
  return withCodexCacheDirectory(cacheDir, async () => {
    const provider = createCodexProvider(tmpDir)
    const sources = (await provider.discoverSessions()).sort((a, b) => a.path.localeCompare(b.path))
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

const money = (calls: ParsedProviderCall[]) => calls.map(c => [c.deduplicationKey, c.inputTokens, c.outputTokens, c.cachedInputTokens, c.costUSD])

describe('codex output outcome', () => {
  it('reads the status lines before Output only', () => {
    expect(codexOutputOutcome(exited(2))).toEqual({ exitCode: 2 })
    expect(codexOutputOutcome(exited(0, 'Process exited with code 9'))).toEqual({ exitCode: 0 })
    expect(codexOutputOutcome(running(77))).toEqual({ running: '77' })
    expect(codexOutputOutcome('Chunk ID: a\nOutput:\nProcess exited with code 3')).toEqual({})
    expect(codexOutputOutcome('Exit code: 1\nWall time: 0 seconds\nOutput:\nno')).toEqual({ exitCode: 1 })
    expect(codexOutputOutcome('{"output":"x","metadata":{"exit_code":1,"duration_seconds":0.1}}')).toEqual({ exitCode: 1 })
    expect(codexOutputOutcome('aborted by user after 3.0s')).toEqual({ stopped: 'interrupted' })
    expect(codexOutputOutcome('aborted before dispatch')).toEqual({ stopped: 'canceled' })
    expect(codexOutputOutcome('failed to parse function arguments: x')).toEqual({ parseFailed: true })
  })

  it('takes the script after a shell flag and a path from a file URI', () => {
    expect(codexArgvCommand(['/bin/zsh', '-lc', 'git status'])).toBe('git status')
    expect(codexArgvCommand(['ls', '-la'])).toBe('ls -la')
    expect(codexArgvCommand('x'.repeat(20_000))).toHaveLength(16_000)
    expect(codexFolderPath(pathToFileURL('/Users/test/other dir').href)).toBe(resolve('/Users/test/other dir'))
    expect(codexFolderPath('/Users/test/plain')).toBe('/Users/test/plain')
  })

  it('counts diff lines, new-file lines and deleted-file lines', () => {
    expect(codexFileChangeLines({
      '/a.ts': { type: 'update', unified_diff: '@@ -1,2 +1,3 @@\n-old\n+new\n+more\n ctx\n', move_path: null },
      '/b.ts': { type: 'add', content: 'one\ntwo\nthree\n' },
      '/c.ts': { type: 'delete', content: 'gone\n' },
    })).toEqual({ added: 5, removed: 2, newFiles: 1 })
  })
})

describe('codex tool steps', () => {
  it('records exit codes, failures, start and length of each step, and leaves money alone', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('run the tests'),
      fnCall('exec_command', 'c1', { cmd: 'npm test', workdir: '/Users/test/proj' }),
      fnCall('exec_command', 'c2', { cmd: 'git status', workdir: '/Users/test/other' }),
      usage(),
      fnOut('c1', exited(1, 'FAIL')),
      fnOut('c2', exited(0)),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    const [first] = calls
    expect(first!.tools).toEqual(['Bash', 'Bash'])
    expect(first!.toolSteps).toHaveLength(2)
    expect(first!.toolSteps![0]).toMatchObject({ cause: 'non-zero exit', exitCode: 1 })
    expect(first!.toolSteps![1]!.cause).toBeUndefined()
    expect(first!.toolSteps![1]!.exitCode).toBeUndefined()
    expect(first!.toolSteps![0]).toMatchObject({ at: T0 + 3000, ms: 3000 })
    expect(first!.toolSteps![1]).toMatchObject({ at: T0 + 4000, ms: 3000 })
    expect(first!.toolErrors).toBe(1)
    expect(first!.bashCommands).toEqual(['npm', 'git'])
    expect(first!.toolSequence).toEqual([[{ tool: 'Bash', command: 'npm test' }], [{ tool: 'Bash', command: 'git status', cwd: '/Users/test/other' }]])
    expect(calls[1]!.toolSteps).toBeUndefined()
    expect(calls[1]!.toolErrors).toBeUndefined()
    expect(money(calls)).toEqual([
      [first!.deduplicationKey, 100, 20, 0, first!.costUSD],
      [calls[1]!.deduplicationKey, 100, 20, 0, calls[1]!.costUSD],
    ])
  })

  it('gives a still-running command the exit code its stdin writes report', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('start the server'),
      fnCall('exec_command', 'c1', { cmd: 'npm run dev' }),
      usage(),
      fnOut('c1', running(41)),
      fnCall('write_stdin', 'c2', { session_id: 41, chars: '' }),
      usage(),
      fnOut('c2', exited(130)),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(3)
    expect(calls[0]!.tools).toEqual(['Bash'])
    expect(calls[0]!.toolSteps![0]).toMatchObject({ cause: 'non-zero exit', exitCode: 130 })
    // From the command's start to the output that reported its end.
    expect(calls[0]!.toolSteps![0]!.ms).toBe(5000)
    expect(calls[0]!.toolErrors).toBe(1)
    expect(calls[1]!.tools).toEqual([])
  })

  it('marks a step stopped by the user, and one never dispatched, as interrupted', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('do it'),
      fnCall('exec_command', 'c1', { cmd: 'sleep 100' }),
      customCall('exec', 'c2', 'await tools.exec_command({cmd: "ls"})'),
      usage(),
      fnOut('c1', 'aborted by user after 4.0s'),
      customOut('c2', 'aborted before dispatch'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted', duration_ms: 9000 } }),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.toolSteps!.map(s => s.cause)).toEqual(['interrupted', 'canceled'])
    expect(calls[0]!.interrupted).toBe(true)
    expect(calls[0]!.toolErrors).toBeUndefined()
    expect(calls[0]!.taskMs).toBe(9000)
  })

  it('marks the last call of an aborted task interrupted', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('go'),
      usage(),
      usage(),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' } }),
      taskStarted('t2'),
      user('again'),
      usage(),
      taskComplete('t2'),
    ])
    const calls = await parseAll()
    expect(calls.map(c => c.interrupted ?? false)).toEqual([false, true, false])
  })

  it('fills a code-mode command from its item: command, folder, exit code, length', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('check'),
      customCall('exec', 'c1', 'await tools.exec_command({cmd: "make"}); await tools.exec_command({cmd: "ls"})'),
      usage(),
      item({ type: 'CommandExecution', id: 'x1', command: ['/bin/zsh', '-lc', 'make build'], cwd: pathToFileURL('/Users/test/proj/sub').href, status: 'failed', exit_code: 2, duration: { secs: 1, nanos: 500_000_000 }, source: 'unified_exec_startup' }),
      item({ type: 'CommandExecution', id: 'x2', command: ['/bin/zsh', '-lc', 'ls -la'], cwd: 'file:///Users/test/proj', status: 'completed', exit_code: 0, duration: { secs: 0, nanos: 0 }, source: 'unified_exec_startup' }),
      customOut('c1', [{ type: 'input_text', text: 'ok' }]),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.tools).toEqual(['Bash', 'Bash'])
    expect(calls[0]!.toolSequence).toEqual([
      [{ tool: 'Bash', command: 'make build', cwd: resolve('/Users/test/proj/sub') }],
      [{ tool: 'Bash', command: 'ls -la' }],
    ])
    expect(calls[0]!.toolSteps![0]).toMatchObject({ cause: 'non-zero exit', exitCode: 2, ms: 1500 })
    expect(calls[0]!.toolSteps![1]!.cause).toBeUndefined()
    expect(calls[0]!.toolErrors).toBe(1)
    expect(calls[0]!.bashCommands).toEqual(['make', 'ls'])
  })

  it('takes a direct command item for a command whose output said nothing', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('check'),
      fnCall('exec_command', 'c1', { cmd: 'false' }),
      usage(),
      item({ type: 'CommandExecution', id: 'c1', command: ['/bin/zsh', '-lc', 'false'], cwd: 'file:///Users/test/proj', status: 'failed', exit_code: 1, duration: { secs: 0, nanos: 2_000_000 }, source: 'unified_exec_startup' }),
      fnOut('c1', 'Chunk ID: x\nOutput:\n'),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.toolSteps![0]).toMatchObject({ cause: 'non-zero exit', exitCode: 1, ms: 2 })
    expect(calls[0]!.toolSequence).toEqual([[{ tool: 'Bash', command: 'false' }]])
  })

  it('labels a failed MCP call and a failed patch as failures', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('fetch'),
      fnCall('list_issues', 'c1', {}, 'mcp__github__'),
      customCall('apply_patch', 'c2', '*** Begin Patch\n*** Update File: /Users/test/proj/a.ts\n@@\n-x\n+y\n*** End Patch'),
      usage(),
      item({ type: 'McpToolCall', id: 'c1', server: 'github', tool: 'list_issues', status: 'failed', error: { message: 'nope' }, duration: { secs: 0, nanos: 300_000_000 } }),
      fnOut('c1', 'nope'),
      item({ type: 'FileChange', id: 'c2', status: 'failed', changes: { '/Users/test/proj/a.ts': { type: 'update', unified_diff: '@@\n-x\n+y\n', move_path: null } } }),
      customOut('c2', '{"output":"failed","metadata":{"exit_code":1,"duration_seconds":0.0}}'),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.tools).toEqual(['mcp__github__list_issues', 'Edit'])
    expect(calls[0]!.toolSteps![0]).toMatchObject({ cause: 'failure', ms: 300 })
    expect(calls[0]!.toolSteps![1]).toMatchObject({ cause: 'failure', exitCode: 1 })
    expect(calls[0]!.toolErrors).toBe(2)
    expect(calls[0]!.editFailed).toBe(1)
  })
})

describe('codex lines changed', () => {
  it('puts an edit\'s lines on the call that made it, per step and in total', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('edit'),
      customCall('apply_patch', 'c1', '*** Begin Patch\n*** Update File: /Users/test/proj/a.ts\n@@\n-x\n+y\n*** Add File: /Users/test/proj/b.ts\n+1\n+2\n*** End Patch'),
      usage(),
      item({ type: 'FileChange', id: 'c1', status: 'completed', changes: {
        '/Users/test/proj/a.ts': { type: 'update', unified_diff: '@@ -1 +1,2 @@\n-x\n+y\n+z\n', move_path: null },
        '/Users/test/proj/b.ts': { type: 'add', content: '1\n2\n' },
      } }),
      customOut('c1', 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess.'),
      customCall('exec', 'c2', 'await tools.apply_patch(patch)'),
      usage(),
      item({ type: 'FileChange', id: 'p9', status: 'completed', changes: { '/Users/test/proj/c.ts': { type: 'update', unified_diff: '@@\n-a\n-b\n+c\n', move_path: null } } }),
      customOut('c2', [{ type: 'input_text', text: 'ok' }]),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(3)
    expect(calls[0]!.toolSteps![0]).toMatchObject({ added: 4, removed: 1, newFiles: 1 })
    expect([calls[0]!.locAdded, calls[0]!.locRemoved]).toEqual([4, 1])
    expect(calls[1]!.toolSteps![0]).toMatchObject({ added: 1, removed: 2 })
    expect(calls[1]!.toolSteps![0]!.newFiles).toBeUndefined()
    expect([calls[1]!.locAdded, calls[1]!.locRemoved]).toEqual([1, 2])
    expect(calls[2]!.locAdded).toBeUndefined()
  })
})

describe('codex session fields', () => {
  it('stamps branch, client, task length and first-token time', async () => {
    await writeRollout('a', [
      meta('sess-1', { git: { branch: 'feat/x', commit_hash: 'abc' }, originator: 'Codex Desktop' }),
      taskStarted('t1'),
      user('go'),
      usage(),
      usage(),
      taskComplete('t1', { duration_ms: 4200, time_to_first_token_ms: 850 }),
    ])
    const calls = await parseAll()
    expect(calls.map(c => c.gitBranch)).toEqual(['feat/x', 'feat/x'])
    expect(calls.map(c => c.client)).toEqual(['Codex Desktop', 'Codex Desktop'])
    expect([calls[0]!.taskMs, calls[0]!.firstTokenMs]).toEqual([4200, 850])
    expect(calls[1]!.taskMs).toBeUndefined()
  })

  it('stamps a compaction once on the call after it, and a limit hit on the call before it', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('go'),
      usage(),
      tokenCount({ limit_id: 'codex', primary: { used_percent: 100, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: 40, window_minutes: 10080 }, rate_limit_reached_type: null }),
      tokenCount({ limit_id: 'codex', primary: { used_percent: 100, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: 40, window_minutes: 10080 }, rate_limit_reached_type: null }),
      JSON.stringify({ type: 'compacted', timestamp: at(), payload: { message: '', window_number: 2 } }),
      item({ type: 'ContextCompaction', id: 'cc1' }),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.limitHits).toEqual([{ at: new Date(T0 + 4000).toISOString(), window: 300 }])
    expect(calls[0]!.compactions).toBeUndefined()
    expect(calls[1]!.compactions).toEqual([new Date(T0 + 6000).toISOString()])
    expect(calls[1]!.limitHits).toBeUndefined()
  })

  it('links a helper folded into its parent\'s session by an opaque run id and names its role', async () => {
    await writeRollout('parent', [meta('sess-p'), taskStarted('t1'), user('spawn'), usage(), taskComplete('t1')])
    await writeRollout('helper', [
      meta('sess-p', { id: 'thread-h', source: { subagent: { thread_spawn: { parent_thread_id: 'sess-p', depth: 1, agent_role: 'explorer', agent_nickname: 'Ada' } } }, agent_nickname: 'Ada', agent_role: 'explorer', thread_source: 'subagent' }),
      // Past the copied-history burst.
      (clock += 2, taskStarted('h1')),
      user('look around'),
      usage(),
      taskComplete('h1'),
    ])
    await writeRollout('separate', [
      meta('sess-s', { source: { subagent: { thread_spawn: { parent_thread_id: 'sess-p', depth: 1, agent_role: 'worker' } } } }),
      (clock += 2, taskStarted('s1')),
      user('work'),
      usage(),
      taskComplete('s1'),
    ])
    const calls = await parseAll()
    const parent = calls.find(c => c.sessionId === 'sess-p' && !c.helperRun)!
    const helper = calls.find(c => c.helperRun)!
    const separate = calls.find(c => c.sessionId === 'sess-s')!
    expect(parent.subagentTypes).toBeUndefined()
    expect(helper.sessionId).toBe('sess-p')
    expect(helper.helperRun).toMatch(/^[0-9a-f]{16}$/)
    expect(helper.helperRun).not.toContain('thread-h')
    expect(helper.subagentTypes).toEqual(['explorer'])
    expect(separate.helperRun).toBeUndefined()
    expect(separate.subagentTypes).toEqual(['worker'])
  })
})

describe('codex helper spawn task', () => {
  const agentMessage = (recipient: string, text: string) => JSON.stringify({
    type: 'response_item', timestamp: at(),
    payload: { type: 'agent_message', id: `m-${clock}`, author: '/root', recipient, content: [{ type: 'input_text', text }] },
  })
  const helperMeta = (extra: Record<string, unknown> = {}) => meta('sess-p', {
    id: 'thread-h2', history_mode: 'paginated', agent_path: '/root/worker', agent_role: 'worker',
    source: { subagent: { thread_spawn: { parent_thread_id: 'sess-p', depth: 1, agent_path: '/root/worker', agent_role: 'worker', agent_nickname: 'Bo' } } },
    ...extra,
  })

  it('takes a folded helper\'s task from the message that spawned it, without a copy boundary', async () => {
    await writeRollout('helper', [
      helperMeta(),
      taskStarted('h1'),
      user('copied parent prompt'),
      agentMessage('/root/other', 'not for this helper'),
      agentMessage('/root/worker', 'Map the cache layer'),
      (clock += 2, usage()),
      taskComplete('h1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.userMessage).toBe('Map the cache layer')
    expect(calls[0]!.helperRun).toMatch(/^[0-9a-f]{16}$/)
    expect(calls[0]!.subagentTypes).toEqual(['worker'])
  })

  it('reads the spawn message and helper path from oversized lines', async () => {
    await writeRollout('helper', [
      helperMeta({ base_instructions: { text: 'b'.repeat(60_000) } }),
      taskStarted('h1'),
      agentMessage('/root/worker', `Audit the ledger ${'z'.repeat(40_000)}`),
      (clock += 2, usage()),
      taskComplete('h1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.userMessage.startsWith('Audit the ledger')).toBe(true)
    expect(calls[0]!.userMessage.length).toBeLessThanOrEqual(500)
  })
})

describe('codex gaps from the check set', () => {
  // Older rollouts carry no token_usage_record: a token_count with usage is the call.
  let total = 0
  const legacyCount = (rateLimits?: Record<string, unknown>) => {
    total += 120
    return JSON.stringify({
      type: 'event_msg', timestamp: at(),
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0, total_tokens: 120 }, total_token_usage: { input_tokens: total - 20, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0, total_tokens: total } },
        ...(rateLimits ? { rate_limits: rateLimits } : {}),
      },
    })
  }
  const itemDone = (it: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', thread_id: 'sess-1', turn_id: 't1', item: it, ...extra },
  })

  it('marks the call of a task that ended on a usage limit as a quota failure', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('go'), usage(),
      taskComplete('t1', { error: { message: 'You have hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } }),
      taskStarted('t2'), user('again'), usage(),
      taskComplete('t2', { error: { message: 'boom', codex_error_info: { http_connection_failed: { http_status_code: 502 } } } }),
      taskStarted('t3'), user('more'), usage(),
      taskComplete('t3', { error: { message: 'overloaded', codex_error_info: 'server_overloaded' } }),
    ])
    const calls = await parseAll()
    expect(calls.map(c => c.failure)).toEqual(['quota', 'API error', 'unavailable'])
  })

  it('adds a failed file change to the call that made the patch, whatever its id', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('edit'),
      customCall('apply_patch', 'c1', '*** Begin Patch\n*** Update File: /Users/test/proj/a.ts\n@@\n-x\n+y\n*** End Patch'),
      usage(),
      item({ type: 'FileChange', id: 'other-id', status: 'failed', changes: { '/Users/test/proj/a.ts': { type: 'update', unified_diff: '@@\n-x\n+y\n', move_path: null } } }),
      customOut('c1', 'apply_patch verification failed'),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.editFailed).toBe(1)
    expect(calls[0]!.toolSteps![0]!.cause).toBe('failure')
    expect(calls[0]!.locAdded).toBeUndefined()
  })

  it('times a command step from the item\'s start and completion in ms', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('check'),
      fnCall('exec_command', 'c1', { cmd: 'ls' }),
      usage(),
      itemDone({ type: 'CommandExecution', id: 'c1', command: ['/bin/zsh', '-lc', 'ls'], cwd: 'file:///Users/test/proj', status: 'completed', exit_code: 0 },
        { started_at_ms: 1_790_000_000_000, completed_at_ms: 1_790_000_000_300 }),
      fnOut('c1', 'Chunk ID: x\nOutput:\n'),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.toolSteps![0]!.ms).toBe(300)
  })

  it('counts new, deleted and changed lines; headers are not lines; a multi-file patch sums', async () => {
    expect(codexFileChangeLines({ '/n.ts': { type: 'add', content: 'a\nb\nc\n' } })).toEqual({ added: 3, removed: 0, newFiles: 1 })
    expect(codexFileChangeLines({ '/d.ts': { type: 'delete', content: 'a\nb\n' } })).toEqual({ added: 0, removed: 2, newFiles: 0 })
    expect(codexFileChangeLines({ '/u.ts': { type: 'update', unified_diff: '--- a/u.ts\n+++ b/u.ts\n@@ -1,2 +1,3 @@\n ctx\n-old\n+new\n+more\n', move_path: null } }))
      .toEqual({ added: 2, removed: 1, newFiles: 0 })
    // Inside a hunk a removed "-- x" line is a line, not a header.
    expect(codexFileChangeLines({ '/s.sql': { type: 'update', unified_diff: '@@ -1 +1 @@\n--- old comment\n+++ new comment\n', move_path: null } }))
      .toEqual({ added: 1, removed: 1, newFiles: 0 })
    expect(codexFileChangeLines({
      '/n.ts': { type: 'add', content: 'a\nb\nc\n' },
      '/d.ts': { type: 'delete', content: 'a\nb\n' },
      '/u.ts': { type: 'update', unified_diff: '@@\n-old\n+new\n+more\n', move_path: null },
    })).toEqual({ added: 5, removed: 3, newFiles: 1 })
  })

  it('stores a rate_limit_reached record on the call it came with, in older token_count rollouts too', async () => {
    total = 0
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('go'),
      legacyCount(),
      legacyCount({ primary: { used_percent: 40, window_minutes: 300 }, rate_limit_reached_type: 'rate_limit_reached' }),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.limitHits).toBeUndefined()
    expect(calls[1]!.limitHits).toEqual([{ at: new Date(T0 + 4000).toISOString(), reached: 'rate_limit_reached' }])
  })
})

describe('codex fields survive an append resume', () => {
  it('decodes an appended tail exactly as a full parse', async () => {
    const head = [
      meta('sess-1', { git: { branch: 'main' }, originator: 'codex-tui' }),
      taskStarted('t1'),
      user('a'),
      fnCall('exec_command', 'c1', { cmd: 'npm test' }),
      usage(),
      fnOut('c1', exited(1)),
      usage(),
      taskComplete('t1', { duration_ms: 3000, time_to_first_token_ms: 100 }),
    ]
    const tail = [
      taskStarted('t2'),
      user('b'),
      customCall('exec', 'c2', 'await tools.exec_command({cmd: "x"})'),
      usage(),
      item({ type: 'CommandExecution', id: 'y', command: ['/bin/zsh', '-lc', 'git log'], cwd: 'file:///Users/test/proj', status: 'completed', exit_code: 0, duration: { secs: 0, nanos: 1_000_000 } }),
      tokenCount({ primary: { used_percent: 100, window_minutes: 300 }, rate_limit_reached_type: null }),
      usage(),
      taskComplete('t2', { duration_ms: 2000 }),
    ]
    const path = await writeRollout('a', head)
    const cacheDir = join(tmpDir, 'cache')
    await parseAll(cacheDir)
    await appendFile(path, tail.join('\n') + '\n')
    const resumed = await parseAll(cacheDir)
    const fresh = await parseAll(join(tmpDir, 'fresh-cache'))
    expect(resumed).toEqual(fresh)
    expect(fresh.find(c => c.limitHits)).toBeDefined()
    expect(fresh.every(c => c.gitBranch === 'main' && c.client === 'codex-tui')).toBe(true)
  })
})

describe('codex oversized lines', () => {
  it('reads an exit code from a huge command output and a huge command item', async () => {
    const big = 'y'.repeat(80_000)
    await writeRollout('a', [
      meta(),
      taskStarted('t1'),
      user('go'),
      fnCall('exec_command', 'c1', { cmd: 'cat big' }),
      customCall('exec', 'c2', 'await tools.exec_command({cmd: "x"})'),
      usage(),
      fnOut('c1', exited(3, big)),
      item({ type: 'CommandExecution', id: 'z', command: ['/bin/zsh', '-lc', 'cat other'], cwd: 'file:///Users/test/proj', process_id: '1', source: 'unified_exec_startup', status: 'failed', aggregated_output: big, exit_code: 4, duration: { secs: 2, nanos: 0 } }),
      item({ type: 'FileChange', id: 'f', status: 'completed', changes: { '/Users/test/proj/n.ts': { type: 'add', content: `${big}\nend\n` } } }),
      usage(),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.toolSteps![0]).toMatchObject({ cause: 'non-zero exit', exitCode: 3 })
    expect(calls[0]!.toolSteps![1]).toMatchObject({ cause: 'non-zero exit', exitCode: 4, ms: 2000 })
    expect(calls[0]!.toolSequence![1]).toEqual([{ tool: 'Bash', command: 'cat other' }])
  })
})

describe('codex review fixes', () => {
  // Fake shapes only: each matches a mask pattern, none is a real credential.
  const SECRETS = [
    `ghp_${'A1b2C3d4E5'.repeat(3)}x9Y8Z7`,
    `sk-proj-${'q'.repeat(10)}Zz09_${'w'.repeat(12)}`,
    `AKIA${'Q'.repeat(8)}${'7'.repeat(8)}`,
    `xoxb-${'1'.repeat(12)}-abcdefghij`,
  ]

  it('masks a secret in an exec title wherever the cut falls', () => {
    for (const secret of SECRETS) {
      for (let lead = 0; lead <= 100; lead++) {
        const prompt = `${'v'.repeat(lead)} ${secret} and then some trailing words here`
        const title = codexPromptTitle(prompt)!
        expect(title.length).toBeLessThanOrEqual(80)
        expect(redact(title)).toBe(title)
        // No run of the secret past its fixed prefix shows.
        const body = secret.slice(5)
        for (let i = 0; i + 6 <= body.length; i++) expect(title).not.toContain(body.slice(i, i + 6))
      }
    }
    const flat = `${'Please fix the parser test '.repeat(4)}now`
    const cut = codexPromptTitle(flat)!
    expect(cut.endsWith('…')).toBe(true)
    expect(flat.startsWith(cut.slice(0, -1))).toBe(true)
    expect(flat[cut.length - 1]).toBe(' ')
  })

  it('masks a secret on a line of its own in a title', () => {
    expect(codexPromptTitle('Please test this\nDB_PWD=example8675309')).not.toContain('8675309')
  })

  it('reads the rest of a rollout with a tool call that has no usable name', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('go'), usage(),
      JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'function_call', name: 13, call_id: 'x' } }),
      usage(), taskComplete('t1'),
    ])
    expect(await parseAll()).toHaveLength(2)
  })

  it('titles an exec run without the secret its first prompt names', async () => {
    const secret = SECRETS[0]!
    await writeRollout('a', [
      meta('sess-x', { source: 'exec' }), taskStarted('t1'), user(`${'Set up the deploy job for the staging cluster now'.padEnd(60, '.')} ${secret}`),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls[0]!.sessionTitle).toBeDefined()
    expect(calls[0]!.sessionTitle).not.toContain(secret.slice(0, 8))
  })

  it('counts lines only for a change Codex applied', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('edit'),
      customCall('apply_patch', 'p1', '*** Begin Patch\n*** Add File: a.ts\n+a\n+b\n*** End Patch'),
      usage(),
      item({ type: 'FileChange', id: 'p1', status: 'declined', changes: { '/Users/test/proj/a.ts': { type: 'add', content: 'a\nb\n' } } }),
      customOut('p1', 'rejected by user'),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    const step = calls[0]!.toolSteps![0]!
    expect(step.cause).toBe('denied')
    expect(step.added).toBeUndefined()
    expect(step.newFiles).toBeUndefined()
    expect(calls.reduce((sum, c) => sum + (c.locAdded ?? 0), 0)).toBe(0)
  })

  it('reads exit codes only from a command tool\'s own status lines', async () => {
    expect(codexOutputOutcome('Job 1 log\nExit code: 1\nretrying\n')).toEqual({})
    expect(codexOutputOutcome('line\nProcess exited with code 3\n')).toEqual({})
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('logs'),
      fnCall('get_job_log', 'm1', { job: 1 }, 'mcp__ci'),
      usage(),
      fnOut('m1', 'Exit code: 1\nWall time: 0 seconds\nOutput:\nretrying\n'),
      fnCall('read_file', 'r1', { path: 'x' }),
      usage(),
      fnOut('r1', 'line\nProcess exited with code 3\n'),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    for (const call of calls) {
      expect(call.toolErrors).toBeUndefined()
      for (const step of call.toolSteps ?? []) expect(step.exitCode).toBeUndefined()
    }
  })

  it('never gives a user shell command\'s outcome to a script step', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('check'),
      customCall('exec', 'c1', 'await tools.exec_command({cmd: "make"}); await tools.exec_command({cmd: "ls"})'),
      usage(),
      item({ type: 'CommandExecution', id: 'u1', command: ['/bin/zsh', '-lc', 'git log'], status: 'failed', exit_code: 1, source: 'user_shell' }),
      item({ type: 'CommandExecution', id: 'x1', command: ['/bin/zsh', '-lc', 'make build'], status: 'completed', exit_code: 0, source: 'unified_exec_startup' }),
      item({ type: 'CommandExecution', id: 'x2', command: ['/bin/zsh', '-lc', 'ls -la'], status: 'failed', exit_code: 2, source: 'unified_exec_startup' }),
      customOut('c1', [{ type: 'input_text', text: 'ok' }]),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    const steps = calls.flatMap(c => c.toolSteps ?? [])
    const commands = calls.flatMap(c => (c.toolSequence ?? []).flat().map(t => t.command)).filter(Boolean)
    expect(commands).toEqual(['make build', 'ls -la'])
    expect(steps.map(s => s.exitCode)).toEqual([undefined, 2])
    expect(calls.reduce((n, c) => n + (c.toolErrors ?? 0), 0)).toBe(1)
  })

  it('labels a declined command denied, whatever exit code Codex wrote', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('run'),
      fnCall('exec_command', 'e1', { cmd: 'rm -rf x' }),
      fnCall('exec_command', 'e2', { cmd: 'rm -rf y' }),
      usage(),
      item({ type: 'CommandExecution', id: 'e1', command: ['/bin/zsh', '-lc', 'rm -rf x'], status: 'declined', exit_code: -1, source: 'agent' }),
      item({ type: 'CommandExecution', id: 'e2', command: ['/bin/zsh', '-lc', 'rm -rf y'], status: 'declined', exit_code: 0, source: 'agent' }),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    const steps = calls.flatMap(c => c.toolSteps ?? [])
    expect(steps.map(s => [s.cause, s.exitCode])).toEqual([['denied', undefined], ['denied', undefined]])
    expect(calls.reduce((n, c) => n + (c.toolErrors ?? 0), 0)).toBe(2)
  })

  it('reads hunk lengths, so changed lines that look like file headers still count', () => {
    const diff = '@@ -1,3 +1,3 @@\n x\n--- a\n+++ b\n@@ -9 +9 @@\n-y\n+z\n'
    expect(codexFileChangeLines({ '/a.sql': { type: 'update', unified_diff: diff } })).toEqual({ added: 2, removed: 2, newFiles: 0 })
    const headed = '--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n--- a/g\n+++ b/g\n@@ -1 +1 @@\n-p\n+q\n'
    expect(codexFileChangeLines({ '/f': { type: 'update', unified_diff: headed } })).toEqual({ added: 2, removed: 2, newFiles: 0 })
  })

  it('counts the lines of a file change too big to decode whole', async () => {
    const content = 'x\n'.repeat(2_200_000)
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('edit'),
      customCall('apply_patch', 'p1', '*** Begin Patch\n*** Add File: big.txt\n+x\n*** End Patch'),
      usage(),
      item({ type: 'FileChange', id: 'p1', status: 'completed', changes: { '/Users/test/proj/big.txt': { type: 'add', content } } }),
      customOut('p1', 'ok'),
      customCall('exec', 'c2', 'await tools.exec_command({cmd: "make"})'),
      usage(),
      item({ type: 'CommandExecution', id: 'z', command: ['/bin/zsh', '-lc', 'make big'], cwd: pathToFileURL('/Users/test/other').href, source: 'unified_exec_startup', status: 'completed', aggregated_output: 'y'.repeat(4_300_000), exit_code: 0 }),
      customOut('c2', [{ type: 'input_text', text: 'ok' }]),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    const steps = calls.flatMap(c => c.toolSteps ?? [])
    expect(steps[0]).toMatchObject({ added: 2_200_000, newFiles: 1 })
    const sequence = calls.flatMap(c => (c.toolSequence ?? []).flat())
    expect(sequence.find(t => t.tool === 'Bash')).toMatchObject({ command: 'make big', cwd: resolve('/Users/test/other') })
  })

  it('counts a patch once when the patch event and the file change both record it, in either order', async () => {
    const changes = { '/Users/test/proj/a.ts': { type: 'update', unified_diff: '@@ -1 +1,2 @@\n-a\n+b\n+c\n' } }
    const end = (id: string, success: boolean) => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'patch_apply_end', call_id: id, success, changes } })
    const change = (id: string, status: string) => item({ type: 'FileChange', id, status, changes })
    const patch = (id: string) => customCall('apply_patch', id, '*** Begin Patch')
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('edit'),
      patch('p1'), end('p1', true), change('p1', 'completed'), usage(),
      patch('p2'), change('p2', 'completed'), end('p2', true), usage(),
      patch('p3'), change('p3', 'failed'), end('p3', false), usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls.map(c => [c.locAdded ?? 0, c.locRemoved ?? 0]).slice(0, 2)).toEqual([[2, 1], [2, 1]])
    expect(calls[2]!.editFailed).toBe(1)
  })

  it('counts the lines of a new file in a patch event as in a file change', async () => {
    const changes = { '/Users/test/proj/a.ts': { type: 'add', content: 'a\nb\n' } }
    const end = JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'patch_apply_end', call_id: 'p1', success: true, changes } })
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('add'), customCall('apply_patch', 'p1', '*** Begin Patch'), end,
      item({ type: 'FileChange', id: 'p1', status: 'completed', changes }), usage(), taskComplete('t1'),
    ])
    expect((await parseAll())[0]!.locAdded).toBe(2)
  })

  it('counts no lines for a patch the user declined', async () => {
    const end = (callId: string, success: boolean, status?: string) => JSON.stringify({
      type: 'event_msg', timestamp: at(),
      payload: { type: 'patch_apply_end', call_id: callId, success, ...(status ? { status } : {}), changes: { '/Users/test/proj/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n' } } },
    })
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('edit'),
      end('p1', false, 'failed'), end('p2', false, 'declined'), end('p3', true, 'completed'),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls.reduce((n, c) => n + (c.locAdded ?? 0), 0)).toBe(2)
  })
})

