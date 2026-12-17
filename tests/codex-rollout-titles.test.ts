// Codex session rows from the rollouts alone (no state database, no session
// index): titles for exec, guardian and helper runs, and links to the parent
// a helper, a fork or an older helper names.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'

const root = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/codex-rollout-titles-${process.pid}-${Date.now()}`
  process.env['HOME'] = `${root}/home`
  process.env['USERPROFILE'] = `${root}/home`
  process.env['CODEX_HOME'] = `${root}/codex`
  process.env['CODEBURN_CACHE_DIR'] = `${root}/cache`
  return root
})

const home = join(root, 'codex')
const id = (n: number) => `019a0000-3333-7000-8000-${String(n).padStart(12, '0')}`
const EXEC = id(1), GUARDIAN = id(2), HELPER = id(3), FORK = id(4), OLD_HELPER = id(5), COPIED_HELPER = id(6), GUARDIAN_FORK = id(7)
const PROMPT = 'Please fix the flaky parser test and then run the whole suite again until every single test passes'

const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ type, timestamp, payload })

// `copied`: a helper from a build before 0.156 writes its parent's history
// (a prompt and a usage record the parent holds) and then its task, all within
// a second of session_meta. Its boundary
// ordinal is the file's length, so only the timestamps mark the copy.
async function rollout(threadId: string, hour: number, meta: Record<string, unknown>, prompt: string, copied?: string): Promise<void> {
  const quick = copied !== undefined
  const dir = join(home, 'sessions', '2026', '10', '01')
  await mkdir(dir, { recursive: true })
  const t = (sec: number) => `2026-10-01T${String(hour).padStart(2, '0')}:00:${String(sec).padStart(2, '0')}${quick && sec < 10 ? '.000' : ''}Z`
  const ms = (n: number) => `2026-10-01T${String(hour).padStart(2, '0')}:00:00.${String(n).padStart(3, '0')}Z`
  await writeFile(join(dir, `rollout-2026-10-01T${hour}-00-00-${threadId}.jsonl`), [
    line(t(0), 'session_meta', { id: threadId, session_id: threadId, cwd: '/test/project', model: 'gpt-5.5', ...meta }),
    ...(quick ? [
      line(ms(1), 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: copied }] }),
      line(ms(1), 'token_usage_record', { response_id: `r-${EXEC}`, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } }),
    ] : []),
    line(quick ? ms(2) : t(10), 'event_msg', { type: 'task_started', turn_id: 't1' }),
    line(quick ? ms(5) : t(11), 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }),
    line(t(12), 'token_usage_record', { response_id: `r-${threadId}`, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } }),
    line(t(13), 'event_msg', { type: 'task_complete', turn_id: 't1' }),
  ].map((text, ordinal) => meta['history_mode'] === 'paginated' ? JSON.stringify({ ordinal, ...JSON.parse(text) }) : text).join('\n') + '\n')
}

beforeAll(async () => {
  await rollout(EXEC, 10, { originator: 'codex_exec', source: 'exec' }, PROMPT)
  await rollout(GUARDIAN, 11, { originator: 'codex_exec', source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review' }, 'Review this command for risk: rm -rf build')
  await rollout(HELPER, 12, { originator: 'codex_exec', source: { subagent: { thread_spawn: { parent_thread_id: EXEC, depth: 1, agent_nickname: 'Ada', agent_role: 'explorer' } } }, agent_nickname: 'Ada', agent_role: 'explorer' }, 'look around')
  await rollout(FORK, 13, { originator: 'codex-tui', source: 'cli', forked_from_id: EXEC }, 'continue from here')
  await rollout(OLD_HELPER, 14, { originator: 'codex_exec', parent_thread_id: EXEC }, 'older helper task')
  await rollout(COPIED_HELPER, 15, { originator: 'codex_exec', cli_version: '0.130.0-alpha.5', history_mode: 'paginated', subagent_history_start_ordinal: 7,
    source: { subagent: { thread_spawn: { parent_thread_id: EXEC, depth: 1, agent_nickname: 'Bo', agent_role: 'worker' } } } }, 'Count the cache misses per provider', 'the parent prompt, copied')
  await rollout(GUARDIAN_FORK, 16, { originator: 'codex_exec', cli_version: '0.135.0-alpha.1', history_mode: 'paginated', subagent_history_start_ordinal: 7,
    source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review', forked_from_id: EXEC }, 'Review this', 'the parent prompt, copied')
})

beforeEach(() => {
  process.env['HOME'] = join(root, 'home')
  process.env['USERPROFILE'] = join(root, 'home')
  process.env['CODEX_HOME'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
})

afterAll(async () => { await rm(root, { recursive: true, force: true }) })

it('titles exec, guardian and helper runs and links helpers and forks to their parent, from the rollouts alone', async () => {
  const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
  const { aggregateSessions, foldedSessionRows } = await import('../src/sessions-report.js')
  for (const pass of ['cold', 'cached']) {
    if (pass === 'cold') clearSessionCache()
    const projects = await parseAllSessions(undefined, 'codex')
    const rows = aggregateSessions(projects)
    const titleOf = (sid: string) => rows.find(s => s.sessionId === sid)?.title
    const execTitle = titleOf(EXEC)!
    expect(PROMPT.startsWith(execTitle.replace(/…$/, ''))).toBe(true)
    expect(execTitle.length).toBeGreaterThan(40)
    expect(execTitle.length).toBeLessThan(PROMPT.length)
    expect(titleOf(GUARDIAN)).toBe('Guardian review')
    expect(titleOf(HELPER)).toBe('Ada (explorer)')
    const sessions = projects.flatMap(p => p.sessions)
    const session = (sid: string) => sessions.find(s => s.sessionId === sid)
    const parentOf = (sid: string) => session(sid)?.lineage?.parentSessionId
    expect(parentOf(HELPER)).toBe(EXEC)
    expect(parentOf(OLD_HELPER)).toBe(EXEC)
    expect(parentOf(COPIED_HELPER)).toBe(EXEC)
    expect(parentOf(GUARDIAN_FORK)).toBe(EXEC)
    expect(parentOf(EXEC)).toBeUndefined()
    // A user fork links to where it came from but stays its own row.
    expect(parentOf(FORK)).toBeUndefined()
    expect(session(FORK)?.forkedFrom).toBe(EXEC)
    const folded = foldedSessionRows(projects)
    expect(folded.map(r => r.sessionId).sort()).toEqual([EXEC, GUARDIAN, FORK].sort())
    // An old helper's task is the last prompt of the copy burst.
    expect(session(COPIED_HELPER)?.turns[0]?.userMessage).toBe('Count the cache misses per provider')
    expect(session(GUARDIAN_FORK)?.turns[0]?.userMessage).toBe('Review this')
    clearSessionCache()
  }
})
