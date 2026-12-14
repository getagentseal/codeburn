// A turn held both in the OpenCode file store and in the database counts once,
// and the session's own totals are added only when the copy that was counted
// recorded no usage, on a cold parse and on a warm one that re-reads only the
// database.

import { afterAll, beforeEach, expect, it } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { isSqliteAvailable } from '../src/sqlite.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'

const root = join(tmpdir(), `opencode-seen-usage-${process.pid}-${Date.now()}`)
const DATA_DIR = join(root, 'opencode')
const CACHE_DIR = join(root, 'cache')
const T0 = Date.UTC(2026, 8, 23, 10, 0, 0)
const MODEL = { id: 'claude-sonnet-4-20250514', providerID: 'anthropic' }
const USED = { cost: 0.01, tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } }
// [file store copy, database copy] of the session's one turn
const CASES: Record<string, [object, object]> = {
  ses_file_parts: [{}, USED],
  ses_file_usage: [USED, {}],
  ses_both: [USED, USED],
  ses_neither: [{}, {}],
  ses_file_cost: [{ cost: 0.05 }, {}],
}

function write(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

function writeFileStore(): void {
  const storage = join(DATA_DIR, 'storage')
  for (const [id, [fileCopy]] of Object.entries(CASES)) {
    write(join(storage, 'session', 'global', `${id}.json`), { id, directory: '/home/user/proj', title: id, time: { created: T0, updated: T0 } })
    write(join(storage, 'message', id, `${id}-1.json`), {
      id: `${id}-1`, sessionID: id, role: 'assistant', modelID: MODEL.id, providerID: MODEL.providerID, time: { created: T0 + 1000 }, ...fileCopy,
    })
    write(join(storage, 'part', `${id}-1`, `prt_${id}_0.json`), { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' } } })
  }
}

function writeDb(): void {
  mkdirSync(DATA_DIR, { recursive: true })
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(DATA_DIR, 'opencode.db'))
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL,
      cost REAL NOT NULL DEFAULT 0, tokens_input INTEGER NOT NULL DEFAULT 0,
      tokens_output INTEGER NOT NULL DEFAULT 0, tokens_reasoning INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `)
  for (const [id, [, dbCopy]] of Object.entries(CASES)) {
    db.prepare(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, cost, tokens_input, tokens_output, model, time_created, time_updated)
      VALUES (?, 'p', 's', '/home/user/proj', ?, '2.0.16', 0.01, 1000, 100, ?, ?, ?)`).run(id, id, JSON.stringify(MODEL), T0, T0)
    db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'assistant', 1, ?, ?, ?)`)
      .run(`${id}-1`, id, T0 + 1000, T0 + 1000, JSON.stringify({ model: MODEL, content: [{ type: 'tool', name: 'bash', state: { input: { command: 'ls' } } }], ...dbCopy }))
  }
  db.close()
}

function touchDb(): void {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(DATA_DIR, 'opencode.db'))
  db.prepare(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES ('ses_other', 'p', 's', '/home/user/other', 'other', '2.0.16', ?, ?)`).run(T0, T0)
  db.close()
}

async function callsBySession(): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const project of await parseAllSessions(undefined, 'opencode')) {
    for (const session of project.sessions) out[session.sessionId] = session.apiCalls
  }
  return out
}

async function tokensBySession(range?: { start: Date; end: Date }): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const project of await parseAllSessions(range, 'opencode')) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          out[session.sessionId] = (out[session.sessionId] ?? 0) + call.usage.inputTokens + call.usage.outputTokens
        }
      }
    }
  }
  return out
}

beforeEach(() => {
  rmSync(root, { recursive: true, force: true })
  process.env['OPENCODE_DATA_DIR'] = DATA_DIR
  process.env['CODEBURN_CACHE_DIR'] = CACHE_DIR
  mkdirSync(CACHE_DIR, { recursive: true })
  writeFileStore()
  writeDb()
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

it.skipIf(!isSqliteAvailable())('adds the session totals only when the counted copy recorded no usage, cold and warm', async () => {
  const expected = { ses_file_parts: 1100, ses_file_usage: 1100, ses_both: 1100, ses_neither: 1100, ses_file_cost: 0 }
  const oneCallEach = { ses_file_parts: 1, ses_file_usage: 1, ses_both: 1, ses_neither: 1, ses_file_cost: 1 }
  clearSessionCache()
  expect(await tokensBySession()).toEqual(expected)
  clearSessionCache()
  expect(await callsBySession()).toEqual(oneCallEach)
  touchDb()
  clearSessionCache()
  expect(await tokensBySession()).toEqual(expected)
  clearSessionCache()
  expect(await callsBySession()).toEqual(oneCallEach)
}, 60_000)

it.skipIf(!isSqliteAvailable())('keeps the same totals after a short-range run re-reads the database', async () => {
  clearSessionCache()
  clearLoadCacheMemo()
  const cold = await tokensBySession()
  touchDb()
  clearSessionCache()
  clearLoadCacheMemo()
  expect(await tokensBySession({ start: new Date('2026-09-28T00:00:00Z'), end: new Date('2026-09-28T23:59:59Z') })).toEqual({})
  clearSessionCache()
  clearLoadCacheMemo()
  expect(await tokensBySession()).toEqual(cold)
}, 60_000)
