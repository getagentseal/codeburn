import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runContextCommand } from '../src/context-tree.js'
import { buildGrokContextTree, findGrokSession, listRecentGrokSessions } from '../src/context-tree-grok.js'
import { calculateCost, loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import { runSessionWhy, type SessionWhy, type WhyStep } from '../src/session-why.js'
import type { SessionSummary } from '../src/types.js'

// The exported Grok provider resolves GROK_HOME once, when it first loads.
const ROOT = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/grok-cli-${process.pid}-${Date.now()}`
  process.env['GROK_HOME'] = `${root}/home/.grok`
  return root
})
const HOME = join(ROOT, 'home')
const GROK = join(HOME, '.grok')
const A = '019f0000-0000-7000-8000-00000000000a'
const B = '019f0000-0000-7000-8000-00000000000b'
const C = '019f0000-0000-7000-8000-00000000000c'
const T0 = Date.UTC(2026, 11, 15, 10)
const SECOND = 1000
const MODEL = 'grok-4.7'

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  process.env['HOME'] = HOME
  process.env['USERPROFILE'] = HOME
  process.env['GROK_HOME'] = GROK
  process.env['CODEBURN_CACHE_DIR'] = join(ROOT, 'cache')
  await loadPricing()
})
afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  rmSync(ROOT, { recursive: true, force: true })
})

type Json = Record<string, unknown>
type Request = { at: number; input: number; cached?: number; output?: number; seconds?: number }

const usage = (requests: Request[], usd = 0.01) => {
  const sum = (of: (r: Request) => number) => requests.reduce((total, r) => total + of(r), 0)
  const own = {
    inputTokens: sum(r => r.input), outputTokens: sum(r => r.output ?? 10), cachedReadTokens: sum(r => r.cached ?? 0), cacheCreationTokens: 0, reasoningTokens: 0,
    modelCalls: requests.length, apiDurationMs: 1000 * requests.length, costUsdTicks: Math.round(usd * 1e10),
  }
  return { ...own, modelUsage: { [`${MODEL}-build`]: own } }
}

// One line of updates.jsonl, `at` seconds after T0.
const line = (at: number, update: Json, meta: Json = {}) => ({ method: 'session/update', params: { update, _meta: { agentTimestampMs: T0 + at * SECOND, ...meta } } })
const asked = (at: number, text: string, promptIndex = 0) => line(at, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: { modelId: MODEL, promptIndex } })
const inReply = (promptId: string, started: number) => ({ promptId, streamStartMs: T0 + started * SECOND })
const saidIn = (promptId: string, started: number, at: number, text = 'Done.') => line(at, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, inReply(promptId, started))
const calledIn = (promptId: string, started: number, at: number, toolCallId: string, title: string, rawInput: Json) => line(at, { sessionUpdate: 'tool_call', toolCallId, title, rawInput }, inReply(promptId, started))
const ended = (at: number, toolCallId: string, over: Json = {}) => line(at, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...over })
const completed = (at: number, prompt_id: string, used: Json | null, stop_reason = 'end_turn') => line(at, { sessionUpdate: 'turn_completed', prompt_id, stop_reason, ...(used ? { usage: used } : {}) })
const shown = (text: string) => ({ content: [{ type: 'content', content: { type: 'text', text } }] })

type Files = { updates: Json[]; summary?: Json; cwd?: string } & Record<string, unknown>

/// Writes a session folder; any other key is a file of its own, a list as JSON lines.
function session(id: string, { updates, summary, cwd = '/Users/test/app', ...files }: Files): string {
  const dir = join(GROK, 'sessions', encodeURIComponent(cwd), id)
  const put = (name: string, content: unknown) => {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), Array.isArray(content) ? `${content.map(each => JSON.stringify(each)).join('\n')}\n` : JSON.stringify(content))
  }
  put('summary.json', { info: { id, cwd }, generated_title: 'Fix the login bug', current_model_id: MODEL, updated_at: new Date(T0 + 60 * SECOND).toISOString(), ...summary })
  put('updates.jsonl', updates)
  for (const [name, content] of Object.entries(files)) put(name, content)
  return dir
}

const inLog = (sid: string, promptId: string, requests: Request[]) => [
  { ts: new Date(T0).toISOString(), pid: 1, sid, msg: 'model changed', ctx: { model: MODEL } },
  { ts: new Date(T0 + requests[0]!.at * SECOND).toISOString(), pid: 1, sid, msg: 'shell.handle_prompt.start', ctx: { prompt_id: promptId } },
  ...requests.map(({ at, input, cached = 0, output = 10, seconds = 1 }, i) => ({
    ts: new Date(T0 + (at + seconds) * SECOND).toISOString(), pid: 1, sid, msg: 'shell.turn.inference_done',
    ctx: { loop_index: i + 1, model_elapsed_ms: seconds * 1000, prompt_tokens: input, cached_prompt_tokens: cached, completion_tokens: output, reasoning_tokens: 0 },
  })),
]
function writeLog(...lines: Json[][]) {
  mkdirSync(join(GROK, 'logs'), { recursive: true })
  writeFileSync(join(GROK, 'logs', 'unified.jsonl'), `${lines.flat().map(each => JSON.stringify(each)).join('\n')}\n`)
}

async function read(): Promise<SessionSummary[]> {
  clearSessionCache()
  clearLoadCacheMemo()
  clearShardMemo()
  return (await parseAllSessions(undefined, 'grok')).flatMap(project => project.sessions)
}
const callsOf = (s: SessionSummary | undefined) => (s?.turns ?? []).flatMap(turn => turn.assistantCalls)
const used = (s: SessionSummary | undefined) => callsOf(s).map(call => [call.usage.inputTokens, call.usage.cacheReadInputTokens, call.usage.outputTokens])
const cost = (s: SessionSummary | undefined) => callsOf(s).reduce((sum, call) => sum + call.costUSD, 0)
const one = async (id = A) => (await read()).find(s => s.sessionId === id)

async function printed(run: () => Promise<unknown>): Promise<string> {
  let out = ''
  const add = (text: unknown) => { out += String(text); return true }
  vi.spyOn(process.stdout, 'write').mockImplementation(add)
  vi.spyOn(console, 'log').mockImplementation(add)
  vi.spyOn(console, 'error').mockImplementation(add)
  await run()
  vi.restoreAllMocks()
  return out
}
const view = async (id = A) => {
  clearSessionCache()
  return JSON.parse(await printed(() => runSessionWhy(id, 'json'))) as SessionWhy
}
const toolsOf = (why: SessionWhy, turn = 0) => why.turns[turn]!.steps.filter((s): s is Extract<WhyStep, { kind: 'tool' }> => s.kind === 'tool')

// Two prompts: the first of two requests with a tool call between them, the second of one.
const FIRST: Request[] = [{ at: 1, input: 1000 }, { at: 5, input: 1200, cached: 1000 }]
const SECOND_TURN: Request[] = [{ at: 21, input: 1300, cached: 1200 }]
const twoPrompts = (over: { first?: Json; second?: Json | null } = {}) => [
  asked(0, 'fix login'),
  calledIn('p1', 1, 2, 't1', 'read_file', { target_file: '/Users/test/app/a.ts' }), ended(3, 't1', shown('one\ntwo')),
  saidIn('p1', 5, 6), completed(7, 'p1', over.first ?? usage(FIRST, 0.03)),
  asked(20, 'now test it', 1),
  saidIn('p2', 21, 22), completed(23, 'p2', over.second === undefined ? usage(SECOND_TURN, 0.01) : over.second),
]

describe('what a Grok CLI session used', () => {
  it('is what each prompt recorded, request by request where the log has them', async () => {
    session(A, { updates: twoPrompts() })
    const even = await one()
    expect(even!.turns.map(t => t.userMessage)).toEqual(['fix login', 'now test it'])
    expect(used(even)).toEqual([[600, 500, 10], [600, 500, 10], [100, 1200, 10]])
    expect(cost(even)).toBeCloseTo(0.04, 12)
    expect(callsOf(even).map(call => call.tools)).toEqual([['Read'], [], []])

    writeLog(inLog(A, 'p1', FIRST), inLog(A, 'p2', SECOND_TURN))
    session(A, { updates: [...twoPrompts(), line(30, { sessionUpdate: 'hook_annotation' })] })
    const split = await one()
    expect(used(split)).toEqual([[1000, 0, 10], [200, 1000, 10], [100, 1200, 10]])
    expect(cost(split)).toBeCloseTo(0.04, 12)
    expect(split!.turns.map(t => t.userMessage)).toEqual(['fix login', 'now test it'])
    expect(callsOf(split).map(call => call.timestamp)).toEqual([1, 5, 21].map(at => new Date(T0 + at * SECOND).toISOString()))
  })

  it('stays when its folder is gone, from the log', async () => {
    writeLog(inLog(A, 'p1', FIRST))
    const dir = session(A, { updates: twoPrompts({ second: null }).slice(0, 5) })
    expect(used(await one())).toEqual([[1000, 0, 10], [200, 1000, 10]])
    rmSync(dir, { recursive: true })
    expect(used(await one())).toEqual([[1000, 0, 10], [200, 1000, 10]])
  })

  it('is the whole record when the log has lost some of its requests', async () => {
    writeLog(inLog(A, 'p1', FIRST.slice(1)))
    session(A, { updates: twoPrompts() })
    expect(used(await one())).toEqual([[600, 500, 10], [600, 500, 10], [100, 1200, 10]])
  })

  it('counts requests that carry no prompt id by when they ran', async () => {
    writeLog(inLog(A, 'p1', FIRST).filter(entry => entry.msg !== 'shell.handle_prompt.start'), inLog(A, 'p2', SECOND_TURN).filter(entry => entry.msg !== 'shell.handle_prompt.start'))
    session(A, { updates: twoPrompts() })
    const found = await one()
    expect(found!.turns.map(t => t.assistantCalls.length)).toEqual([2, 1])
    expect(cost(found)).toBeCloseTo(0.04, 12)
  })

  it('is taken from usage.json for a prompt cut off before it was told to have ended', async () => {
    const own = { turnNumber: 2, endedAt: new Date(T0 + 23 * SECOND).toISOString(), ...usage(SECOND_TURN, 0.01) }
    const before = { turnNumber: 1, endedAt: new Date(T0 + 7 * SECOND - 20).toISOString(), ...usage(FIRST, 0.03) }
    const dir = session(A, { updates: twoPrompts().slice(0, -1) })
    expect(cost(await one())).toBeCloseTo(0.03, 12)
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ turns: [before, own] }))
    const found = await one()
    expect(used(found)).toHaveLength(3)
    expect(cost(found)).toBeCloseTo(0.04, 12)
  })

  it('is nothing for a reply that was stopped, whose prompt and tools still show', async () => {
    session(A, { updates: [...twoPrompts({ second: null }).slice(0, -1), completed(23, 'p2', null, 'cancelled')] })
    const found = await one()
    expect(found!.turns.map(t => t.userMessage)).toEqual(['fix login', 'now test it'])
    expect(used(found).at(-1)).toEqual([0, 0, 0])
    expect(callsOf(found).at(-1)).toMatchObject({ interrupted: true, costBasis: 'estimated' })
  })

  it('counts the turns a fork copied once, in the oldest session that still has them', async () => {
    const forkOf = (id: string, from: string, at: number, updates: Json[]) => session(id, { updates, summary: { parent_session_id: from, forked_at: new Date(T0 + at * SECOND).toISOString() } })
    const third = [asked(60, 'another way', 2), saidIn('p3', 61, 62), completed(63, 'p3', usage([{ at: 61, input: 1400, cached: 1300 }], 0.02))]
    const fourth = [asked(80, 'and again', 3), saidIn('p4', 81, 82), completed(83, 'p4', usage([{ at: 81, input: 1500, cached: 1400 }], 0.03))]
    const stopped = [asked(30, 'never mind', 2), completed(31, 'p9', null, 'cancelled')]
    const original = session(A, { updates: twoPrompts() })
    const fork = forkOf(B, A, 50, [...twoPrompts(), ...third])
    forkOf(C, B, 70, [...twoPrompts(), ...stopped, ...third, ...fourth])
    const prompts = async () => {
      const all = await read()
      expect(all.reduce((sum, s) => sum + cost(s), 0)).toBeCloseTo(0.09, 12)
      return Object.fromEntries(all.map(s => [s.sessionId, s.turns.map(t => t.userMessage)]))
    }
    expect(await prompts()).toEqual({ [A]: ['fix login', 'now test it'], [B]: ['another way'], [C]: ['and again'] })
    rmSync(join(ROOT, 'cache'), { recursive: true })
    rmSync(fork, { recursive: true })
    expect(await prompts()).toEqual({ [A]: ['fix login', 'now test it'], [C]: ['another way', 'and again'] })
    rmSync(join(ROOT, 'cache'), { recursive: true })
    forkOf(B, A, 50, [...twoPrompts(), ...third])
    rmSync(original, { recursive: true })
    expect(await prompts()).toEqual({ [B]: ['fix login', 'now test it', 'another way'], [C]: ['and again'] })
    rmSync(join(ROOT, 'cache'), { recursive: true })
    rmSync(fork, { recursive: true })
    expect(await prompts()).toEqual({ [C]: ['fix login', 'now test it', 'another way', 'and again'] })
    // The same words asked in another session at another time are not the same turn.
    session(A, { updates: [asked(500, 'fix login'), completed(501, 'x', usage(FIRST, 0.05))], cwd: '/Users/test/other' })
    expect((await one(C))!.turns).toHaveLength(4)
  })

  it('goes to the turn that was running, whichever prompt the log saw begin last', async () => {
    writeLog(inLog(A, 'p1', FIRST), inLog(A, 'p2', SECOND_TURN).filter(entry => entry.msg !== 'shell.handle_prompt.start'))
    session(A, { updates: twoPrompts() })
    expect((await one())!.turns.map(t => t.assistantCalls.length)).toEqual([2, 1])
    expect(cost(await one())).toBeCloseTo(0.04, 12)
  })

  it('is counted once where the log kept only part of a turn, down to a request stamped after it ended', async () => {
    const even = [[600, 500, 10], [600, 500, 10], [100, 1200, 10]]
    session(A, { updates: twoPrompts() })
    for (const only of [{ at: 6.005, input: 1200, cached: 1000 }, { at: -0.05, input: 1000 }]) {
      writeLog(inLog(A, 'p1', [only]), [{ ts: 'garbage', pid: 1, sid: A, msg: 'shell.turn.inference_done', ctx: { prompt_tokens: 9, completion_tokens: 9 } }])
      rmSync(join(ROOT, 'cache'), { recursive: true, force: true })
      expect((await read()).flatMap(used)).toEqual(even)
    }
    writeLog(inLog(A, 'p1', [{ at: -0.05, input: 1000 }, FIRST[1]!]))
    rmSync(join(ROOT, 'cache'), { recursive: true })
    expect(used(await one())).toEqual([[1000, 0, 10], [200, 1000, 10], [100, 1200, 10]])
  })

  it('takes the cost Grok recorded, and adds the price of what it did not', async () => {
    const extra: Request = { at: 6.5, input: 2000, output: 0, seconds: 0.1 }
    writeLog(inLog(A, 'p1', [...FIRST, extra]))
    session(A, { updates: twoPrompts({ second: null }).slice(0, 5) })
    const all = [...FIRST, extra].reduce((sum, { input, cached = 0, output = 10 }) => sum + calculateCost(MODEL, input - cached, output, 0, cached, 0), 0)
    expect(cost(await one())).toBeCloseTo(0.03 + all * 2000 / 4220, 12)

    const unpriced = inLog(A, 'p1', FIRST).map(entry => (entry.msg === 'model changed' ? { ...entry, ctx: { model: 'no-price-yet' } } : entry))
    writeLog(unpriced)
    session(A, { updates: twoPrompts() })
    expect(callsOf(await one()).slice(0, 2).map(call => [call.model, call.costUSD.toFixed(6)])).toEqual([['no-price-yet', (0.03 * 1010 / 2220).toFixed(6)], ['no-price-yet', (0.03 * 1210 / 2220).toFixed(6)]])
  })

  it('is not lost to a time that cannot be, nor to a folder that is not a name', async () => {
    const wrong = twoPrompts()
    for (const at of [2, 4]) (wrong[at]!.params._meta as Json)['agentTimestampMs'] = 1e18
    session(A, { updates: wrong, summary: { info: { id: A, cwd: 5 } } })
    expect(used(await one())).toHaveLength(3)
  })

  it('is counted for a prompt cut off right after the one before it', async () => {
    const short = [...twoPrompts().slice(0, 5), asked(8, 'and then', 1), saidIn('p2', 9, 9.5)]
    const row = (at: number, own: Json) => ({ endedAt: new Date(T0 + at * SECOND - 10).toISOString(), ...own })
    const rows = [row(7, usage(FIRST, 0.03)), row(10, usage(SECOND_TURN, 0.01))]
    session(A, { updates: short, 'usage.json': { turns: rows } })
    expect(cost(await one())).toBeCloseTo(0.04, 12)
    // The next prompt began before that row was written.
    const third = [asked(9.98, 'last', 2), saidIn('p3', 11, 12), completed(13, 'p3', usage(SECOND_TURN, 0.02))]
    session(A, { updates: [...short, ...third], 'usage.json': { turns: [...rows, row(13, usage(SECOND_TURN, 0.02))] } })
    expect((await one())!.turns.map(t => Number(t.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0).toFixed(9)))).toEqual([0.03, 0.01, 0.02])
    // A stopped prompt has no row, and is not given another's.
    session(A, { updates: [asked(-9, 'stop'), completed(-8, 'p0', null, 'cancelled'), ...twoPrompts()], 'usage.json': { turns: [row(7, usage(FIRST, 0.03)), row(23, usage(SECOND_TURN, 0.01))] } })
    expect(cost(await one())).toBeCloseTo(0.04, 12)
  })

  it('is counted once for a session kept in two folders', async () => {
    writeLog(inLog(A, 'p1', FIRST.slice(1)), inLog(A, 'p2', SECOND_TURN))
    session(A, { updates: twoPrompts().slice(0, 5) })
    session(A, { updates: twoPrompts().slice(5), cwd: '/Users/test/other' })
    const all = await read()
    expect(all.flatMap(callsOf).reduce((sum, call) => sum + call.usage.inputTokens + call.usage.cacheReadInputTokens, 0)).toBe(3500)
    expect(all.reduce((sum, s) => sum + cost(s), 0)).toBeCloseTo(0.04, 12)
  })

  it('counts a turn once when the background service recorded the session from there on', async () => {
    const dir = join(GROK, 'agent-host', 'sessions', A)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ turns: [{ turnId: 'h2', endedAt: new Date(T0 + 22.05 * SECOND).toISOString(), primaryModelId: MODEL, ...usage(SECOND_TURN, 0.01) }] }))
    writeLog(inLog(A, 'p1', FIRST), inLog(A, 'p2', SECOND_TURN))
    session(A, { updates: twoPrompts() })
    const all = await read()
    expect(all.reduce((sum, s) => sum + cost(s), 0)).toBeCloseTo(0.04, 12)
  })
})

// How Grok records a helper: the prompt that started it holds its usage when it
// finished before the prompt did; usage.json has it with the first turn to end after it.
describe('a helper that runs in the background', () => {
  const HELPER: Request[] = [{ at: 4, input: 500 }]
  const turns = [[{ at: 1, input: 1000 }, { at: 3, input: 1100, cached: 1000 }], [{ at: 11, input: 1200, cached: 1100 }]] as [Request[], Request[]]
  const write = (helperEnds: number) => {
    const own = usage(turns[0], 0.03)
    const during = helperEnds < 5
    const together = usage([...turns[0], ...HELPER], 0.05)
    const { costUsdTicks: _, ...noCost } = own
    const row = (at: number, of: Json) => ({ endedAt: new Date(T0 + at * SECOND - 10).toISOString(), ...of })
    session(A, {
      updates: [
        asked(0, 'survey it'), calledIn('p1', 1, 2, 'spawn', 'spawn_subagent', { description: 'Survey', prompt: 'Read.', background: true }),
        line(2, { sessionUpdate: 'subagent_spawned', child_session_id: B, description: 'Survey' }), ended(2, 'spawn', shown('started')),
        saidIn('p1', 3, 4), completed(5, 'p1', during ? together : { ...noCost, usageIsIncomplete: true }),
        asked(10, 'go on', 1), saidIn('p2', 11, 12), completed(13, 'p2', usage(turns[1], 0.01)),
      ],
      'usage.json': { turns: [row(5, during ? together : { ...own, usageIsIncomplete: true }), row(13, during ? usage(turns[1], 0.01) : usage([...turns[1], ...HELPER], 0.03))] },
      [`subagents/${B}/meta.json`]: {},
    })
    return session(B, { updates: [asked(2.5, 'Read.'), saidIn('h1', 4, 4.2), completed(helperEnds, 'h1', usage(HELPER, 0.02))], summary: { session_kind: 'subagent' } })
  }
  const totals = async () => Object.fromEntries((await read()).map(s => [s.sessionId, [used(s).flat().reduce((sum, n) => sum + n, 0), Number(cost(s).toFixed(9)), callsOf(s).some(call => call.isEstimated)]]))
  const RIGHT = { [A]: [3330, 0.04, false], [B]: [510, 0.02, false] }

  it.each([['its own prompt', 4.5], ['two prompts', 8], ['a later prompt', 12]])('is counted once when it finishes during %s', async (_, ends) => {
    write(ends)
    expect(await totals()).toEqual(RIGHT)
    rmSync(join(ROOT, 'cache'), { recursive: true })
    writeLog(inLog(A, 'p1', turns[0]), inLog(A, 'p2', turns[1]), inLog(B, 'h1', HELPER))
    expect(await totals()).toEqual(RIGHT)
  })

  it('leaves each prompt its own cost where only usage.json has it, or has the prompt', async () => {
    write(12)
    const dir = join(GROK, 'sessions', encodeURIComponent('/Users/test/app'), A)
    const own2 = usage(turns[1], 0.01)
    const { costUsdTicks: _, ...noCost } = own2
    const lines = (last: Json[]) => writeFileSync(join(dir, 'updates.jsonl'), [
      asked(0, 'survey it'), line(2, { sessionUpdate: 'subagent_spawned', child_session_id: B, description: 'Survey' }), saidIn('p1', 3, 4), completed(5, 'p1', { ...noCost, ...usage(turns[0]), costUsdTicks: undefined, usageIsIncomplete: true }),
      asked(10, 'go on', 1), line(10.5, { sessionUpdate: 'subagent_spawned', child_session_id: C, description: 'More' }), saidIn('p2', 11, 12), ...last,
    ].map(each => JSON.stringify(each)).join('\n'))
    lines([completed(13, 'p2', { ...noCost, usageIsIncomplete: true })])
    expect(await totals()).toEqual(RIGHT)
    lines([])
    expect(await totals()).toEqual(RIGHT)
    // The helper that finished before the last row is not in it.
    lines([completed(13, 'p2', own2), asked(20, 'last', 2), line(20.5, { sessionUpdate: 'subagent_spawned', child_session_id: C, description: 'More' }), saidIn('p3', 21, 22), completed(23, 'p3', { ...noCost, usageIsIncomplete: true })])
    const { turns: before } = JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf-8')) as { turns: Json[] }
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ turns: [...before, { endedAt: new Date(T0 + 23 * SECOND - 10).toISOString(), ...usage(turns[1], 0.07), usageIsIncomplete: true }] }))
    expect((await totals())[A]).toEqual([3330 + 1210, 0.11, false])
  })

  it('stays with its parent\'s prompt when nothing else holds it any more', async () => {
    const helper = write(4.5)
    expect(await totals()).toEqual(RIGHT)
    rmSync(helper, { recursive: true })
    expect(await totals()).toEqual({ [A]: [3840, 0.06, false] })
  })

  it('is taken off its parent when only the log still knows it', async () => {
    const helper = write(4.5)
    rmSync(helper, { recursive: true })
    writeLog(inLog(B, 'h1', HELPER))
    const price = calculateCost(MODEL, 500, 10, 0, 0, 0)
    expect(await totals()).toEqual({ [A]: [3330, Number((0.06 - price).toFixed(9)), false], [B]: [510, Number(price.toFixed(9)), false] })
  })
})

describe('a helper of a Grok CLI session', () => {
  const HELPER_REQUESTS: Request[] = [{ at: 4, input: 500 }]
  const own: Request[] = [{ at: 1, input: 1000 }, { at: 9, input: 1100, cached: 1000 }]
  const write = (recorded: Json, stop_reason = 'end_turn') => {
    session(A, {
      updates: [
        asked(0, 'survey it'),
        calledIn('p1', 1, 2, 'spawn', 'spawn_subagent', { description: 'Survey', subagent_type: 'general-purpose', prompt: 'Read every file.\nReport.', background: true }),
        line(3, { sessionUpdate: 'subagent_spawned', child_session_id: B, description: 'Survey' }), ended(3, 'spawn', shown('started')),
        saidIn('p1', 9, 10), completed(11, 'p1', recorded),
      ],
      [`subagents/${B}/meta.json`]: {},
    })
    session(B, {
      updates: [asked(3.5, 'Read every file.\nReport.'), saidIn('h1', 4, 5), completed(6, 'h1', usage(HELPER_REQUESTS, 0.02), stop_reason)],
      summary: { session_kind: 'subagent', generated_title: 'Survey the files' }, cwd: '/Users/test/other',
    })
  }

  it('is counted once, though its parent\'s record holds what it used', async () => {
    const together = usage([...own, ...HELPER_REQUESTS], 0.05)
    write(together)
    expect(cost(await one())).toBeCloseTo(0.03, 12)
    expect(used(await one())).toEqual([[550, 500, 10], [550, 500, 10]])
    writeLog(inLog(A, 'p1', own), inLog(B, 'h1', HELPER_REQUESTS))
    write(together)
    expect(used(await one())).toEqual([[1000, 0, 10], [100, 1000, 10]])
    expect(cost(await one(B))).toBeCloseTo(0.02, 12)
  })

  it('is taken off by what it used, not by what else its record says', async () => {
    const { costUsdTicks: _, ...noCost } = usage(HELPER_REQUESTS, 0.02)
    const together = usage([...own, ...HELPER_REQUESTS], 0.05)
    write({ ...together, apiDurationMs: 500, modelUsage: { 'grok-4-fast': usage(HELPER_REQUESTS, 0.02), 'grok-4.7-build': usage(own, 0.03) } })
    const helper = join(GROK, 'sessions', encodeURIComponent('/Users/test/other'), B, 'updates.jsonl')
    const updates = (of: Json) => writeFileSync(helper, [asked(3.5, 'Read.'), saidIn('h1', 4, 5), completed(6, 'h1', of)].map(each => JSON.stringify(each)).join('\n'))
    updates({ ...usage(HELPER_REQUESTS, 0.02), modelUsage: { 'grok-4-fast': usage(HELPER_REQUESTS, 0.02) } })
    expect(callsOf(await one()).map(call => [call.model, call.usage.inputTokens, Number(call.costUSD.toFixed(9)), call.activeDurationMs])).toEqual([[MODEL, 550, 0.015, 1000], [MODEL, 550, 0.015, 1000]])

    updates(noCost)
    write(together)
    updates(noCost)
    const all = await read()
    expect(all.reduce((sum, s) => sum + cost(s), 0)).toBeCloseTo(0.05, 12)
  })

  it('takes nothing from a record too small to hold it', async () => {
    write(usage([{ at: 1, input: 300 }], 0.01))
    expect(used(await one())).toEqual([[300, 0, 10]])
    expect(cost(await one())).toBeCloseTo(0.01, 12)
  })

  it('takes nothing from a record it is not in, as the log shows', async () => {
    writeLog(inLog(A, 'p1', own))
    write(usage(own, 0.03))
    expect(cost(await one())).toBeCloseTo(0.03, 12)
  })

  it('shows under the step that started it, with its task', async () => {
    write(usage([...own, ...HELPER_REQUESTS], 0.05))
    const why = await view()
    expect(why.turns[0]!.helpers).toMatchObject([{ id: B, description: 'Survey', agentType: 'general-purpose', task: 'Read every file.', state: 'done', background: true, loose: false }])
    expect(toolsOf(why)[0]).toMatchObject({ name: 'Agent', label: 'Survey', detail: { helper: { id: B } } })
    expect((await view(B)).parentId).toBe(A)
    write(usage([...own, ...HELPER_REQUESTS], 0.05), 'max_turns')
    expect((await view()).turns[0]!.helpers[0]!.state).toBe('stopped')
    expect((await listRecentGrokSessions()).map(s => s.sessionId)).toEqual([A])
  })
})

describe('the view of a Grok CLI session', () => {
  it('shows what each step was asked, what came back and how long it ran', async () => {
    session(A, {
      updates: [
        asked(0, 'fix login'),
        calledIn('p1', 1, 2, 'read', 'read_file', { target_file: '/Users/test/app/a.ts' }), ended(2.1, 'read', shown('one\ntwo')),
        calledIn('p1', 1, 2, 'bash', 'run_terminal_command', { command: 'node test.js', description: 'Run the test' }),
        ended(3, 'bash', { rawOutput: { type: 'Bash', output_for_prompt: 'exit: 3\nadd is broken\n', exit_code: 3 } }),
        calledIn('p1', 4, 5, 'edit', 'search_replace', { file_path: '/Users/test/app/a.ts', old_string: 'x', new_string: 'y' }),
        ended(6, 'edit', { content: [{ type: 'diff', path: '/Users/test/app/a.ts', oldText: 'same\nold\n', newText: 'same\nnew\nmore\n', _meta: { details: [{ old_line: 7, new_line: 7 }] } }] }),
        calledIn('p1', 4, 6, 'mcp', 'use_tool', { tool_name: 'docs__search', tool_input: { query: 'login' } }), ended(7, 'mcp', { rawOutput: { type: 'MCP' } }),
        saidIn('p1', 8, 9), completed(10, 'p1', usage([{ at: 1, input: 100 }, { at: 4, input: 100 }, { at: 8, input: 100 }])),
      ],
      'events.jsonl': [{ type: 'tool_completed', ts: new Date(T0 + 2.9 * SECOND).toISOString(), tool_call_id: 'bash', duration_ms: 400, outcome: 'success' }],
      'chat_history.jsonl': [{ type: 'tool_result', tool_call_id: 'read', content: 'one\ntwo\nthree' }],
      'signals.json': { contextTokensUsed: 40_000, contextWindowTokens: 256_000 },
    })
    const why = await view()
    const [readStep, bash, edit, mcp] = toolsOf(why)
    expect(why).toMatchObject({ title: 'Fix the login bug', context: { used: 40_000, window: 256_000, parts: [] } })
    expect(readStep).toMatchObject({ name: 'Read', label: 'a.ts', resultChars: 13, detail: { path: '/Users/test/app/a.ts', lines: 3 } })
    expect(bash).toMatchObject({ name: 'Bash', label: 'node test.js', start: 1500, end: 1900, isError: true, error: { exitCode: 3, cause: 'add is broken' }, detail: { command: 'node test.js', output: 'Exit code 3\nadd is broken\n' } })
    expect(edit).toMatchObject({ name: 'Edit', label: 'a.ts', detail: { diff: '@@ -8,1 +8,2 @@\n-old\n+new\n+more' } })
    expect(mcp!.name).toBe('mcp__docs__search')
    expect(callsOf(await one()).reduce((sum, call) => sum + (call.locAdded ?? 0) - (call.locRemoved ?? 0), 0)).toBe(1)
  })

  it('does not take the helper that plans a goal for a prompt', async () => {
    session(A, {
      updates: [
        line(0, { sessionUpdate: 'subagent_spawned', child_session_id: B, description: 'Plan' }),
        asked(5, '<system-reminder>A goal has been set.</system-reminder>'), saidIn('p1', 6, 7), completed(8, 'p1', usage([{ at: 6, input: 100 }])),
      ],
    })
    session(B, { updates: [asked(0.5, 'Plan it.'), saidIn('h1', 1, 2), completed(3, 'h1', usage([{ at: 1, input: 50 }]))], summary: { session_kind: 'subagent' } })
    expect((await one())!.turns).toHaveLength(1)
    expect(used(await one())).toEqual([[100, 0, 10]])
  })

  it('says the mode and the goal, where a summary came in, and hides the CLI\'s own words', async () => {
    const change = (at: number, currentModeId: string) => line(at, { sessionUpdate: 'current_mode_update', currentModeId })
    session(A, {
      updates: [
        change(0, 'plan'), asked(0, 'plan it'), saidIn('p1', 1, 2), completed(3, 'p1', usage([{ at: 1, input: 100 }])), change(4, 'default'),
        line(5, { sessionUpdate: 'auto_compact_completed' }),
        asked(10, '<system-reminder>Work on the goal.</system-reminder>', 1), line(11, { sessionUpdate: 'goal_updated', objective: 'Ship it', status: 'complete', elapsed_ms: 9000, total_worker_rounds: 1 }),
        saidIn('p2', 12, 13), completed(14, 'p2', usage([{ at: 12, input: 50 }])),
      ],
    })
    const why = await view()
    expect(why.turns.map(t => [t.prompt.text, t.mode, t.compactions])).toEqual([['plan it', 'plan', []], ['', undefined, [new Date(T0 + 12 * SECOND).toISOString()]]])
    expect(why.goal).toEqual({ objective: 'Ship it', status: 'complete', activeMs: 9000, continuations: 1 })
  })

  it('counts a turn that was rewound, but not its result as still in the context', async () => {
    const log = 'x'.repeat(120_000)
    const later = Array.from({ length: 6 }, (_, i) => [asked(60 + i, `more ${i}`, i), saidIn(`n${i}`, 60 + i, 60.5 + i), completed(60.8 + i, `n${i}`, usage([{ at: 60 + i, input: 100 }]))]).flat()
    const first = [asked(0, 'read it'), calledIn('p1', 1, 2, 'read', 'read_file', { target_file: 'log.txt' }), ended(3, 'read', shown(log)), saidIn('p1', 4, 5), completed(6, 'p1', usage([{ at: 1, input: 100 }, { at: 4, input: 30_000 }]))]
    const carried = async () => (await view()).findings.filter(f => f.kind === 'carry').length
    session(A, { updates: [...first, ...later] })
    expect(await carried()).toBe(1)
    session(A, { updates: [...first, line(10, { sessionUpdate: 'rewind_marker', target_prompt_index: 0 }), ...later] })
    expect(await carried()).toBe(0)
    expect((await one())!.turns).toHaveLength(7)
  })
})

describe('the context of a Grok CLI session', () => {
  const prompt = (text: string, over: Json = {}) => ({ type: 'user', content: [{ type: 'text', text }], ...over })
  const history = [
    { type: 'system', content: 's'.repeat(400) },
    prompt('<user_info>\nmacos', { synthetic_reason: 'compaction_meta' }),
    prompt('This session continues.', { synthetic_reason: 'compaction_meta' }),
    prompt('<user_query>\ngo on\n</user_query>', { prompt_index: 1 }),
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'r'.repeat(40) }], encrypted_content: 'zzz' },
    { type: 'assistant', content: '', tool_calls: [{ id: 'read', name: 'read_file', arguments: '{"target_file":"a.ts"}' }] },
    { type: 'tool_result', tool_call_id: 'read', content: 'y'.repeat(400) },
    { type: 'assistant', content: 'Done.' },
  ]

  it('splits what is in it, and counts what a summary took out only in the whole session', async () => {
    session(A, {
      updates: [...twoPrompts(), line(30, { sessionUpdate: 'auto_compact_completed' })],
      'chat_history.jsonl': history,
      'compaction_requests/r1.json': { created_at: '2026-12-15T10:00:30Z', chat_history: [history[0], history[1], prompt('z'.repeat(4000))] },
      'signals.json': { contextTokensUsed: 40_000, contextWindowTokens: 256_000 },
    })
    const tree = await buildGrokContextTree((await findGrokSession(A.slice(0, 30)))!)
    expect(tree).toMatchObject({
      session: { sessionId: A, project: 'app' }, model: MODEL, compactions: 1, reported: { context: 40_000, window: 256_000 },
      effective: {
        messages: 8, system: { count: 1, tokens: 100 }, toolResult: { count: 1, tokens: 100 },
        user: { count: 3, text: { count: 1 }, meta: { count: 1 }, compactSummary: { count: 1 } },
        assistant: { count: 2, reasoning: { count: 1, tokens: 10 }, byTool: [{ tool: 'Read', count: 1 }] },
      },
    })
    expect(tree.full.tokens - tree.effective.tokens).toBe(1000)
    const out = await printed(() => runContextCommand(A, { provider: 'grok' }))
    expect(out).toContain('1.0K compacted away (1 compaction)')
    expect(out).toContain('of 256.0K window (16%)')
  })
})

it('reads a session of an older version, which recorded no usage, as an estimate', async () => {
  session(A, { updates: [line(1, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }, { promptId: 'p1', totalTokens: 20_000 }), line(2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }, { promptId: 'p1', totalTokens: 25_000 })] })
  const calls = callsOf(await one())
  expect(calls).toHaveLength(1)
  expect(calls[0]!.costUSD).toBeCloseTo(calculateCost(MODEL, 25_000, 5000, 0, 0, 0), 12)
  expect(calls[0]!.costBasis).toBe('estimated')
})
