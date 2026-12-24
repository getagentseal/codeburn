// Reuse the served-report fixtures. Claude and Vercel have no served fixture,
// and Codex needs a complete task boundary to exercise checkpoint persistence.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { jsonl, write as put, type ServedFixture } from './fixtures/served/index.js'

function claudeSample(home: string): Record<string, string> {
  const root = join(home, '.claude')
  const dir = join(root, 'projects', '-work-app')
  const cwd = '/work/app'
  const user = (ts: string, text: string, extra = {}) => ({
    type: 'user',
    sessionId: 'sess-1',
    timestamp: ts,
    cwd,
    gitBranch: 'main',
    message: { role: 'user', content: text },
    ...extra,
  })
  const asst = (id: string, ts: string, usage: Record<string, unknown>, content: unknown[], extra = {}) => ({
    type: 'assistant',
    sessionId: 'sess-1',
    timestamp: ts,
    cwd,
    gitBranch: 'main',
    message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content, usage },
    ...extra,
  })
  const result = (ts: string, toolUseId: string, toolUseResult: Record<string, unknown>, isError = false) => ({
    type: 'user',
    sessionId: 'sess-1',
    timestamp: ts,
    cwd,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok', is_error: isError }] },
    toolUseResult,
  })
  put(
    join(dir, 'sess-1.jsonl'),
    jsonl(
      {
        type: 'attachment',
        sessionId: 'sess-1',
        timestamp: '2026-09-20T10:00:00.000Z',
        cwd,
        attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__ctx__search'] },
      },
      user('2026-09-20T10:00:01.000Z', 'fix the parser bug, see https://github.com/acme/app/pull/12'),
      asst(
        'msg-a',
        '2026-09-20T10:00:02.000Z',
        { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 },
        [
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'git commit -m "fix"' } },
          { type: 'tool_use', id: 'tu-2', name: 'Edit', input: { file_path: '/work/app/a.ts', old_string: 'a', new_string: 'b' } },
          { type: 'tool_use', id: 'tu-3', name: 'mcp__ctx__search', input: { q: 'x' } },
        ],
      ),
      result('2026-09-20T10:00:03.000Z', 'tu-1', { stdout: '[main 0f1e2d3] fix\n', stderr: '', interrupted: false }),
      result('2026-09-20T10:00:03.500Z', 'tu-2', { structuredPatch: [{ lines: ['-a', '+b', '+c'] }], userModified: true }),
      { type: 'pr-link', sessionId: 'sess-1', timestamp: '2026-09-20T10:00:04.000Z', cwd, prUrl: 'https://github.com/acme/app/pull/12' },
      { type: 'ai-title', sessionId: 'sess-1', timestamp: '2026-09-20T10:00:04.500Z', aiTitle: 'Fix the parser bug' },
      user('2026-09-20T11:00:00.000Z', 'no, that is wrong, launch a reviewer'),
      asst('msg-b', '2026-09-20T11:00:02.000Z', { input_tokens: 80, output_tokens: 20 }, [
        {
          type: 'tool_use',
          id: 'toolu_a1',
          name: 'Agent',
          input: { subagent_type: 'Explore', description: 'Review the parser fix', prompt: 'review' },
        },
      ]),
      result('2026-09-20T11:00:30.000Z', 'toolu_a1', { status: 'completed', agentId: 'a1' }),
      user('2026-09-21T09:00:00.000Z', 'run the tests'),
      asst('msg-c', '2026-09-21T09:00:02.000Z', { input_tokens: 60, output_tokens: 30 }, [
        { type: 'tool_use', id: 'tu-4', name: 'Bash', input: { command: 'npm test' } },
      ]),
      result('2026-09-21T09:00:05.000Z', 'tu-4', { stdout: 'fail', stderr: '' }, true),
      // The copy Claude Code can write at auto-compact, with nothing but the cache-write split. It counts nowhere.
      asst('msg-c', '2026-09-21T09:00:06.000Z', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 700, ephemeral_1h_input_tokens: 0 } }, []),
    ),
  )
  const agent = join(dir, 'sess-1', 'subagents', 'agent-a1.jsonl')
  put(
    agent,
    jsonl(
      { ...user('2026-09-20T11:00:03.000Z', 'review'), isSidechain: true, agentId: 'a1' },
      {
        ...asst('msg-s1', '2026-09-20T11:00:10.000Z', { input_tokens: 500, output_tokens: 70 }, [
          { type: 'tool_use', id: 'tu-s1', name: 'Read', input: { file_path: '/work/app/a.ts' } },
        ]),
        isSidechain: true,
        agentId: 'a1',
      },
    ),
  )
  put(
    agent.replace(/\.jsonl$/, '.meta.json'),
    JSON.stringify({ agentType: 'Explore', description: 'Review the parser fix', toolUseId: 'toolu_a1' }),
  )
  put(
    join(root, 'projects', '-work-lib', 'sess-2.jsonl'),
    jsonl(
      {
        type: 'user',
        sessionId: 'sess-2',
        timestamp: '2026-09-22T08:00:00.000Z',
        cwd: '/work/lib',
        message: { role: 'user', content: 'add a feature' },
      },
      {
        type: 'assistant',
        sessionId: 'sess-2',
        timestamp: '2026-09-22T08:00:05.000Z',
        cwd: '/work/lib',
        message: {
          id: 'msg-d',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          content: [{ type: 'tool_use', id: 'tu-5', name: 'Write', input: { file_path: '/work/lib/b.ts', content: 'x' } }],
          usage: {
            input_tokens: 900,
            output_tokens: 400,
            cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
            cache_creation_input_tokens: 300,
          },
        },
      },
    ),
  )
  return { CLAUDE_CONFIG_DIR: root, CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop-sessions') }
}

