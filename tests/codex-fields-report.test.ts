// Codex fields at the report boundary: titles from the state database, helper
// lineage, view-only stamps, and an exec run's prompt title that never leaves
// the machine.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'

const root = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/codex-fields-report-${process.pid}-${Date.now()}`
  process.env['HOME'] = `${root}/home`
  process.env['USERPROFILE'] = `${root}/home`
  process.env['CODEX_HOME'] = `${root}/codex`
  process.env['CODEBURN_CACHE_DIR'] = `${root}/cache`
  return root
})

const home = join(root, 'codex')
const EXEC = '019a0000-2222-7000-8000-00000000000e'
const NAMED = '019a0000-2222-7000-8000-00000000000a'
const HELPER = '019a0000-2222-7000-8000-00000000000b'
const PROMPT = 'EXECSENTINEL please fix the flaky parser test and then run the whole suite again until it is green'

const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ type, timestamp, payload })
const usage = (at: string, id: string) => line(at, 'token_usage_record', { response_id: id, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } })

async function rollout(id: string, lines: string[]): Promise<void> {
  const dir = join(home, 'sessions', '2026', '10', '01')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `rollout-2026-10-01T10-00-00-${id}.jsonl`), lines.join('\n') + '\n')
}

function stateDb(name: string, rows: Array<[string, string | null, string]>): void {
  const db = new DatabaseSync(join(home, name))
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, source TEXT, first_user_message TEXT, title TEXT)')
  const insert = db.prepare('INSERT INTO threads (id, name, source, first_user_message, title) VALUES (?, ?, ?, ?, ?)')
  for (const [id, threadName, source] of rows) insert.run(id, threadName, source, PROMPT, PROMPT)
  db.close()
}

beforeAll(async () => {
  await rollout(EXEC, [
    line('2026-10-01T10:00:00Z', 'session_meta', { id: EXEC, session_id: EXEC, cwd: '/test/project', model: 'gpt-5.5', originator: 'codex_exec', git: { branch: 'feat/branch-x' } }),
    line('2026-10-01T10:00:01Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
    line('2026-10-01T10:00:02Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }),
    line('2026-10-01T10:00:03Z', 'response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'npm test' }) }),
    usage('2026-10-01T10:00:04Z', 'r1'),
    line('2026-10-01T10:00:06Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'Chunk ID: a\nProcess exited with code 1\nOutput:\nFAIL' }),
    line('2026-10-01T10:00:07Z', 'event_msg', { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 100, window_minutes: 300 }, rate_limit_reached_type: null } }),
    usage('2026-10-01T10:00:08Z', 'r2'),
    line('2026-10-01T10:00:09Z', 'event_msg', { type: 'task_complete', turn_id: 't1', duration_ms: 8000, time_to_first_token_ms: 700 }),
  ])
  await rollout(NAMED, [
    line('2026-10-01T11:00:00Z', 'session_meta', { id: NAMED, session_id: NAMED, cwd: '/test/project', model: 'gpt-5.5', originator: 'codex_vscode' }),
    line('2026-10-01T11:00:01Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
    line('2026-10-01T11:00:02Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }),
    usage('2026-10-01T11:00:03Z', 'r3'),
  ])
  await rollout(HELPER, [
    line('2026-10-01T12:00:00Z', 'session_meta', { id: HELPER, session_id: HELPER, cwd: '/test/project', model: 'gpt-5.5', originator: 'codex_exec',
      source: { subagent: { thread_spawn: { parent_thread_id: EXEC, depth: 1, agent_nickname: 'Ada', agent_role: 'explorer' } } }, agent_role: 'explorer' }),
    line('2026-10-01T12:00:05Z', 'event_msg', { type: 'task_started', turn_id: 'h1' }),
    line('2026-10-01T12:00:06Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look around' }] }),
    usage('2026-10-01T12:00:07Z', 'r4'),
  ])
  await writeFile(join(home, 'session_index.jsonl'), JSON.stringify({ id: NAMED, thread_name: 'Index name' }) + '\n')
  stateDb('state_4.sqlite', [[NAMED, 'Old database name', 'vscode']])
  stateDb('state_5.sqlite', [
    [EXEC, '', 'exec'],
    [NAMED, 'Database name', 'vscode'],
    [HELPER, null, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: EXEC, depth: 1, agent_nickname: 'Ada', agent_role: 'explorer' } } })],
  ])
})

beforeEach(() => {
  process.env['HOME'] = join(root, 'home')
  process.env['USERPROFILE'] = join(root, 'home')
  process.env['CODEX_HOME'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
})

afterAll(async () => { await rm(root, { recursive: true, force: true }) })

it('titles sessions from the newest state database, links the helper and keeps stamps for the view only', async () => {
  const { clearSessionCache, parseAllSessions, viewStampsOf } = await import('../src/parser.js')
  const { aggregateSessions } = await import('../src/sessions-report.js')
  clearSessionCache()
  const projects = await parseAllSessions(undefined, 'codex')
  const rows = aggregateSessions(projects)
  const titleOf = (id: string) => rows.find(s => s.sessionId === id)?.title
  expect(titleOf(NAMED)).toBe('Database name')
  expect(titleOf(HELPER)).toBe('Ada (explorer)')
  const execTitle = titleOf(EXEC)!
  expect(execTitle.startsWith('EXECSENTINEL please fix')).toBe(true)
  expect(execTitle.length).toBeLessThanOrEqual(80)
  expect(execTitle.endsWith('…')).toBe(true)

  const sessions = projects.flatMap(p => p.sessions)
  expect(sessions.find(s => s.sessionId === HELPER)?.lineage).toEqual({ parentSessionId: EXEC, role: 'child', evidence: 'provider-recorded' })
  expect(sessions.find(s => s.sessionId === EXEC)?.lineage?.parentSessionId).toBeUndefined()

  const execCalls = sessions.find(s => s.sessionId === EXEC)!.turns.flatMap(t => t.assistantCalls)
  expect(execCalls).toHaveLength(2)
  expect(execCalls[0]!.toolSteps).toEqual([{ at: Date.parse('2026-10-01T10:00:03Z'), ms: 3000, exitCode: 1, cause: 'non-zero exit' }])
  expect(execCalls[0]!.bashCommands).toEqual(['npm'])
  expect(sessions.find(s => s.sessionId === EXEC)!.turns[0]!.gitBranch).toBe('feat/branch-x')
  expect(viewStampsOf(execCalls[0]!)).toEqual({ taskMs: 8000, firstTokenMs: 700, client: 'codex_exec', limitHits: [{ at: '2026-10-01T10:00:07Z', window: 300 }] })
  const served = JSON.stringify(projects)
  for (const key of ['taskMs', 'firstTokenMs', 'limitHits', 'client', 'compactions']) expect(served).not.toContain(`"${key}"`)

  // The same from the session cache on disk.
  clearSessionCache()
  const again = (await parseAllSessions(undefined, 'codex')).flatMap(p => p.sessions).find(s => s.sessionId === EXEC)!
  const cached = again.turns.flatMap(t => t.assistantCalls)
  expect(cached[0]!.toolSteps).toEqual(execCalls[0]!.toolSteps)
  expect(viewStampsOf(cached[0]!)).toEqual(viewStampsOf(execCalls[0]!))
})

it('keeps the exec prompt title out of sync, plugin and share payloads', async () => {
  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { collectUnsentCalls } = await import('../src/sync/push.js')
  const { buildOtlpPayload } = await import('../src/sync/otlp.js')
  const { sanitizeForSharing } = await import('../src/sharing/sanitize.js')
  const { buildMenubarPayloadForRange } = await import('../src/usage-aggregator.js')
  const { periodInfoFromQuery } = await import('../src/cli-date.js')
  clearSessionCache()
  const projects = await parseAllSessions(undefined, 'codex')
  expect(JSON.stringify(projects)).toContain('EXECSENTINEL please fix the flaky parser test and')

  const { allCalls } = collectUnsentCalls(projects)
  expect(allCalls.length).toBe(4)
  // Sync spans.
  expect(JSON.stringify(buildOtlpPayload(allCalls))).not.toContain('EXECSENTINEL')
  // Plugin exporters receive these calls as their input.
  expect(JSON.stringify(allCalls)).not.toContain('EXECSENTINEL')
  // Usage shared with paired devices.
  const shared = sanitizeForSharing(await buildMenubarPayloadForRange(periodInfoFromQuery({ from: '2026-10-01', to: '2026-10-02' }, 'month'), { provider: 'all', optimize: false }))
  expect(JSON.stringify(shared)).not.toContain('EXECSENTINEL')
  expect(JSON.stringify(shared)).not.toContain('Database name')
})
