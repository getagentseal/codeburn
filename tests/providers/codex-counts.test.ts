// Codex counts: turns follow Codex's task ids, code-mode `exec` scripts count
// what they do, Agent counts spawns only, and every edit names its file. None
// of it may move calls, tokens or cost.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { clearCodexMemCaches, flushCodexCache, withCodexCacheDirectory } from '../../src/codex-cache.js'
import { createCodexProvider } from '../../src/providers/codex.js'
import { estimateTokensFromChars } from '../../src/token-estimate.js'
import { codeModeToolCalls, patchFilePaths, scriptPatchFiles } from '../../src/codex-code-mode.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-counts-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

let clock = 0
const at = () => new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + 1000 * clock++).toISOString()

function meta(sessionId = 'sess-1', extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'session_meta', timestamp: at(),
    payload: { id: `thread-${sessionId}`, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
}
const taskStarted = (turnId?: string) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'task_started', ...(turnId ? { turn_id: turnId } : {}) },
})
const taskComplete = (turnId?: string) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', ...(turnId ? { turn_id: turnId } : {}), duration_ms: 1000 },
})
const user = (...texts: string[]) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'message', role: 'user', content: texts.map(text => ({ type: 'input_text', text })) },
})
const assistant = (text: string) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
})
let resp = 0
const usage = (input = 100, output = 20) => JSON.stringify({
  type: 'token_usage_record', timestamp: at(),
  payload: { response_id: `resp-${++resp}`, usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } },
})
const fnCall = (name: string, args: unknown = {}, namespace?: string) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'function_call', name, ...(namespace ? { namespace } : {}), call_id: `fc-${clock}`, arguments: JSON.stringify(args) },
})
const customCall = (name: string, input: string) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'custom_tool_call', name, call_id: `cc-${clock}`, input },
})
const item = (it: Record<string, unknown>) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: it },
})

const ENV = '<environment_context>\n  <cwd>/Users/test/proj</cwd>\n</environment_context>'
const AGENTS = '# AGENTS.md instructions for /Users/test/proj\n\n<INSTRUCTIONS>be terse</INSTRUCTIONS>'

async function writeRollout(name: string, lines: string[]): Promise<string> {
  const dir = join(tmpDir, 'sessions', '2026', '10', '01')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `rollout-2026-10-01T10-00-00-${name}.jsonl`)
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

function turnsOf(calls: ParsedProviderCall[]): Array<{ prompt: string; calls: number }> {
  const turns = new Map<string, { prompt: string; calls: number }>()
  for (const call of calls) {
    const key = `${call.sessionId}\0${call.turnId}`
    const turn = turns.get(key)
    if (turn) turn.calls++
    else turns.set(key, { prompt: call.userMessage ?? '', calls: 1 })
  }
  return [...turns.values()]
}

