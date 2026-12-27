// Copilot CLI writes one session.usage_record per model call (#2109). Every
// session here is made up.
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { calculateCost } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { copilotCreditSpend } from '../src/plan-usage.js'
import { copilotSessionWhy } from '../src/providers/copilot-session-why.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import { appendToLedger } from '../src/sync/ledger.js'
import { collectUnsentCalls } from '../src/sync/push.js'
import type { ParsedApiCall, ProjectSummary } from '../src/types.js'

const MODEL = 'claude-sonnet-4-5'
const DAY = 86_400_000
const base = Date.UTC(2026, 10, 10, 12, 0, 0)
const at = (day: number, sec = 0) => new Date(base + day * DAY + sec * 1000).toISOString()

let root: string
let nextId = 0

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-copilot-records-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'))
  vi.stubEnv('XDG_STATE_HOME', join(root, 'xdg-state'))
  vi.stubEnv('XDG_DATA_HOME', join(root, 'xdg-data'))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(root, 'state'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(root, 'store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(root, 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(root, 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(root, 'no-jb'))
  clearSessionCache()
  nextId = 0
})

afterEach(async () => {
  clearSessionCache()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

type Event = { type: string; timestamp: string; id: string; data: Record<string, unknown>; [key: string]: unknown }
// Input is the uncached part here; the files store it with the cache tokens.
type Usage = { model?: string; input: number; cacheRead?: number; cacheWrite?: number; output: number }

const event = (type: string, timestamp: string, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Event =>
  ({ type, timestamp, id: `ev-${++nextId}`, data, ...extra })
const start = (sid: string, ts: string) => event('session.start', ts, { sessionId: sid, selectedModel: MODEL, context: { cwd: '/work/proj' } })
const prompt = (interactionId: string, ts: string) => event('user.message', ts, { content: `prompt ${interactionId}`, interactionId })
const message = (id: string, interactionId: string, ts: string, output: number, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  event('assistant.message', ts, { messageId: `msg-${id}`, apiCallId: `api-${id}`, interactionId, model: MODEL, content: 'x', outputTokens: output, toolRequests: [], ...data }, extra)
const record = (id: string | undefined, source: string, sequence: number, ts: string, u: Usage, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  event('session.usage_record', ts, { usage: {
    model: u.model ?? MODEL,
    inputTokens: u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
    outputTokens: u.output,
    cacheReadTokens: u.cacheRead ?? 0,
    cacheWriteTokens: u.cacheWrite ?? 0,
    ...(id ? { apiCallId: `api-${id}` } : {}),
    accounting: { sourceSessionId: source, sequence, usageId: `use-${id ?? sequence}` },
    ...data,
  } }, extra)
const shutdown = (ts: string, calls: Usage[], nanoAiu?: number) => {
  const metrics: Record<string, { usage: Record<string, number>; totalNanoAiu?: number }> = {}
  for (const u of calls) {
    const m = metrics[u.model ?? MODEL] ??= { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...(nanoAiu !== undefined ? { totalNanoAiu: nanoAiu } : {}) }
    m.usage['inputTokens']! += u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
    m.usage['outputTokens']! += u.output
    m.usage['cacheReadTokens']! += u.cacheRead ?? 0
    m.usage['cacheWriteTokens']! += u.cacheWrite ?? 0
  }
  return event('session.shutdown', ts, { modelMetrics: metrics })
}

const lines = (events: Event[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'
async function write(sid: string, events: Event[], name = 'events.jsonl'): Promise<string> {
  const path = join(root, 'state', sid, name)
  await mkdir(join(root, 'state', sid), { recursive: true })
  await writeFile(path, lines(events))
  return path
}

type Row = { sid: string; ts: string; use: Usage; nanoAiu?: number; initiator?: string }
function writeRows(rows: Row[]): void {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void } }
  const db = new DatabaseSync(join(root, 'store.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, branch TEXT, created_at TEXT);
    CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, initiator TEXT, duration_ms INTEGER, created_at TEXT);`)
  const insert = db.prepare('INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, initiator, created_at) VALUES (?,?,?,?,?,?,0,?,?,?)')
  for (const { sid, ts, use, nanoAiu, initiator } of rows) {
    insert.run(sid, use.model ?? MODEL, use.input + (use.cacheRead ?? 0) + (use.cacheWrite ?? 0), use.output, use.cacheRead ?? 0, use.cacheWrite ?? 0, nanoAiu ?? null, initiator ?? null, ts)
  }
  db.close()
}

const callsOf = (projects: ProjectSummary[]): ParsedApiCall[] =>
  projects.flatMap(p => p.sessions).flatMap(s => s.turns).flatMap(t => t.assistantCalls)
async function parse(day?: number): Promise<ProjectSummary[]> {
  clearSessionCache()
  return parseAllSessions(day === undefined ? undefined : { start: new Date(base + day * DAY - DAY / 2), end: new Date(base + day * DAY + DAY / 2 - 1) }, 'copilot')
}
async function totals(day?: number) {
  const projects = await parse(day)
  const calls = callsOf(projects)
  const sum = (k: keyof ParsedApiCall['usage']) => calls.reduce((n, c) => n + c.usage[k], 0)
  return {
    calls: projects.reduce((n, p) => n + p.totalApiCalls, 0),
    input: sum('inputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens'), output: sum('outputTokens'),
    cost: Number(projects.reduce((n, p) => n + p.totalCostUSD, 0).toFixed(6)),
  }
}
const expected = (...used: Usage[]) => ({
  calls: used.length,
  input: used.reduce((n, u) => n + u.input, 0),
  cacheRead: used.reduce((n, u) => n + (u.cacheRead ?? 0), 0),
  cacheWrite: used.reduce((n, u) => n + (u.cacheWrite ?? 0), 0),
  output: used.reduce((n, u) => n + u.output, 0),
  cost: Number(used.reduce((n, u) => n + calculateCost(u.model ?? MODEL, u.input, u.output, u.cacheWrite ?? 0, u.cacheRead ?? 0, 0), 0).toFixed(6)),
})

const U1: Usage = { input: 10_000, cacheRead: 90_000, output: 1_000 }
const U2: Usage = { input: 20_000, cacheRead: 180_000, output: 2_000 }
const U3: Usage = { input: 10_000, cacheRead: 290_000, cacheWrite: 5_000, output: 3_000 }
const NONE = expected()

// One prompt of two calls on day 0.
const firstPrompt = (sid: string): Event[] => [
  start(sid, at(0)), prompt('i1', at(0, 1)),
  record('1', sid, 1, at(0, 10), U1), message('1', 'i1', at(0, 11), U1.output),
  record('2', sid, 2, at(0, 20), U2), message('2', 'i1', at(0, 21), U2.output),
]
const secondPrompt = (sid: string, day = 2, sequence = 3): Event[] => [
  prompt('i2', at(day, 1)),
  record('3', sid, sequence, at(day, 10), U3), message('3', 'i2', at(day, 11), U3.output),
]
const withoutRecords = (events: Event[]) => events.filter(e => e.type !== 'session.usage_record')

describe('Copilot CLI usage records', () => {
  it('counts every call of a session that never shut down in full', async () => {
    await write('s1', firstPrompt('s1'))
    expect(await totals()).toEqual(expected(U1, U2))
  })

  it('adds nothing for shutdown totals, each call on its own day', async () => {
    await write('s1', [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1'), shutdown(at(2, 30), [U1, U2, U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3))
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(2)).toEqual(expected(U3))
  })

  it('holds only the calls made in the range for a session open since before it', async () => {
    await write('s1', [...firstPrompt('s1'), ...secondPrompt('s1', 5), shutdown(at(5, 40), [U1, U2, U3])])
    expect(await totals(5)).toEqual(expected(U3))
    expect(await totals(0)).toEqual(expected(U1, U2))
  })

  it('counts the calls of a crashed run, which no shutdown total holds', async () => {
    await write('s1', [...firstPrompt('s1'), ...secondPrompt('s1'), shutdown(at(2, 30), [U3])])
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(2)).toEqual(expected(U3))
  })

  it('counts the calls of a run that numbers its records from one again', async () => {
    await write('s1', [...firstPrompt('s1'), ...secondPrompt('s1', 2, 1)])
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('costs a call at the amount GitHub billed, and from its tokens without one', async () => {
    await write('s1', [
      start('s1', at(0)), prompt('i1', at(0, 1)),
      record('1', 's1', 1, at(0, 10), U1, { duration: 4200, copilotUsage: { totalNanoAiu: 7_000_000_000 } }), message('1', 'i1', at(0, 11), U1.output),
      record('2', 's1', 2, at(0, 20), U2, { copilotUsage: { totalNanoAiu: 0 } }), message('2', 'i1', at(0, 21), U2.output),
    ])
    const [first, second] = callsOf(await parse())
    expect(first).toMatchObject({ costUSD: 0.07, costBasis: 'recorded', nanoAiu: 7_000_000_000, generationMs: 4200 })
    expect(second).toMatchObject({ costUSD: expect.closeTo(expected(U2).cost), costBasis: 'calculated' })
  })

  it('keeps the key, tools and prompt of each message', async () => {
    const events = firstPrompt('s1')
    events[3]!.data['toolRequests'] = [{ toolCallId: 't1', name: 'bash', arguments: { command: 'npm test' } }]
    await write('s1', events)
    const projects = await parse()
    const turns = projects[0]!.sessions[0]!.turns
    expect(turns.map(t => t.userMessage)).toEqual(['prompt i1'])
    expect(turns[0]!.assistantCalls.map(c => c.deduplicationKey)).toEqual(['copilot:s1:msg-1', 'copilot:s1:msg-2'])
    expect(turns[0]!.assistantCalls[0]).toMatchObject({ tools: ['Bash'], bashCommands: ['npm'] })
  })

  it('pairs a record written after its message', async () => {
    const [s, p, r1, m1, r2, m2] = firstPrompt('s1')
    await write('s1', [s!, p!, m1!, r1!, m2!, r2!, shutdown(at(0, 30), [U1, U2])])
    expect(await totals()).toEqual(expected(U1, U2))
  })

  it('counts a call streamed as several messages once, whichever came first in the cache', async () => {
    const before = [start('s1', at(0)), prompt('i1', at(0, 1)),
      message('1', 'i1', at(0, 11), 0, { toolRequests: [{ toolCallId: 't1', name: 'view', arguments: {} }] }),
      message('1', 'i1', at(0, 12), U1.output, { messageId: 'msg-1b', toolRequests: [{ toolCallId: 't2', name: 'bash', arguments: { command: 'ls' } }] })]
    await write('s1', before)
    await parse()
    await write('s1', [...before.slice(0, 2), record('1', 's1', 1, at(0, 10), U1, { copilotUsage: { totalNanoAiu: 7e9 } }), ...before.slice(2)])
    expect(await totals()).toEqual({ ...expected(U1), cost: 0.07 })
    expect(callsOf(await parse()).map(c => [...c.tools].sort())).toEqual([['Bash', 'Read']])
  })

  it('pairs a record and a message that name no API call by their order', async () => {
    const plain = (id: string, sec: number, u: Usage) => {
      const m = message(id, 'i1', at(0, sec), u.output)
      delete m.data['apiCallId']
      return m
    }
    await write('s1', [start('s1', at(0)), prompt('i1', at(0, 1)),
      record(undefined, 's1', 1, at(0, 10), U1), plain('1', 11, U1), record(undefined, 's1', 2, at(0, 20), U2), plain('2', 21, U2)])
    expect(await totals()).toEqual(expected(U1, U2))
    expect(callsOf(await parse())).toHaveLength(2)
  })

  it('counts a record written twice once, whatever message follows the second', async () => {
    const plain = (id: string, sec: number, u: Usage) => message(id, 'i1', at(0, sec), u.output, { apiCallId: undefined })
    const first = record(undefined, 's1', 1, at(0, 10), U1)
    await write('s1', [start('s1', at(0)), prompt('i1', at(0, 1)), first, plain('1', 11, U1), first, plain('2', 21, U2)])
    expect(await totals()).toEqual(expected(U1))
  })

  it('counts a record no message owns as a call of the prompt it ran in', async () => {
    const title: Usage = { model: 'claude-haiku-4-5', input: 900, output: 12 }
    const events = [...firstPrompt('s1'), record('t', 's1', 3, at(0, 25), title)]
    events.splice(2, 0, record('t0', 's1', 0, at(0, 2), title))
    await write('s1', events)
    expect(await totals()).toEqual(expected(U1, U2, title, title))
    const turns = (await parse())[0]!.sessions[0]!.turns
    expect(turns.map(t => [t.userMessage, t.assistantCalls.length])).toEqual([['prompt i1', 4]])
  })

  it('counts a record without a readable time when its message was written', async () => {
    const [s1, i1, r1, m1, r2, m2] = firstPrompt('s1')
    const { timestamp: _none, ...untimed } = r1!
    const { timestamp: _none2, ...title } = record('t', 's1', 9, '', U3)
    await write('s1', [s1!, i1!, untimed as Event, m1!, { ...r2!, occurredAt: 'unknown', timestamp: 1_796_904_010_000 as never }, m2!, title as Event])
    expect(await totals()).toEqual(expected(U1, U2, U3))
    expect(await totals(0)).toEqual(expected(U1, U2, U3))
  })

  it('tells records apart by their event when they do not name the call', async () => {
    const calls = (sid: string, accounting: unknown) => [start(sid, at(0)), prompt('i1', at(0, 1)),
      record('1', sid, 1, at(0, 10), U1, { accounting }), message('1', 'i1', at(0, 11), U1.output),
      record('2', sid, 1, at(0, 20), U2, { accounting }), message('2', 'i1', at(0, 21), U2.output)]
    await write('s1', calls('s1', { sourceSessionId: 's1', sequence: 1 }))
    for (const sid of ['s2', 's3']) await write(sid, calls(sid, undefined).map(({ id: _id, ...e }) => e as Event))
    expect(await totals()).toEqual(expected(U1, U2, U1, U2, U1, U2))
  })

  it('dates a call by its first message when an older version cached a later one', async () => {
    const lastSeconds = 12 * 3600 - 5
    const events = [start('s1', at(0)), prompt('i1', at(0, 1)), record('1', 's1', 1, at(0, lastSeconds), U1),
      message('1', 'i1', at(0, lastSeconds + 1), 0), message('1', 'i1', at(1, -lastSeconds), U1.output, { messageId: 'msg-1b' })]
    await write('s1', withoutRecords(events))
    await parse()
    await write('s1', events)
    expect(await totals(0)).toEqual(expected(U1))
    expect(await totals(1)).toEqual(NONE)
    expect(callsOf(await parse()).map(c => c.timestamp)).toEqual([at(0, lastSeconds)])
  })

  it('dates a prompt by the record of its call when an older version dated it by the message', async () => {
    const lastSeconds = 12 * 3600 - 5
    const events = [start('s1', at(0)), prompt('i1', at(0, 1)), record('1', 's1', 1, at(0, lastSeconds), U1), message('1', 'i1', at(1, -lastSeconds), U1.output)]
    await write('s1', withoutRecords(events))
    await parse()
    await write('s1', events)
    expect((await parse()).flatMap(p => p.sessions).flatMap(s => s.turns).map(x => x.timestamp)).toEqual([at(0, lastSeconds)])
  })

  it('makes no call of a record that used nothing', async () => {
    await write('s1', [...firstPrompt('s1'), record('x', 's1', 3, at(0, 25), { input: 0, output: 0 })])
    expect(await totals()).toEqual(expected(U1, U2))
  })

  it('takes the tools, but no usage, of a later message without a record', async () => {
    await write('s1', [...firstPrompt('s1'), message('9', 'i1', at(0, 25), 700, { toolRequests: [{ toolCallId: 't1', name: 'bash', arguments: { command: 'ls' } }] })])
    expect(await totals()).toEqual(expected(U1, U2))
    expect((await parse())[0]!.sessions[0]!.toolBreakdown['Bash']?.calls).toBe(1)
  })

  it('counts a record a read saw before its message once', async () => {
    const events = firstPrompt('s1')
    const path = await write('s1', events.slice(0, 5))
    expect(await totals()).toEqual(expected(U1, U2))
    await appendFile(path, lines(events.slice(5)))
    expect(await totals()).toEqual(expected(U1, U2))
    expect((await parse())[0]!.sessions[0]!.turns.map(t => t.userMessage)).toEqual(['prompt i1'])
  })

  it('shows recorded calls in the session view with their own usage', async () => {
    await write('s1', [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2])])
    const why = copilotSessionWhy((await parse())[0]!.sessions[0]!)
    expect(why.turns.map(t => t.calls)).toEqual([2])
  })
})

describe('Copilot CLI sessions that began before usage records', () => {
  const old = (sid: string) => withoutRecords(firstPrompt(sid))

  it('keeps the shutdown totals written before the first record', async () => {
    await write('s1', [...old('s1'), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1', 2, 1), shutdown(at(2, 30), [U1, U2, U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3))
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(2)).toEqual(expected(U3))
  })

  it('counts the credits of both parts', async () => {
    const events = [...old('s1'), shutdown(at(0, 30), [U1, U2], 20e9), ...secondPrompt('s1', 2, 1), shutdown(at(2, 30), [U1, U2, U3], 25e9)]
    const recorded = events.find(e => e.type === 'session.usage_record')!
    ;(recorded.data['usage'] as Record<string, unknown>)['copilotUsage'] = { totalNanoAiu: 5e9 }
    await write('s1', events)
    expect(copilotCreditSpend(await parse())).toMatchObject({ spentCredits: 25, creditRatedCalls: 3, creditUnratedCalls: 0 })
  })

  it('rates each recorded call on its own, and the older part as before', async () => {
    const bill = (e: Event[], nano: number) => {
      ;(e.find(x => x.type === 'session.usage_record')!.data['usage'] as Record<string, unknown>)['copilotUsage'] = { totalNanoAiu: nano }
      return e
    }
    const credits = (...used: Usage[]) => expected(...used).cost * 100
    await write('s1', bill(firstPrompt('s1'), 5e9))
    const one = copilotCreditSpend(await parse())
    expect(one).toMatchObject({ spentCredits: 5, creditRatedCalls: 1, creditUnratedCalls: 1, creditsIncomplete: true })
    expect(one.estimatedCredits).toBeCloseTo(5 + credits(U2))

    await write('s2', [...old('s2'), shutdown(at(0, 30), [U1, U2]), ...bill(secondPrompt('s2', 2, 1), 5e9)])
    const both = copilotCreditSpend(await parse())
    expect(both).toMatchObject({ spentCredits: 10, creditRatedCalls: 2, creditUnratedCalls: 3 })
    expect(both.estimatedCredits).toBeCloseTo(10 + credits(U2) + credits(U1, U2))
  })

  it.skipIf(!isSqliteAvailable())('counts the credits of an older shutdown beside store rows it does not hold', async () => {
    const other: Usage = { model: 'gpt-5', input: 6_000, output: 800 }
    writeRows([{ sid: 's1', ts: at(1), use: other, nanoAiu: 2e9 }, { sid: 's1', ts: at(2, 40), use: { input: 60_000, output: 800 }, nanoAiu: 1e9, initiator: 'compaction' }])
    const recorded = secondPrompt('s1', 2, 1)
    ;(recorded[1]!.data['usage'] as Record<string, unknown>)['copilotUsage'] = { totalNanoAiu: 5e9 }
    await write('s1', [...old('s1'), shutdown(at(0, 30), [U1, U2], 20e9), ...recorded])
    expect(copilotCreditSpend(await parse()).spentCredits).toBe(28)
  })

  it('corrects a cache saved before records were read, and keeps its older calls', async () => {
    const full = [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1'), shutdown(at(2, 30), [U1, U2, U3])]
    await write('s1', withoutRecords(full))
    expect(await totals()).toEqual(expected(U1, U2, U3))
    await write('s1', full)
    expect(await totals()).toEqual(expected(U1, U2, U3))
    await rm(join(root, 'state'), { recursive: true })
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('leaves a session without records as it was', async () => {
    await write('s1', [...old('s1'), shutdown(at(0, 30), [U1, U2])])
    const keys = callsOf(await parse()).map(c => c.deduplicationKey)
    expect(keys).toEqual(['copilot:s1:msg-1', 'copilot:s1:msg-2', `copilot:s1:shutdown:${MODEL}:1`])
    expect(await totals()).toEqual(expected(U1, U2))
  })
})

describe.skipIf(!isSqliteAvailable())('Copilot CLI usage records beside session-store.db', () => {
  it('adds nothing for the store rows of recorded calls, whenever they were saved', async () => {
    await write('s1', [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1'), shutdown(at(2, 30), [U1, U2, U3])])
    writeRows([
      { sid: 's1', ts: at(2, 0), use: U1 }, { sid: 's1', ts: at(2, 0), use: U2 }, { sid: 's1', ts: at(2, 11), use: U3 },
    ])
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(2)).toEqual(expected(U3))
  })

  it('knows the row saved just before the first record as that call', async () => {
    await write('s1', firstPrompt('s1'))
    writeRows([{ sid: 's1', ts: at(0, 5), use: U1 }, { sid: 's1', ts: at(0, 20), use: U2 }])
    expect(await totals()).toEqual(expected(U1, U2))
  })

  it('keeps an older row that used exactly what a recorded call used', async () => {
    writeRows([{ sid: 's1', ts: at(-1), use: U1 }])
    await write('s1', firstPrompt('s1'))
    expect(await totals()).toEqual(expected(U1, U1, U2))
  })

  it('keeps the rows of calls made before the first record, billed as before', async () => {
    await write('s1', [...withoutRecords(firstPrompt('s1')), shutdown(at(0, 30), [U1, U2]), prompt('i2', at(0, 60)),
      record('3', 's1', 1, at(0, 70), U3, { copilotUsage: { totalNanoAiu: 30e9 } }), message('3', 'i2', at(0, 71), U3.output)])
    // The row at 65 has no message left; the recorded call is not its twin.
    writeRows([
      { sid: 's1', ts: at(0, 11), use: U1, nanoAiu: 4e9 }, { sid: 's1', ts: at(0, 21), use: U2, nanoAiu: 5e9 },
      { sid: 's1', ts: at(0, 65), use: U2, nanoAiu: 6e9 }, { sid: 's1', ts: at(0, 71), use: U3, nanoAiu: 30e9 },
    ])
    expect(await totals()).toEqual({ ...expected(U1, U2, U2, U3), cost: 0.45 })
    expect(copilotCreditSpend(await parse()).spentCredits).toBeCloseTo(45)
  })

  it('keeps a compaction row no record matches, and drops one that a record does', async () => {
    const compaction: Usage = { input: 60_000, output: 800 }
    writeRows([{ sid: 's1', ts: at(0, 25), use: compaction, initiator: 'compaction' }, { sid: 's2', ts: at(0, 25), use: compaction, initiator: 'compaction' }])
    await write('s1', firstPrompt('s1'))
    expect(await totals()).toEqual(expected(U1, U2, compaction, compaction))
    await write('s2', [start('s2', at(0)), prompt('i1', at(0, 1)), record('c', 's2', 1, at(0, 25), compaction)])
    expect(await totals()).toEqual(expected(U1, U2, compaction, compaction))
  })
})

describe('Copilot CLI sessions an older version resumes', () => {
  const resume = (day: number) => event('session.resume', at(day))
  const older = (day: number) => [resume(day), ...withoutRecords(secondPrompt('s1', day))]
  const recorded = () => [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2])]

  it('counts the calls of the older run from its shutdown total', async () => {
    const events = [...recorded(), ...older(2), shutdown(at(2, 30), [U1, U2, U3])]
    await write('s1', events)
    expect(await totals()).toEqual(expected(U1, U2, U3))
    expect(await totals(2)).toEqual(expected(U3))
    await write('s1', events.filter(e => e.type !== 'session.resume'))
    expect(await totals(2)).toEqual(expected(U3))
    await rm(join(root, 'cache'), { recursive: true })
    expect(await totals(2)).toEqual(expected(U3))
    await rm(join(root, 'cache'), { recursive: true })
    await write('s1', withoutRecords(events))
    await parse()
    await write('s1', [...events, resume(4), ...secondPrompt('s1', 4).map(e => ({ ...e, data: JSON.parse(JSON.stringify(e.data).replaceAll('-3', '-4')) })), shutdown(at(4, 30), [U1, U2, U3, U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3, U3))
    expect(await totals(4)).toEqual(expected(U3))
  })

  it('takes the output from the total when the older version writes none on its messages', async () => {
    const silent = older(2).map(e => e.type === 'assistant.message' ? { ...e, data: { ...e.data, outputTokens: undefined } } : e)
    await write('s1', [...firstPrompt('s1'), ...silent, shutdown(at(2, 30), [U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('adds nothing for a run without calls, whatever its shutdown total holds', async () => {
    await write('s1', [...recorded(), ...secondPrompt('s1'), resume(3), shutdown(at(3, 30), [U1, U2, U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('adds nothing for a message a recording run writes before its first record', async () => {
    await write('s1', [...recorded(), resume(2), message('x', 'i1', at(2), 70), ...secondPrompt('s1')])
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('adds no total that starts in an archive that is gone', async () => {
    const link = event('session.journal_link', at(1), { version: 1, sessionId: 's1', previousFile: 'events.1.jsonl' })
    await write('s1', [link, { ...recorded()[0]!, checkpoint: true }, ...older(2), shutdown(at(2, 30), [U1, U2, U3])])
    expect(await totals()).toEqual(NONE)
  })
})

describe('Copilot CLI usage records copied between sessions', () => {
  // A fork starts with its parent's events, unchanged but for session.start.
  const forkOf = (events: Event[], sid: string, day: number) => [start(sid, at(day)), ...events.slice(1), event('session.info', at(day), { infoType: 'fork' })]

  for (const [parent, fork] of [['s1', 's2'], ['s2', 's1']] as const) {
    it(`counts the calls a fork copied once, in their own session (${parent} to ${fork})`, async () => {
      const events = [...firstPrompt(parent), shutdown(at(0, 30), [U1, U2])]
      await write(parent, events)
      await write(fork, [...forkOf(events, fork, 2), ...secondPrompt(fork, 2, 1), shutdown(at(2, 30), [U1, U2, U3])])
      expect(await totals(0)).toEqual(expected(U1, U2))
      expect(await totals(2)).toEqual(expected(U3))
      const sessions = (await parse()).flatMap(p => p.sessions)
      expect(Object.fromEntries(sessions.map(s => [s.sessionId, s.apiCalls]))).toEqual({ [parent]: 2, [fork]: 1 })
      expect(sessions.find(s => s.sessionId === fork)!.turns.map(t => t.userMessage)).toEqual(['prompt i2'])
    })
  }

  it('counts the copied calls once when the parent is not stored', async () => {
    const events = [...firstPrompt('gone'), shutdown(at(0, 30), [U1, U2])]
    await write('s2', forkOf(events, 's2', 2))
    await write('s3', forkOf(events, 's3', 3))
    expect(await totals()).toEqual(expected(U1, U2))
  })

  it('counts a helper call copied to the session that started it once, when it happened', async () => {
    const helper: Usage = { input: 400, output: 40 }
    await write('s1', [...firstPrompt('s1'),
      record('h', 'helper', 1, at(2), helper, { initiator: 'sub-agent' }, { agentId: 'helper', occurredAt: at(0, 25) }), message('h', 'i1', at(2), helper.output, {}, { agentId: 'helper', occurredAt: at(0, 25) })])
    expect(await totals(0)).toEqual(expected(U1, U2, helper))
    expect(await totals(2)).toEqual(NONE)
    await write('helper', [start('helper', at(0, 24)), prompt('h1', at(0, 24)), record('h', 'helper', 1, at(0, 25), helper), message('h', 'h1', at(0, 25), helper.output)])
    expect(await totals()).toEqual(expected(U1, U2, helper))
  })
})

describe('Copilot CLI journals split into archives', () => {
  const U4: Usage = { input: 500, output: 50 }
  const old = () => [...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1', 1), shutdown(at(1, 30), [U1, U2, U3])]
  const link = (previousFile: string) => event('session.journal_link', at(2), { version: 1, sessionId: 's1', previousFile })
  const copies = (events: Event[]) => events.map(e => ({ ...e, checkpoint: true }))
  const head = (events: Event[]) => [link('events.1.jsonl'), ...copies([events[0]!, ...events.slice(-3)]),
    prompt('i4', at(2, 1)), record('4', 's1', 4, at(2, 10), U4), message('4', 'i4', at(2, 11), U4.output), shutdown(at(2, 30), [U1, U2, U3, U4])]

  it('reads the archives, and none of the events the new journal repeats', async () => {
    const events = old()
    await write('s1', events, 'events.1.jsonl')
    await write('s1', head(events))
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(1)).toEqual(expected(U3))
    expect(await totals(2)).toEqual(expected(U4))
    expect((await parse())[0]!.sessions[0]!.turns).toHaveLength(3)
  })

  it('keeps cached calls right when the journal is split between two reads', async () => {
    const events = old()
    const path = await write('s1', withoutRecords(events))
    expect(await totals()).toEqual(expected(U1, U2, U3))
    await write('s1', events)
    await rename(path, join(root, 'state', 's1', 'events.1.jsonl'))
    await write('s1', head(events))
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals()).toEqual(expected(U1, U2, U3, U4))
  })

  it('adds no running total for a split journal whose earlier shutdowns were already saved', async () => {
    const events = old()
    const path = await write('s1', events)
    await parse()
    await rename(path, join(root, 'state', 's1', 'events.1.jsonl'))
    await write('s1', [link('events.1.jsonl'), ...copies([events[0]!]), shutdown(at(2, 30), [U1, U2, U3])])
    expect(await totals()).toEqual(expected(U1, U2, U3))
    expect(await totals(2)).toEqual(expected())
  })

  it('keeps the shutdown totals of an older part whose archive is gone', async () => {
    const events = [...withoutRecords(firstPrompt('s1')), shutdown(at(0, 30), [U1, U2])]
    await write('s1', events)
    await parse()
    await write('s1', head([...events, ...secondPrompt('s1', 1)]).filter(e => e.type !== 'session.usage_record'))
    expect(await totals(0)).toEqual(expected(U1, U2))
  })

  it('reads the shutdown totals an archive holds from before records', async () => {
    const events = [...withoutRecords(firstPrompt('s1')), shutdown(at(0, 30), [U1, U2])]
    await write('s1', events, 'events.1.jsonl')
    await write('s1', [link('events.1.jsonl'), ...copies([events[0]!, events.at(-1)!]), prompt('i4', at(2, 1)),
      record('4', 's1', 1, at(2, 10), U4), message('4', 'i4', at(2, 11), U4.output), shutdown(at(2, 30), [U1, U2, U4])])
    expect(await totals(0)).toEqual(expected(U1, U2))
    expect(await totals(2)).toEqual(expected(U4))
  })

  it('keeps the branch of the archive after the split', async () => {
    const [first, ...rest] = firstPrompt('s1')
    ;(first!.data['context'] as Record<string, unknown>)['branch'] = 'main'
    const moved = event('session.context_changed', at(0, 25), { branch: 'feat' })
    await write('s1', [first!, ...rest, moved], 'events.1.jsonl')
    await write('s1', [link('events.1.jsonl'), ...copies([first!]), ...secondPrompt('s1')])
    expect((await parse()).flatMap(p => p.sessions).flatMap(s => s.turns).map(x => x.gitBranch)).toEqual(['main', 'feat'])
  })

  it('reads the calls a new journal repeats when the archive is gone', async () => {
    const events = firstPrompt('s1')
    await write('s1', [link('events.1.jsonl'), ...copies(events)])
    expect(await totals()).toEqual(expected(U1, U2))
    await write('s1', [link('events.1.jsonl'), ...copies(withoutRecords(events)), ...secondPrompt('s1')])
    expect(await totals()).toEqual(expected(U1, U2, U3))
  })

  it('follows only a numbered archive older than the one it is in', async () => {
    const events = old()
    await write('s1', [link('events.1.jsonl'), ...events], 'events.1.jsonl')
    await write('s1', head(events))
    expect(await totals()).toEqual(expected(U1, U2, U3, U4))
    await writeFile(join(root, 'elsewhere.jsonl'), lines(events))
    await write('s1', [link('../../elsewhere.jsonl'), ...head(events).slice(1)])
    await rm(join(root, 'cache'), { recursive: true })
    expect(await totals()).toEqual(expected(U3, U4))
  })
})

describe('sync of Copilot CLI usage records', () => {
  const later = base + 40 * DAY
  const keys = (calls: Array<{ call: ParsedApiCall }>) => calls.map(c => c.call.deduplicationKey).sort()
  const send = (calls: Array<{ call: ParsedApiCall }>) => appendToLedger(calls.map(c => ({ key: c.call.deduplicationKey, ts: c.call.timestamp })))

  it('sends only the new calls of a session an older version sent', async () => {
    const title = record('t', 's1', 9, at(0, 25), { input: 900, output: 12 })
    const events = [...firstPrompt('s1'), title, shutdown(at(0, 30), [U1, U2])]
    await write('s1', withoutRecords(events))
    send(collectUnsentCalls(await parse(), later).unsent)
    await write('s1', [...events, ...secondPrompt('s1')])
    const { unsent, frozen } = collectUnsentCalls(await parse(), later)
    expect(keys(unsent)).toEqual(['copilot:s1:msg-3'])
    expect(keys(frozen)).toEqual(['copilot:s1:record:s1:9:use-t'])
  })

  it('sends a new session whole, and its later calls', async () => {
    const title = record('t', 's1', 9, at(0, 25), { input: 900, output: 12 })
    await write('s1', [...firstPrompt('s1'), title])
    const first = collectUnsentCalls(await parse(), later).unsent
    expect(keys(first)).toEqual(['copilot:s1:msg-1', 'copilot:s1:msg-2', 'copilot:s1:record:s1:9:use-t'])
    send(first)
    await write('s1', [...firstPrompt('s1'), title, ...secondPrompt('s1'), record('t2', 's1', 10, at(2, 25), { input: 900, output: 12 })])
    expect(keys(collectUnsentCalls(await parse(), later).unsent)).toEqual(['copilot:s1:msg-3', 'copilot:s1:record:s1:10:use-t2'])
  })

  it.skipIf(!isSqliteAvailable())('sends a store row no record matches after a session of records only', async () => {
    const title = record('t', 's1', 9, at(0, 25), { input: 900, output: 12 })
    await write('s1', [start('s1', at(0)), prompt('i1', at(0, 1)), title])
    send(collectUnsentCalls(await parse(), later).unsent)
    writeRows([{ sid: 's1', ts: at(0, 40), use: { input: 60_000, output: 800 }, initiator: 'compaction' }])
    expect(keys(collectUnsentCalls(await parse(), later).unsent)).toEqual([expect.stringMatching(/^copilot-store:s1:1:/)])
  })

  it('sends what was used after an older part of the session was sent', async () => {
    const events = [...withoutRecords(firstPrompt('s1')), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1', 2, 1)]
    await write('s1', events)
    send(collectUnsentCalls(await parse(), later).unsent)
    await write('s1', [...events, record('t', 's1', 7, at(5), { input: 900, output: 12 })])
    const { unsent, frozen } = collectUnsentCalls(await parse(), later)
    expect(keys(unsent)).toEqual(['copilot:s1:record:s1:7:use-t'])
    expect(frozen).toEqual([])
  })

  it.skipIf(!isSqliteAvailable())('sends a later compaction row after an older shutdown total was sent', async () => {
    await write('s1', [...withoutRecords(firstPrompt('s1')), shutdown(at(0, 30), [U1, U2]), ...secondPrompt('s1', 2, 1)])
    send(collectUnsentCalls(await parse(), later).unsent)
    writeRows([{ sid: 's1', ts: at(3), use: { input: 60_000, output: 800 }, initiator: 'compaction' }])
    expect(keys(collectUnsentCalls(await parse(), later).unsent)).toEqual([expect.stringMatching(/^copilot-store:s1:1:/)])
  })

  it.skipIf(!isSqliteAvailable())('still holds back later rows of a session without records', async () => {
    const events = withoutRecords([...firstPrompt('s1'), shutdown(at(0, 30), [U1, U2])])
    await write('s1', events)
    send(collectUnsentCalls(await parse(), later).unsent)
    writeRows([{ sid: 's1', ts: at(2, 11), use: U3 }])
    await write('s1', [...events, ...withoutRecords(secondPrompt('s1'))])
    const { unsent, frozen } = collectUnsentCalls(await parse(), later)
    expect(keys(unsent)).toEqual(['copilot:s1:msg-3'])
    expect(keys(frozen)).toContainEqual(expect.stringMatching(/^copilot-store:s1:1:/))
  })
})