export const VERCEL_ROWS = [
  { day: '2026-09-20', model: 'anthropic/claude-sonnet-4.6', total_cost: 1.25, input_tokens: 1000, output_tokens: 200, request_count: 3 },
  { day: '2026-09-21', model: 'openai/gpt-5.3-codex', total_cost: 0.5, input_tokens: 400, output_tokens: 90, request_count: 2 },
]

function codexExtra(home: string): void {
  // one rollout with task boundaries, so the decoder saves a resume point
  const rows: unknown[] = [
    {
      type: 'session_meta',
      timestamp: '2026-04-16T10:00:00Z',
      payload: { cwd: '/work/app', originator: 'codex-cli', id: 'sess-c', model: 'gpt-5.3-codex' },
    },
  ]
  let total = 0
  for (const [i, ts] of ['2026-04-16T10:01:00Z', '2026-04-16T10:05:00Z', '2026-04-16T10:09:00Z'].entries()) {
    rows.push({ type: 'event_msg', timestamp: ts, payload: { type: 'task_started' } })
    rows.push({ type: 'event_msg', timestamp: ts, payload: { type: 'user_message', message: `step ${i}` } })
    total += 100 * (i + 1)
    const t = {
      input_tokens: 100 * (i + 1),
      cached_input_tokens: 10,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      total_tokens: 100 * (i + 1) + 20,
    }
    rows.push({
      type: 'event_msg',
      timestamp: ts,
      payload: {
        type: 'token_count',
        info: { last_token_usage: t, total_token_usage: { ...t, input_tokens: total, total_tokens: total + 20 * (i + 1) } },
      },
    })
    rows.push({ type: 'event_msg', timestamp: ts, payload: { type: 'task_complete' } })
  }
  put(join(home, 'codex', 'sessions', '2026', '04', '16', 'rollout-c.jsonl'), jsonl(...rows))
}

