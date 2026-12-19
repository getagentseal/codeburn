import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { shortHash } from '../src/claude-identity.js'
import { buildArchive } from '../src/archive/build.js'
import { nameHash } from '../src/archive/claude-details.js'
import { archivePath } from '../src/archive/database.js'
import { filterLine } from '../src/archive/filter.js'
import { origin } from '../src/archive/origin.js'
import { days, show } from '../src/archive/queries.js'
import { detailColumns } from '../src/archive/schema.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, reply } from './fixtures/archive.js'

const file = archiveFixture()
const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const at = (minute: number) => `2026-04-10T09:${String(minute).padStart(2, '0')}:00Z`
const base = (minute: number, uuid: string) => ({ sessionId: 'session', timestamp: at(minute), uuid, version: '2.1.300', entrypoint: 'cli' })
const user = (minute: number, uuid: string, content: unknown, extra: object = {}) =>
  ({ ...base(minute, uuid), type: 'user', message: { role: 'user', content }, ...extra })
const call = (minute: number, id: string, extra: object = {}, content: unknown[] = []) => {
  const line = { ...reply(id, 80, at(minute), content), uuid: 'a-' + id, ...extra } as ReturnType<typeof reply> & Record<string, unknown>
  Object.assign(line.message.usage, { service_tier: 'standard', speed: 'standard', cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
    output_tokens_details: { thinking_tokens: 12 }, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } })
  return line
}

function query(sql: string) {
  const db = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

function lines() {
  return jsonl(
    { type: 'permission-mode', sessionId: 'session', permissionMode: 'plan' },
    { type: 'session-owner', sessionId: 'session', accountUuid: ACCOUNT, organizationUuid: ORG },
    user(0, 'u1', [{ type: 'text', text: 'invented prompt' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }], { promptSource: 'typed' }),
    call(1, 'm1', {
      effort: 'high', thinkingDurationMs: 900, requestedModel: 'claude-sonnet-4-5[1m]', attributionSkill: 'invented-skill',
      attributionMcpServer: 'invented server', attributionAgent: 'helper', attributionPlugin: 'plug', gitBranch: 'feature/invented',
      toolInputStreamMs: 40, thinkingDisplay: 'summarized',
    }, [
      { type: 'tool_use', id: 't-bash', name: 'Bash', input: { command: 'echo hi', run_in_background: true, timeout: 5000 } },
      { type: 'tool_use', id: 't-agent', name: 'Agent', input: { subagent_type: 'general-purpose', prompt: 'x' } },
      { type: 'tool_use', id: 't-mcp', name: 'mcp__invented__search', input: {} },
      { type: 'tool_use', id: 't-skill', name: 'Skill', input: { skill: 'invented-skill' } },
      { type: 'tool_use', id: 't-edit', name: 'Edit', input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } },
    ]),
    user(2, 'r1', [{ type: 'tool_result', tool_use_id: 't-bash', content: 'output text' }], {
      permissionDecision: { decision: 'accept', source: 'config', reasonType: 'rule' },
      toolUseResult: {
        stdout: 'output text', interrupted: false, timedOutAfterMs: 5000,
        gitOperation: { pr: { action: 'created', number: 7, url: 'https://github.com/owner/repo/pull/7' }, push: { branch: 'feature/invented' } },
        bashEditDiff: { files: [{ filePath: 'src/b.ts', hunks: [{ oldLines: 2, newLines: 3, lines: [] }, { oldLines: 1, newLines: 1, lines: [] }] }] },
      },
    }),
    user(2, 'r2', [{ type: 'tool_result', tool_use_id: 't-agent', content: 'done' }], { toolUseResult: { status: 'completed', resolvedModel: 'claude-sonnet-4-5', totalDurationMs: 1500 } }),
    user(2, 'r3', [{ type: 'tool_result', tool_use_id: 't-mcp', is_error: true, content: 'boom' }], { toolDenialKind: 'user-rejected' }),
    user(2, 'r4', [{ type: 'tool_result', tool_use_id: 't-edit', content: 'ok' }], {
      toolUseResult: { structuredPatch: [{ lines: ['-a', '+b', '+c', ' d'] }] },
    }),
    { ...base(3, 's1'), type: 'system', subtype: 'turn_duration', durationMs: 4200, messageCount: 9 },
    { ...base(4, 'h1'), type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', hookName: 'SessionStart:startup', durationMs: 30, exitCode: 0, command: 'secret cmd' } },
    { ...base(4, 'd1'), type: 'attachment', attachment: { type: 'deferred_tools_delta', failedMcpServers: [{ name: 'invented', errorCode: 'connect_failed', error: 'text' }] } },
    { ...base(4, 'e1'), type: 'attachment', attachment: { type: 'environment', snapshot: { isWorktree: true, isGitRepo: true, platform: 'darwin' } } },
    { ...base(4, 'mo'), type: 'attachment', attachment: { type: 'model', identity: { modelId: 'claude-sonnet-4-5' } } },
    user(5, 'u2', '<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }),
    { ...base(5, 'q0'), type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'typed while busy', origin: { kind: 'human' } } },
    { ...base(5, 'q1'), type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'agent finished',
      origin: { kind: 'task-notification' }, usage: { durationMs: 60000, toolUses: 4, totalTokens: 5000 } } },
    user(6, 'u3', '<command-name>/compact</command-name>', { version: '2.1.301' }),
    { ...base(6, 'c1'), type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 900, postTokens: 90, durationMs: 1000, cumulativeDroppedTokens: 810 } },
    user(7, 'u4', '<command-name>/my-thing</command-name>'),
    call(8, 'm2'),
    user(9, 'u5', '[Request interrupted by user]'),
    { ...base(10, 'x1'), type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, apiErrorType: 'rate_limit_error',
      apiError: 'usage_limit_reached', apiErrorParams: { rate_limit_info: { rateLimitType: 'five_hour', resetsAt: 1795176600, overageStatus: 'rejected' } },
      message: { role: 'assistant', content: [{ type: 'text', text: 'limit' }] } },
    { type: 'cost-state', sessionId: 'session', totalCostUSD: 3.5, totalAPIDuration: 1000, totalAPIDurationWithoutRetries: 900, totalToolDuration: 500,
      totalDuration: 2000, totalLinesAdded: 10, totalLinesRemoved: 2, hasUnknownModelCost: false,
      modelUsage: { 'claude-sonnet-4-5': { costUSD: 3.5, inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, thinkingTokens: 5, webSearchRequests: 0 } } },
    { type: 'pr-link', sessionId: 'session', prNumber: 7, prRepository: 'owner/repo', prUrl: 'https://github.com/owner/repo/pull/7' },
    { ...base(11, 'sf'), type: 'system', subtype: 'scheduled_task_fire', taskKind: 'cron', prompt: 'p', cron: '* * * * *' },
  )
}

