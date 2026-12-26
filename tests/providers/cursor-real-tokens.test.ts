import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { createRequire } from 'node:module'

import {
  createCursorProvider,
  clearCursorWorkspaceMapCache,
  cursorChatNames,
} from '../../src/providers/cursor.js'
import { isSqliteAvailable } from '../../src/sqlite.js'
import { getCodeburnCacheDir } from '../../src/cache-dir.js'
import { cursorCacheFileName, writeFirstSeen } from '../../src/cursor-cache.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

const requireForTest = createRequire(import.meta.url)

const sqlLog = vi.hoisted(() => [] as Array<{ sql: string; params: unknown[] }>)
vi.mock('../../src/sqlite.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/sqlite.js')>()
  return {
    ...mod,
    openDatabase: (...args: Parameters<typeof mod.openDatabase>) => {
      const db = mod.openDatabase(...args)
      return {
        query: (sql: string, params: unknown[] = []) => {
          sqlLog.push({ sql, params })
          return db.query(sql, params)
        },
        close: () => db.close(),
      } as ReturnType<typeof mod.openDatabase>
    },
  }
})
const requestIdLookups = () => sqlLog.filter(q => q.sql.includes("json_extract(value, '$.requestId') IN"))

const skipReason = isSqliteAvailable()
  ? null
  : 'node:sqlite not available — needs Node 22+; skipping'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'cursor-tokens-test-'))
  clearCursorWorkspaceMapCache()
  sqlLog.length = 0
})

afterEach(async () => {
  clearCursorWorkspaceMapCache()
  await rm(tmpDir, { recursive: true, force: true })
})

function buildDb(fn: (db: {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): void }
  close(): void
}) => void): string {
  const dbPath = join(tmpDir, 'state.vscdb')
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)')
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)')
  fn(db)
  db.close()
  return dbPath
}

function insertBubble(db: {
  prepare(sql: string): { run(...params: unknown[]): void }
}, opts: {
  composerId: string
  bubbleUuid: string
  type: 1 | 2
  text: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  createdAt?: string
  requestId?: string
  codeBlocks?: string
}): void {
  const key = `bubbleId:${opts.composerId}:${opts.bubbleUuid}`
  const value = JSON.stringify({
    type: opts.type,
    conversationId: '',
    createdAt: opts.createdAt ?? new Date().toISOString(),
    tokenCount: {
      inputTokens: opts.inputTokens ?? 0,
      outputTokens: opts.outputTokens ?? 0,
    },
    modelInfo: opts.model ? { modelName: opts.model } : undefined,
    text: opts.text,
    codeBlocks: opts.codeBlocks ?? '[]',
    requestId: opts.requestId,
  })
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value)
}

function insertComposerData(db: {
  prepare(sql: string): { run(...params: unknown[]): void }
}, opts: {
  composerId: string
  totalUsedTokens?: number | null
  contextTokensUsed?: number | null
  createdAt?: number
}): void {
  const key = `composerData:${opts.composerId}`
  const breakdown = opts.totalUsedTokens !== undefined
    ? { totalUsedTokens: opts.totalUsedTokens }
    : {}
  const value = JSON.stringify({
    promptTokenBreakdown: breakdown,
    contextTokensUsed: opts.contextTokensUsed ?? undefined,
    createdAt: opts.createdAt ?? undefined,
  })
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value)
}

function insertAgentKv(db: {
  prepare(sql: string): { run(...params: unknown[]): void }
}, opts: {
  blobId: string
  role: string
  content: unknown
  requestId?: string
}): void {
  const key = `agentKv:blob:${opts.blobId}`
  const value = JSON.stringify({
    role: opts.role,
    content: opts.content,
    providerOptions: opts.requestId
      ? { cursor: { requestId: opts.requestId } }
      : undefined,
  })
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value)
}

function insertAgentKvStreams(db: {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): void }
}, prefix: string, count: number): void {
  const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  db.exec('BEGIN')
  for (let i = 0; i < count; i++) {
    insert.run(`agentKv:blob:${prefix}-${i}`, JSON.stringify({
      role: 'user',
      content: 'run the export',
      providerOptions: { cursor: { requestId: `${prefix}-${i}` } },
    }))
  }
  db.exec('COMMIT')
}

// Cursor's prompt timestamp tag for the minute `ms` falls in, written at UTC`offsetHours`.
function promptTag(ms: number, offsetHours: number | null): string {
  const d = new Date(ms + (offsetHours ?? 0) * 3_600_000)
  const pick = offsetHours === null
    ? { wd: new Date(ms).getDay(), mo: new Date(ms).getMonth(), day: new Date(ms).getDate(), y: new Date(ms).getFullYear(), h: new Date(ms).getHours(), mi: new Date(ms).getMinutes() }
    : { wd: d.getUTCDay(), mo: d.getUTCMonth(), day: d.getUTCDate(), y: d.getUTCFullYear(), h: d.getUTCHours(), mi: d.getUTCMinutes() }
  const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][pick.wd]
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][pick.mo]
  const zone = offsetHours === null ? '' : ` (UTC${offsetHours >= 0 ? '+' : ''}${offsetHours})`
  return `<timestamp>${wd}, ${mo} ${pick.day}, ${pick.y}, ${pick.h % 12 || 12}:${String(pick.mi).padStart(2, '0')} ${pick.h < 12 ? 'AM' : 'PM'}${zone}</timestamp>`
}