describe('codex turns follow task ids', () => {
  it('keeps a task one turn across wrapper messages and stores the first real prompt', async () => {
    await writeRollout('a', [
      meta(),
      user(AGENTS, ENV),
      taskStarted('task-a'),
      user('fix the flaky test'),
      usage(),
      user('<subagent_notification>\n{"agent_path":"x","status":"completed"}\n</subagent_notification>'),
      usage(),
      user('<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>'),
      usage(),
      taskComplete('task-a'),
      taskStarted('task-b'),
      user('<heartbeat>\n<automation_id>check-build</automation_id>\n</heartbeat>'),
      usage(),
      taskComplete('task-b'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(4)
    expect(turnsOf(calls)).toEqual([
      { prompt: 'fix the flaky test', calls: 3 },
      { prompt: '', calls: 1 },
    ])
    expect(calls.every(call => !/<|AGENTS\.md/.test(call.userMessage ?? ''))).toBe(true)
  })

  it('starts a new turn for a prompt typed while the task runs', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('task-a'),
      user('build the parser'),
      user('and keep it small'),
      usage(),
      usage(),
      user('also add a test'),
      usage(),
      taskComplete('task-a'),
    ])
    const turns = turnsOf(await parseAll())
    expect(turns).toEqual([
      { prompt: 'build the parser', calls: 2 },
      { prompt: 'also add a test', calls: 1 },
    ])
  })

  it('reads the prompt out of a message that carries images and mentions', async () => {
    await writeRollout('a', [
      meta(),
      taskStarted('task-a'),
      user('<image name=[Image #1]>', '</image>', 'why is this screen blank'),
      usage(),
      taskComplete('task-a'),
    ])
    expect(turnsOf(await parseAll())).toEqual([{ prompt: 'why is this screen blank', calls: 1 }])
  })

  it('gives a helper rollout that shares the session id its own turns inside the same session', async () => {
    await writeRollout('a', [
      meta('sess-shared'),
      taskStarted('parent-task-1'),
      user('review the branch'),
      usage(),
      taskComplete('parent-task-1'),
    ])
    await writeRollout('b', [
      meta('sess-shared', { id: 'thread-helper' }),
      taskStarted('helper-task-1'),
      user('check the tests'),
      usage(),
      taskComplete('helper-task-1'),
    ])
    const calls = await parseAll()
    expect(new Set(calls.map(call => call.sessionId))).toEqual(new Set(['sess-shared']))
    expect(turnsOf(calls).map(turn => turn.prompt).sort()).toEqual(['check the tests', 'review the branch'])
  })

  it('takes a helper\'s task id even when its task starts inside the copied parent history', async () => {
    const t0 = '2026-10-01T09:00:00.000Z'
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ type, timestamp, payload })
    await writeRollout('h', [
      line(t0, 'session_meta', {
        id: 'thread-helper', session_id: 'sess-shared', cwd: '/Users/test/proj', model: 'gpt-5.5',
        source: { subagent: { thread_spawn: { parent_thread_id: 'thread-parent', depth: 1 } } },
      }),
      line(t0, 'session_meta', { id: 'thread-parent', session_id: 'sess-shared', cwd: '/Users/test/proj', model: 'gpt-5.5' }),
      line(t0, 'event_msg', { type: 'task_started', turn_id: 'parent-task' }),
      line(t0, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent prompt' }] }),
      line(t0, 'token_usage_record', { response_id: 'resp-parent', usage: { input_tokens: 50, output_tokens: 5 } }),
      line('2026-10-01T09:00:00.001Z', 'event_msg', { type: 'task_started', turn_id: 'helper-task' }),
      line('2026-10-01T09:00:03.000Z', 'token_usage_record', { response_id: 'resp-helper', usage: { input_tokens: 70, output_tokens: 7 } }),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.turnId)).toEqual(['sess-shared:helper-task'])
  })

  it('keeps the counter turns and stored prompts of a rollout without task ids', async () => {
    await writeRollout('a', [
      meta('sess-old'),
      taskStarted(),
      user(ENV),
      user('first question'),
      usage(),
      user('<turn_aborted>stopped</turn_aborted>'),
      usage(),
      taskComplete(),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.turnId)).toEqual(['sess-old:t2', 'sess-old:t3'])
    expect(calls.map(call => call.userMessage)).toEqual(['first question', '<turn_aborted>stopped</turn_aborted>'])
  })

  it('estimates a ping-priced call from the same prompt length as before', async () => {
    const wrapper = '<subagent_notification>{"status":"done"}</subagent_notification>'
    await writeRollout('a', [
      meta(),
      taskStarted('task-a'),
      user('short'),
      assistant('x'.repeat(400)),
      user(wrapper),
      assistant('y'.repeat(400)),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: null } }),
      taskComplete('task-a'),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.costIsEstimated).toBe(true)
    expect(calls[0]!.inputTokens).toBe(estimateTokensFromChars(wrapper.length))
    expect(calls[0]!.userMessage).toBe('short')
  })

  it('resumes an appended tail with the same turns and prompts as a full parse', async () => {
    const path = await writeRollout('a', [
      meta(),
      taskStarted('task-a'),
      user('first'),
      usage(),
      taskComplete('task-a'),
      taskStarted('task-b'),
      user('second'),
    ])
    const warm = join(tmpDir, 'warm')
    expect(await parseAll(warm)).toHaveLength(1)
    await appendFile(path, [usage(), user('steer it'), usage(), taskComplete('task-b')].join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(turnsOf(resumed)).toEqual([
      { prompt: 'first', calls: 1 },
      { prompt: 'second', calls: 1 },
      { prompt: 'steer it', calls: 1 },
    ])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
  })
})