it('records turn, call, tool and detail facts, and replays them from frames alone', async () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  writeFileSync(file(), lines())
  await buildArchive()

  expect(query(`SELECT turn_number, origin, human, queued, prompt_chars, images, permission_mode, slash_command, duration_ms, message_count, interrupted
    FROM turns ORDER BY turn_number`)).toEqual([
    { turn_number: 1, origin: 'typed', human: 1, queued: 0, prompt_chars: 15, images: 1, permission_mode: 'plan', slash_command: null, duration_ms: 4200, message_count: 9, interrupted: null },
    { turn_number: 2, origin: 'task-notification', human: 0, queued: 0, prompt_chars: 43, images: 0, permission_mode: 'plan', slash_command: null, duration_ms: null, message_count: null, interrupted: null },
    { turn_number: 3, origin: 'human', human: 1, queued: 1, prompt_chars: 16, images: 0, permission_mode: 'plan', slash_command: null, duration_ms: null, message_count: null, interrupted: null },
    { turn_number: 4, origin: 'unmarked', human: 1, queued: 0, prompt_chars: 37, images: 0, permission_mode: 'plan', slash_command: 'compact', duration_ms: null, message_count: null, interrupted: null },
    { turn_number: 5, origin: 'unmarked', human: 1, queued: 0, prompt_chars: 38, images: 0, permission_mode: 'plan', slash_command: 'custom', duration_ms: null, message_count: null, interrupted: 1 },
    { turn_number: 6, origin: 'interrupt', human: 0, queued: 0, prompt_chars: 29, images: 0, permission_mode: 'plan', slash_command: null, duration_ms: null, message_count: null, interrupted: null },
  ])

  const identity = shortHash(ORG).slice(0, 6) + shortHash(ACCOUNT).slice(0, 6)
  expect(query(`SELECT group_id, effort, thinking_ms, thinking_tokens, stop_reason, cache_write_1h, cache_write_5m, requested_model,
    attribution_skill, attribution_mcp_server, attribution_agent, attribution_plugin, git_branch, tool_input_ms, speed, web_search_requests,
    thinking_display, account, account_source, billing, billing_evidence FROM calls WHERE group_id='m1'`)).toEqual([{
    group_id: 'm1', effort: 'high', thinking_ms: 900, thinking_tokens: 12, stop_reason: null, cache_write_1h: 200, cache_write_5m: 100,
    requested_model: 'claude-sonnet-4-5[1m]', attribution_skill: 'invented-skill', attribution_mcp_server: 'invented server',
    attribution_agent: 'helper', attribution_plugin: 'plug', git_branch: nameHash('feature/invented'), tool_input_ms: 40, speed: 'standard',
    web_search_requests: 1, thinking_display: 'summarized', account: identity, account_source: 'session-owner',
    billing: 'subscription', billing_evidence: 'rate-limit-window',
  }])
  expect(query("SELECT kind, hash, name, user_chosen FROM local_names")).toEqual([
    { kind: 'git-branch', hash: nameHash('feature/invented'), name: 'feature/invented', user_chosen: 1 },
  ])

  expect(query(`SELECT event_id, outcome, result_bytes, duration_ms, background, timeout_ms, timed_out_ms, interrupted, permission_decision,
    permission_source, permission_reason_type, denial_kind, agent_type, agent_model, mcp_server, skill FROM tool_uses ORDER BY event_id`)).toEqual([
    { event_id: 't-agent', outcome: 'ok', result_bytes: 4, duration_ms: 1500, background: null, timeout_ms: null, timed_out_ms: null, interrupted: null,
      permission_decision: null, permission_source: null, permission_reason_type: null, denial_kind: null, agent_type: 'general-purpose', agent_model: 'claude-sonnet-4-5', mcp_server: null, skill: null },
    { event_id: 't-bash', outcome: 'ok', result_bytes: 11, duration_ms: null, background: 1, timeout_ms: 5000, timed_out_ms: 5000, interrupted: 0,
      permission_decision: 'accept', permission_source: 'config', permission_reason_type: 'rule', denial_kind: null, agent_type: null, agent_model: null, mcp_server: null, skill: null },
    { event_id: 't-edit', outcome: 'ok', result_bytes: 2, duration_ms: null, background: null, timeout_ms: null, timed_out_ms: null, interrupted: null,
      permission_decision: null, permission_source: null, permission_reason_type: null, denial_kind: null, agent_type: null, agent_model: null, mcp_server: null, skill: null },
    { event_id: 't-mcp', outcome: 'error', result_bytes: 4, duration_ms: null, background: null, timeout_ms: null, timed_out_ms: null, interrupted: null,
      permission_decision: null, permission_source: null, permission_reason_type: null, denial_kind: 'user-rejected', agent_type: null, agent_model: null, mcp_server: 'invented', skill: null },
    { event_id: 't-skill', outcome: null, result_bytes: null, duration_ms: null, background: null, timeout_ms: null, timed_out_ms: null, interrupted: null,
      permission_decision: null, permission_source: null, permission_reason_type: null, denial_kind: null, agent_type: null, agent_model: null, mcp_server: null, skill: 'invented-skill' },
  ])
  expect(query('SELECT path, lines_added, lines_removed FROM edits')).toEqual([{ path: 'src/a.ts', lines_added: 2, lines_removed: 1 }])

  expect(query('SELECT kind, action, host, repository, pr_number, branch FROM git_ops ORDER BY kind')).toEqual([
    { kind: 'pr', action: 'created', host: 'github.com', repository: 'owner/repo', pr_number: 7, branch: null },
    { kind: 'pr-link', action: null, host: 'github.com', repository: 'owner/repo', pr_number: 7, branch: null },
    { kind: 'push', action: null, host: null, repository: null, pr_number: null, branch: nameHash('feature/invented') },
  ])
  expect(query('SELECT trigger, pre_tokens, post_tokens, duration_ms, cumulative_dropped FROM compactions')).toEqual([
    { trigger: 'manual', pre_tokens: 900, post_tokens: 90, duration_ms: 1000, cumulative_dropped: 810 },
  ])
  expect(query('SELECT error, api_error, status, api_error_type, rate_limit_type, resets_at, overage_status FROM api_errors')).toEqual([
    { error: 'rate_limit', api_error: 'usage_limit_reached', status: 429, api_error_type: 'rate_limit_error', rate_limit_type: 'five_hour', resets_at: 1795176600, overage_status: 'rejected' },
  ])
  expect(query('SELECT tool_use_id, path, hunks, old_lines, new_lines, created, deleted FROM bash_edits')).toEqual([
    { tool_use_id: 't-bash', path: 'src/b.ts', hunks: 2, old_lines: 3, new_lines: 4, created: 0, deleted: 0 },
  ])
  expect(query('SELECT model, model_cost, total_cost, api_ms, tool_ms, lines_added, lines_removed, thinking_tokens FROM cost_snapshots')).toEqual([
    { model: 'claude-sonnet-4-5', model_cost: 3.5, total_cost: 3.5, api_ms: 1000, tool_ms: 500, lines_added: 10, lines_removed: 2, thinking_tokens: 5 },
  ])
  expect(query('SELECT command_mode, origin, duration_ms, tool_uses, total_tokens FROM subagent_runs')).toEqual([
    { command_mode: 'task-notification', origin: 'task-notification', duration_ms: 60000, tool_uses: 4, total_tokens: 5000 },
  ])
  expect(query('SELECT event, hook, duration_ms, exit_code, blocking FROM hook_runs')).toEqual([
    { event: 'SessionStart', hook: 'SessionStart:startup', duration_ms: 30, exit_code: 0, blocking: 0 },
  ])
  expect(query('SELECT server, error_code FROM mcp_failures')).toEqual([{ server: 'invented', error_code: 'connect_failed' }])
  expect(query('SELECT key, value FROM session_meta ORDER BY rowid')).toEqual([
    { key: 'version', value: '2.1.300' }, { key: 'worktree', value: '1' }, { key: 'git-repo', value: '1' }, { key: 'platform', value: 'darwin' },
    { key: 'model', value: 'claude-sonnet-4-5' }, { key: 'version', value: '2.1.301' }, { key: 'version', value: '2.1.300' },
    { key: 'scheduled-fire', value: 'cron' },
  ])

  const texts = query("SELECT group_concat(name, ' ') AS t FROM (SELECT name FROM pragma_table_info('hook_runs') UNION SELECT name FROM pragma_table_info('session_meta'))")
  expect(JSON.stringify(texts)).not.toContain('command')

  const tables = ['turns', 'calls', 'tool_uses', 'edits', ...Object.keys(detailColumns)]
  const snapshot = () => Object.fromEntries(tables.map(table => [table, query(`SELECT * FROM ${table} ORDER BY rowid`)]))
  const before = snapshot()
  const totals = days(archivePath())
  const db = new DatabaseSync(archivePath())
  db.exec("UPDATE state SET derivation_key='previous translator'")
  db.close()
  rmSync(file())
  expect(await buildArchive()).toMatchObject({ filesRead: 0, bytesRead: 0, filesGone: 1 })
  expect(snapshot()).toEqual(before)
  expect(days(archivePath())).toEqual(totals)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('falls back to identity marks without a session owner and maps the clonk entrypoint', async () => {
  writeFileSync(file(), jsonl(user(0, 'u1', 'hello'), { ...call(1, 'm1'), entrypoint: 'clonk' }))
  await buildArchive()
  expect(query('SELECT surface, account, account_source, billing FROM calls')).toEqual([
    { surface: 'clonk', account: null, account_source: null, billing: 'unknown' },
  ])
})

it('applies a session owner to earlier calls and to the session in other files', async () => {
  writeFileSync(file(), jsonl(user(0, 'u1', 'hello'), call(1, 'm1'), { type: 'session-owner', sessionId: 'session', accountUuid: ACCOUNT }))
  const agent = join(dirname(file()), 'session', 'subagents', 'agent-a.jsonl')
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, jsonl({ ...call(2, 'm2'), isSidechain: true }))
  await buildArchive()
  const expected = [
    { group_id: 'm1', account: shortHash(ACCOUNT), account_source: 'session-owner' },
    { group_id: 'm2', account: shortHash(ACCOUNT), account_source: 'session-owner' },
  ]
  expect(query('SELECT group_id, account, account_source FROM calls ORDER BY group_id')).toEqual(expected)
  const db = new DatabaseSync(archivePath())
  db.exec("UPDATE state SET derivation_key='previous translator'")
  db.close()
  await buildArchive()
  expect(query('SELECT group_id, account, account_source FROM calls ORDER BY group_id')).toEqual(expected)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('redacts email addresses in archived lines and counts them', () => {
  const raw = Buffer.from(JSON.stringify({
    type: 'attachment', attachment: { type: 'session_context', context: { userEmail: 'someone@example.com', gitStatus: 'git@github.com:o/r.git' } },
  }))
  const line = filterLine(raw, new Map())
  expect(line.serialized).not.toContain('someone@example.com')
  expect(line.serialized).toContain('[redacted:email]')
  expect(line.serialized).toContain('git@github.com:o/r.git')
  expect(line.redactions).toEqual({ email: 1 })
  expect(line.ruleDeltas['redact-emails']).toMatchObject({ lines: 1 })
})

it('keeps image file names with a scale suffix and still redacts the address beside them', () => {
  const command = 'cp icon@2x.png Logo@1.5X.webp ../out/ && git config user.email dev@example.com'
  const raw = Buffer.from(JSON.stringify({
    type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }] },
  }))
  const line = filterLine(raw, new Map())
  expect(line.serialized).toContain('icon@2x.png')
  expect(line.serialized).toContain('Logo@1.5X.webp')
  expect(line.serialized).not.toContain('dev@example.com')
  expect(line.redactions).toEqual({ email: 1 })
})

