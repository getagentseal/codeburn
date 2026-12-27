import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { hostSessionLineage, readHostSession } from '../../src/providers/agent-host-session.js'
import { clearCursorWorkspaceMapCache, createCursorProvider } from '../../src/providers/cursor.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'
import { fingerprintFile } from '../../src/session-cache.js'
import { bytes, chatDatabase, int, writeAgentHostChat, type Chat } from '../helpers/agent-host-chat.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const CHAT = '11111111-1111-4111-8111-111111111111'
const FORK = '22222222-2222-4222-8222-222222222222'
const T0 = Date.UTC(2026, 11, 15, 10)

let root: string
let dbPath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-host-'))
  dbPath = join(root, 'state.vscdb')
  clearCursorWorkspaceMapCache()
})
afterEach(() => {
  clearCursorWorkspaceMapCache()
  rmSync(root, { recursive: true, force: true })
})

const chat = (over: Partial<Chat> = {}): Chat => ({
  id: CHAT, title: 'Fix the login bug', workspace: '/Users/test/app', branch: 'fix/login', createdAt: T0, contextTokens: 20_000,
  turns: [{ requestId: 'req-1', prompt: 'fix login', at: T0, status: 2, model: 'grok-4.7', steps: [{ text: 'Done.', at: T0 + 1000, endAt: T0 + 3000 }] }],
  ...over,
})

const forked = () => chat({ id: FORK, createdAt: T0 + 60_000, turns: [...chat().turns, { requestId: 'req-9', at: T0 + 61_000, model: 'grok-4.7', steps: [{ text: 'fork', at: T0 + 61_000 }] }] })

async function parseAll(seen = new Set<string>()): Promise<ParsedProviderCall[]> {
  const provider = createCursorProvider(dbPath, [root])
  const calls: ParsedProviderCall[] = []
  for (const source of await provider.discoverSessions()) {
    for await (const call of provider.createSessionParser(source, seen).parse()) calls.push(call)
  }
  return calls
}

function writeOldStore(id: string, requestIds: string[], usedTokens: number) {
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)')
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)')
  put.run(`composerData:${id}`, JSON.stringify({ promptTokenBreakdown: { totalUsedTokens: usedTokens }, createdAt: T0 }))
  requestIds.forEach((requestId, i) => put.run(`bubbleId:${id}:b${i}`, JSON.stringify({ type: 1, requestId, text: 'old prompt', createdAt: new Date(T0).toISOString() })))
  db.close()
}

