// The session view of a Copilot CLI session, built from stored session data.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { behavioralTurnCount } from '../src/behavioral-weight.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { clearSessionCache, parseAllSessions, readSessionsInMemory } from '../src/parser.js'
import { redact, redactField, runSessionWhy, shellCommandDetail, toolLabel, type SessionWhy, type WhyStep } from '../src/session-why.js'
import { aggregateSessions } from '../src/sessions-report.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import type { SessionSummary } from '../src/types.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'

// The session view's in-memory read, counted per provider.
vi.mock('../src/parser.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/parser.js')>()
  return { ...actual, readSessionsInMemory: vi.fn(actual.readSessionsInMemory) }
})

const requireForTest = createRequire(import.meta.url)
type TestDb = { exec(sql: string): void; prepare(sql: string): { run(...params: unknown[]): void }; close(): void }

const SID = '6b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const MODEL = 'claude-sonnet-4.5'
const SECRET = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
const base = Date.UTC(2026, 10, 20, 9, 0, 0)
const at = (sec: number) => new Date(base + sec * 1000).toISOString()
const ev = (type: string, sec: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, timestamp: at(sec), id: `${type}-${sec}`, data, ...extra })
const req = (toolCallId: string, name: string, args: Record<string, unknown>) => ({ toolCallId, name, arguments: args, intentionSummary: 'INTENT-SENTINEL' })