/// Cache warming, one row that is billed as reported and one that is a cache write alone, in a session folder
/// that the settings name. A row of another kind belongs to an extension and is not counted.
function piExtra(home: string): void {
  const agent = join(home, '.pi', 'agent')
  const folder = join(home, 'pi-sessions')
  const row = (id: string, kind: string, minute: number, usage: Record<string, unknown>) => ({
    type: 'usage', id, kind, provider: 'anthropic', model: 'claude-sonnet-4-5', timestamp: `2026-04-16T10:0${minute}:00.000Z`,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...usage },
  })
  put(join(agent, 'settings.json'), JSON.stringify({ sessionDir: folder }))
  put(join(folder, 'sess-c.jsonl'), jsonl(
    { type: 'session', version: 3, id: 'sess-c', timestamp: '2026-04-16T10:00:00.000Z', cwd: '/Users/test/myproject' },
    { type: 'message', id: 'u4', timestamp: '2026-04-16T10:00:10.000Z', message: { role: 'user', content: [{ type: 'text', text: 'go on' }] } },
    row('w1', 'cache_warm', 1, { cacheRead: 50_000, output: 1, cost: { total: 0.015 } }),
    row('w2', 'cache_warm', 2, { cacheWrite: 12_000 }),
    row('w3', 'subagent', 3, { input: 900, output: 90, cost: { total: 0.5 } }),
  ))
}

/// A fork: the header names the first session, then its entries follow as they were.
function forkOf(from: string, to: string, header: Record<string, unknown>, ...more: unknown[]): void {
  const lines = readFileSync(from, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  put(to, jsonl({ ...lines[0], ...header }, ...lines.slice(1), ...more))
}
const forkReply = (day: string) => ({ type: 'message', id: 'fork-a', timestamp: `${day}T12:00:30.000Z`, message: { role: 'assistant', content: [],
  provider: 'anthropic', model: 'claude-sonnet-4-5', responseId: 'resp-fork', usage: { input: 700, output: 70, cacheRead: 0, cacheWrite: 0 } } })

/// The journal of a newer Copilot CLI: an older part with a shutdown total, then one usage record per call, one of them
/// without a message. A fork of it starts with all of that.
function copilotExtra(home: string): void {
  const at = (minute: number, second = 0) => `2026-04-17T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}Z`
  const model = 'claude-sonnet-4-5'
  let events = 0
  const event = (type: string, timestamp: string, data: Record<string, unknown>) => ({ type, timestamp, id: `ev-${++events}`, data })
  const record = (minute: number, sequence: number, source: string, extra: Record<string, unknown> = {}) => event('session.usage_record', at(minute), { usage: {
    model, inputTokens: 3000 * sequence, outputTokens: 30 * sequence, cacheReadTokens: 1000 * sequence, cacheWriteTokens: 0, duration: 1500,
    accounting: { sourceSessionId: source, sequence, usageId: `use-${sequence}` }, ...extra } })
  const message = (minute: number, id: string, output: number) => event('assistant.message', at(minute, 1),
    { messageId: `sess-c-${id}`, apiCallId: `api-${id}`, interactionId: 'int-2', model, content: 'x', outputTokens: output, toolRequests: [] })
  const own = [
    event('user.message', at(1), { content: 'fix the test', interactionId: 'int-1' }),
    event('assistant.message', at(2), { messageId: 'sess-c-old', apiCallId: 'api-old', interactionId: 'int-1', model, content: 'x', outputTokens: 50, toolRequests: [] }),
    event('session.shutdown', at(3), { shutdownType: 'routine', modelMetrics: { [model]: { requests: { count: 1, cost: 1 },
      usage: { inputTokens: 900, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0 } } } }),
    event('user.message', at(5), { content: 'add the export', interactionId: 'int-2' }),
    record(6, 1, 'sess-c', { apiCallId: 'api-1', copilotUsage: { totalNanoAiu: 2_500_000_000 } }), message(6, '1', 30),
    record(7, 2, 'sess-c', { apiCallId: 'api-2' }), message(7, '2', 60),
    record(8, 3, 'sess-c'),
  ]
  const start = (id: string, minute: number) => event('session.start', at(minute), { sessionId: id, selectedModel: model, context: { cwd: '/work/app' } })
  const journal = (id: string) => join(home, 'copilot-state', id, 'events.jsonl')
  put(journal('sess-c'), jsonl(start('sess-c', 0), ...own))
  put(journal('sess-d'), jsonl(start('sess-d', 9), ...own, event('user.message', at(10), { content: 'go on', interactionId: 'int-3' }), record(11, 4, 'sess-d', { apiCallId: 'api-4' })))
}

/// Code mode: one call of `execute` runs a script, and its metadata lists what the script called.
function opencodeExtra(home: string): void {
  const db = new DatabaseSync(join(home, 'opencode-data', 'opencode.db'))
  const at = Date.parse('2026-05-06T10:00:00Z')
  db.prepare("INSERT INTO session (id, project_id, slug, directory, title, version, time_created) VALUES ('ses_c', 'proj-1', 's', '/work/app', 'App', '1.0', ?)").run(at)
  const message = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, 'ses_c', ?, ?)")
  const part = db.prepare("INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, 'ses_c', ?)")
  message.run('ses_c-u', at, JSON.stringify({ role: 'user' }))
  part.run('ses_c-p0', 'ses_c-u', JSON.stringify({ type: 'text', text: 'open an issue' }))
  message.run('ses_c-a', at + 5000, JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4-5', providerID: 'anthropic', cost: 0.01,
    tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } }))
  part.run('ses_c-p1', 'ses_c-a', JSON.stringify({ type: 'tool', tool: 'execute', state: { input: {}, metadata: { toolCalls: [{ tool: 'github.create_issue' }, { tool: 'read' }] } } }))
  part.run('ses_c-p2', 'ses_c-a', JSON.stringify({ type: 'tool', tool: 'plan_exit', state: { input: {} } }))
  db.close()
}

