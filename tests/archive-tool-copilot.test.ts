import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildArchive, buildArchivedTools } from '../src/archive/build.js'
import { ARCHIVED_TOOLS } from '../src/archive/tools.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { statusRequest } from './helpers/menubar-equality.js'
import { equalToolPayloads } from './helpers/tool-equality.js'

// No reader may start a process or reach the network during the test.
const reached = vi.hoisted(() => [] as string[])
vi.mock('child_process', async original => {
  const real = await original<typeof import('child_process')>()
  const block = (name: string) => (...args: unknown[]) => {
    reached.push(`${name} ${String(args[0])}`)
    const done = args.find(arg => typeof arg === 'function') as ((err: Error, out: string, err2: string) => void) | undefined
    queueMicrotask(() => done?.(new Error('no processes in tests'), '', ''))
  }
  return { ...real, execFile: block('execFile'), exec: block('exec'), spawn: block('spawn') }
})
vi.mock('https', async original => {
  const real = await original<typeof import('https')>()
  const request = () => { reached.push('https'); throw new Error('no network in tests') }
  return { ...real, default: { ...real, request }, request }
})

// Claude, Antigravity and Copilot only: no other tool's reader runs.
vi.mock('../src/providers/index.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/providers/index.js')>()
  const list = await Promise.all(['claude', 'antigravity', 'copilot'].map(async name => (await real.getProvider(name))!))
  return {
    ...real,
    getAllProviders: async () => list,
    getProvider: async (name: string) => list.find(provider => provider.name === name),
    discoverAllSessionsWithFailures: (filter?: string, providers = list) => real.discoverAllSessionsWithFailures(filter, providers),
    discoverAllSessions: (filter?: string, providers = list) => real.discoverAllSessions(filter, providers),
  }
})

const file = archiveFixture()
const home = () => process.env['HOME']!
beforeEach(() => {
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(home(), 'state'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(home(), 'store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(home(), 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(home(), 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(home(), 'no-jb'))
})
afterEach(() => { vi.useRealTimers() })

const MODEL = 'claude-sonnet-4.5'
const day = toDateString(new Date(at(3, 9)))
const days = [day, toDateString(new Date(at(0, 8)))]
const ev = (type: string, ts: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type, timestamp: ts, id: `${type}-${ts}`, data, ...extra })
const req = (toolCallId: string, name: string, args: Record<string, unknown>) => ({ toolCallId, name, arguments: args })
const plus = (ts: string, seconds: number) => new Date(Date.parse(ts) + seconds * 1000).toISOString()

type Row = { session: string; ts: string; input: number; cacheRead: number; output: number; nano: number | null; initiator?: string }

function writeStore(sessions: Record<string, string>, rows: Row[]) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(join(home(), 'store.db'))
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, created_at TEXT, summary TEXT);
    CREATE TABLE IF NOT EXISTS assistant_usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
      created_at TEXT, total_nano_aiu INTEGER, request_multiplier REAL, initiator TEXT, duration_ms INTEGER);`)
  for (const [id, cwd] of Object.entries(sessions)) db.prepare('INSERT OR IGNORE INTO sessions (id, cwd) VALUES (?, ?)').run(id, cwd)
  for (const r of rows) {
    db.prepare(`INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, created_at, total_nano_aiu, request_multiplier, initiator, duration_ms) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, 1, ?, 1000)`)
      .run(r.session, MODEL, r.input, r.output, r.cacheRead, r.ts, r.nano, r.initiator ?? null)
  }
  db.close()
}

function writeJournal(id: string, cwd: string, name: string, events: object[]) {
  const dir = join(home(), 'state', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nname: ${name}\n`)
  writeFileSync(join(dir, 'events.jsonl'), jsonl(...events))
}

const ONE = '6b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const TWO = '7c2a3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e'