let root: string
let folder: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-copilot-why-'))
  folder = join(root, 'work', 'app')
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'no-claude'))
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(root, 'no-desktop'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(root, 'state'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(root, 'store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(root, 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(root, 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(root, 'no-jb'))
  clearSessionCache()
})

afterEach(async () => {
  vi.restoreAllMocks()
  clearSessionCache()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function writeSession(lines: string[]): Promise<void> {
  const dir = join(root, 'state', SID)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'workspace.yaml'), `id: ${SID}\ncwd: ${folder}\nname: Fix login ${SECRET}\n`)
  await writeFile(join(dir, 'events.jsonl'), lines.join('\n') + '\n')
}

function writeStore(rows: Array<{ sec: number; input: number; cacheRead: number; output: number; nano: number | null; durationMs: number }>): void {
  const { DatabaseSync } = requireForTest('node:sqlite') as { DatabaseSync: new (p: string) => TestDb }
  const db = new DatabaseSync(join(root, 'store.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, created_at TEXT, summary TEXT);
    CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
      created_at TEXT, total_nano_aiu INTEGER, request_multiplier REAL, initiator TEXT, duration_ms INTEGER);`)
  db.prepare(`INSERT INTO sessions (id, cwd) VALUES (?, ?)`).run(SID, folder)
  for (const r of rows) {
    db.prepare(`INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, created_at, total_nano_aiu, request_multiplier, duration_ms)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, 1, ?)`).run(SID, MODEL, r.input, r.output, r.cacheRead, at(r.sec), r.nano, r.durationMs)
  }
  db.close()
}

// Prompt 1: one API call streamed as two events (view + failing shell, then an
// edit), and two runs of one helper type; prompt 2: one call.
function journal(): string[] {
  return [
    ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder, branch: 'main' } }),
    ev('user.message', 5, { content: `log in with ${SECRET} please`, interactionId: 'i1' }),
    ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', toolRequests: [
      req('t1', 'view', { path: join(folder, 'src', 'app.ts') }),
      req('t2', 'bash', { command: `git status && echo ${SECRET}` }),
    ] }),
    ev('tool.execution_start', 11, { toolCallId: 't1' }),
    ev('tool.execution_complete', 12, { toolCallId: 't1', success: true, result: { content: 'x'.repeat(240), detailedContent: 'RESULT-SENTINEL' } }),
    ev('tool.execution_start', 13, { toolCallId: 't2' }),
    ev('tool.execution_complete', 16, { toolCallId: 't2', success: true, shellExecution: { exitCode: 2 }, result: { content: 'OUTPUT-SENTINEL' } }),
    ev('assistant.message', 17, { messageId: 'm2', apiCallId: 'a', interactionId: 'i1', toolRequests: [req('t3', 'edit', { path: join(folder, 'src', 'app.ts') })] }),
    ev('tool.execution_complete', 18, { toolCallId: 't3', success: false, error: { code: 'denied', message: 'ERROR-SENTINEL' } }),
    ev('subagent.started', 20, { toolCallId: 'c9', agentType: 'explore', agentName: 'explore' }),
    ev('assistant.message', 21, { messageId: 'h1', apiCallId: 'ha', interactionId: 'i1', parentToolCallId: 'c9', toolRequests: [req('t4', 'view', { path: join(folder, 'README.md') })] }, { agentId: 'agent-1' }),
    ev('tool.execution_start', 22, { toolCallId: 't4' }),
    ev('tool.execution_complete', 23, { toolCallId: 't4', success: true, result: { content: 'y'.repeat(50) } }),
    ev('assistant.message', 24, { messageId: 'h2', apiCallId: 'hb', interactionId: 'i1', parentToolCallId: 'c9', toolRequests: [] }, { agentId: 'agent-1' }),
    ev('subagent.started', 30, { toolCallId: 'c10', agentType: 'explore', agentName: 'explore' }),
    ev('assistant.message', 31, { messageId: 'h3', apiCallId: 'hc', interactionId: 'i1', parentToolCallId: 'c10', toolRequests: [] }, { agentId: 'agent-2' }),
    ev('user.message', 60, { content: 'now the tests', interactionId: 'i2' }),
    ev('assistant.message', 70, { messageId: 'm3', apiCallId: 'b', interactionId: 'i2', toolRequests: [req('t5', 'bash', { command: 'npm test' })] }),
  ]
}

const ROWS = [
  { sec: 17.5, input: 12_000, cacheRead: 10_000, output: 400, nano: 3_000_000_000, durationMs: 6_000 },
  { sec: 21.5, input: 5_000, cacheRead: 4_000, output: 100, nano: null, durationMs: 1_500 },
  { sec: 24.5, input: 5_500, cacheRead: 4_500, output: 80, nano: null, durationMs: 1_000 },
  { sec: 31.5, input: 3_000, cacheRead: 2_000, output: 60, nano: null, durationMs: 900 },
  { sec: 70.5, input: 8_000, cacheRead: 7_000, output: 200, nano: null, durationMs: 2_000 },
]

async function run(id: string): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { err += String(chunk); return true })
  const code = await runSessionWhy(id, 'json')
  vi.restoreAllMocks()
  return { code, out, err }
}

async function view(): Promise<SessionWhy> {
  const { code, out } = await run(SID)
  expect(code).toBe(0)
  return JSON.parse(out) as SessionWhy
}

async function reported(): Promise<SessionSummary> {
  clearSessionCache()
  return (await parseAllSessions(undefined, 'copilot')).flatMap(p => p.sessions).find(s => s.sessionId === SID)!
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (!e.isFile()) continue
    const path = join(e.parentPath, e.name)
    out[path] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return out
}

const numbersIn = (value: unknown): number[] =>
  typeof value === 'number' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(numbersIn) : []

describe.skipIf(!isSqliteAvailable())('copilot session view', () => {
  it('opens a Copilot CLI session with the report\'s totals, and gives a missing id the no-match error', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    const s = await reported()
    const why = await view()
    expect(why).toMatchObject({ sessionId: SID, project: 'app', endedAt: s.lastTimestamp })
    expect(why.title).toContain('Fix login')
    expect(why.title).not.toContain(SECRET)
    expect(why.startedAt).toBe(s.firstTimestamp)

    const helpers = why.turns.flatMap(t => t.helpers)
    expect(why.cost + why.helperCost).toBeCloseTo(s.totalCostUSD, 12)
    expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(s.apiCalls)
    const tokens = [why.tokens, ...helpers.map(h => h.tokens)]
    expect(tokens.reduce((n, t) => n + t.input, 0)).toBe(s.totalInputTokens)
    expect(tokens.reduce((n, t) => n + t.output, 0)).toBe(s.totalOutputTokens)
    expect(tokens.reduce((n, t) => n + t.cacheRead, 0)).toBe(s.totalCacheReadTokens)
    expect(tokens.reduce((n, t) => n + t.cacheWrite, 0)).toBe(s.totalCacheWriteTokens)
    expect(why.models.map(m => m.model)).toEqual(['Sonnet 4.5'])

    expect(why.turns.map(t => [t.prompt.text.includes(SECRET), t.cost + t.helperCost])).toEqual(
      s.turns.map(t => [false, expect.closeTo(t.assistantCalls.reduce((n, c) => n + c.costUSD, 0), 12)]))
    expect(why.turns.map(t => t.calls + t.helpers.reduce((n, h) => n + h.calls, 0))).toEqual(
      s.turns.map(t => t.assistantCalls.filter(c => !c.supplementaryAccounting).length))
    expect(why.turns[0]!.prompt.text).toMatch(/^log in with .* please$/)

    expect((await run('no-such-session')).code).toBe(1)
    expect((await run('no-such-session')).err).toContain('no session that --why can read matches')
  })

  it('draws each call as a model step with its tools, failures, times and sizes, and each helper run once', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    const why = await view()
    const [first, second] = why.turns
    const steps = first!.steps
    expect(steps.map(st => st.kind)).toEqual(['model', 'tool', 'tool', 'tool'])
    const model = steps[0] as Extract<WhyStep, { kind: 'model' }>
    expect(model).toMatchObject({ model: 'Sonnet 4.5', start: 0, end: 6000, tokens: { input: 2000, output: 400, cacheRead: 10_000, cacheWrite: 0 }, toolCalls: 3 })
    expect(model.cost).toBeCloseTo(0.03, 12)
    const [view1, shell, edit] = steps.slice(1) as Array<Extract<WhyStep, { kind: 'tool' }>>
    expect(view1).toMatchObject({ name: 'Read', label: 'app.ts', start: 1000, end: 2000, isError: false, resultChars: 240, detail: { path: join(folder, 'src', 'app.ts') } })
    expect(shell).toMatchObject({ name: 'Bash', start: 3000, end: 6000, isError: true, resultChars: 15,
      error: { exitCode: 2, cause: 'non-zero exit', location: null, secondary: [] } })
    expect(shell!.label).toBe(redactField(toolLabel('Bash', { command: `git status && echo ${SECRET}` })))
    expect(shell!.detail).toEqual({ command: shellCommandDetail(`git status && echo ${SECRET}`) })
    expect(JSON.stringify(shell)).not.toContain(SECRET)
    expect(edit).toMatchObject({ name: 'Edit', label: 'app.ts', isError: true, error: { exitCode: null, cause: 'denied', location: null, secondary: [] } })
    expect(edit!.start).toBe(edit!.end)

    expect(first!.helpers.map(h => [h.agentType, h.calls, h.models, h.description, h.task])).toEqual([
      ['explore', 2, ['Sonnet 4.5'], '', ''],
      ['explore', 1, ['Sonnet 4.5'], '', ''],
    ])
    const helper = first!.helpers[0]!
    expect(helper.delegatedAt).toBe(at(21))
    expect(helper.steps.map(st => [st.kind, st.start, st.end])).toEqual([['model', 0, 1500], ['tool', 1000, 2000], ['model', 3000, 4000]])
    expect(first!.helperCost).toBeCloseTo(first!.helpers.reduce((n, h) => n + h.cost, 0), 12)
    expect(second!.steps.map(st => st.kind)).toEqual(['model', 'tool'])

    const text = JSON.stringify(why)
    for (const hidden of ['RESULT-SENTINEL', 'OUTPUT-SENTINEL', 'ERROR-SENTINEL', 'INTENT-SENTINEL', SECRET]) expect(text).not.toContain(hidden)
    expect(text).not.toContain('"output":"')
    expect(numbersIn(why).every(n => Number.isFinite(n) && n >= 0)).toBe(true)
  })

  for (const [stored, withStore] of [[true, true], [true, false], [false, true], [false, false]]) {
    it(`names the session, its title, start and end as the sessions list does (${stored ? 'stored' : 'read in memory'}, ${withStore ? 'with' : 'without'} store rows)`, async () => {
      folder = join(root, 'work', 'view-repo')
      await writeSession(journal())
      if (withStore) writeStore(ROWS)
      const rows = aggregateSessions((clearSessionCache(), await parseAllSessions(undefined, 'copilot')))
      const row = rows.find(r => r.sessionId === SID)!
      expect(row.project).toBe('view-repo')
      if (!stored) await rm(join(root, 'cache'), { recursive: true, force: true })
      clearSessionCache()
      const why = await view()
      expect({ project: why.project, title: why.title, startedAt: why.startedAt, endedAt: why.endedAt })
        .toEqual({ project: row.project, title: redact(row.title), startedAt: row.startedAt, endedAt: row.endedAt })
      // Own calls plus helper calls are the list row, for the session and each prompt.
      const helpers = why.turns.flatMap(t => t.helpers)
      expect(why.cost + why.helperCost).toBeCloseTo(row.cost, 12)
      expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(row.calls)
      expect(helpers.length).toBe(2)
    })
  }

  it('changes nothing for a user abort that stopped no step', async () => {
    const lines = [
      ...journal().slice(0, 3),
      JSON.stringify({ type: 'assistant.turn_start', timestamp: at(9), id: 'ts-1', data: {} }),
      ...journal().slice(3),
    ]
    await writeSession(lines)
    writeStore(ROWS)
    const plain = await view()
    await writeSession([...lines, JSON.stringify({ type: 'abort', timestamp: at(19), id: 'ab-1', parentId: 'ts-1', data: { reason: 'user_initiated' } })])
    clearSessionCache()
    const why = await view()
    expect(why).toEqual(plain)
    const tools = why.turns.flatMap(t => [...t.steps, ...t.helpers.flatMap(h => h.steps)]).filter(st => st.kind === 'tool')
    expect(tools.filter(st => st.isError).map(st => st.kind === 'tool' && st.error?.cause)).toEqual(['non-zero exit', 'denied'])
  })

  // One prompt: a call whose shell step the user stopped while it ran, after a
  // read that finished; a second prompt runs a shell step to its end.
  const stoppedJournal = (abort: boolean) => [
    ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
    ev('user.message', 5, { content: 'build it', interactionId: 'i1' }),
    JSON.stringify({ type: 'assistant.turn_start', timestamp: at(9), id: 'ts-1', data: {} }),
    ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 40, toolRequests: [
      req('t1', 'view', { path: join(folder, 'src', 'app.ts') }),
      req('t2', 'bash', { command: 'npm run build' }),
    ] }),
    ev('tool.execution_start', 11, { toolCallId: 't1' }),
    ev('tool.execution_complete', 12, { toolCallId: 't1', success: true, result: { content: 'x'.repeat(30) } }),
    ev('tool.execution_start', 13, { toolCallId: 't2' }),
    ...(abort ? [JSON.stringify({ type: 'abort', timestamp: at(20), id: 'ab-1', parentId: 'ts-1', data: { reason: 'user_initiated' } })] : []),
    ev('user.message', 60, { content: 'again', interactionId: 'i2' }),
    JSON.stringify({ type: 'assistant.turn_start', timestamp: at(61), id: 'ts-2', data: {} }),
    ev('assistant.message', 62, { messageId: 'm2', apiCallId: 'b', interactionId: 'i2', outputTokens: 30, toolRequests: [req('t3', 'bash', { command: 'npm test' })] }),
    ev('tool.execution_start', 63, { toolCallId: 't3' }),
    ev('tool.execution_complete', 65, { toolCallId: 't3', success: true, shellExecution: { exitCode: 0 } }),
  ]

  it('marks the step a user abort stopped, and nothing else', async () => {
    await writeSession(stoppedJournal(false))
    const plain = await view()
    await writeSession(stoppedJournal(true))
    clearSessionCache()
    const why = await view()
    const shell = why.turns[0]!.steps[2] as Extract<WhyStep, { kind: 'tool' }>
    expect(shell).toMatchObject({ name: 'Bash', isError: true, error: { exitCode: null, cause: 'interrupted', location: null, secondary: [] } })
    expect(shell.end).toBe(shell.start)
    expect(why.findings.some(f => f.kind === 'failed')).toBe(false)
    const unmarked = structuredClone(why)
    const step = unmarked.turns[0]!.steps[2] as Extract<WhyStep, { kind: 'tool' }>
    step.isError = false
    delete step.error
    expect(unmarked).toEqual(plain)
    const s = await reported()
    expect([why.cost, why.calls]).toEqual([expect.closeTo(s.totalCostUSD, 12), s.apiCalls])
  })

  const insertCompactionRow = (sec: number) => {
    const { DatabaseSync } = requireForTest('node:sqlite') as { DatabaseSync: new (p: string) => TestDb }
    const db = new DatabaseSync(join(root, 'store.db'))
    db.prepare(`INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, created_at, initiator)
      VALUES (?, ?, 3000, 500, 0, 0, 0, ?, 'compaction')`).run(SID, MODEL, at(sec))
    db.close()
  }
  // Prompt 1 runs two calls with a compaction between them; prompt 2 one call.
  const compactedJournal = (events: string[]) => [
    ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
    ev('user.message', 5, { content: 'refactor', interactionId: 'i1' }),
    ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', toolRequests: [] }),
    ...events,
    ev('assistant.message', 40, { messageId: 'm2', apiCallId: 'b', interactionId: 'i1', toolRequests: [] }),
    ev('user.message', 60, { content: 'next', interactionId: 'i2' }),
    ev('assistant.message', 70, { messageId: 'm3', apiCallId: 'c', interactionId: 'i2', toolRequests: [] }),
  ]
  const COMPACTED_ROWS = [
    { sec: 10.5, input: 9_000, cacheRead: 8_000, output: 100, nano: null, durationMs: 500 },
    { sec: 40.5, input: 4_000, cacheRead: 1_000, output: 100, nano: null, durationMs: 500 },
    { sec: 70.5, input: 5_000, cacheRead: 3_000, output: 100, nano: null, durationMs: 500 },
  ]
  const complete = (sec: number, success: boolean) =>
    ev('session.compaction_complete', sec, { success, summaryContent: 'SUMMARY-SENTINEL', preCompactionTokens: 90_000, compactionTokensUsed: { input: 80_000, output: 900 } })

  it('lists a compaction the store records on the prompt it happened in', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    insertCompactionRow(25)
    const why = await view()
    expect(why.turns.flatMap(t => t.compactions)).toEqual([at(25)])
  })

  it('lists store compactions on the prompt that was running, not on the turn their rows form', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    insertCompactionRow(80)
    insertCompactionRow(50)
    insertCompactionRow(25)
    const why = await view()
    expect(why.turns.filter(t => t.compactions.length).map(t => [t.prompt.text, t.compactions]))
      .toEqual([['refactor', [at(25), at(50)]], ['next', [at(80)]]])
  })

  it('keeps exporter input unchanged: no served call carries a compaction stamp or the store\'s initiator', async () => {
    await writeSession(compactedJournal([complete(25, true)]))
    writeStore(COMPACTED_ROWS)
    insertCompactionRow(200)
    const text = JSON.stringify((await reported()).turns)
    expect(text).not.toContain('"initiator"')
    expect(text).not.toContain('"compactions"')
    expect(text).not.toContain('"promptAt"')
    expect((await view()).turns.flatMap(t => t.compactions)).toEqual([at(25), at(200)])
  })

  it('lets each store row stand for the nearest journal compaction only', async () => {
    await writeSession(compactedJournal([complete(25, true), complete(100, true)]))
    writeStore(COMPACTED_ROWS)
    insertCompactionRow(100.5)
    await reported()
    const why = await view()
    expect(why.turns.filter(t => t.compactions.length).map(t => [t.prompt.text, t.compactions]))
      .toEqual([['refactor', [at(25)]], ['next', [at(100.5)]]])
  })

  const onPrompts = (why: SessionWhy) => why.turns.filter(t => t.compactions.length).map(t => [t.prompt.text, t.compactions])

  it('lists a compaction made after a prompt was sent and before its first call on that prompt', async () => {
    await writeSession(compactedJournal([complete(65, true)]))
    writeStore(COMPACTED_ROWS)
    expect(onPrompts(await view())).toEqual([['next', [at(65)]]])
    await writeSession(compactedJournal([]))
    insertCompactionRow(65.2)
    clearSessionCache()
    expect(onPrompts(await view())).toEqual([['next', [at(65.2)]]])
  })

  it('lists a compaction on the prompt still running when a later prompt was queued, its own calls or its helper\'s', async () => {
    const queued = (helper: boolean) => [
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ...(helper ? [ev('subagent.started', 20, { toolCallId: 'c1', agentType: 'explore', agentName: 'explore' })] : []),
      ev('user.message', 30, { content: 'second', interactionId: 'i2' }),
      complete(40, true),
      helper
        ? ev('assistant.message', 50, { messageId: 'h1', apiCallId: 'ha', interactionId: 'i1', parentToolCallId: 'c1', outputTokens: 20, toolRequests: [] }, { agentId: 'agent-1' })
        : ev('assistant.message', 50, { messageId: 'm2', apiCallId: 'b', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ev('assistant.message', 60, { messageId: 'm3', apiCallId: 'c', interactionId: 'i2', outputTokens: 20, toolRequests: [] }),
    ]
    for (const helper of [false, true]) {
      await writeSession(queued(helper))
      clearSessionCache()
      expect(onPrompts(await view())).toEqual([['first', [at(40)]]])
    }
  })

  it('lists a compaction on a prompt whose first call came before its send stamp', async () => {
    await writeSession([
      ev('session.start', -200, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', -100, { content: 'first', interactionId: 'i1' }),
      ev('assistant.message', -90, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ev('user.message', 30, { content: 'second', interactionId: 'i2' }),
      ev('assistant.message', -10, { messageId: 'm2', apiCallId: 'b', interactionId: 'i2', outputTokens: 20, toolRequests: [] }),
      complete(0, true),
    ])
    expect(onPrompts(await view())).toEqual([['second', [at(0)]]])
  })

  it('keeps the markers on every read the view can take: in memory, stored, merged API call events, a resumed session', async () => {
    await writeSession([
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ev('assistant.message', 12, { messageId: 'm1b', apiCallId: 'a', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      complete(20, true),
      ev('session.shutdown', 30, { modelMetrics: { [MODEL]: { usage: { inputTokens: 1000, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 } } } }),
      ev('session.start', 100, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 105, { content: 'resumed', interactionId: 'i2' }),
      complete(107, true),
      ev('assistant.message', 110, { messageId: 'm2', apiCallId: 'b', interactionId: 'i2', outputTokens: 20, toolRequests: [] }),
    ])
    const want = [['first', [at(20)]], ['resumed', [at(107)]]]
    expect(onPrompts(await view())).toEqual(want)
    await reported()
    clearSessionCache()
    expect(onPrompts(await view())).toEqual(want)
  })

  it('lists a compaction on a running prompt whose text is empty', async () => {
    await writeSession([
      ...compactedJournal([]),
      ev('user.message', 75, { content: '', interactionId: 'i3' }),
      ev('assistant.message', 78, { messageId: 'm4', apiCallId: 'd', interactionId: 'i3', toolRequests: [] }),
      complete(80, true),
      ev('assistant.message', 85, { messageId: 'm5', apiCallId: 'e', interactionId: 'i3', toolRequests: [] }),
    ])
    const why = await view()
    expect(why.turns.map(t => [t.prompt.text, t.compactions])).toEqual([['refactor', []], ['next', []], ['', [at(80)]]])
  })

  it('lists a successful compaction the journal records and no row stands for, once, with its tokens counted nowhere', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    const s0 = await reported()
    const plain = await view()
    await writeSession(compactedJournal([ev('session.compaction_start', 20, {}), complete(25, true), complete(30, false)]))
    const s = await reported()
    const why = await view()
    expect(why.turns.map(t => t.compactions)).toEqual([[at(25)], []])
    expect(JSON.stringify(why)).not.toContain('SUMMARY-SENTINEL')
    expect({ ...why, turns: why.turns.map(t => ({ ...t, compactions: [] })) }).toEqual(plain)
    expect([s.totalCostUSD, s.apiCalls, s.turns.length, s.totalInputTokens, s.totalOutputTokens, s.totalCacheReadTokens, s.totalCacheWriteTokens])
      .toEqual([s0.totalCostUSD, s0.apiCalls, s0.turns.length, s0.totalInputTokens, s0.totalOutputTokens, s0.totalCacheReadTokens, s0.totalCacheWriteTokens])

    // The store's row for the same compaction stands for it.
    insertCompactionRow(25.5)
    await reported()
    expect((await view()).turns.flatMap(t => t.compactions)).toEqual([at(25.5)])
  })

  it('lists the journal\'s compactions first on a cache an older reader wrote', async () => {
    await writeSession(compactedJournal([complete(25, true)]))
    writeStore(COMPACTED_ROWS)
    await reported()
    clearSessionCache()
    const disk = await readCacheOnDisk()
    const section = disk.providers['copilot']!
    for (const file of Object.values(section.files)) for (const t of file.turns) for (const c of t.calls) delete c.compactions
    section.envFingerprint = '0000000000000000'
    await writeCacheOnDisk(disk)
    clearSessionCache()
    expect((await view()).turns.map(t => t.compactions)).toEqual([[at(25)], []])
  })

  const isRow = (c: SessionSummary['turns'][number]['assistantCalls'][number]) => c.deduplicationKey.startsWith('copilot-store:')
  const rowsOn = (s: SessionSummary) => s.turns.map(t => [t.userMessage, t.assistantCalls.filter(c => isRow(c) && !c.supplementaryAccounting).length])
  const placement = (s: SessionSummary) => Object.fromEntries(s.turns.flatMap(t => t.assistantCalls.filter(isRow).map(c => [c.deduplicationKey, t.userMessage])))

  it('files a store compaction row under the prompt it ran in, as one more call and no turn of its own', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    const s0 = await reported()
    insertCompactionRow(25)
    clearSessionCache()
    const projects = await parseAllSessions(undefined, 'copilot')
    const s = projects.flatMap(p => p.sessions).find(x => x.sessionId === SID)!
    const row = s.turns.flatMap(t => t.assistantCalls).find(c => isRow(c) && !c.supplementaryAccounting)!
    expect(rowsOn(s)).toEqual([['refactor', 1], ['next', 0]])
    expect(behavioralTurnCount(s.turns)).toBe(2)
    expect([s.apiCalls, s.totalInputTokens, s.totalOutputTokens, s.totalCacheReadTokens, s.totalCacheWriteTokens])
      .toEqual([s0.apiCalls + 1, s0.totalInputTokens + 3000, s0.totalOutputTokens + 500, s0.totalCacheReadTokens, s0.totalCacheWriteTokens])
    expect(s.totalCostUSD).toBeCloseTo(s0.totalCostUSD + row.costUSD, 12)
    const days = aggregateProjectsIntoDays(projects)
    expect(days.map(d => [d.calls, Object.values(d.categories).reduce((n, c) => n + c.turns, 0)])).toEqual([[s.apiCalls, 2]])
    expect(days[0]!.cost).toBeCloseTo(s.totalCostUSD, 12)

    const why = await view()
    expect(why.turns.map(t => [t.prompt.text, t.compactions])).toEqual([['refactor', [at(25)]], ['next', []]])
    expect(why.calls + why.turns.flatMap(t => t.helpers).reduce((n, h) => n + h.calls, 0)).toBe(s.apiCalls)
    expect(why.cost + why.helperCost).toBeCloseTo(s.totalCostUSD, 12)
  })

  it('files a compaction row before a prompt\'s first call, after the last call, during a queued prompt and before any prompt by the view\'s rule', async () => {
    const queued = [
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ev('user.message', 30, { content: 'second', interactionId: 'i2' }),
      ev('assistant.message', 50, { messageId: 'm2', apiCallId: 'b', interactionId: 'i1', outputTokens: 20, toolRequests: [] }),
      ev('assistant.message', 60, { messageId: 'm3', apiCallId: 'c', interactionId: 'i2', outputTokens: 20, toolRequests: [] }),
    ]
    for (const [lines, sec, want] of [
      [compactedJournal([]), 65.2, [['refactor', 0], ['next', 1]]],
      [compactedJournal([]), 200, [['refactor', 0], ['next', 1]]],
      [compactedJournal([]), 2, [['refactor', 1], ['next', 0]]],
      [queued, 40, [['first', 1], ['second', 0]]],
    ] as const) {
      await rm(join(root, 'store.db'), { force: true })
      await rm(join(root, 'cache'), { recursive: true, force: true })
      await writeSession([...lines])
      writeStore(lines === queued ? [] : COMPACTED_ROWS)
      insertCompactionRow(sec)
      const s = await reported()
      expect(rowsOn(s)).toEqual(want)
      const why = await view()
      expect(why.turns.map(t => [t.prompt.text, t.compactions.length])).toEqual(want)
    }
  })

  it('files a compaction row during a queued prompt under the running prompt, whichever turn the fold filed its calls\' rows in', async () => {
    const msg = (sec: number, id: string, interactionId: string) => ev('assistant.message', sec, { messageId: id, apiCallId: id, interactionId, outputTokens: 20, toolRequests: [] })
    await writeSession([
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      msg(10, 'a1', 'i1'), msg(20, 'a2', 'i1'),
      ev('user.message', 25, { content: 'second', interactionId: 'i2' }),
      msg(40, 'a3', 'i1'), msg(50, 'b1', 'i2'), msg(70, 'b2', 'i2'),
    ])
    for (const [sec, want] of [[30, [['first', 1], ['second', 0]]], [45, [['first', 0], ['second', 1]]]] as const) {
      await rm(join(root, 'store.db'), { force: true })
      await rm(join(root, 'cache'), { recursive: true, force: true })
      writeStore([10, 20, 40, 50, 70].map(s => ({ sec: s - 0.5, input: 1000, cacheRead: 0, output: 20, nano: null, durationMs: 100 })))
      insertCompactionRow(sec)
      expect(rowsOn(await reported())).toEqual(want)
      expect((await view()).turns.map(t => [t.prompt.text, t.compactions.length])).toEqual(want)
    }
  })

  it('files the rows a compaction row anchored under its prompt, and none under a turn of its own', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    const before = placement(await reported())
    insertCompactionRow(41)
    const s = await reported()
    const after = placement(s)
    const nextToRow = s.turns.flatMap(t => t.assistantCalls).find(c => isRow(c) && c.timestamp === at(40.5))!.deduplicationKey
    expect(before[nextToRow]).toBe('next')
    expect(Object.fromEntries(Object.keys(before).map(k => [k, after[k]]))).toEqual({ ...before, [nextToRow]: 'refactor' })
    expect(rowsOn(s)).toEqual([['refactor', 1], ['next', 0]])
    expect((await view()).turns).toHaveLength(2)
  })

  const storeRows = (secs: number[]) => secs.map(s => ({ sec: s + 0.5, input: 1000, cacheRead: 0, output: 20, nano: null, durationMs: 100 }))
  const call = (sec: number, id: string, interactionId: string) => ev('assistant.message', sec, { messageId: id, apiCallId: id, interactionId, outputTokens: 20, toolRequests: [] })

  it('files the rows a compaction row anchors under its prompt, even past the fold window from the prompt\'s start', async () => {
    const calls = [10, 2460, 2520, 2580]
    await writeSession([
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      ...calls.map((sec, i) => call(sec, `a${i}`, 'i1')),
      ev('user.message', 7200, { content: 'second', interactionId: 'i2' }),
      call(7210, 'b0', 'i2'),
    ])
    writeStore(storeRows([...calls, 7210]))
    insertCompactionRow(2400)
    const s = await reported()
    expect(s.turns.map(t => [t.userMessage, t.assistantCalls.filter(isRow).length])).toEqual([['first', 5], ['second', 1]])
    expect((await view()).turns.map(t => [t.prompt.text, t.compactions.length])).toEqual([['first', 1], ['second', 0]])
  })

  it('sends a paired row the compaction row anchored to the prompt of its call, with that prompt\'s category cost', async () => {
    await writeSession([
      ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', 5, { content: 'first', interactionId: 'i1' }),
      ev('assistant.message', 10, { messageId: 'a0', apiCallId: 'a0', interactionId: 'i1', outputTokens: 20, toolRequests: [req('t1', 'edit', { path: join(folder, 'a.ts') })] }),
      call(2430, 'a1', 'i1'),
      ev('user.message', 2460, { content: 'second', interactionId: 'i2' }),
      call(2580, 'b0', 'i2'),
      call(3000, 'b1', 'i2'),
    ])
    writeStore(storeRows([10, 2430, 2464.5, 3000]))
    insertCompactionRow(2400)
    clearSessionCache()
    const projects = await parseAllSessions(undefined, 'copilot')
    const s = projects.flatMap(p => p.sessions).find(x => x.sessionId === SID)!
    const holder = new Map(s.turns.flatMap(t => t.assistantCalls.map(c => [c.deduplicationKey, t] as const)))
    const twins = s.turns.flatMap(t => t.assistantCalls.filter(c => c.twinOf).map(c => [t.userMessage, holder.get(c.twinOf!)?.userMessage]))
    expect(twins).toHaveLength(4)
    for (const [inTurn, ofCall] of twins) expect(inTurn).toBe(ofCall)
    expect(s.turns.map(t => [t.userMessage, t.category, t.assistantCalls.filter(isRow).length])).toEqual([['first', 'coding', 3], ['second', 'conversation', 2]])
    const turnCost = (i: number) => s.turns[i]!.assistantCalls.reduce((n, c) => n + c.costUSD, 0)
    const categories = aggregateProjectsIntoDays(projects)[0]!.categories
    expect(categories['coding']!.cost).toBeCloseTo(turnCost(0), 12)
    expect(categories['conversation']!.cost).toBeCloseTo(turnCost(1), 12)
    expect((await view()).turns.map(t => [t.prompt.text, t.compactions.length])).toEqual([['first', 1], ['second', 0]])
  })

  it('keeps the rows a compaction row anchors with it when it stays its own turn on another local day', async () => {
    const midnight = (new Date(2026, 10, 21).getTime() - base) / 1000
    await writeSession([
      ev('session.start', midnight - 700, { selectedModel: MODEL, context: { cwd: folder } }),
      ev('user.message', midnight - 600, { content: 'first', interactionId: 'i1' }),
      call(midnight - 590, 'a0', 'i1'),
      call(midnight + 30, 'a1', 'i1'),
    ])
    writeStore(storeRows([midnight - 590, midnight + 30]))
    insertCompactionRow(midnight + 10)
    const s = await reported()
    expect(s.turns.map(t => [t.userMessage, t.assistantCalls.filter(isRow).length])).toEqual([['', 2], ['first', 1]])
    expect((await view()).turns.map(t => [t.prompt.text, t.compactions.length])).toEqual([['first', 1], ['', 0]])
  })

  it('keeps a compaction row its own turn when its prompt is on another local day', async () => {
    await writeSession(compactedJournal([]))
    writeStore(COMPACTED_ROWS)
    insertCompactionRow(-86_400)
    const s = await reported()
    expect(rowsOn(s)).toEqual([['', 1], ['refactor', 0], ['next', 0]])
    expect((await view()).turns.map(t => [t.prompt.text, t.compactions.length])).toEqual([['refactor', 1], ['next', 0], ['', 0]])
  })

  it('keeps a compaction row its own turn in a session with no prompts', async () => {
    writeStore([{ sec: 10, input: 1000, cacheRead: 0, output: 10, nano: null, durationMs: 100 }])
    insertCompactionRow(25)
    const s = await reported()
    expect(s.turns.map(t => [t.userMessage, t.assistantCalls.length])).toEqual([['', 1], ['', 1]])
    expect(behavioralTurnCount(s.turns)).toBe(2)
  })

  it('opens a stored session without reading any provider\'s files in memory, even with an Antigravity conversation on disk', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    await reported()
    const conversations = join(root, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(conversations, { recursive: true })
    const { DatabaseSync } = requireForTest('node:sqlite') as { DatabaseSync: new (p: string) => TestDb }
    const db = new DatabaseSync(join(conversations, 'other.db'))
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx)); CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, step_payload blob, PRIMARY KEY (idx))')
    db.close()
    vi.mocked(readSessionsInMemory).mockClear()
    clearSessionCache()
    expect((await view()).sessionId).toBe(SID)
    expect(vi.mocked(readSessionsInMemory).mock.calls).toEqual([])

    const missing = await run('no-such-session')
    expect(missing.code).toBe(1)
    expect(vi.mocked(readSessionsInMemory).mock.calls.map(([name]) => name)).toEqual(expect.arrayContaining(['antigravity', 'copilot']))
  })

  it('opens first on a cache an older reader wrote with the figures a report in that state gives', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    await reported()
    // The older reader stored one call per event with no API call, prompt or
    // helper ids, under its own parse version.
    clearSessionCache()
    const disk = await readCacheOnDisk()
    const section = disk.providers['copilot']!
    for (const file of Object.values(section.files)) {
      for (const t of file.turns) for (const c of t.calls) { delete c.apiCallId; delete c.interactionKey; delete c.helperRun; delete c.toolSteps; delete c.toolSequence }
    }
    section.envFingerprint = '0000000000000000'
    await writeCacheOnDisk(disk)
    clearSessionCache()

    const why = await view()
    const s = await reported()
    const helpers = why.turns.flatMap(t => t.helpers)
    expect(why.turns).toHaveLength(s.turns.length)
    expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(s.apiCalls)
    expect(why.cost + why.helperCost).toBeCloseTo(s.totalCostUSD, 12)
    expect([why.tokens, ...helpers.map(h => h.tokens)].reduce((n, t) => n + t.input + t.output + t.cacheRead + t.cacheWrite, 0))
      .toBe(s.totalInputTokens + s.totalOutputTokens + s.totalCacheReadTokens + s.totalCacheWriteTokens)
    expect(helpers).toHaveLength(2)
  })

  it('opens a session whose files are gone from an older reader\'s cache as a report in that state does, writing nothing', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    await reported()
    clearSessionCache()
    const disk = await readCacheOnDisk()
    disk.providers['copilot']!.envFingerprint = '0000000000000000'
    await writeCacheOnDisk(disk)
    await rm(join(root, 'state'), { recursive: true, force: true })
    await rm(join(root, 'store.db'), { force: true })
    const before = await snapshot(join(root, 'cache'))
    clearSessionCache()
    const why = await view()
    expect(await snapshot(join(root, 'cache'))).toEqual(before)
    const s = await reported()
    const helpers = why.turns.flatMap(t => t.helpers)
    expect(why.calls + helpers.reduce((n, h) => n + h.calls, 0)).toBe(s.apiCalls)
    expect(why.cost + why.helperCost).toBeCloseTo(s.totalCostUSD, 12)
    expect(why.turns).toHaveLength(s.turns.length)
  })

  it('opens without writing or deleting anything in the cache folder', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    await reported()
    const before = await snapshot(join(root, 'cache'))
    clearSessionCache()
    await view()
    expect(await snapshot(join(root, 'cache'))).toEqual(before)
  })

  it('opens a session no refresh has stored yet without writing a cache', async () => {
    await writeSession(journal())
    writeStore(ROWS)
    const why = await view()
    expect(why.sessionId).toBe(SID)
    expect(await snapshot(join(root, 'cache'))).toEqual({})
  })

  it('builds the view of a large journal in a few seconds at most', async () => {
    const lines = [ev('session.start', 0, { selectedModel: MODEL, context: { cwd: folder } })]
    for (let i = 0; i < 4000; i++) {
      lines.push(ev('user.message', 10 * i, { content: `p${i}`, interactionId: `i${i}` }))
      lines.push(ev('assistant.message', 10 * i + 1, { messageId: `m${i}`, apiCallId: `a${i}`, interactionId: `i${i}`, outputTokens: 20, toolRequests: [req(`t${i}`, 'bash', { command: `echo ${i}` })] }))
      lines.push(ev('tool.execution_start', 10 * i + 2, { toolCallId: `t${i}` }))
      lines.push(ev('tool.execution_complete', 10 * i + 3, { toolCallId: `t${i}`, success: true, result: { content: 'z'.repeat(300) } }))
    }
    await writeSession(lines)
    await reported()
    clearSessionCache()
    const t0 = performance.now()
    const why = await view()
    expect(why.turns).toHaveLength(4000)
    expect(performance.now() - t0).toBeLessThan(5000)
  }, 60_000)
})