/// A session without a request row: its usage names the model by the tool's own alias.
function kimiExtra(home: string): void {
  const base = Date.parse('2026-07-03T10:00:00Z')
  const dir = join(home, 'kimicode', 'sessions', 'wd_proj_0123456789ab', 'session_c')
  put(join(dir, 'state.json'), JSON.stringify({ createdAt: new Date(base).toISOString(), workDir: '/workspace/proj', agents: { main: { type: 'main', parentAgentId: null } } }))
  put(join(dir, 'agents', 'main', 'wire.jsonl'), jsonl(
    { type: 'metadata', protocol_version: '1.4', created_at: base },
    { type: 'turn.prompt', input: [{ type: 'text', text: 'task' }], origin: { kind: 'user' }, time: base },
    { type: 'usage.record', model: 'kimi-code/k3.1-pro', usage: { inputOther: 4000, output: 600, inputCacheRead: 1000, inputCacheCreation: 0 }, usageScope: 'turn', time: base + 2000 },
  ))
}

export async function buildHome(tool: string, home: string): Promise<Record<string, string>> {
  if (tool === 'claude') return claudeSample(home)
  if (tool === 'vercel-gateway') return { AI_GATEWAY_API_KEY: 'sample-not-a-key' }
  const mod: { default: ServedFixture } = await import(`./fixtures/served/${tool}.ts`)
  const env = mod.default(home) ?? {}
  if (tool === 'codex') codexExtra(home)
  if (tool === 'pi') {
    piExtra(home)
    const folder = join(home, '.pi', 'agent', 'sessions', '--Users-test-myproject--')
    forkOf(join(folder, 'sess-b.jsonl'), join(folder, 'fork.jsonl'), { id: 'sess-f', timestamp: '2026-04-15T12:00:00.000Z', parentSession: join(folder, 'sess-b.jsonl') }, forkReply('2026-04-15'))
  }
  if (tool === 'omp') {
    const folder = join(home, '.omp', 'agent', 'sessions', '--work-app--')
    forkOf(join(folder, '2026-04-15_b.jsonl'), join(folder, '2026-04-15_f.jsonl'), { id: 'sess-f', timestamp: '2026-04-15T12:00:00.000Z', parentSession: 'sess-b' }, forkReply('2026-04-15'))
  }
  if (tool === 'copilot') copilotExtra(home)
  if (tool === 'opencode') opencodeExtra(home)
  if (tool === 'kimicode') kimiExtra(home)
  return env
}