const minuteAgo = (days: number): number => Math.floor((Date.now() - days * 864e5) / 60_000) * 60_000

async function collectCalls(provider: ReturnType<typeof createCursorProvider>, dbPath: string): Promise<ParsedProviderCall[]> {
  const source = { path: dbPath, project: 'test', provider: 'cursor' as const }
  const calls: ParsedProviderCall[] = []
  for await (const call of provider.createSessionParser(source, new Set()).parse()) {
    calls.push(call)
  }
  return calls
}

describe.skipIf(skipReason !== null)('cursor real context tokens (#575)', () => {
  it('credits composerData.promptTokenBreakdown.totalUsedTokens as input', async () => {
    const composerId = 'aaaa1111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 50000 })
      insertBubble(db, {
        composerId, bubbleUuid: 'b1', type: 1, text: 'user prompt',
        inputTokens: 0, outputTokens: 0,
      })
      insertBubble(db, {
        composerId, bubbleUuid: 'b2', type: 2, text: 'assistant reply',
        model: 'claude-4.6-sonnet', inputTokens: 0, outputTokens: 0,
      })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens === 50000)
    expect(credited).toBeDefined()
    expect(credited!.deduplicationKey).toBe(`cursor:composer-input:${composerId}`)
    expect(credited!.costIsEstimated).toBe(true)
  })

  it('credits real input tokens once per conversation, not per bubble', async () => {
    const composerId = 'bbbb1111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 30000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'turn 1' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'reply 1', model: 'gpt-5' })
      insertBubble(db, { composerId, bubbleUuid: 'b3', type: 1, text: 'turn 2' })
      insertBubble(db, { composerId, bubbleUuid: 'b4', type: 2, text: 'reply 2', model: 'gpt-5' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.filter(c => c.inputTokens === 30000)
    expect(credited.length).toBe(1)
    // The metered conversation's user-bubble text must not be counted on top.
    const inputTotal = calls.reduce((s, c) => s + c.inputTokens, 0)
    expect(inputTotal).toBe(30000)
  })

  it('anchors the conversation record to composerData.createdAt, independent of the parse window', async () => {
    const composerId = 'ab121111-2222-3333-4444-555566667777'
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 20000, createdAt: startMs })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'later turn' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens === 20000)
    expect(credited).toBeDefined()
    expect(credited!.timestamp).toBe(new Date(startMs).toISOString())
  })

  it('falls back to text estimation when no composerData exists', async () => {
    const composerId = 'cccc1111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertBubble(db, {
        composerId, bubbleUuid: 'b1', type: 1, text: 'hello world this is a test',
      })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const userCall = calls.find(c => c.inputTokens > 0)
    expect(userCall).toBeDefined()
    expect(userCall!.inputTokens).toBe(Math.ceil('hello world this is a test'.length / 4))
  })

  it('uses contextTokensUsed when totalUsedTokens is null', async () => {
    const composerId = 'dddd1111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: null, contextTokensUsed: 42000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'reply', model: 'gpt-5' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens === 42000)
    expect(credited).toBeDefined()
  })

  it('uses contextTokensUsed when totalUsedTokens is present but zero', async () => {
    const composerId = 'de001111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 0, contextTokensUsed: 42000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens === 42000)
    expect(credited).toBeDefined()
  })

  it('skips the meter when any bubble carries real tokenCounts', async () => {
    const composerId = 'ef001111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 80000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt', inputTokens: 6000 })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'reply', model: 'gpt-5', outputTokens: 900 })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    // Real per-bubble counts are authoritative; the snapshot must not stack.
    expect(calls.find(c => c.inputTokens === 80000)).toBeUndefined()
    const inputTotal = calls.reduce((s, c) => s + c.inputTokens, 0)
    expect(inputTotal).toBe(6000)
  })

  it('attributes aggregated agentKv tools once, with canonical Bash names', async () => {
    const composerId = 'eeee1111-2222-3333-4444-555566667777'
    const requestId = 'req-001'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 10000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'do stuff', requestId })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'doing stuff', model: 'gpt-5' })
      insertBubble(db, { composerId, bubbleUuid: 'b3', type: 1, text: 'do more stuff', requestId: 'req-002' })
      insertBubble(db, { composerId, bubbleUuid: 'b4', type: 2, text: 'doing more stuff', model: 'gpt-5' })
      insertAgentKv(db, {
        blobId: 'akv-1', role: 'user',
        content: [{ type: 'text', text: 'do stuff' }],
        requestId,
      })
      insertAgentKv(db, {
        blobId: 'akv-2', role: 'assistant',
        content: [
          { type: 'tool-call', toolName: 'Read', args: {} },
          { type: 'tool-call', toolName: 'Shell', args: { command: 'npm test' } },
        ],
      })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const callWithTools = calls.find(c => c.tools.length > 0)
    expect(callWithTools).toBeDefined()
    expect(callWithTools!.tools).toContain('Read')
    expect(callWithTools!.tools).toContain('Bash')
    expect(callWithTools!.bashCommands).toContain('npm')

    const allTools = calls.flatMap(c => c.tools)
    const allBashCommands = calls.flatMap(c => c.bashCommands)
    expect(allTools.filter(t => t === 'Read').length).toBe(1)
    expect(allTools.filter(t => t === 'Bash').length).toBe(1)
    expect(allBashCommands.filter(cmd => cmd === 'npm').length).toBe(1)
  })

  it('uses conversation model for pricing the conversation record', async () => {
    const composerId = 'ffff1111-2222-3333-4444-555566667777'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 100000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt' })
      insertBubble(db, {
        composerId, bubbleUuid: 'b2', type: 2, text: 'reply',
        model: 'claude-4.5-opus-high-thinking',
      })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const creditedCall = calls.find(c => c.inputTokens === 100000)
    expect(creditedCall).toBeDefined()
    expect(creditedCall!.model).toBe('claude-4.5-opus-high-thinking')
  })

  it('estimates input from the agent stream when a non-Composer turn has empty bubble text', async () => {
    const composerId = '99990000-1111-2222-3333-444455556666'
    const requestId = 'req-gpt-1'
    const prompt = '<user_info>OS: darwin</user_info> refactor the auth module and add tests'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: '', requestId })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'done', model: 'gpt-5' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: prompt, requestId })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens > 0)
    expect(credited).toBeDefined()
    expect(credited!.inputTokens).toBe(Math.ceil(prompt.length / 4))
  })

  it('counts tool and system stream rows as context for meterless sessions', async () => {
    const composerId = '77770000-1111-2222-3333-444455556666'
    const requestId = 'req-gpt-2'
    const prompt = 'summarize the repo'
    const toolResult = 'x'.repeat(4000)
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: '', requestId })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'done', model: 'gpt-5' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: prompt, requestId })
      insertAgentKv(db, { blobId: 'akv-2', role: 'tool', content: [{ type: 'text', text: toolResult }] })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const credited = calls.find(c => c.inputTokens > 0)
    expect(credited).toBeDefined()
    expect(credited!.inputTokens).toBe(Math.ceil((prompt.length + toolResult.length) / 4))
  })

  it('does not double count turns that also have bubble text in stream-estimated conversations', async () => {
    const composerId = '66660000-1111-2222-3333-444455556666'
    const requestId = 'req-gpt-3'
    const streamPrompt = 'the full prompt with injected context'
    const dbPath = buildDb((db) => {
      // Turn 1 has visible bubble text; turn 2's lives only in the stream.
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'visible text', requestId })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 1, text: '' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: streamPrompt, requestId })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const inputTotal = calls.reduce((s, c) => s + c.inputTokens, 0)
    expect(inputTotal).toBe(Math.ceil(streamPrompt.length / 4))
  })

  it('emits sessions recorded only in the agent stream', async () => {
    const requestId = 'req-headless-1'
    const prompt = 'run the nightly data export'
    const reply = 'export completed with 3 warnings'
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: prompt, requestId })
      insertAgentKv(db, { blobId: 'akv-2', role: 'assistant', content: [{ type: 'text', text: reply }] })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const session = calls.find(c => c.deduplicationKey === `cursor:agentKv:${requestId}`)
    expect(session).toBeDefined()
    expect(session!.inputTokens).toBe(Math.ceil(prompt.length / 4))
    expect(session!.outputTokens).toBe(Math.ceil(reply.length / 4))
  })

  it('keeps the agent stream when another agentKv value is not valid JSON, and reports the skipped row', async () => {
    const composerId = '44443333-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'do stuff', requestId: 'req-joined' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'done', model: 'gpt-5' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'do stuff', requestId: 'req-joined' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'assistant', content: [{ type: 'tool-call', toolName: 'Shell', args: { command: 'npm test' } }] })
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('agentKv:blob:jsonl', '{"kind":"a"}\n{"kind":"b"}\n')
      insertAgentKv(db, { blobId: 'akv-3', role: 'user', content: 'run the export', requestId: 'req-alone' })
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
        'agentKv:blob:json5',
        "{role: 'user', content: 'run the json5 export', providerOptions: {cursor: {requestId: 'req-json5'}},}",
      )
    })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.flatMap(c => c.bashCommands)).toEqual(['npm'])
    expect(calls.some(c => c.deduplicationKey === 'cursor:agentKv:req-alone')).toBe(true)
    expect(calls.find(c => c.deduplicationKey === 'cursor:agentKv:req-json5')?.inputTokens).toBe(Math.ceil('run the json5 export'.length / 4))
    expect(stderr.mock.calls.map(c => String(c[0]))).toContain('codeburn: skipped 1 unreadable Cursor entries\n')
    stderr.mockRestore()
  })

  it('keeps the other conversations when a bubble or composer value is not valid JSON', async () => {
    const composerId = '44444444-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 10000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'reply', model: 'gpt-5' })
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      insert.run(`bubbleId:${composerId}:broken`, '{"type":2,')
      insert.run('composerData:44445555-1111-2222-3333-444455556666', '{"createdAt":')
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'run the export', requestId: 'req-alone' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey === `cursor:composer-input:${composerId}`)?.inputTokens).toBe(10000)
    expect(calls.some(c => c.deduplicationKey.endsWith(':b2'))).toBe(true)
    expect(calls.some(c => c.deduplicationKey === 'cursor:agentKv:req-alone')).toBe(true)
  })

  it('skips a structurally malformed JSONB bubble and composer value and keeps the rest', async () => {
    const composerId = '44449999-1111-2222-3333-444455556666'
    const malformedJsonb = Buffer.from([0x2c, 0x17, 0x61])
    const dbPath = buildDb((db) => {
      insertComposerData(db, { composerId, totalUsedTokens: 10000 })
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'reply', model: 'gpt-5' })
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      insert.run(`bubbleId:${composerId}:badjsonb`, malformedJsonb)
      insert.run('composerData:4444aaaa-1111-2222-3333-444455556666', malformedJsonb)
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey === `cursor:composer-input:${composerId}`)?.inputTokens).toBe(10000)
    expect(calls.some(c => c.deduplicationKey.endsWith(':b2'))).toBe(true)
    expect(calls.some(c => c.deduplicationKey.endsWith(':badjsonb'))).toBe(false)
  })

  it('reads a bubble stored as JSONB', async () => {
    const composerId = '44446666-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, jsonb(?))').run(
        `bubbleId:${composerId}:jb`,
        JSON.stringify({ type: 2, createdAt: new Date().toISOString(), text: 'jsonb reply', modelInfo: { modelName: 'gpt-5' } }),
      )
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey.endsWith(':jb'))?.outputTokens).toBe(Math.ceil('jsonb reply'.length / 4))
  })

  it('still finds an agent-only stream\'s old bubble when another bubble is not valid JSON', async () => {
    const oldAt = new Date(Date.now() - 240 * 864e5).toISOString()
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId: '44447777-1111-2222-3333-444455556666', bubbleUuid: 'b1', type: 1, text: 'old prompt', createdAt: oldAt, requestId: 'req-old-beside-broken' })
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('bubbleId:44447777-1111-2222-3333-444455556666:broken', '{"type":2,')
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'x'.repeat(4_000), requestId: 'req-old-beside-broken' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(requestIdLookups().map(q => q.params)).toEqual([['req-old-beside-broken']])
    expect(calls).toEqual([])
  })

  it('pages bubbles past one that is not valid JSON', async () => {
    const composerId = '44448888-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 2, text: 'first reply', model: 'gpt-5' })
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`bubbleId:${composerId}:broken`, '{"type":2,')
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'second reply', model: 'gpt-5' })
    })
    process.env['CODEBURN_CURSOR_MAX_BUBBLES'] = '2'

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.map(c => c.deduplicationKey.split(':').pop()).sort()).toEqual(['b1', 'b2'])
  })

  it('dates an agent-only stream from its prompt timestamp tag, with or without a zone', async () => {
    const at = minuteAgo(30)
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: [{ type: 'text', text: promptTag(at, -7) }, { type: 'text', text: 'run the export' }], requestId: 'req-tagged' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'user', content: [{ type: 'text', text: promptTag(at, null) }, { type: 'text', text: 'run it locally' }], requestId: 'req-local' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stamp = (id: string) => calls.find(c => c.deduplicationKey === `cursor:agentKv:${id}`)?.timestamp
    expect(stamp('req-tagged')).toBe(new Date(at).toISOString())
    expect(stamp('req-local')).toBe(new Date(at).toISOString())
  })

  it('ignores a prompt timestamp with an impossible date or offset and falls through to the next rule', async () => {
    const conversationAt = minuteAgo(9)
    const dbPath = buildDb((db) => {
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
        'composerData:4444eeee-1111-2222-3333-444455556666',
        JSON.stringify({ createdAt: conversationAt, latestChatGenerationUUID: 'req-feb-30' }),
      )
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: [{ type: 'text', text: '<timestamp>Monday, Feb 30, 2026, 9:41 PM (UTC-8)</timestamp>' }, { type: 'text', text: 'run it' }], requestId: 'req-feb-30' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'user', content: [{ type: 'text', text: '<timestamp>Monday, Feb 2, 2026, 9:41 PM (UTC+99:99)</timestamp>' }, { type: 'text', text: 'run it' }], requestId: 'req-bad-zone' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stamp = (id: string) => calls.find(c => c.deduplicationKey === `cursor:agentKv:${id}`)?.timestamp
    expect(stamp('req-feb-30')).toBe(new Date(conversationAt).toISOString())
    expect(stamp('req-bad-zone')).toBe(new Date(statSync(dbPath).mtimeMs).toISOString())
  })

  it('drops an agent-only stream whose prompt timestamp predates the lookback', async () => {
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: [{ type: 'text', text: promptTag(minuteAgo(240), -8) }, { type: 'text', text: 'old export' }], requestId: 'req-feb' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls).toEqual([])
    const sidecar = join(getCodeburnCacheDir(), 'cursor-first-seen.json')
    expect(existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf-8'))['req-feb'] : undefined).toBeUndefined()
  })

  it('prefers the prompt timestamp over a recorded first-seen stamp', async () => {
    const at = minuteAgo(20)
    await writeFirstSeen(new Map([['req-restamped', new Date(minuteAgo(1)).toISOString()]]))
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: [{ type: 'text', text: promptTag(at, 2) }, { type: 'text', text: 'run the export' }], requestId: 'req-restamped' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey === 'cursor:agentKv:req-restamped')?.timestamp).toBe(new Date(at).toISOString())
  })

  it('dates an untagged agent-only stream from the conversation that names it', async () => {
    const latestAt = minuteAgo(12)
    const subagentAt = minuteAgo(11)
    const dbPath = buildDb((db) => {
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      insert.run('composerData:4444bbbb-1111-2222-3333-444455556666', JSON.stringify({ createdAt: latestAt, latestChatGenerationUUID: 'req-latest' }))
      insert.run('composerData:4444cccc-1111-2222-3333-444455556666', JSON.stringify({ createdAt: subagentAt, subagentInfo: { parentRequestId: 'req-parent' } }))
      insert.run('composerData:4444dddd-1111-2222-3333-444455556666', JSON.stringify({ createdAt: minuteAgo(250), latestChatGenerationUUID: 'req-old-conversation' }))
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'run the export', requestId: 'req-latest' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'user', content: 'review the plan', requestId: 'req-parent' })
      insertAgentKv(db, { blobId: 'akv-3', role: 'user', content: 'old export', requestId: 'req-old-conversation' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stamp = (id: string) => calls.find(c => c.deduplicationKey === `cursor:agentKv:${id}`)?.timestamp
    expect(stamp('req-latest')).toBe(new Date(latestAt).toISOString())
    expect(stamp('req-parent')).toBe(new Date(subagentAt).toISOString())
    expect(stamp('req-old-conversation')).toBeUndefined()
  })

  it('dates an untagged agent-only stream between two dated requests of the same day, and not across days', async () => {
    const morning = minuteAgo(15)
    const evening = morning + 3 * 3_600_000
    const sameDay = new Date(morning).toDateString() === new Date(evening).toDateString()
    const nextDay = minuteAgo(14)
    const dbPath = buildDb((db) => {
      const tagged = (blobId: string, at: number, requestId: string) =>
        insertAgentKv(db, { blobId, role: 'user', content: [{ type: 'text', text: promptTag(at, 0) }, { type: 'text', text: 'tagged prompt' }], requestId })
      tagged('akv-1', morning, 'req-before')
      insertAgentKv(db, { blobId: 'akv-2', role: 'user', content: 'untagged between', requestId: 'req-between' })
      tagged('akv-3', sameDay ? evening : morning, 'req-after')
      insertAgentKv(db, { blobId: 'akv-4', role: 'user', content: 'untagged across days', requestId: 'req-across' })
      tagged('akv-5', nextDay, 'req-next-day')
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stamp = (id: string) => calls.find(c => c.deduplicationKey === `cursor:agentKv:${id}`)?.timestamp
    expect(stamp('req-between')).toBe(new Date(morning).toISOString())
    expect(stamp('req-across')).toBe(new Date(statSync(dbPath).mtimeMs).toISOString())
  })

  it('does not bill the stream of a conversation older than the lookback as a new session', async () => {
    const composerId = '44440000-1111-2222-3333-444455556666'
    const requestId = 'req-old'
    const oldAt = new Date(Date.now() - 240 * 864e5).toISOString()
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'old prompt', createdAt: oldAt, requestId })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'old reply', model: 'gpt-5', createdAt: oldAt, requestId })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'x'.repeat(40_000), requestId })
      insertAgentKv(db, { blobId: 'akv-2', role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(4_000) }] })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls).toEqual([])
    expect(requestIdLookups().map(q => q.params)).toEqual([[requestId]])
  })

  it('bills a recent stream whose bubbles the scan budget cut, at its bubble\'s time', async () => {
    const cutAt = new Date(Date.now() - 2 * 864e5).toISOString()
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId: '44441111-1111-2222-3333-444455556666', bubbleUuid: 'b1', type: 1, text: 'cut prompt', createdAt: cutAt, requestId: 'req-cut' })
      insertBubble(db, { composerId: '44442222-1111-2222-3333-444455556666', bubbleUuid: 'b2', type: 2, text: 'kept reply', model: 'gpt-5' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'cut prompt with context', requestId: 'req-cut' })
    })
    process.env['CODEBURN_CURSOR_MAX_BUBBLES'] = '1'

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const cut = calls.filter(c => c.deduplicationKey === 'cursor:agentKv:req-cut')
    expect(cut.map(c => [c.timestamp, c.inputTokens])).toEqual([[cutAt, Math.ceil('cut prompt with context'.length / 4)]])
    expect(calls.some(c => c.deduplicationKey.endsWith(':b1'))).toBe(false)
  })

  it('bills an agent-only stream whose only bubble has no createdAt, at the first-seen time', async () => {
    const requestId = 'req-undated'
    const dbPath = buildDb((db) => {
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
        'bubbleId:55551111-1111-2222-3333-444455556666:b1',
        JSON.stringify({ type: 1, text: 'undated prompt', requestId }),
      )
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'undated prompt with context', requestId })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stream = calls.filter(c => c.deduplicationKey === `cursor:agentKv:${requestId}`)
    expect(stream.map(c => c.timestamp)).toEqual([new Date(statSync(dbPath).mtimeMs).toISOString()])
  })

  it('times a budget-cut stream by its newest bubble when the request also has an old one', async () => {
    const recentAt = new Date(Date.now() - 2 * 864e5).toISOString()
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId: '66661111-1111-2222-3333-444455556666', bubbleUuid: 'b1', type: 1, text: 'recent', createdAt: recentAt, requestId: 'req-x' })
      insertBubble(db, { composerId: '66661111-1111-2222-3333-444455556666', bubbleUuid: 'b0', type: 1, text: 'old', createdAt: new Date(Date.now() - 240 * 864e5).toISOString(), requestId: 'req-x' })
      insertBubble(db, { composerId: '66662222-1111-2222-3333-444455556666', bubbleUuid: 'b2', type: 2, text: 'kept reply', model: 'gpt-5' })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'recent prompt with context', requestId: 'req-x' })
    })
    process.env['CODEBURN_CURSOR_MAX_BUBBLES'] = '1'

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.filter(c => c.deduplicationKey === 'cursor:agentKv:req-x').map(c => c.timestamp)).toEqual([recentAt])
  })

  it('treats a numeric or unparseable bubble createdAt as undated', async () => {
    const dbPath = buildDb((db) => {
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      insert.run('bubbleId:88881111-1111-2222-3333-444455556666:b1', JSON.stringify({ type: 1, text: 'numeric', createdAt: 1759276800000, requestId: 'req-num' }))
      insert.run('bubbleId:88882222-1111-2222-3333-444455556666:b1', JSON.stringify({ type: 1, text: 'garbage', createdAt: '--:--', requestId: 'req-junk' }))
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'numeric stream', requestId: 'req-num' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'user', content: 'garbage stream', requestId: 'req-junk' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const mtime = new Date(statSync(dbPath).mtimeMs).toISOString()
    for (const key of ['cursor:agentKv:req-num', 'cursor:agentKv:req-junk']) {
      expect(calls.filter(c => c.deduplicationKey === key).map(c => c.timestamp)).toEqual([mtime])
    }
  })

  it('binds at most 900 request ids per lookup', async () => {
    const dbPath = buildDb((db) => {
      insertAgentKvStreams(db, 'req-bg', 901)
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.length).toBe(901)
    expect(requestIdLookups().map(q => q.params.length)).toEqual([900, 1])
  })

  it('caps the lookup at ten chunks and resolves ids past the cap on the next parse', async () => {
    const dbPath = buildDb((db) => {
      insertAgentKvStreams(db, 'req-cap', 9000)
      insertBubble(db, { composerId: '77771111-1111-2222-3333-444455556666', bubbleUuid: 'b1', type: 1, text: 'old', createdAt: new Date(Date.now() - 240 * 864e5).toISOString(), requestId: 'req-over' })
      insertAgentKv(db, { blobId: 'akv-over', role: 'user', content: 'past the cap', requestId: 'req-over' })
    })

    const first = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(requestIdLookups().length).toBe(10)
    expect(requestIdLookups().some(q => q.params.includes('req-over'))).toBe(false)
    expect(first.length).toBe(9000)
    expect(first.some(c => c.deduplicationKey === 'cursor:agentKv:req-over')).toBe(false)
    expect(readFileSync(join(getCodeburnCacheDir(), 'cursor-first-seen.json'), 'utf-8')).not.toContain('req-over')

    sqlLog.length = 0
    const second = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(requestIdLookups().map(q => q.params)).toEqual([['req-over']])
    expect(second.length).toBe(9000)
    expect(second.some(c => c.deduplicationKey === 'cursor:agentKv:req-over')).toBe(false)
    expect(second.map(c => c.timestamp)).toEqual(first.map(c => c.timestamp))
  })

  it('re-parses an unchanged DB once when it holds results an older build stored with ids past the cap', async () => {
    const dbPath = buildDb((db) => {
      insertAgentKvStreams(db, 'req-legacy', 9000)
      insertAgentKv(db, { blobId: 'akv-legacy-late', role: 'user', content: 'a real agent-only request', requestId: 'req-zz-legacy' })
    })
    const fp = statSync(dbPath)
    writeFileSync(join(getCodeburnCacheDir(), cursorCacheFileName(8)), JSON.stringify({
      version: 8, dbPath: resolve(dbPath), dbMtimeMs: fp.mtimeMs, dbSizeBytes: fp.size, lookbackFloor: '1970-01-01T00:00:00.000Z', calls: [],
    }))

    const stamp = new Date(fp.mtimeMs).toISOString()
    await writeFirstSeen(new Map(Array.from({ length: 9000 }, (_, i) => [`req-legacy-${i}`, stamp])))

    const reparsed = await collectCalls(createCursorProvider(dbPath), dbPath)
    expect(requestIdLookups().map(q => q.params)).toEqual([['req-zz-legacy']])
    expect(reparsed.length).toBe(9001)
    sqlLog.length = 0
    expect((await collectCalls(createCursorProvider(dbPath), dbPath)).length).toBe(9001)
    expect(sqlLog).toEqual([])
  })

  it('re-reads an unchanged DB once when v9 results hold shell commands split the old way, leaving calls, tokens and cost as they were', async () => {
    const composerId = '55550000-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'do stuff', requestId: 'req-nl' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'done', model: 'gpt-5', inputTokens: 120, outputTokens: 80 })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'do stuff', requestId: 'req-nl' })
      insertAgentKv(db, { blobId: 'akv-2', role: 'assistant', content: [{ type: 'tool-call', toolName: 'Shell', args: { command: 'npm test\ngit status' } }] })
    })
    const fresh = await collectCalls(createCursorProvider(dbPath), dbPath)
    expect(fresh.flatMap(c => c.bashCommands)).toEqual(['npm', 'git'])

    rmSync(join(getCodeburnCacheDir(), cursorCacheFileName()))
    const fp = statSync(dbPath)
    const stale = fresh.map(c => ({ ...c, bashCommands: c.bashCommands.length ? ['npm'] : [] }))
    writeFileSync(join(getCodeburnCacheDir(), 'cursor-results.v9.json'), JSON.stringify({
      version: 9, dbPath: resolve(dbPath), dbMtimeMs: fp.mtimeMs, dbSizeBytes: fp.size, lookbackFloor: '1970-01-01T00:00:00.000Z', calls: stale,
    }))

    const reread = await collectCalls(createCursorProvider(dbPath), dbPath)
    expect(reread.flatMap(c => c.bashCommands)).toEqual(['npm', 'git'])
    expect(reread.map(({ bashCommands: _, ...rest }) => rest)).toEqual(fresh.map(({ bashCommands: _, ...rest }) => rest))
  })

  it('bills an agent-only stream past the lookup cap on the next parse of an unchanged DB', async () => {
    const dbPath = buildDb((db) => {
      insertAgentKvStreams(db, 'req-unbilled', 9000)
      insertAgentKv(db, { blobId: 'akv-late', role: 'user', content: 'a real agent-only request', requestId: 'req-zz-late' })
    })
    const mtime = new Date(statSync(dbPath).mtimeMs).toISOString()
    const parser = () => createCursorProvider(dbPath).createSessionParser({ path: dbPath, project: 'test', provider: 'cursor' }, new Set())

    const first = parser()
    const firstCalls: ParsedProviderCall[] = []
    for await (const call of first.parse()) firstCalls.push(call)
    expect(firstCalls.some(c => c.deduplicationKey === 'cursor:agentKv:req-zz-late')).toBe(false)
    expect(first.incomplete?.()).toBe(true)

    const second = parser()
    const secondCalls: ParsedProviderCall[] = []
    for await (const call of second.parse()) secondCalls.push(call)
    expect(secondCalls.length).toBe(9001)
    expect(secondCalls.filter(c => c.deduplicationKey === 'cursor:agentKv:req-zz-late').map(c => c.timestamp)).toEqual([mtime])
    expect(second.incomplete?.()).toBe(false)

    sqlLog.length = 0
    expect((await collectCalls(createCursorProvider(dbPath), dbPath)).length).toBe(9001)
    expect(sqlLog).toEqual([])
  })

  it('skips the request-id lookup when every stream joins a scanned bubble', async () => {
    const composerId = '22220000-1111-2222-3333-444455556666'
    const requestId = 'req-joined'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'prompt', requestId })
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'prompt', requestId })
    })

    await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(sqlLog.length).toBeGreaterThan(0)
    expect(requestIdLookups()).toEqual([])
  })

  it('keeps an agent-only session on the time it was first seen after the DB changes and the result cache is cleared', async () => {
    const requestId = 'req-headless-2'
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'run the export', requestId })
      insertAgentKv(db, { blobId: 'akv-2', role: 'assistant', content: [{ type: 'text', text: 'done' }] })
    })
    const firstSeen = new Date(Date.now() - 3 * 864e5)
    utimesSync(dbPath, firstSeen, firstSeen)

    const first = await collectCalls(createCursorProvider(dbPath), dbPath)
    utimesSync(dbPath, new Date(), new Date())
    rmSync(join(getCodeburnCacheDir(), cursorCacheFileName()))
    const second = await collectCalls(createCursorProvider(dbPath), dbPath)

    const key = `cursor:agentKv:${requestId}`
    const firstStamps = first.filter(c => c.deduplicationKey === key).map(c => c.timestamp)
    const recorded = JSON.parse(readFileSync(join(getCodeburnCacheDir(), 'cursor-first-seen.json'), 'utf-8'))[requestId]
    expect(firstStamps).toEqual([recorded])
    expect(Date.parse(recorded)).toBeLessThan(Date.now() - 864e5)
    expect(second.filter(c => c.deduplicationKey === key).map(c => c.timestamp)).toEqual([recorded])
  })

  it('stamps an agent-only session at the DB mtime when its recorded first-seen value is garbage', async () => {
    const requestId = 'req-headless-3'
    const dbPath = buildDb((db) => {
      insertAgentKv(db, { blobId: 'akv-1', role: 'user', content: 'run the export', requestId })
    })
    mkdirSync(getCodeburnCacheDir(), { recursive: true })
    writeFileSync(join(getCodeburnCacheDir(), 'cursor-first-seen.json'), JSON.stringify({ [requestId]: 'garbage' }))

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const stamp = calls.find(c => c.deduplicationKey === `cursor:agentKv:${requestId}`)!.timestamp
    expect(stamp).toBe(new Date(statSync(dbPath).mtimeMs).toISOString())
  })

  it('pairs each assistant reply with its own turn\'s user question', async () => {
    const composerId = '55550000-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: 'first question' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'first reply', model: 'gpt-5' })
      insertBubble(db, { composerId, bubbleUuid: 'b3', type: 1, text: 'second question' })
      insertBubble(db, { composerId, bubbleUuid: 'b4', type: 2, text: 'second reply', model: 'gpt-5' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    const firstReply = calls.find(c => c.userMessage.includes('first reply'))
    const secondReply = calls.find(c => c.userMessage.includes('second reply'))
    expect(firstReply).toBeDefined()
    expect(secondReply).toBeDefined()
    expect(firstReply!.userMessage).toContain('first question')
    expect(secondReply!.userMessage).toContain('second question')
  })

  it('does not pair a reply with a user bubble that has no createdAt', async () => {
    const composerId = '33330000-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
        `bubbleId:${composerId}:u0`,
        JSON.stringify({ type: 1, text: 'stale draft' }),
      )
      insertBubble(db, { composerId, bubbleUuid: 'u1', type: 1, text: 'fix the failing login test' })
      insertBubble(db, { composerId, bubbleUuid: 'a1', type: 2, text: 'patched auth.ts', model: 'gpt-5' })
      insertBubble(db, { composerId, bubbleUuid: 'u2', type: 1, text: 'now run it' })
      insertBubble(db, { composerId, bubbleUuid: 'a2', type: 2, text: 'tests pass', model: 'gpt-5' })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey.endsWith(':a1'))!.userMessage).toBe('fix the failing login test patched auth.ts')
    expect(calls.find(c => c.deduplicationKey.endsWith(':a2'))!.userMessage).toBe('now run it tests pass')
  })

  it('keeps later turns on their own prompts when the scan budget cuts a turn\'s user bubble', async () => {
    const composerId = '11110000-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'u1', type: 1, text: 'first prompt' })
      insertBubble(db, { composerId, bubbleUuid: 'a1', type: 2, text: 'first reply', model: 'gpt-5' })
      insertBubble(db, { composerId, bubbleUuid: 'u2', type: 1, text: 'second prompt' })
      insertBubble(db, { composerId, bubbleUuid: 'a2', type: 2, text: 'second reply', model: 'gpt-5' })
    })
    process.env['CODEBURN_CURSOR_MAX_BUBBLES'] = '3'

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    expect(calls.find(c => c.deduplicationKey.endsWith(':u1'))).toBeUndefined()
    expect(calls.find(c => c.deduplicationKey.endsWith(':a1'))!.userMessage).toBe('first reply')
    expect(calls.find(c => c.deduplicationKey.endsWith(':a2'))!.userMessage).toBe('second prompt second reply')
  })

  it('gives a user bubble with null or missing text an empty prompt and leaves later turns alone', async () => {
    const composerId = '99991111-1111-2222-3333-444455556666'
    const t = (m: number) => new Date(Date.now() - 864e5 + m * 1000).toISOString()
    const dbPath = buildDb((db) => {
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      insert.run(`bubbleId:${composerId}:u1`, JSON.stringify({ type: 1, createdAt: t(1), text: null }))
      insertBubble(db, { composerId, bubbleUuid: 'a1', type: 2, text: 'reply one', model: 'gpt-5', createdAt: t(2) })
      insert.run(`bubbleId:${composerId}:u2`, JSON.stringify({ type: 1, createdAt: t(3) }))
      insertBubble(db, { composerId, bubbleUuid: 'a2', type: 2, text: 'reply two', model: 'gpt-5', createdAt: t(4) })
      insertBubble(db, { composerId, bubbleUuid: 'u3', type: 1, text: 'third prompt', createdAt: t(5) })
      insertBubble(db, { composerId, bubbleUuid: 'a3', type: 2, text: 'reply three', model: 'gpt-5', createdAt: t(6) })
    })

    const calls = await collectCalls(createCursorProvider(dbPath), dbPath)

    const prompt = (id: string) => calls.find(c => c.deduplicationKey.endsWith(`:${id}`))!.userMessage
    expect(prompt('a1')).toBe('reply one')
    expect(prompt('a2')).toBe('reply two')
    expect(prompt('a3')).toBe('third prompt reply three')
  })

  it('does not fabricate input when an empty-text turn has no agent stream', async () => {
    const composerId = '88880000-1111-2222-3333-444455556666'
    const dbPath = buildDb((db) => {
      insertBubble(db, { composerId, bubbleUuid: 'b1', type: 1, text: '' })
      insertBubble(db, { composerId, bubbleUuid: 'b2', type: 2, text: 'done', model: 'gpt-5' })
    })

    const provider = createCursorProvider(dbPath)
    const calls = await collectCalls(provider, dbPath)

    expect(calls.find(c => c.inputTokens > 0)).toBeUndefined()
  })
})

describe('cursorChatNames', () => {
  it.skipIf(skipReason !== null)('reads the names Cursor gave its chats, and none that is empty, broken or not asked for', () => {
    const dbPath = buildDb(db => {
      const chat = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      chat.run('composerData:a', JSON.stringify({ name: 'Fix mobile nav' }))
      chat.run('composerData:b', JSON.stringify({ name: ' ' }))
      chat.run('composerData:c', '{')
      chat.run('composerData:d', JSON.stringify({ name: 'Not asked for' }))
    })
    expect(cursorChatNames(['a', 'b', 'c', 'gone'], dbPath)).toEqual(new Map([['a', 'Fix mobile nav']]))
    expect(cursorChatNames(['a'], join(tmpDir, 'nowhere.vscdb'))).toEqual(new Map())
  })
})