describe('a chat made in the renamed desktop app', () => {
  it.each(['linear', 'structure'] as const)('reads a %s chat: model, prompt, times, branch, project, title', async layout => {
    writeAgentHostChat(root, chat({ layout }))
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      provider: 'cursor', model: 'grok-4.7', userMessage: 'fix login', sessionId: CHAT, turnId: 'req-1', gitBranch: 'fix/login',
      workingDirectory: '/Users/test/app', cacheReadInputTokens: 0, costIsEstimated: true, generationMs: 2000, timestamp: new Date(T0 + 1000).toISOString(),
    })
    expect(calls[0]!.inputTokens).toBeGreaterThan(5000)
    expect(calls[0]!.costUSD).toBeGreaterThan(0)
    const provider = createCursorProvider(dbPath, [root])
    expect(provider.sessionTitle?.(chatDatabase(root, CHAT))).toBe('Fix the login bug')
  })

  it('counts what each reply was sent, new and read again, and gives it the tools it called', async () => {
    writeAgentHostChat(root, chat({ turns: [{
      requestId: 'req-1', at: T0, status: 2, model: 'grok-4.7', skills: ['deploy'],
      messages: [[{ id: 'a', args: { path: 'src/a.ts' } }], [{ id: 'b', args: { command: 'npm test' } }], []],
      steps: [
        { text: 'Reading.', at: T0 + 1000, endAt: T0 + 2000 },
        { tool: 8, id: 'a', args: bytes(1, '/Users/test/app/src/a.ts'), result: bytes(1, bytes(1, 'body')), at: T0 + 2000, endAt: T0 + 2100 },
        { tool: 1, id: 'b', args: Buffer.concat([bytes(1, 'npm test'), bytes(2, '/Users/test/app')]), result: bytes(2, int(3, 1), bytes(5, 'boom')), at: T0 + 3000, endAt: T0 + 9000 },
        { text: 'Fixed.', at: T0 + 10_000, endAt: T0 + 11_000 },
      ],
    }] }))
    const calls = await parseAll()
    expect(calls.map(c => c.tools)).toEqual([['Read'], ['Bash'], []])
    const sent = calls.map(c => c.inputTokens)
    expect(sent.every(tokens => tokens > 0)).toBe(true)
    expect(sent.reduce((sum, tokens) => sum + tokens, 0)).toBeLessThanOrEqual(20_000)
    expect(calls.map(c => c.cacheReadInputTokens)).toEqual([0, sent[0], sent[0]! + sent[1]!])
    expect(calls[0]).toMatchObject({ skills: ['deploy'], toolSequence: [[{ tool: 'Read', file: '/Users/test/app/src/a.ts' }]], toolSteps: [{ at: T0 + 2000, ms: 100, chars: 4 }] })
    expect(calls[1]).toMatchObject({ bashCommands: ['npm'], toolErrors: 1, toolSteps: [{ at: T0 + 3000, ms: 6000, cause: 'non-zero exit', exitCode: 1 }] })
    expect(new Set(calls.map(c => c.turnId))).toEqual(new Set(['req-1']))
  })

  it('names MCP tools, helpers, edits with their lines, pull requests, and a tool kept in a record of its own', async () => {
    writeAgentHostChat(root, chat({ turns: [{
      requestId: 'req-1', at: T0, status: 2, model: 'grok-4.7',
      steps: [
        { text: 'Working.', at: T0 },
        { tool: 15, args: Buffer.concat([bytes(4, 'linear'), bytes(5, 'create_issue')]), result: bytes(1, int(2, 1)) },
        { tool: 19, args: bytes(3, bytes(4, '')), result: bytes(1, '') },
        { tool: 12, args: bytes(1, '/Users/test/app/a.ts'), result: bytes(1, int(3, 7), int(4, 2)), full: true },
        { tool: 12, args: bytes(1, '/Users/test/app/b.ts'), result: bytes(3, '') },
        { tool: 1, args: bytes(1, 'gh pr create --fill'), result: bytes(1, bytes(5, 'https://github.com/acme/app/pull/7\n')) },
        { tool: 999, args: Buffer.alloc(0) },
      ],
    }] }))
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['mcp__linear__create_issue', 'Agent', 'Edit', 'Edit', 'Bash', 'Tool 999'])
    expect(call).toMatchObject({
      subagentTypes: ['explore'], locAdded: 7, locRemoved: 2, editFailed: 1, toolErrors: 2, prLinks: ['https://github.com/acme/app/pull/7'],
    })
    expect(call!.toolSteps!.map(step => step.cause)).toEqual(['failure', undefined, undefined, 'denied', undefined, undefined])
  })

  it('reports a turn that failed unanswered as a call of no tokens, a cancelled one as interrupted, and a summarized one as compacted', async () => {
    writeAgentHostChat(root, chat({ contextTokens: 0, turns: [
      { requestId: 'req-1', at: T0, status: 3, model: 'grok-4.7' },
      { requestId: 'req-2', at: T0 + 5000, status: 4, reason: 1, model: 'grok-4.7', summarized: true, steps: [{ text: 'Star', at: T0 + 6000 }] },
    ] }))
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ failure: 'API error', outputTokens: 0, tools: [] })
    expect(calls[0]!.interrupted).toBeUndefined()
    expect(calls[1]).toMatchObject({ interrupted: true, compactions: [new Date(T0 + 6000).toISOString()] })
  })

  it('applies the chat\'s requested effort only to the model it was asked of, and never its fast mode', async () => {
    writeAgentHostChat(root, chat({ requested: { model: 'grok-4.7', options: { reasoning_effort: 'high', fast: 'true' } }, turns: [
      { requestId: 'req-1', at: T0, model: 'grok-4.7', steps: [{ text: 'a', at: T0 }] },
      { requestId: 'req-2', at: T0 + 1, model: 'gpt-5.6-sol', steps: [{ text: 'b', at: T0 + 1 }] },
    ] }))
    const calls = await parseAll()
    expect(calls.map(c => [c.effort, c.speed])).toEqual([['high', 'standard'], [undefined, 'standard']])
  })

  it('gives a fork\'s own turn what it added, and the turns before it as read again', async () => {
    writeAgentHostChat(root, forked())
    const [first, own] = await parseAll()
    expect([first!.turnId, own!.turnId]).toEqual(['req-1', 'req-9'])
    expect(own!.cacheReadInputTokens).toBe(first!.inputTokens)
    expect(first!.inputTokens + own!.inputTokens).toBeLessThanOrEqual(20_000)
  })

  it('counts a turn that editing a message dropped, and the turns before it once', async () => {
    const said = (requestId: string, at: number, dropped = false) => ({ requestId, prompt: requestId, at, status: 2, model: 'grok-4.7', dropped, steps: [{ text: requestId, at }] })
    writeAgentHostChat(root, chat({ turns: [said('req-1', T0), said('req-2', T0 + 1000, true), said('req-3', T0 + 2000)] }))
    const calls = await parseAll()
    expect(calls.map(c => c.turnId)).toEqual(['req-1', 'req-2', 'req-3'])
    expect(calls[2]!.cacheReadInputTokens).toBe(calls[0]!.inputTokens)
    expect(calls[2]!.inputTokens).toBeGreaterThan(0)
  })

  it('names the model of each reply when a turn changes models, which has read nothing before', async () => {
    writeAgentHostChat(root, chat({ turns: [{
      requestId: 'req-1', at: T0, status: 2, model: 'gpt-5.6-sol-high', models: ['gpt-5.6-sol-high', 'cursor-grok-4.5-high'], messages: [[{ id: 'a', args: {} }], []],
      steps: [{ text: 'Reading.', at: T0 }, { tool: 8, id: 'a', at: T0 + 10, endAt: T0 + 20 }, { text: 'Fixed.', at: T0 + 30 }],
    }] }))
    const calls = await parseAll()
    expect(calls.map(c => [c.model, c.cacheReadInputTokens])).toEqual([['gpt-5.6-sol-high', 0], ['cursor-grok-4.5-high', 0]])
    expect(calls[1]!.inputTokens).toBeGreaterThan(calls[0]!.inputTokens)
    expect(calls[1]!.costUSD).toBeGreaterThan(0)
  })

  it('marks the reply that first read a summary when the app cut the context while a turn ran', async () => {
    writeAgentHostChat(root, chat({ turns: [{
      requestId: 'req-1', prompt: 'x'.repeat(4000), at: T0, status: 2, model: 'grok-4.7', messages: [[{ id: 'a', args: {} }], [{ id: 'b', args: {} }], []], cutBefore: 1,
      steps: [{ text: 'a', at: T0 }, { tool: 8, id: 'a', at: T0 + 10 }, { text: 'b', at: T0 + 20 }, { tool: 8, id: 'b', at: T0 + 30 }, { text: 'c', at: T0 + 40 }],
    }] }))
    const calls = await parseAll()
    expect(calls.map(c => c.compactions)).toEqual([undefined, [new Date(T0 + 20).toISOString()], undefined])
    expect(calls[2]!.cacheReadInputTokens).toBeLessThan(20_000)
  })

  it('survives a time no date can hold and a database without its settings table', async () => {
    const dir = writeAgentHostChat(root, chat({ turns: [{ requestId: 'req-1', at: 9e15, status: 2, model: 'grok-4.7', steps: [{ text: 'Done.', at: T0 + 1000 }] }] }))
    const db = new DatabaseSync(join(dir, 'session.sqlite'))
    db.exec('DROP TABLE ItemTable')
    db.close()
    expect((await parseAll()).map(c => c.timestamp)).toEqual([new Date(T0 + 1000).toISOString()])
  })

  it('links a helper chat to the chat that started it', () => {
    const dir = writeAgentHostChat(root, chat({ parent: FORK }))
    expect(hostSessionLineage(dir)).toEqual({ parentSessionId: FORK, role: 'child', evidence: 'provider-recorded' })
    expect(hostSessionLineage(writeAgentHostChat(root, chat({ id: FORK })))).toBeUndefined()
  })
})