/// Claude and Copilot on overlapping days. Session one: a call streamed as two
/// events, a helper with its own calls, a compaction row and a second prompt.
/// Session two: before this month and today, one call each.
async function logs() {
  await loadPricing()
  writeFileSync(file(), jsonl(prompt('a', at(3, 9)), reply('a', 80, at(3, 9, 1)), prompt('b', at(0, 8)), reply('b', 90, at(0, 8, 2))))
  const t = at(3, 10)
  const app = '/work/copilot-app'
  writeJournal(ONE, app, 'Fix login', [
    ev('session.start', t, { selectedModel: MODEL, context: { cwd: app, branch: 'main' } }),
    ev('user.message', plus(t, 5), { content: 'fix the login bug', interactionId: 'i1' }),
    ev('assistant.message', plus(t, 10), { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', toolRequests: [
      req('t1', 'view', { path: `${app}/src/login.ts` }), req('t2', 'bash', { command: 'git status' })] }),
    ev('tool.execution_complete', plus(t, 12), { toolCallId: 't1', success: true, result: { content: 'x'.repeat(120) } }),
    ev('tool.execution_complete', plus(t, 16), { toolCallId: 't2', success: true, shellExecution: { exitCode: 0 }, result: { content: 'clean' } }),
    ev('assistant.message', plus(t, 17), { messageId: 'm2', apiCallId: 'a', interactionId: 'i1', toolRequests: [req('t3', 'edit', { path: `${app}/src/login.ts` })] }),
    ev('tool.execution_complete', plus(t, 18), { toolCallId: 't3', success: true, result: { content: 'edited' } }),
    ev('subagent.started', plus(t, 20), { toolCallId: 'c9', agentType: 'explore', agentName: 'explore' }),
    ev('assistant.message', plus(t, 21), { messageId: 'h1', apiCallId: 'ha', interactionId: 'i1', parentToolCallId: 'c9', toolRequests: [req('t4', 'view', { path: `${app}/README.md` })] }, { agentId: 'agent-1' }),
    ev('assistant.message', plus(t, 24), { messageId: 'h2', apiCallId: 'hb', interactionId: 'i1', parentToolCallId: 'c9', toolRequests: [] }, { agentId: 'agent-1' }),
    ev('session.compaction_start', plus(t, 40), {}),
    ev('session.compaction_complete', plus(t, 45), { success: true }),
    ev('user.message', at(1, 14), { content: 'now add a test', interactionId: 'i2' }),
    ev('assistant.message', at(1, 14, 1), { messageId: 'm3', apiCallId: 'b', interactionId: 'i2', toolRequests: [req('t5', 'bash', { command: 'npm test' })] }),
  ])
  const lib = '/work/copilot-lib'
  writeJournal(TWO, lib, 'Explain parser', [
    ev('session.start', at(45, 9), { selectedModel: MODEL, context: { cwd: lib } }),
    ev('user.message', at(45, 9, 1), { content: 'explain this module', interactionId: 'j1' }),
    ev('assistant.message', at(45, 9, 2), { messageId: 'n1', apiCallId: 'c', interactionId: 'j1', toolRequests: [] }),
    ev('user.message', at(0, 7), { content: 'refactor the parser', interactionId: 'j2' }),
    ev('assistant.message', at(0, 7, 1), { messageId: 'n2', apiCallId: 'd', interactionId: 'j2', toolRequests: [req('t6', 'edit', { path: `${lib}/parser.ts` })] }),
  ])
  writeStore({ [ONE]: app, [TWO]: lib }, [
    { session: ONE, ts: plus(t, 17.5), input: 12_000, cacheRead: 10_000, output: 400, nano: 3_000_000_000 },
    { session: ONE, ts: plus(t, 21.5), input: 5_000, cacheRead: 4_000, output: 100, nano: 800_000_000 },
    { session: ONE, ts: plus(t, 24.5), input: 5_500, cacheRead: 4_500, output: 80, nano: null },
    { session: ONE, ts: plus(t, 44), input: 30_000, cacheRead: 0, output: 1_500, nano: 1_200_000_000, initiator: 'compaction' },
    { session: ONE, ts: at(1, 14, 2), input: 8_000, cacheRead: 7_000, output: 200, nano: 2_000_000_000 },
    { session: TWO, ts: at(45, 9, 3), input: 3_000, cacheRead: 1_000, output: 150, nano: 500_000_000 },
    { session: TWO, ts: at(0, 7, 2), input: 9_000, cacheRead: 6_000, output: 600, nano: 2_500_000_000 },
  ])
}

/// Copilot's stored sessions come from its own report first, as for every served tool.
async function build() {
  expect((await buildArchive()).complete).toBe(true)
  const { periodInfo, opts } = statusRequest(['--provider', 'all'], 'lifetime')
  await buildMenubarPayloadForRange(periodInfo, opts)
  return buildArchivedTools()
}

it('answers all 28 reads for Copilot and for all from the archive with equal payloads', async () => {
  await logs()
  clearSessionCache()
  const sessions = (await parseAllSessions(undefined, 'copilot')).flatMap(project => project.sessions)
  const calls = sessions.flatMap(session => session.turns.flatMap(turn => turn.assistantCalls))
  // One journal call per apiCallId (the two-event call once, the helper's two) carrying the tool steps,
  // and one billed call per store row, the compaction row included.
  const keys = calls.map(call => call.deduplicationKey.split(':')[0] === 'copilot' ? call.deduplicationKey.split(':')[2] : 'row')
  expect(keys.filter(key => key !== 'row').sort()).toEqual(['h1', 'h2', 'm1', 'm3', 'n1', 'n2'])
  expect(keys.filter(key => key === 'row')).toHaveLength(7)
  expect(calls.reduce((sum, call) => sum + call.costUSD, 0)).toBeCloseTo(0.1056, 4)
  const tools = await build()
  // Every tool in the set steps; the ones with no logs here commit nothing.
  expect(tools.every(tool => tool.complete)).toBe(true)
  expect(tools.filter(tool => ['antigravity', 'copilot'].includes(tool.name)).map(tool => tool.name)).toEqual(['antigravity', 'copilot'])
  // Two journals and the session store, each one cache entry.
  expect(tools.find(tool => tool.name === 'copilot')!.rowsWritten).toMatchObject({ status_turns: 3 })
  expect(ARCHIVED_TOOLS.has('copilot')).toBe(true)
  expect(await equalToolPayloads('copilot', { day, days })).toBe(28)
  expect(reached).toEqual([])
}, 240_000)

it('declines once a Copilot journal or the session store changes after the build', async () => {
  await logs()
  await build()
  appendFileSync(join(home(), 'state', TWO, 'events.jsonl'), jsonl(ev('user.message', at(0, 9), { content: 'one more', interactionId: 'j3' })))
  await expect(equalToolPayloads('copilot', { day, days })).rejects.toThrow(/source-changed/)
  await build()
  expect(await equalToolPayloads('copilot', { day, days })).toBe(28)
  writeStore({}, [{ session: TWO, ts: at(0, 9, 1), input: 100, cacheRead: 0, output: 10, nano: 10_000_000 }])
  await expect(equalToolPayloads('copilot', { day, days })).rejects.toThrow(/source-changed/)
}, 240_000)
