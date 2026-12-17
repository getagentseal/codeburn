// The session view of a Codex session, built from stored session data.
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { foldedSessionRows } from '../src/sessions-report.js'
import { redact, redactField, renderSessionWhyText, runSessionWhy, shellCommandDetail, toolLabel, type SessionWhy, type WhyStep } from '../src/session-why.js'
import type { SessionSummary } from '../src/types.js'

// The opaque run id the reader gives a helper thread (codex.ts codexHelperRunId).
const runOf = (thread: string) => createHash('sha256').update(`helper\0${thread}`).digest('hex').slice(0, 16)

const SID = '019e0a1b-2c3d-7e4f-8a5b-6c7d8e9f0a1b'
const SECRET = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
const base = Date.UTC(2026, 9, 1, 10, 0, 0)
const at = (sec: number) => new Date(base + sec * 1000).toISOString()

// The provider is built at import from CODEX_HOME, so the home is fixed for the file.
const root = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/codeburn-codex-why-${process.pid}-${Date.now()}`
  process.env['HOME'] = root
  process.env['USERPROFILE'] = root
  process.env['CODEX_HOME'] = `${root}/.codex`
  process.env['CODEBURN_CACHE_DIR'] = `${root}/cache`
  return root
})
const folder = join(root, 'work', 'app')

beforeEach(async () => {
  await rm(root, { recursive: true, force: true })
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CODEX_HOME', join(root, '.codex'))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'no-claude'))
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(root, 'no-desktop'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(root, 'no-copilot'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(root, 'no-store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(root, 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(root, 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(root, 'no-jb'))
  clearSessionCache()
  clearCodexMemCaches()
})

afterEach(() => {
  vi.restoreAllMocks()
  clearSessionCache()
  clearCodexMemCaches()
  vi.unstubAllEnvs()
})

afterAll(async () => { await rm(root, { recursive: true, force: true }) })

const J = (row: Record<string, unknown>) => JSON.stringify(row)
const meta = (sec: number, payload: Record<string, unknown> = {}) =>
  J({ type: 'session_meta', timestamp: at(sec), payload: { id: SID, session_id: SID, cwd: folder, originator: 'codex_exec', model: 'gpt-5.5', cli_version: '0.178.0', ...payload } })
const taskStarted = (sec: number, turnId: string) => J({ type: 'event_msg', timestamp: at(sec), payload: { type: 'task_started', turn_id: turnId } })
const taskComplete = (sec: number, turnId: string) => J({ type: 'event_msg', timestamp: at(sec), payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1000 } })
const user = (sec: number, ...texts: string[]) =>
  J({ type: 'response_item', timestamp: at(sec), payload: { type: 'message', role: 'user', content: texts.map(text => ({ type: 'input_text', text })) } })
const assistant = (sec: number, text: string) =>
  J({ type: 'response_item', timestamp: at(sec), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
const fnCall = (sec: number, name: string, args: unknown, namespace?: string) =>
  J({ type: 'response_item', timestamp: at(sec), payload: { type: 'function_call', name, ...(namespace ? { namespace } : {}), call_id: `fc-${sec}`, arguments: JSON.stringify(args) } })
const fnOut = (sec: number, output: string) =>
  J({ type: 'response_item', timestamp: at(sec), payload: { type: 'function_call_output', call_id: `fc-${sec - 1}`, output } })
const customCall = (sec: number, name: string, input: string) =>
  J({ type: 'response_item', timestamp: at(sec), payload: { type: 'custom_tool_call', name, call_id: `cc-${sec}`, input } })
const usage = (sec: number, id: string, input: number, cached: number, output: number) =>
  J({ type: 'token_usage_record', timestamp: at(sec), payload: { response_id: id, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } } })
const tokenCount = (sec: number, total: [number, number], last: [number, number]) => J({
  type: 'event_msg', timestamp: at(sec), payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: total[0], cached_input_tokens: 0, output_tokens: total[1], reasoning_output_tokens: 0, total_tokens: total[0] + total[1] },
    last_token_usage: { input_tokens: last[0], cached_input_tokens: 0, output_tokens: last[1], reasoning_output_tokens: 0, total_tokens: last[0] + last[1] },
  } },
})
const review = (sec: number, id: string) => J({
  type: 'event_msg', timestamp: at(sec), payload: {
    type: 'raw_response_completed', response_id: id, guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
    token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 4300 }, usage_metadata: null,
  },
})

const ENV = `<environment_context>\n  <cwd>${folder}</cwd>\n</environment_context>`
const PATCH = '*** Begin Patch\n*** Update File: src/login.ts\n@@\n-old\n+new\n*** Add File: src/login.test.ts\n+test\n*** End Patch'

// A rollout without a session id is named by its file.
const OLD = `rollout-2026-10-01T10-00-00-${SID}`

// Codex names a rollout by its thread id; the reader finds a child's parent by it.
async function writeRollout(name: string, lines: string[]): Promise<void> {
  const dir = join(root, '.codex', 'sessions', '2026', '10', '01')
  await mkdir(dir, { recursive: true })
  await mkdir(folder, { recursive: true })
  await writeFile(join(dir, `rollout-2026-10-01T10-00-00-${name}.jsonl`), lines.join('\n') + '\n')
}

// Prompt 1: a shell command, a two-file patch and an MCP call in one call, then
// a helper spawn (and a reviewer response); prompt 2: one call.
function parent(opts: { review?: boolean } = {}): string[] {
  return [
    meta(0),
    user(1, ENV),
    taskStarted(2, 't1'),
    user(3, `fix login ${SECRET} please`),
    fnCall(4, 'exec_command', { cmd: `git status && echo ${SECRET}` }),
    fnOut(5, 'OUTPUT-SENTINEL'),
    customCall(6, 'apply_patch', PATCH),
    fnCall(7, 'list_issues', { repo: 'app' }, 'mcp__github'),
    usage(8, 'resp-1', 12_000, 10_000, 400),
    assistant(9, 'REPLY-SENTINEL'),
    fnCall(10, 'spawn_agent', { message: 'look for the login bug', agent_type: 'explorer' }),
    usage(11, 'resp-2', 13_000, 12_000, 100),
    ...(opts.review ? [review(12, 'resp-review')] : []),
    taskComplete(13, 't1'),
    taskStarted(60, 't2'),
    user(61, 'now the tests'),
    fnCall(62, 'exec_command', { cmd: 'npm test' }),
    usage(63, 'resp-3', 15_000, 14_000, 200),
    taskComplete(64, 't2'),
  ]
}

// A helper that keeps the parent's session id: its copied history first (the
// parent's prompt and usage, within the fork burst), then its own task.
function helper(): string[] {
  return [
    meta(20, { id: 'thread-helper', source: { subagent: { thread_spawn: { parent_thread_id: SID, depth: 1, agent_role: 'explorer' } } }, thread_source: 'subagent' }),
    user(20.2, `fix login ${SECRET} please`),
    usage(20.4, 'resp-1', 12_000, 10_000, 400),
    taskStarted(30, 'h1'),
    user(31, 'look for the login bug'),
    fnCall(32, 'exec_command', { cmd: 'rg login src' }),
    usage(33, 'resp-h1', 5_000, 4_000, 80),
    taskComplete(34, 'h1'),
  ]
}

async function run(id: string): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { err += String(chunk); return true })
  const code = await runSessionWhy(id, 'json')
  vi.restoreAllMocks()
  return { code, out, err }
}

async function view(id = SID): Promise<SessionWhy> {
  const { code, out, err } = await run(id)
  expect(err).toBe('')
  expect(code).toBe(0)
  return JSON.parse(out) as SessionWhy
}

async function reported(id = SID): Promise<SessionSummary> {
  clearSessionCache()
  clearCodexMemCaches()
  return (await parseAllSessions(undefined, 'codex')).flatMap(p => p.sessions).find(s => s.sessionId === id)!
}

const modelSteps = (steps: WhyStep[]) => steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model')
const toolSteps = (steps: WhyStep[]) => steps.filter((s): s is Extract<WhyStep, { kind: 'tool' }> => s.kind === 'tool')
const allSteps = (why: SessionWhy) => why.turns.flatMap(t => [...t.steps, ...t.helpers.flatMap(h => h.steps)])
const numbersIn = (value: unknown): number[] =>
  typeof value === 'number' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(numbersIn) : []

// Every money and count total of the view against the sessions report.
function expectReportTotals(why: SessionWhy, s: SessionSummary): void {
  const helpers = why.turns.flatMap(t => t.helpers)
  expect(why.cost + why.helperCost).toBeCloseTo(s.totalCostUSD, 12)
  expect(modelSteps(allSteps(why)).reduce((n, m) => n + m.cost, 0)).toBeCloseTo(s.totalCostUSD, 12)
  expect(why.turns.reduce((n, t) => n + t.cost + t.helperCost, 0)).toBeCloseTo(s.totalCostUSD, 12)
  expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(s.apiCalls)
  const tokens = [why.tokens, ...helpers.map(h => h.tokens)]
  expect(tokens.reduce((n, t) => n + t.input, 0)).toBe(s.totalInputTokens)
  expect(tokens.reduce((n, t) => n + t.output, 0)).toBe(s.totalOutputTokens)
  expect(tokens.reduce((n, t) => n + t.cacheRead, 0)).toBe(s.totalCacheReadTokens)
  expect(tokens.reduce((n, t) => n + t.cacheWrite, 0)).toBe(s.totalCacheWriteTokens)
  expect(toolSteps(allSteps(why)).length).toBe(s.turns.flatMap(t => t.assistantCalls).reduce((n, c) => n + c.tools.length, 0))
  expect(numbersIn(why).every(n => Number.isFinite(n) && n >= 0)).toBe(true)
}

describe('codex session view', () => {
  it('opens a Codex session with the report\'s totals, and gives a missing id the no-match error', async () => {
    await writeRollout(SID, parent())
    const s = await reported()
    const why = await view()
    expect(why).toMatchObject({ sessionId: SID, project: s.project, startedAt: s.firstTimestamp, endedAt: s.lastTimestamp })
    expectReportTotals(why, s)
    expect(why.turns.map(t => t.prompt)).toEqual([
      { text: 'fix login ghp_•••• please', kind: 'text' },
      { text: 'now the tests', kind: 'text' },
    ])
    expect(why.models.map(m => m.model).sort()).toEqual(['GPT-5.5'])
    expect((await run('no-such-session')).code).toBe(1)
    expect((await run('no-such-session')).err).toContain('no session that --why can read matches')
  })

  it('draws each call as a model step with its tools, the command and the files they name', async () => {
    await writeRollout(SID, parent())
    const why = await view()
    const steps = why.turns[0]!.steps
    expect(steps.map(st => st.kind)).toEqual(['model', 'tool', 'tool', 'tool', 'model', 'tool'])
    const [shell, edit, mcp] = toolSteps(steps)
    expect(shell).toMatchObject({ name: 'Bash', isError: false, parent: 0, detail: { command: shellCommandDetail(`git status && echo ${SECRET}`) } })
    expect(shell!.label).toBe(redactField(toolLabel('Bash', { command: `git status && echo ${SECRET}` })))
    // One patch is one step, named by the first file it changes.
    expect(edit).toMatchObject({ name: 'Edit', label: 'login.ts', detail: { path: 'src/login.ts' } })
    expect(mcp).toMatchObject({ name: 'mcp__github__list_issues', label: '', detail: null })
    expect(toolSteps(steps)[3]).toMatchObject({ name: 'Agent', parent: 4 })
    expect(modelSteps(steps).map(m => m.toolCalls)).toEqual([3, 1])
    expect(modelSteps(steps)[0]!.tokens).toEqual({ input: 2000, output: 400, cacheRead: 10_000, cacheWrite: 0 })
    expect(why.turns[1]!.steps.map(st => st.kind)).toEqual(['model', 'tool'])
    expect(toolSteps(why.turns[1]!.steps)[0]!.detail).toEqual({ command: shellCommandDetail('npm test') })

    const text = JSON.stringify(why)
    for (const hidden of ['OUTPUT-SENTINEL', 'REPLY-SENTINEL', SECRET]) expect(text).not.toContain(hidden)
  })

  it('shows a reviewer\'s responses as a helper of the prompt, not as the prompt\'s own steps', async () => {
    await writeRollout(SID, parent({ review: true }))
    const s = await reported()
    const why = await view()
    const first = why.turns[0]!
    expect(modelSteps(first.steps)).toHaveLength(2)
    expect(first.helpers.map(h => [h.agentType, h.calls, h.models, h.task])).toEqual([['reviewer', 1, ['GPT-5.4 Mini'], '']])
    expect(first.helperCost).toBeCloseTo(first.helpers[0]!.cost, 12)
    expect(why.helperCount).toBe(1)
    expectReportTotals(why, s)
  })

  it('folds a helper that shares the session id into the prompt it ran under, never as a prompt, and its copied history is not new work', async () => {
    await writeRollout(SID, parent())
    await writeRollout('b', helper())
    const s = await reported()
    // The report holds the helper's own call once; the copied response is the parent's.
    expect(s.turns.flatMap(t => t.assistantCalls).filter(c => c.deduplicationKey.includes('resp-1'))).toHaveLength(1)
    const why = await view()
    expectReportTotals(why, s)
    expect(why.turns.map(t => t.prompt.text)).toEqual(['fix login ghp_•••• please', 'now the tests'])
    expect(why.turns.some(t => t.prompt.text.includes('look for the login bug'))).toBe(false)
    const helpers = why.turns[0]!.helpers
    // The helper's prompt is the message it was started with.
    expect(helpers.map(h => [h.id, h.agentType, h.calls, h.description, h.task])).toEqual([[runOf('thread-helper'), 'explorer', 1, '', 'look for the login bug']])
    const run = helpers.find(h => h.id === runOf('thread-helper'))!
    // The two copied lines are counted, not drawn.
    expect(run.copiedItems).toBe(2)
    expect(helpers.find(h => h.agentType === 'reviewer')?.copiedItems).toBeUndefined()
    expect(why.copiedItems).toBeUndefined()
    expect(run.delegatedAt).toBe(at(33))
    expect(run.steps.map(st => st.kind)).toEqual(['model', 'tool'])
    expect(toolSteps(run.steps)[0]!.detail).toEqual({ command: shellCommandDetail('rg login src') })
    expect(why.turns[1]!.helpers).toEqual([])
  })

  it('reads a paginated helper\'s copy boundary: lines before it are the parent\'s, the spawn message is no prompt', async () => {
    await writeRollout(SID, parent())
    const line = (ordinal: number, row: Record<string, unknown>) => J({ ordinal, ...row })
    await writeRollout('b', [
      line(0, { type: 'session_meta', timestamp: at(20), payload: { id: 'thread-pg', session_id: SID, cwd: folder, model: 'gpt-5.5', cli_version: '0.178.0',
        history_mode: 'paginated', subagent_history_start_ordinal: 4, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: SID } } } } }),
      line(1, { type: 'event_msg', timestamp: at(2), payload: { type: 'task_started', turn_id: 't1' } }),
      line(2, { type: 'response_item', timestamp: at(3), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix login please' }] } }),
      line(3, { type: 'response_item', timestamp: at(4), payload: { type: 'function_call', name: 'exec_command', call_id: 'fc-copied', arguments: '{"cmd":"COPIED-SENTINEL"}' } }),
      line(4, { type: 'event_msg', timestamp: at(40), payload: { type: 'task_started', turn_id: 'h1' } }),
      line(5, { type: 'response_item', timestamp: at(41), payload: { type: 'agent_message', id: 'amsg-1', author: '/root', recipient: '/root/audit', content: [{ type: 'input_text', text: 'SPAWN-SENTINEL audit the parser' }] } }),
      line(6, { type: 'token_usage_record', timestamp: at(42), payload: { response_id: 'resp-pg', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } } }),
      line(7, { type: 'event_msg', timestamp: at(43), payload: { type: 'task_complete', turn_id: 'h1', duration_ms: 10 } }),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    expect(why.turns).toHaveLength(2)
    const text = JSON.stringify(why)
    expect(text).not.toContain('COPIED-SENTINEL')
    expect(why.turns.some(t => t.prompt.text.includes('SPAWN-SENTINEL'))).toBe(false)
    expect(why.turns[0]!.helpers.find(h => h.id === runOf('thread-pg'))).toMatchObject({ calls: 1, toolCalls: 0, task: 'SPAWN-SENTINEL audit the parser', copiedItems: 3 })
  })

  it('lists model and tool steps in start order, each call\'s tools in their order', async () => {
    await writeRollout('a', [
      meta(0),
      taskStarted(2, 't1'),
      user(3, 'go'),
      fnCall(4, 'exec_command', { cmd: 'ls' }),
      fnCall(5, 'read_file', { path: 'src/a.ts' }),
      usage(8, 'resp-1', 1000, 0, 10),
      fnCall(9, 'exec_command', { cmd: 'pwd' }),
      usage(11, 'resp-2', 1100, 0, 10),
      fnCall(12, 'exec_command', { cmd: 'whoami' }),
      J({ type: 'token_usage_record', payload: { response_id: 'resp-3', usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 } } }),
      taskComplete(13, 't1'),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    const steps = why.turns[0]!.steps
    expect(steps.map(st => st.start)).toEqual([...steps.map(st => st.start)].sort((a, b) => a - b))
    // The call with no time sits at the prompt's start, after the call already
    // there; its tool keeps the time its item recorded. A model step starts no
    // later than its first tool.
    expect(steps.map(st => (st.kind === 'model' ? 'model' : st.detail?.command ?? st.detail?.path))).toEqual([
      'model', shellCommandDetail('ls'), 'model', 'src/a.ts', 'model', shellCommandDetail('pwd'), shellCommandDetail('whoami'),
    ])
    for (const st of toolSteps(steps)) expect(steps[st.parent]!.kind).toBe('model')
    expect(toolSteps(steps).map(st => st.parent)).toEqual([0, 0, 4, 2])
    // The prompt starts at its first item (ls, at 4s); the first response runs
    // from there to its usage line.
    expect(why.turns[0]!.ts).toBe(at(4))
    expect(steps[0]).toMatchObject({ kind: 'model', start: 0, end: 4000 })
    expect(steps[4]).toMatchObject({ kind: 'model', start: 5000, end: 7000 })
    expect(modelSteps(steps).map(m => m.answer ?? false)).toEqual([false, false, true])
  })

  it('shows a reviewer once among the helpers, its responses from its own rollout and the parent\'s counted once', async () => {
    await writeRollout(SID, parent({ review: true }))
    await writeRollout('b', [
      J({ type: 'session_meta', timestamp: at(12.5), payload: { id: 'thread-review', session_id: SID, cwd: folder, model: 'gpt-5.4-mini', cli_version: '0.178.0',
        thread_source: 'guardian_review', parent_thread_id: SID, source: { subagent: { other: 'guardian' } } } }),
      taskStarted(20, 'r1'),
      user(20.5, '>>> SENDER USER MESSAGES START\nfix login'),
      J({ type: 'token_usage_record', timestamp: at(21), payload: { response_id: 'resp-review', usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 0 } } }),
      J({ type: 'token_usage_record', timestamp: at(22), payload: { response_id: 'resp-review-2', usage: { input_tokens: 4500, cached_input_tokens: 1000, output_tokens: 200, reasoning_output_tokens: 0 } } }),
      taskComplete(23, 'r1'),
    ])
    const s = await reported()
    expect(s.turns.flatMap(t => t.assistantCalls).filter(c => c.deduplicationKey.includes('resp-review'))).toHaveLength(2)
    const why = await view()
    expectReportTotals(why, s)
    const reviewers = why.turns.flatMap(t => t.helpers).filter(h => h.agentType === 'reviewer')
    expect(reviewers.map(h => [h.calls, h.task])).toEqual([[2, '']])
    expect(why.helperCount).toBe(1)
    expect(why.helperCost).toBeCloseTo(reviewers[0]!.cost, 12)
    expect(why.turns.map(t => t.prompt.text)).not.toContain('fix login')
  })

  it('takes a helper\'s prompt from the message that started it, never from a notice it got later', async () => {
    await writeRollout(SID, parent())
    await writeRollout('b', [
      meta(20, { id: 'thread-helper', source: { subagent: { thread_spawn: { parent_thread_id: SID, depth: 1 } } }, thread_source: 'subagent' }),
      taskStarted(30, 'h1'),
      user(31, '<subagent_notification>\n{"agent_path":"/root/x/y","status":"completed"}\n</subagent_notification>'),
      usage(32, 'resp-h0', 3_000, 0, 40),
      taskComplete(33, 'h1'),
      taskStarted(35, 'h2'),
      user(36, 'check the login flow\nthen report'),
      usage(37, 'resp-h1', 5_000, 4_000, 80),
      taskComplete(38, 'h2'),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    const run = why.turns[0]!.helpers.find(h => h.id === runOf('thread-helper'))!
    expect(run).toMatchObject({ calls: 2, task: 'check the login flow' })
    expect(JSON.stringify(why)).not.toContain('subagent_notification')
  })

  it('opens a user fork as its own session that links to where it came from, counts its copied history, and keeps the count across an appended read', async () => {
    const FORK = '019e0a1b-2c3d-7e4f-8a5b-000000000f0f'
    await writeRollout(SID, parent())
    const head = [
      meta(100, { id: FORK, session_id: FORK, forked_from_id: SID }),
      user(100.2, 'fix login please'),
      usage(100.4, 'resp-1', 12_000, 10_000, 400),
      fnCall(100.6, 'exec_command', { cmd: 'COPIED-SENTINEL' }),
      taskStarted(110, 'f1'),
    ]
    await writeRollout('b', head)
    await reported(FORK)
    await writeRollout('b', [...head, user(111, 'try another way'), usage(112, 'resp-f1', 3_000, 0, 50), taskComplete(113, 'f1')])
    const s = await reported(FORK)
    const why = await view(FORK)
    expectReportTotals(why, s)
    expect(why.copiedItems).toBe(3)
    expect(why.turns.flatMap(t => t.helpers)).toEqual([])
    expect(renderSessionWhyText(why)).toContain('Copied 3 items of parent history (not counted)')
    expect(JSON.stringify(why)).not.toContain('COPIED-SENTINEL')
    expect(why.forkedFrom).toBe(SID)
    expect(why.parentId).toBeUndefined()
    expect(renderSessionWhyText(why)).toContain(`Forked from ${SID.slice(0, 8)}`)
    // The fork is not a helper of the session it came from, and has its own row.
    const source = await view()
    expect(source.forkedFrom).toBeUndefined()
    expect(source.turns.flatMap(t => t.helpers).map(h => h.id)).not.toContain(FORK)
    expect(renderSessionWhyText(source)).not.toContain('Copied')
    expect(renderSessionWhyText(source)).not.toContain('Forked from')
    clearSessionCache()
    clearCodexMemCaches()
    expect(foldedSessionRows(await parseAllSessions(undefined, 'codex')).map(r => r.sessionId).sort()).toEqual([FORK, SID].sort())
  })

  it('opens a session being written right now with the report\'s totals, its helper included', async () => {
    await writeRollout(SID, parent())
    await writeRollout('b', helper())
    await reported()
    // The parent gets one more line after both rollouts were stored.
    await writeRollout(SID, [...parent(), taskStarted(70, 't3'), user(71, 'one more'), usage(72, 'resp-4', 16_000, 15_000, 100)])
    // Opened before any refresh has stored the new line.
    const why = await view()
    const s = await reported()
    expectReportTotals(why, s)
    expect(why.project).toBe(s.project)
    expect(why.turns.flatMap(t => t.helpers).map(h => h.id)).toEqual([runOf('thread-helper')])
  })

  it('takes the title the report shows, from the session index too', async () => {
    await writeRollout(SID, parent())
    await writeFile(join(root, '.codex', 'session_index.jsonl'), JSON.stringify({ id: SID, thread_name: 'Login fixes' }) + '\n')
    const s = await reported()
    expect(s.title).toBe('Login fixes')
    const why = await view()
    expect(why.title).toBe('Login fixes')
  })

  it('counts a copied parent meta line among the copied items', async () => {
    const FORK = '019e0a1b-2c3d-7e4f-8a5b-000000000f2f'
    await writeRollout(SID, parent())
    await writeRollout(FORK, [
      meta(100, { id: FORK, session_id: FORK, forked_from_id: SID }),
      meta(100.1),
      user(100.2, 'fix login please'),
      usage(100.4, 'resp-1', 12_000, 10_000, 400),
      taskStarted(110, 'f1'),
      user(111, 'go on'),
      usage(112, 'resp-f1', 3_000, 0, 50),
      taskComplete(113, 'f1'),
    ])
    const s = await reported(FORK)
    const why = await view(FORK)
    expectReportTotals(why, s)
    expect(why.copiedItems).toBe(3)
  })

  it('asks the copy check again after a read that ended inside an undecided burst, so a resumed read counts as a full one', async () => {
    const FORK = '019e0a1b-2c3d-7e4f-8a5b-000000000f1f'
    for (const [resp, copied] of [['resp-1', 5], ['resp-own', undefined]] as const) {
      await rm(root, { recursive: true, force: true })
      clearSessionCache()
      clearCodexMemCaches()
      await writeRollout(SID, parent())
      // A build before 0.156: the copy check reads the burst.
      const head = [meta(100, { id: FORK, session_id: FORK, forked_from_id: SID, cli_version: '0.150.0' }), user(100.2, 'fix login please'), assistant(100.3, 'on it'), taskComplete(100.35, 'f0'), taskStarted(100.36, 'f1')]
      await writeRollout(FORK, head)
      await reported(FORK)
      await writeRollout(FORK, [...head, usage(100.4, resp, 12_000, 10_000, 400), user(111, 'go on'), usage(112, 'resp-f1', 3_000, 0, 50), taskComplete(113, 'f1')])
      const resumed = await view(FORK)
      await rm(join(root, 'cache'), { recursive: true, force: true })
      clearSessionCache()
      clearCodexMemCaches()
      const cold = await view(FORK)
      expect([resumed.copiedItems, cold.copiedItems]).toEqual([copied, copied])
      expect(resumed.cost).toBeCloseTo(cold.cost, 12)
    }
  })

  it('shows a failed shell step as an error with its exit code, and each step for the time it ran', async () => {
    await writeRollout('a', [
      meta(0),
      taskStarted(2, 't1'),
      user(3, 'build it'),
      fnCall(4, 'exec_command', { cmd: 'make' }),
      fnOut(5, 'Chunk ID: a1\nWall time: 0.2 seconds\nProcess exited with code 2\nOriginal token count: 3\nOutput:\nOUTPUT-SENTINEL'),
      usage(6, 'resp-1', 1000, 0, 10),
      customCall(7, 'exec', 'await tools.exec_command({cmd: "make build"})'),
      J({ type: 'event_msg', timestamp: at(8), payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'x1', command: ['/bin/zsh', '-lc', 'make build'], cwd: `file://${folder}`, status: 'completed', exit_code: 0, duration: { secs: 1, nanos: 500_000_000 }, source: 'unified_exec_startup' } } }),
      usage(9, 'resp-2', 1100, 0, 10),
      taskComplete(10, 't1'),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    const [failed, ok] = toolSteps(why.turns[0]!.steps)
    expect(failed).toMatchObject({ name: 'Bash', isError: true, error: { exitCode: 2, cause: 'non-zero exit' }, detail: { command: shellCommandDetail('make') } })
    expect(ok).toMatchObject({ name: 'Bash', isError: false, detail: { command: shellCommandDetail('make build') } })
    expect(ok!.end - ok!.start).toBe(1500)
    // The prompt starts at its first item, the shell call written before the
    // usage line of the response that asked for it, so that step keeps its time.
    expect(why.turns[0]!.ts).toBe(at(4))
    expect([failed!.start, failed!.end]).toEqual([0, 1000])
    expect(JSON.stringify(why)).not.toContain('OUTPUT-SENTINEL')
  })

  it('puts a compaction on its prompt without adding a step', async () => {
    await writeRollout('a', [
      meta(0),
      taskStarted(2, 't1'),
      user(3, 'go'),
      usage(4, 'resp-1', 1000, 0, 10),
      J({ type: 'compacted', timestamp: at(5), payload: { message: '', window_number: 2 } }),
      J({ type: 'event_msg', timestamp: at(5.5), payload: { type: 'item_completed', item: { type: 'ContextCompaction', id: 'cc1' } } }),
      usage(6, 'resp-2', 1100, 0, 10),
      taskComplete(7, 't1'),
      taskStarted(20, 't2'),
      user(21, 'more'),
      usage(22, 'resp-3', 1200, 0, 10),
      taskComplete(23, 't2'),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    expect(why.turns.map(t => t.compactions ?? [])).toEqual([[at(5)], []])
    expect(why.turns[0]!.steps.map(st => st.kind)).toEqual(['model', 'model'])
  })

  it('marks the model step of a task that ended on a usage limit as a quota failure', async () => {
    await writeRollout('a', [
      meta(0),
      taskStarted(2, 't1'),
      user(3, 'go'),
      usage(4, 'resp-1', 1000, 0, 10),
      J({ type: 'event_msg', timestamp: at(5), payload: { type: 'task_complete', turn_id: 't1', error: { message: 'You have hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } } }),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    expect(modelSteps(why.turns[0]!.steps).map(m => m.failure)).toEqual(['quota'])
  })

  it('takes a prompt\'s wall time from the task length Codex recorded, when it is longer than its calls', async () => {
    await writeRollout('a', [
      meta(0),
      taskStarted(2, 't1'),
      user(3, 'go'),
      usage(4, 'resp-1', 1000, 0, 10),
      usage(6, 'resp-2', 1100, 0, 10),
      J({ type: 'event_msg', timestamp: at(12), payload: { type: 'task_complete', turn_id: 't1', duration_ms: 9_500, time_to_first_token_ms: 800 } }),
      taskStarted(20, 't2'),
      user(21, 'more'),
      usage(22, 'resp-3', 1200, 0, 10),
      usage(25, 'resp-4', 1300, 0, 10),
      J({ type: 'event_msg', timestamp: at(26), payload: { type: 'task_complete', turn_id: 't2', duration_ms: 100 } }),
    ])
    const s = await reported()
    const why = await view()
    expectReportTotals(why, s)
    expect(why.turns.map(t => t.wallMs)).toEqual([9_500, 3_000])
  })

  it('names the session a helper with its own session id was started from, and folds such helpers into their root as the list does', async () => {
    const CHILD = '019e0a1b-2c3d-7e4f-8a5b-00000000c41d'
    const GRAND = '019e0a1b-2c3d-7e4f-8a5b-00000000c42d'
    const spawned = (id: string, from: string, sec: number, text: string, resp: string) => [
      meta(sec, { id, session_id: id, source: { subagent: { thread_spawn: { parent_thread_id: from, depth: 1, agent_role: 'explorer' } } }, thread_source: 'subagent' }),
      taskStarted(sec + 10, 'c1'),
      user(sec + 11, text),
      fnCall(sec + 12, 'exec_command', { cmd: 'rg parse' }),
      usage(sec + 13, resp, 2000, 0, 20),
      taskComplete(sec + 14, 'c1'),
    ]
    await writeRollout(SID, parent())
    await writeRollout(CHILD, spawned(CHILD, SID, 30, 'audit the parser', 'resp-c1'))
    await writeRollout(GRAND, spawned(GRAND, CHILD, 50, 'check one file', 'resp-g1'))
    clearSessionCache()
    clearCodexMemCaches()
    const rows = foldedSessionRows(await parseAllSessions(undefined, 'codex'))
    expect(rows.map(r => r.sessionId)).toEqual([SID])
    const row = rows[0]!
    const why = await view()
    expect(why.parentId).toBeUndefined()
    expect(why.cost + why.helperCost).toBeCloseTo(row.cost, 12)
    const helpers = why.turns.flatMap(t => t.helpers)
    expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(row.calls)
    expect([why.tokens, ...helpers.map(h => h.tokens)].reduce((n, t) => n + t.input, 0)).toBe(row.inputTokens)
    expect(modelSteps(allSteps(why)).reduce((n, m) => n + m.cost, 0)).toBeCloseTo(row.cost, 12)
    const byId = new Map(helpers.map(h => [h.id, h]))
    expect(byId.get(CHILD)).toMatchObject({ agentType: 'explorer', calls: 1, toolCalls: 1, task: 'audit the parser', parentId: null })
    expect(byId.get(GRAND)).toMatchObject({ agentType: 'explorer', calls: 1, task: 'check one file', parentId: CHILD })
    const child = await view(CHILD)
    expect(child.parentId).toBe(SID)
    expect(child.turns.flatMap(t => t.helpers).map(h => h.id)).toEqual([GRAND])
  })

  it('nests a helper whose parent helper made no calls under the nearest one that did', async () => {
    const A = '019e0a1b-2c3d-7e4f-8a5b-00000000c51d'
    const B = '019e0a1b-2c3d-7e4f-8a5b-00000000c52d'
    const C = '019e0a1b-2c3d-7e4f-8a5b-00000000c53d'
    const spawned = (id: string, from: string, sec: number, text: string, resp: string) => [
      meta(sec, { id, session_id: id, source: { subagent: { thread_spawn: { parent_thread_id: from, depth: 1, agent_role: 'explorer' } } }, thread_source: 'subagent' }),
      taskStarted(sec + 10, 'c1'),
      user(sec + 11, text),
      usage(sec + 13, resp, 2000, 0, 20),
      taskComplete(sec + 14, 'c1'),
    ]
    await writeRollout(SID, parent())
    await writeRollout(A, spawned(A, SID, 30, 'audit the parser', 'resp-a1'))
    await writeRollout(C, spawned(C, B, 50, 'check one file', 'resp-c1'))
    clearSessionCache()
    clearCodexMemCaches()
    const sessions = (await parseAllSessions(undefined, 'codex')).flatMap(p => p.sessions)
    // B, between A and C, holds no call.
    const a = sessions.find(x => x.sessionId === A)!
    const b: SessionSummary = { ...a, sessionId: B, title: 'wait for it', lineage: { ...a.lineage!, parentSessionId: A }, turns: [], apiCalls: 0, totalCostUSD: 0 } as SessionSummary
    const stored = [...sessions, b]
    const { codexSessionWhy } = await import('../src/providers/codex-session-view.js')
    const why = await codexSessionWhy(sessions.find(x => x.sessionId === SID)!, stored)
    const byId = new Map(why.turns.flatMap(t => t.helpers).map(h => [h.id, h]))
    expect([...byId.keys()].sort()).toEqual([A, C])
    expect(byId.get(C)).toMatchObject({ calls: 1, parentId: A, nested: true })
  })

  it('never shows wrapper text as the prompt, in a rollout without task ids too', async () => {
    await writeRollout(SID, [
      J({ type: 'session_meta', timestamp: at(0), payload: { id: SID, cwd: folder, model: 'gpt-5', cli_version: '0.30.0' } }),
      user(1, ENV),
      tokenCount(2, [1000, 50], [1000, 50]),
      user(3, `# AGENTS.md instructions for ${folder}\n\n<INSTRUCTIONS>\nbe terse\n</INSTRUCTIONS>`, 'rename the helper'),
      tokenCount(4, [3000, 100], [2000, 50]),
      user(5, '<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>'),
      tokenCount(6, [6000, 200], [3000, 100]),
    ])
    const s = await reported(OLD)
    const why = await view(OLD)
    expectReportTotals(why, s)
    for (const t of why.turns) expect(t.prompt.text).not.toMatch(/environment_context|AGENTS\.md|INSTRUCTIONS|turn_aborted|interrupted/)
    expect(why.turns.map(t => t.prompt.kind)).toContain('system')
    expect(why.turns.map(t => t.prompt.text)).toContain('rename the helper')
  })

  it('masks secrets in prompts, commands, paths and tool names, and a secret cut by the stored prompt\'s length', async () => {
    const long = 'word '.repeat(96) + SECRET
    await writeRollout('a', [
      meta(0),
      taskStarted(1, 't1'),
      user(2, long),
      fnCall(3, 'exec_command', { cmd: `export API_KEY=${SECRET.slice(4)}\ncurl -H "Authorization: Bearer ${SECRET}" x` }),
      fnCall(4, 'read_file', { path: `/tmp/${SECRET}/a.ts` }),
      fnCall(5, SECRET, {}, 'mcp__vault'),
      usage(6, 'resp-1', 1000, 0, 10),
      taskComplete(7, 't1'),
    ])
    const why = await view()
    const text = JSON.stringify(why)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(SECRET.slice(4, 20))
    expect(why.turns[0]!.prompt).toEqual({ text: 'word '.repeat(96).trimEnd() + '…', kind: 'text' })
  })

  it('opens a token_count-only rollout of an old CLI with its totals', async () => {
    await writeRollout(SID, [
      J({ type: 'session_meta', timestamp: at(0), payload: { id: SID, cwd: folder, model: 'gpt-5', cli_version: '0.30.0' } }),
      J({ type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5', cwd: folder } }),
      user(2, 'first'),
      fnCall(3, 'shell', { command: ['bash', '-lc', 'ls -la'] }),
      tokenCount(4, [1000, 50], [1000, 50]),
      user(5, 'second'),
      tokenCount(6, [2500, 120], [1500, 70]),
    ])
    const s = await reported(OLD)
    const why = await view(OLD)
    expectReportTotals(why, s)
    expect(why.turns.map(t => t.prompt.text)).toEqual(['first', 'second'])
  })

  it('stays fast and bounded on an oversized prompt, a huge command and a script with thousands of calls', async () => {
    const script = Array.from({ length: 20_000 }, (_, i) => `await tools.exec_command({ cmd: "echo ${i}" })`).join('\n')
    const hugeCmd = 'A=1; '.repeat(200_000) + 'echo done\n' + 'line\n'.repeat(100_000)
    await writeRollout('a', [
      meta(0),
      taskStarted(1, 't1'),
      user(2, 'p'.repeat(3_000_000)),
      fnCall(3, 'exec_command', { cmd: hugeCmd }),
      customCall(4, 'exec', script),
      usage(5, 'resp-1', 1000, 0, 10),
      taskComplete(6, 't1'),
    ])
    const s = await reported()
    const started = performance.now()
    const why = await view()
    expect(performance.now() - started).toBeLessThan(10_000)
    expectReportTotals(why, s)
    expect(why.turns[0]!.prompt.text.length).toBeLessThanOrEqual(2001)
    const tools = toolSteps(why.turns[0]!.steps)
    expect(tools.length).toBe(20_001)
    for (const t of tools.slice(0, 3)) {
      expect(t.label.length).toBeLessThanOrEqual(101)
      expect((t.detail?.command ?? '').length).toBeLessThan(40 * 402 + 100)
    }
  }, 60_000)

  it('serves the same view from stored data and from a read in memory', async () => {
    await writeRollout(SID, parent())
    await writeRollout('b', helper())
    const s = await reported()
    const stored = await view()
    await rm(join(root, 'cache'), { recursive: true, force: true })
    clearSessionCache()
    clearCodexMemCaches()
    const fresh = await view()
    expect(fresh.cost + fresh.helperCost).toBeCloseTo(s.totalCostUSD, 12)
    expect({ ...fresh, findings: [] }).toEqual({ ...stored, findings: [] })
    expect(redact(fresh.title)).toBe(fresh.title)
  })
})