describe('a chat copied from the older store', () => {
  const copied = { copiedAt: T0 + 100_000, contextTokens: 50_000 }

  it('adds nothing when it was not continued after the copy', async () => {
    writeOldStore(CHAT, ['req-1'], 30_000)
    const before = await (async () => { const calls = await parseAll(); return calls.length })()
    clearCursorWorkspaceMapCache()
    writeAgentHostChat(root, chat({ ...copied, turns: [{ requestId: 'req-1', model: 'grok-4.7', steps: [{ text: 'old answer' }] }] }))
    const after = await parseAll()
    expect(after).toHaveLength(before)
    expect(after.some(c => c.deduplicationKey.startsWith('cursor:host:'))).toBe(false)
  })

  it('counts only later turns, and only the context they added', async () => {
    writeOldStore(CHAT, ['req-1'], 30_000)
    writeAgentHostChat(root, chat({ ...copied, turns: [
      { requestId: 'req-1', model: 'grok-4.7', steps: [{ text: 'old answer' }] },
      { requestId: 'req-2', at: T0 + 200_000, model: 'grok-4.7', steps: [{ text: 'new answer', at: T0 + 201_000 }] },
    ] }))
    const hosted = (await parseAll()).filter(c => c.deduplicationKey.startsWith('cursor:host:'))
    expect(hosted.map(c => c.turnId)).toEqual(['req-2'])
    expect(hosted[0]!.inputTokens).toBeLessThan(50_000)
    expect(hosted[0]!.cacheReadInputTokens).toBeGreaterThan(0)
  })

  it('leaves its turns out of a fork of it, which carries no mark of the copy', async () => {
    writeOldStore(CHAT, ['req-1'], 30_000)
    const fork = forked()
    // Turns the app copied in may carry no time.
    for (const first of [fork.turns[0]!, { ...fork.turns[0]!, at: undefined, steps: [{ text: 'Done.' }] }]) {
      writeAgentHostChat(root, { ...fork, turns: [first, fork.turns[1]!] })
      const hosted = (await parseAll()).filter(c => c.deduplicationKey.startsWith('cursor:host:'))
      expect(hosted.map(c => c.turnId)).toEqual(['req-9'])
    }
  })

  it('is still read when the older store cannot be', async () => {
    writeFileSync(dbPath, 'not a database')
    writeAgentHostChat(root, chat({ ...copied, turns: [{ requestId: 'req-2', at: T0 + 200_000, model: 'grok-4.7', steps: [{ text: 'new answer', at: T0 + 201_000 }] }] }))
    expect((await parseAll()).filter(c => c.deduplicationKey.startsWith('cursor:host:'))).toHaveLength(1)
  })
})

describe('reading the store', () => {
  it('returns null for a folder without a usable root, and never throws on a broken one', () => {
    const dir = writeAgentHostChat(root, chat())
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId: CHAT, latestRootBlobIdHex: 'ab'.repeat(32) }))
    expect(readHostSession(dir)).toBeNull()
    writeFileSync(join(dir, 'meta.json'), '{')
    expect(readHostSession(dir)).toBeNull()
  })

  it('is read again when only meta.json changes', async () => {
    const dir = writeAgentHostChat(root, chat())
    const before = await fingerprintFile(join(dir, 'session.sqlite'))
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId: CHAT, title: 'Renamed' }))
    expect(await fingerprintFile(join(dir, 'session.sqlite'))).not.toEqual(before)
  })
})