describe('codex tools count what they do', () => {
  async function toolsOf(lines: string[]): Promise<ParsedProviderCall> {
    await writeRollout('t', [meta(), taskStarted('task-t'), user('go'), ...lines, usage(), taskComplete('task-t')])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    return calls[0]!
  }

  it('counts Agent for spawns only', async () => {
    const call = await toolsOf([
      fnCall('spawn_agent', { message: 'look' }),
      fnCall('spawn_agent', { message: 'look' }, 'collaboration'),
      fnCall('wait_agent', { targets: ['a'] }),
      fnCall('wait_agent', {}, 'collaboration'),
      fnCall('close_agent', { target: 'a' }),
    ])
    expect(call.tools.filter(tool => tool === 'Agent')).toHaveLength(2)
    expect(call.tools).toContain('wait_agent')
    expect(call.tools).toContain('close_agent')
  })

  it('does not count write_stdin as a tool call of its own', async () => {
    const call = await toolsOf([
      fnCall('exec_command', { cmd: 'npm test' }),
      fnCall('write_stdin', { session_id: 1, chars: '' }),
      fnCall('write_stdin', { session_id: 1, chars: 'q' }),
    ])
    expect(call.tools).toEqual(['Bash'])
  })

  it('names the file of a direct apply_patch edit, one step per file', async () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+hello\n*** End Patch\n'
    const call = await toolsOf([customCall('apply_patch', patch)])
    expect(call.tools).toEqual(['Edit'])
    expect(call.toolSequence).toEqual([[{ tool: 'Edit', file: 'src/a.ts' }], [{ tool: 'Edit', file: 'src/b.ts' }]])
  })

  it('classifies a code-mode exec script by the tools it calls', async () => {
    const script = [
      'const patch = "*** Begin Patch\\n*** Update File: /Users/test/proj/src/x.ts\\n@@\\n-a\\n+b\\n*** End Patch\\n";',
      'text(await tools.apply_patch(patch));',
      'const r = await tools.exec_command({cmd: "npm test", workdir: "/Users/test/proj"});',
      'const s = await tools.exec_command({cmd: "git status"});',
      'await tools.write_stdin({session_id: 3, chars: ""});',
      'await tools.mcp__node_repl__js({code: "1+1"});',
      'await tools.update_plan({plan: [{step: "a", status: "completed"}]});',
      'text(r.output + s.output);',
    ].join('\n')
    const call = await toolsOf([customCall('exec', script)])
    expect([...call.tools].sort()).toEqual(['Bash', 'Bash', 'Edit', 'TodoWrite', 'mcp__node_repl__js'])
    expect(call.toolSequence?.flat().find(step => step.tool === 'Edit')).toEqual({ tool: 'Edit', file: '/Users/test/proj/src/x.ts' })
  })

  it('reads tool names only from code, not from strings or comments in the script', async () => {
    const script = [
      '// tools.apply_patch(x) would be wrong here',
      'const r = await tools.exec_command({cmd: "grep -n \'tools.apply_patch(\' src/codex.ts"});',
      'const note = `see tools.mcp__fake__tool( in ${"the docs"}`;',
      'text(r.output + note);',
    ].join('\n')
    const call = await toolsOf([customCall('exec', script)])
    expect(call.tools).toEqual(['Bash'])
  })

  it('keeps an exec script with no tool call as Bash and drops one that only writes stdin', async () => {
    const call = await toolsOf([
      customCall('exec', 'text(JSON.stringify([1, 2, 3].map(n => n * 2)));'),
      customCall('exec', 'await tools.write_stdin({session_id: 7, chars: "y\\n"});'),
    ])
    expect(call.tools).toEqual(['Bash'])
  })

  it('splits a script with two patches into two edits with their own files', async () => {
    const script = [
      'const p1 = `*** Begin Patch\n*** Update File: a.ts\n@@\n-1\n+2\n*** End Patch`;',
      'const p2 = `*** Begin Patch\n*** Delete File: b.ts\n*** End Patch`;',
      'await tools.apply_patch(p1);',
      'await tools.apply_patch(p2);',
    ].join('\n')
    const call = await toolsOf([customCall('exec', script)])
    expect(call.tools).toEqual(['Edit', 'Edit'])
    expect(call.toolSequence).toEqual([[{ tool: 'Edit', file: 'a.ts' }], [{ tool: 'Edit', file: 'b.ts' }]])
  })

  it('takes the file of a patch built at run time from its file-change item', async () => {
    const call = await toolsOf([
      customCall('exec', 'const d = await tools.exec_command({cmd: "git diff -R -- a.py"});\ntext(await tools.apply_patch(d.output));'),
      item({ type: 'FileChange', id: 'fc-1', status: 'completed', changes: { '/Users/test/proj/a.py': { type: 'update', unified_diff: '@@\n-a\n+b\n' } } }),
    ])
    expect(call.tools).toEqual(['Bash', 'Edit'])
    expect(call.toolSequence?.flat().find(step => step.tool === 'Edit')).toEqual({ tool: 'Edit', file: '/Users/test/proj/a.py' })
  })

  it('counts a namespaced MCP call once, with or without its item mirror', async () => {
    const call = await toolsOf([
      fnCall('js', { code: '1' }, 'mcp__node_repl__'),
      item({ type: 'McpToolCall', id: 'x1', server: 'node_repl', tool: 'js', status: 'completed' }),
      item({ type: 'McpToolCall', id: 'x2', server: 'github', tool: 'get_issue', status: 'completed' }),
    ])
    expect([...call.tools].sort()).toEqual(['mcp__github__get_issue', 'mcp__node_repl__js'])
  })

  it('leaves calls, tokens and cost as they were', async () => {
    const call = await toolsOf([
      customCall('exec', 'await tools.apply_patch("*** Begin Patch\\n*** Add File: z.ts\\n+1\\n*** End Patch");'),
      fnCall('wait_agent', {}),
    ])
    expect(call.inputTokens).toBe(100)
    expect(call.outputTokens).toBe(20)
    expect(call.costUSD).toBeGreaterThan(0)
  })
})

