import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import type { DateRange } from '../src/types.js'
import { writeAgentHostChat, type Chat } from './helpers/agent-host-chat.js'

// The exported Grok provider resolves GROK_HOME once, when it first loads.
const ROOT = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/grok-records-${process.pid}-${Date.now()}`
  process.env['GROK_HOME'] = `${root}/home/.grok`
  return root
})
const HOME = join(ROOT, 'home')
const GROK = join(HOME, '.grok')
const A = '019f0000-0000-7000-8000-00000000000a'
const B = '019f0000-0000-7000-8000-00000000000b'
const T0 = Date.UTC(2026, 11, 15, 10)
const MINUTE = 60_000

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true })
  process.env['HOME'] = HOME
  process.env['USERPROFILE'] = HOME
  process.env['GROK_HOME'] = GROK
  useCache('warm')
  await loadPricing()
})
afterEach(() => rmSync(ROOT, { recursive: true, force: true }))

const useCache = (name: string) => {
  process.env['CODEBURN_CACHE_DIR'] = join(ROOT, name)
}

/// Input tokens of each served call, by session. What an earlier parse cached
/// must never change what is served.
async function served(provider: 'grok' | 'cursor', range?: DateRange): Promise<Record<string, number[]>> {
  const read = async () => {
    // As a new process starts: with nothing but what is on disk.
    clearSessionCache()
    clearLoadCacheMemo()
    clearShardMemo()
    const calls = (await parseAllSessions(range, provider)).flatMap(project => project.sessions)
      .flatMap(session => session.turns.flatMap(turn => turn.assistantCalls).map(call => ({ session: session.sessionId, at: call.timestamp, tokens: call.usage.inputTokens })))
      .sort((a, b) => a.at.localeCompare(b.at))
    const bySession: Record<string, number[]> = {}
    for (const { session, tokens } of calls) (bySession[session] ??= []).push(tokens)
    return bySession
  }
  const warm = await read()
  useCache(`cold-${Math.random()}`)
  expect(warm).toEqual(await read())
  useCache('warm')
  return warm
}

const turn = (id: number, endedAt: number, input: number, apiDurationMs = 5000) => {
  const usage = { inputTokens: input, outputTokens: 10, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 1 }
  return {
    turnId: `019f1111-0000-7000-8000-${String(id).padStart(12, '0')}`, endedAt: new Date(endedAt).toISOString(), primaryModelId: 'grok-4.7', ...usage,
    modelUsage: { 'grok-4.7': { ...usage, apiDurationMs } },
  }
}

function writeRecord(id: string, createdAtMs: number, turns: unknown) {
  const dir = join(GROK, 'agent-host', 'sessions', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId: id, createdAtMs, workspacePaths: ['/Users/test/app'] }))
  writeFileSync(join(dir, 'usage.json'), typeof turns === 'string' ? turns : JSON.stringify({ sessionId: id, turns }))
  return dir
}

function writeLog(...requests: Array<[sid: string, at: number, loop: number, prompt: number]>) {
  mkdirSync(join(GROK, 'logs'), { recursive: true })
  writeFileSync(join(GROK, 'logs', 'unified.jsonl'), requests.map(([sid, at, loop, prompt]) => JSON.stringify({
    ts: new Date(at).toISOString(), pid: 1, sid, msg: 'shell.turn.inference_done',
    ctx: { loop_index: loop, model_elapsed_ms: 1000, prompt_tokens: prompt, cached_prompt_tokens: 0, completion_tokens: 10, reasoning_tokens: 0 },
  })).join('\n') + '\n')
}

describe('a Grok CLI session kept in more than one store', () => {
  it('moves from the log to its record when the record appears, though the log has not changed', async () => {
    writeLog([A, T0, 1, 600], [A, T0 + MINUTE, 2, 400], [B, T0, 1, 70])
    expect(await served('grok')).toEqual({ [A]: [600, 400], [B]: [70] })
    writeRecord(A, T0, [turn(1, T0 + MINUTE + 100, 1000)])
    expect(await served('grok')).toEqual({ [A]: [1000], [B]: [70] })
  })

  it('keeps the turns the log holds from before a resumed session\'s record began', async () => {
    writeLog([A, T0, 1, 600], [A, T0 + MINUTE, 2, 400], [A, T0 + 60 * MINUTE, 1, 50], [A, T0 + 70 * MINUTE, 2, 60])
    writeRecord(A, T0, [turn(1, T0 + 70 * MINUTE + 100, 110)])
    expect(await served('grok')).toEqual({ [A]: [600, 400, 110] })
  })

  it('counts a turn that ran over midnight on the day its record gives, in a report of either day', async () => {
    const midnight = T0 + 14 * 60 * MINUTE
    writeLog([A, midnight - 8 * MINUTE, 1, 600], [A, midnight + 4 * MINUTE, 2, 400])
    writeRecord(A, T0, [turn(1, midnight + 5 * MINUTE, 1000, 14 * MINUTE)])
    expect(await served('grok')).toEqual({ [A]: [1000] })
    expect(await served('grok', { start: new Date(T0), end: new Date(midnight - 1) })).toEqual({})
    expect(await served('grok', { start: new Date(midnight), end: new Date(midnight + 60 * MINUTE) })).toEqual({ [A]: [1000] })
  })

  it('keeps an older turn when the first recorded one began with a failed request', async () => {
    writeLog([A, T0, 1, 700], [A, T0 + 30 * MINUTE, 1, 1000])
    const log = join(GROK, 'logs', 'unified.jsonl')
    const [older, own] = readFileSync(log, 'utf-8').trim().split('\n')
    const failed = JSON.stringify({ ts: new Date(T0 + 29 * MINUTE).toISOString(), pid: 1, sid: A, msg: 'shell.turn.inference_failed', ctx: { message: '503' } })
    writeFileSync(log, `${older}\n${failed}\n${own}\n`)
    writeRecord(A, T0, [turn(1, T0 + 30 * MINUTE + 100, 1000, 2 * MINUTE)])
    expect(await served('grok')).toEqual({ [A]: [700, 1000] })
  })

  it('takes a recorded turn\'s start from the chat, not from the time its helpers spent side by side', async () => {
    writeLog([A, T0, 1, 700], [A, T0 + 21 * MINUTE, 1, 1000])
    const own = turn(1, T0 + 30 * MINUTE, 1000, 40 * MINUTE)
    writeRecord(A, T0, [{ ...own, modelCalls: 2 }])
    writeAgentHostChat(join(GROK, 'agent-host'), { id: A, createdAt: T0, turns: [{
      requestId: own.turnId, at: T0 + 20 * MINUTE, status: 2, model: 'grok-4.7', messages: [[{ id: 'a', args: {} }], []],
      steps: [{ text: 'a', at: T0 + 20 * MINUTE }, { tool: 8, id: 'a', at: T0 + 21 * MINUTE }, { text: 'b', at: T0 + 29 * MINUTE }],
    }] })
    expect(await served('grok')).toEqual({ [A]: [700, 500, 500] })
  })

  it('stays with the log when its record cannot be read', async () => {
    writeLog([A, T0, 1, 600])
    writeRecord(A, T0, '{')
    expect(await served('grok')).toEqual({ [A]: [600] })
  })

  it('counts a turn a fork repeats once, and keeps it when the session that ran it is deleted', async () => {
    const parent = writeRecord(A, T0, [turn(1, T0, 1000)])
    writeRecord(B, T0 + MINUTE, [turn(1, T0, 1000), turn(2, T0 + 2 * MINUTE, 500)])
    expect(await served('grok')).toEqual({ [A]: [1000], [B]: [500] })
    rmSync(parent, { recursive: true })
    expect(await served('grok')).toEqual({ [B]: [1000, 500] })
  })
})

describe('a forked chat of the desktop app', () => {
  const said = (requestId: string, at: number) => ({ requestId, at, status: 2, model: 'grok-4.7', steps: [{ text: 'Done.', at }] })
  const chat = (id: string, createdAt: number, contextTokens: number, turns: Chat['turns']): Chat => ({ id, createdAt, contextTokens, turns, workspace: '/Users/test/app' })

  it('repeats no turn, and has its own context', async () => {
    const root = join(GROK, 'agent-host-daemon')
    const parent = writeAgentHostChat(root, chat(A, T0, 10_000, [said('r1', T0 + 1)]))
    writeAgentHostChat(root, chat(B, T0 + MINUTE, 10_000, [said('r1', T0 + 1)]))
    const alone = await served('cursor')
    expect(Object.keys(alone)).toEqual([A])
    writeAgentHostChat(root, chat(B, T0 + MINUTE, 12_000, [said('r1', T0 + 1), said('r2', T0 + 2 * MINUTE)]))
    const both = await served('cursor')
    expect(both).toEqual({ [A]: alone[A], [B]: [expect.any(Number)] })
    rmSync(parent, { recursive: true })
    expect(await served('cursor')).toEqual({ [B]: [expect.any(Number), both[B]![0]] })
  })
})