it('names an account by its email in origin only, learned without rereading logs and kept after sign-out', async () => {
  const OTHER = '33333333-3333-4333-8333-333333333333'
  const email = 'a@example.com'
  const settings = join(dirname(dirname(dirname(file()))), '.claude.json')
  writeFileSync(file(), jsonl({ type: 'session-owner', sessionId: 'session', accountUuid: ACCOUNT, organizationUuid: ORG },
    user(0, 'u1', `mail ${email} please`), call(1, 'm1'), call(4, 'm3')))
  writeFileSync(file('second'), jsonl({ type: 'session-owner', sessionId: 'other', accountUuid: OTHER },
    user(2, 'u2', 'hi', { sessionId: 'other' }), { ...call(3, 'm2'), sessionId: 'other' }))
  const accounts = () => origin(archivePath()).totals.accounts.map(row => [row.account, row.email])
  const owner = shortHash(ORG).slice(0, 6) + shortHash(ACCOUNT).slice(0, 6)

  await buildArchive()
  expect(accounts()).toEqual([[owner, null], [shortHash(OTHER), null]])

  writeFileSync(settings, JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: email } }))
  expect(await buildArchive()).toMatchObject({ filesRead: 0, bytesRead: 0 })
  expect(accounts()).toEqual([[owner, email], [shortHash(OTHER), null]])
  expect(origin(archivePath()).months[0].accounts[0]).toMatchObject({ account: owner, email })
  expect(query('SELECT account, email, first_seen, last_seen FROM accounts ORDER BY first_seen')).toEqual([
    { account: owner, email, first_seen: at(1), last_seen: at(4) },
    { account: shortHash(OTHER), email: null, first_seen: at(3), last_seen: at(3) },
  ])

  const archived = JSON.stringify([...show(archivePath(), 'session')])
  expect(archived).not.toContain(email)
  expect(archived).toContain('[redacted:email]')
  const tables = query("SELECT name FROM sqlite_schema WHERE type='table' AND name<>'accounts'").map(row => String(row.name))
  for (const table of tables) expect(JSON.stringify(query(`SELECT * FROM ${table}`)), table).not.toContain(email)

  rmSync(settings)
  const log = join(dirname(dirname(dirname(dirname(file())))), '.config', 'codeburn', 'identity-log.v1.json')
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, JSON.stringify({ version: 1, labels: {}, entries: [
    { accountHash: shortHash(OTHER), label: '', email: 'b@example.com', observedAt: at(0), configDir: '/elsewhere' },
  ] }))
  await buildArchive()
  expect(accounts()).toEqual([[owner, email], [shortHash(OTHER), 'b@example.com']])
})