describe('codex review cases', () => {
  async function oneTask(lines: string[]): Promise<ParsedProviderCall[]> {
    await writeRollout('r', [meta(), taskStarted('task-r'), ...lines, taskComplete('task-r')])
    return parseAll()
  }

  it('does not store a shell command block Codex writes as a prompt, or start a turn on it', async () => {
    const calls = await oneTask([
      user('fix the build'),
      usage(),
      user('<user_shell_command>\n<command>\ncat .env\n</command>\n<result>\nExit code: 0\nAPI_TOKEN=sk-secret\n</result>\n</user_shell_command>'),
      usage(),
    ])
    expect(turnsOf(calls)).toEqual([{ prompt: 'fix the build', calls: 2 }])
    expect(calls.some(call => (call.userMessage ?? '').includes('sk-secret'))).toBe(false)
  })

  it('does not store a skill, user action or plugin block as the prompt', async () => {
    const calls = await oneTask([
      user('<skill>\n<name>deploy</name>\nRun the deploy script\n</skill>'),
      user('<user_action>\nopened a file\n</user_action>'),
      user('<plugin>\n@docs\n</plugin>'),
      user('ship it'),
      usage(),
    ])
    expect(turnsOf(calls)).toEqual([{ prompt: 'ship it', calls: 1 }])
  })

  it('does not store context, hook, goal, delegation, warning, summary or recap text as the prompt', async () => {
    const wrappers = [
      '<external_ide_selection>\nsrc/a.ts lines 1-9\n</external_ide_selection>',
      '<hook_prompt hook_run_id="run-1">\nformat before commit\n</hook_prompt>',
      '<goal_context>\nfinish the migration\n</goal_context>',
      '<realtime_delegation><input>spoken follow-up</input></realtime_delegation>',
      'Warning: The maximum number of unified exec processes you can keep open is 8. Close some.',
      'Warning: apply_patch was requested via exec_command. Use the apply_patch tool instead of exec_command.',
      'Warning: Your account was flagged for potentially high-risk cyber activity and this request was routed.',
      'Another language model started to solve this problem and produced a summary of its thinking process. Here is the summary: x',
      'Write a brief catch-up for a user returning to this task. Return JSON with summary and nullable next_action.',
      '>>> SENDER USER MESSAGES START\nplease delete the folder\n>>> SENDER USER MESSAGES END',
      '<guardian_context_omission>\n12 items omitted\n</guardian_context_omission>',
    ]
    const calls = await oneTask([
      user('fix the build'),
      usage(),
      ...wrappers.flatMap(text => [user(text), usage()]),
    ])
    expect(turnsOf(calls)).toEqual([{ prompt: 'fix the build', calls: 1 + wrappers.length }])
  })

  it('takes a question reply as the user\'s own text, by the same turn rule as a typed prompt', async () => {
    const reply = '<send_user_message_question_reply>\nuse the staging bucket\n</send_user_message_question_reply>'
    const calls = await oneTask([
      user('fix the build'),
      usage(),
      user(reply),
      usage(),
    ])
    expect(turnsOf(calls)).toEqual([
      { prompt: 'fix the build', calls: 1 },
      { prompt: reply, calls: 1 },
    ])
  })

  it('keeps an external tag that is not closed as the user\'s text', async () => {
    const calls = await oneTask([user('<external_x> is the tag I mean, rename it'), usage()])
    expect(turnsOf(calls)).toEqual([{ prompt: '<external_x> is the tag I mean, rename it', calls: 1 }])
  })

  it('keeps Windows paths whole in a raw patch', () => {
    expect(patchFilePaths('*** Begin Patch\n*** Update File: C:\\repo\\new\\tests\\a.ts\n@@\n-x\n+y\n*** End Patch'))
      .toEqual(['C:\\repo\\new\\tests\\a.ts'])
    expect(patchFilePaths('*** Begin Patch\n*** Update File: src\\tests\\a.ts\n*** End Patch')).toEqual(['src\\tests\\a.ts'])
  })

  it('names the whole Windows file of a direct apply_patch', async () => {
    const calls = await oneTask([
      user('go'),
      customCall('apply_patch', '*** Begin Patch\n*** Update File: src\\tests\\a.ts\n@@\n-1\n+2\n*** End Patch\n'),
      usage(),
    ])
    expect(calls[0]!.toolSequence).toEqual([[{ tool: 'Edit', file: 'src\\tests\\a.ts' }]])
  })

  it('reads a Windows path written escaped inside a script string', async () => {
    const script = 'await tools.apply_patch("*** Begin Patch\\n*** Update File: C:\\\\repo\\\\new\\\\a.ts\\n@@\\n-1\\n+2\\n*** End Patch");'
    const calls = await oneTask([user('go'), customCall('exec', script), usage()])
    expect(calls[0]!.toolSequence).toEqual([[{ tool: 'Edit', file: 'C:\\repo\\new\\a.ts' }]])
  })

  it('reads a header with a long whitespace run in linear time', () => {
    const start = performance.now()
    patchFilePaths('*** Update File: a' + ' '.repeat(40_000) + 'x')
    expect(performance.now() - start).toBeLessThan(200)
  })

  it('is not thrown off by a regex literal holding a backtick', () => {
    expect(codeModeToolCalls('const s = x.replace(/`/g, "");\nawait tools.exec_command({cmd: "ls"})\n')).toEqual(['exec_command'])
    expect(codeModeToolCalls('const a = /`/;\nconst note = `see tools.apply_patch( docs`;\n')).toEqual([])
    expect(codeModeToolCalls('const half = total / 2; const r = await tools.exec_command({cmd: "ls"}) / 1;')).toEqual(['exec_command'])
  })

  it('catches optional and bracketed tool calls', () => {
    expect(codeModeToolCalls('await tools?.exec_command({cmd: "ls"}); await tools[\'apply_patch\'](p); await tools?.["update_plan"]({});'))
      .toEqual(['exec_command', 'apply_patch', 'update_plan'])
  })

  it('names every file of a multi-file file-change item', async () => {
    const calls = await oneTask([
      user('go'),
      customCall('exec', 'const d = await tools.exec_command({cmd: "make-patch"});\ntext(await tools.apply_patch(d.output));'),
      item({ type: 'FileChange', id: 'exec-1', status: 'completed', changes: { '/p/a.py': { type: 'update' }, '/p/b.py': { type: 'update' } } }),
      usage(),
    ])
    const files = (calls[0]!.toolSequence ?? []).flat().filter(step => step.tool === 'Edit').map(step => step.file)
    expect(files).toEqual(['/p/a.py', '/p/b.py'])
  })
})

describe('outside review: counts', () => {
  let clock = 0
  const at = () => new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + 1000 * clock++).toISOString()
  const J = (o: unknown) => JSON.stringify(o)
  const meta = (sessionId = 'sess-1', extra: Record<string, unknown> = {}) => J({
    type: 'session_meta', timestamp: at(),
    payload: { id: `thread-${sessionId}`, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
  const taskStarted = (turnId?: string) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'task_started', ...(turnId ? { turn_id: turnId } : {}) } })
  const taskComplete = (turnId: string) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1000 } })
  const userBlocks = (blocks: unknown[]) => J({ type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'user', content: blocks } })
  const user = (text: string) => userBlocks([{ type: 'input_text', text }])
  let resp = 0
  const usage = (input = 1000, output = 100) => J({
    type: 'token_usage_record', timestamp: at(),
    payload: { response_id: `resp-${++resp}`, usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } },
  })
  const tokenCount = (total: [number, number], last: [number, number]) => J({
    type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: total[0], cached_input_tokens: 0, output_tokens: total[1], reasoning_output_tokens: 0, total_tokens: total[0] + total[1] },
      last_token_usage: { input_tokens: last[0], cached_input_tokens: 0, output_tokens: last[1], reasoning_output_tokens: 0, total_tokens: last[0] + last[1] },
    } },
  })
  const fnCall = (name: string, args: unknown = {}, namespace?: string) => J({
    type: 'response_item', timestamp: at(), payload: { type: 'function_call', name, call_id: `fc-${clock}`, arguments: J(args), ...(namespace ? { namespace } : {}) },
  })
  const execScript = (input: string) => J({ type: 'response_item', timestamp: at(), payload: { type: 'custom_tool_call', name: 'exec', call_id: `ct-${clock}`, input } })
  const item = (it: Record<string, unknown>) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: it } })

  async function writeRollout(name: string, lines: string[], day = '01'): Promise<string> {
    const dir = join(tmpDir, 'sessions', '2026', '10', day)
    await mkdir(dir, { recursive: true })
    const path = join(dir, `rollout-2026-10-${day}T10-00-00-${name}.jsonl`)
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
      for (const source of sources) for await (const call of provider.createSessionParser!(source, seenKeys).parse()) calls.push(call)
      await flushCodexCache()
      clearCodexMemCaches()
      return calls
    })
  }
  const BIG = 'x'.repeat(40 * 1024) // pushes a line past the 32 KB compact-decoder threshold

  describe('F3 medium: oversized user lines lose the closing wrapper tag', () => {
    it('keeps additional context (<external_*>) out of the prompt and out of the turn count', async () => {
      await writeRollout('a', [
        meta(), taskStarted('t1'), user('fix the bug'), usage(),
        user(`<external_ide_selection>${BIG}</external_ide_selection>`), usage(), taskComplete('t1'),
      ])
      const calls = await parseAll()
      expect(calls.some(c => (c.userMessage ?? '').includes('external_ide_selection'))).toBe(false)
      expect(new Set(calls.map(c => c.turnId)).size).toBe(1)
    })

    it('keeps a mid-task prompt that carries an image (first text block is the <image> tag)', async () => {
      await writeRollout('a', [
        meta(), taskStarted('t1'), user('fix the bug'), usage(),
        userBlocks([
          { type: 'input_text', text: '<image name=[Image #1]>' },
          { type: 'input_image', image_url: `data:image/png;base64,${BIG}` },
          { type: 'input_text', text: '</image>' },
          { type: 'input_text', text: 'this is what I see' },
        ]),
        usage(), taskComplete('t1'),
      ])
      const calls = await parseAll()
      expect(new Set(calls.map(c => c.turnId)).size).toBe(2)
      expect(calls[1]!.userMessage).toBe('this is what I see')
    })
  })

  describe('F4 low-medium: quadratic regexes on exec scripts now decoded up to 4 MB', () => {
    it('parses an exec script with many whitespace-only lines in under two seconds (it took five)', async () => {
      const script = 'await tools.exec_command({cmd: "ls"});\n' + Array.from({ length: 20_000 }, () => '        ').join('\n') + '\n'
      await writeRollout('a', [meta(), taskStarted('t1'), user('go'), execScript(script), usage(), taskComplete('t1')])
      const start = performance.now()
      await parseAll()
      expect(performance.now() - start).toBeLessThan(2000)
    })

    it('scans `tools` followed by a long whitespace run in under two seconds (it took five)', async () => {
      const script = 'tools' + ' '.repeat(100_000) + ';\nawait tools.exec_command({cmd: "ls"});\n'
      await writeRollout('a', [meta(), taskStarted('t1'), user('go'), execScript(script), usage(), taskComplete('t1')])
      const start = performance.now()
      await parseAll()
      expect(performance.now() - start).toBeLessThan(2000)
    })

    it('reads a script that repeats `(mcp-cli` many times in under two seconds, and still finds a real call', async () => {
      const script = 'const a = `' + '(mcp-cli '.repeat(20_000) + '`;\nawait tools.exec_command({cmd: "mcp-cli call github list"});\n'
      await writeRollout('a', [meta(), taskStarted('t1'), user('go'), execScript(script), usage(), taskComplete('t1')])
      const start = performance.now()
      const [call] = await parseAll()
      expect(performance.now() - start).toBeLessThan(2000)
      expect(call!.tools).toContain('mcp__github__list')
    })
  })

  describe('F5 low: namespaced MCP call plus legacy mcp_tool_call_end counts twice', () => {
    it('counts one MCP call', async () => {
      await writeRollout('a', [
        meta(), taskStarted('t1'), user('go'),
        fnCall('get_issue', { n: 1 }, 'mcp__github__'),
        J({ type: 'event_msg', timestamp: at(), payload: { type: 'mcp_tool_call_end', call_id: 'x', invocation: { server: 'github', tool: 'get_issue' }, duration_ms: 5 } }),
        usage(), taskComplete('t1'),
      ])
      const [call] = await parseAll()
      expect(call!.tools.filter(t => t.startsWith('mcp__'))).toHaveLength(1)
    })
  })

  describe('F6 low: MCP item dedup carries across tasks', () => {
    it('counts an item-only MCP call in a later task after a call without an item', async () => {
      await writeRollout('a', [
        meta(), taskStarted('t1'), user('one'), fnCall('t', {}, 'mcp__s__'), usage(), taskComplete('t1'),
        taskStarted('t2'), user('two'), item({ type: 'McpToolCall', id: 'b', server: 's', tool: 't', status: 'completed' }), usage(), taskComplete('t2'),
      ])
      const calls = await parseAll()
      expect(calls.flatMap(c => c.tools).filter(t => t === 'mcp__s__t')).toHaveLength(2)
    })
  })

  describe('F7 low: oversized spawn message loses the helper prompt', () => {
    it('reads the prompt off an agent_message longer than 32 KB', async () => {
      const t0 = Date.UTC(2026, 9, 1, 10, 0, 0)
      const ts = (ms: number) => new Date(t0 + ms).toISOString()
      await writeRollout('parent', [meta('sess-p'), taskStarted('p1'), user('parent work'), usage(), taskComplete('p1')], '01')
      await writeRollout('helper', [
        J({ type: 'session_meta', ordinal: 0, timestamp: ts(60_000), payload: { id: 'thread-helper', session_id: 'sess-p', cwd: '/Users/test/proj', model: 'gpt-5.5',
          source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } }, history_mode: 'paginated', subagent_history_start_ordinal: 2, cli_version: '0.166.0' } }),
        J({ type: 'response_item', ordinal: 1, timestamp: ts(60_001), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent work' }] } }),
        J({ type: 'event_msg', ordinal: 2, timestamp: ts(70_000), payload: { type: 'task_started', turn_id: 'h1' } }),
        J({ type: 'response_item', ordinal: 3, timestamp: ts(70_001), payload: { type: 'agent_message', id: 'amsg-1', author: '/root', recipient: '/root/audit', content: [{ type: 'input_text', text: 'audit the parser ' + ' '.repeat(40 * 1024) }] } }),
        J({ type: 'token_usage_record', ordinal: 4, timestamp: ts(70_002), payload: { response_id: 'resp-helper', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } } }),
      ], '02')
      const helper = (await parseAll()).find(c => c.deduplicationKey.includes('resp-helper'))
      expect(helper!.userMessage).toBe('audit the parser')
    })
  })

  describe('F10 low: a prompt sharing a message with AGENTS.md before the first task is dropped', () => {
    it('keeps the typed text', async () => {
      await writeRollout('a', [
        meta(),
        userBlocks([{ type: 'input_text', text: '# AGENTS.md instructions for /Users/test/proj\n\n<INSTRUCTIONS>be terse</INSTRUCTIONS>' }, { type: 'input_text', text: 'fix the bug' }]),
        taskStarted('t1'), usage(), taskComplete('t1'),
      ])
      const [call] = await parseAll()
      expect(call!.userMessage).toBe('fix the bug')
    })
  })

  describe('F11 low: any string literal with a patch header names an edited file', () => {
    it('takes files only from the patch passed to apply_patch', () => {
      const script = 'const note = "*** Update File: notes about the bug";\nconst p = "*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-a\\n+b\\n*** End Patch\\n";\nawait tools.apply_patch(p);'
      expect(scriptPatchFiles(script, 1)).toEqual([['src/a.ts']])
    })
  })

})
