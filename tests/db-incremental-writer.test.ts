import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache, emptyModelStats } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { clearPendingDays, pendingDays, syncDailyHistory, writeParsedProjects } from '../src/db-writer.js'
import { clearSessionCache, refreshDbSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import seed from './fixtures/served/amp.js'

let home: string
let file: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-incremental-'))
  file = join(home, 'amp', 'threads', 'T-a.json')
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  clearSessionCache()
})

afterEach(() => {
  clearSessionCache()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function appendTurn(timestamp = '2026-09-22T13:00:00Z') {
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  const last = thread.messages.at(-1)
  thread.messages.push(thread.messages[0], {
    ...last, messageId: 3, usage: { ...last.usage, timestamp },
  })
  writeFileSync(file, JSON.stringify(thread))
}

function summary() {
  const db = database()
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  return db.prepare('SELECT sum(calls) n, sum(input_tokens) tokens FROM day_totals').get()
}

it('does no writes on a steady scan and appends complete turns without replacing their prefix', async () => {
  await refreshDbSessions('amp')
  const db = database()
  const changes = db.prepare('SELECT total_changes() n')
  const before = changes.get()
  await refreshDbSessions('amp')
  expect(changes.get()).toEqual(before)
  const ids = db.prepare('SELECT id, turn_id, dedup_key FROM calls ORDER BY id')
  const prefix = ids.all()
  db.exec(`
    CREATE TEMP TRIGGER no_rewrite BEFORE DELETE ON calls BEGIN SELECT RAISE(ABORT, 'deleted old call'); END;
    CREATE TEMP TRIGGER no_old_sums BEFORE DELETE ON day_totals WHEN old.day <> 20260922 BEGIN SELECT RAISE(ABORT, 'deleted old day'); END;
    CREATE TEMP TRIGGER no_other_session BEFORE UPDATE ON sessions WHEN old.native_id LIKE '%T-b%'
      BEGIN SELECT RAISE(ABORT, 'changed unrelated session'); END;
  `)
  appendTurn()
  await refreshDbSessions('amp')
  expect(ids.all().slice(0, prefix.length)).toEqual(prefix)
  expect(summary()).toEqual({ n: 4, tokens: 57 })
})

it('reopens only the dates whose usage changed in a multiday session', async () => {
  // The days wait in the database until a publish takes them. Nothing publishes here.
  const take = () => {
    const days = pendingDays(database())
    clearPendingDays(database())
    return days
  }
  await refreshDbSessions('amp')
  take()
  appendTurn()
  await refreshDbSessions('amp')
  expect(take()).toEqual(new Set([20260922]))
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  thread.messages[1].usage.inputTokens = 123
  writeFileSync(file, JSON.stringify(thread))
  await refreshDbSessions('amp')
  expect(take()).toEqual(new Set([20260920]))
  expect(summary()).toEqual({ n: 4, tokens: 170 })
})

it('recomputes the entire affected day on a same-day append without duplicating requests', async () => {
  await refreshDbSessions('amp')
  appendTurn('2026-09-21T09:05:00Z')
  await refreshDbSessions('amp')
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 57 })
  const db = database()
  expect(db.prepare('SELECT max(n) n FROM (SELECT sum(calls) n FROM session_day GROUP BY session_id, day)').get()?.n).toBe(2)
  expect(db.prepare('SELECT sum(cost_usd) cost FROM day_totals').get()?.cost)
    .toBeCloseTo(Number(db.prepare('SELECT sum(cost_usd) cost FROM calls').get()?.cost), 12)
})

it('preserves metadata-only changes, resolves previously absent agents and clears removed links', async () => {
  const projects = await refreshDbSessions('amp')
  const [parent, child] = projects.flatMap(p => p.sessions)
  const project = projects[0]!
  const write = () => writeParsedProjects([project], {
    allTime: true, walked: ['amp'], failed: [], sections: {}, discovered: [],
  }, true)
  const db = database()
  const linked = db.prepare(`SELECT c.native_id child, p.native_id parent FROM call_subagents a
    LEFT JOIN sessions c ON c.id=a.child_session_id LEFT JOIN sessions p ON p.id=c.root_session_id`)
  parent!.agentSpawnLinks = { helper: 'spawn' }
  const turn = parent!.turns[0]!
  turn.spawnToolUseIds = ['spawn']
  turn.assistantCalls[0]!.subagentTypes = ['helper']
  child!.sessionId = 'agent-helper'
  child!.parentSessionId = parent!.sessionId
  project.sessions = [parent!]
  await write()
  expect(linked.get()).toEqual({ child: null, parent: null })
  project.sessions.push(child!)
  await write()
  expect(linked.get()).toEqual({ child: 'agent-helper', parent: parent!.sessionId })
  db.exec("CREATE TEMP TRIGGER no_rewrite BEFORE DELETE ON calls BEGIN SELECT RAISE(ABORT, 'deleted old call'); END")
  delete parent!.agentSpawnLinks
  parent!.title = 'changed'
  await write()
  expect(linked.get()).toEqual({ child: null, parent: null })
  expect(db.prepare('SELECT title FROM sessions WHERE native_id=?').get(parent!.sessionId)?.title).toBe('changed')
  expect(summary()).toEqual({ n: 3, tokens: 37 })
})

it('replaces a corrected prefix, then keeps the session and its old days when its log is gone', async () => {
  await refreshDbSessions('amp')
  appendTurn()
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  thread.messages[1].usage.inputTokens = 123
  writeFileSync(file, JSON.stringify(thread))
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 170 })
  unlinkSync(file)
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 170 })
})

it('rolls back a failed append and can retry from the intact prefix', async () => {
  await refreshDbSessions('amp')
  const db = database()
  db.exec("CREATE TEMP TRIGGER fail_append BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'test interruption'); END")
  appendTurn()
  await expect(refreshDbSessions('amp')).rejects.toThrow('test interruption')
  expect(summary()).toEqual({ n: 3, tokens: 37 })
  db.exec('DROP TRIGGER fail_append')
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 57 })
})

it('replaces only changed saved days, including after a partial refresh', async () => {
  const day = (date: string, cost: number) => ({
    ...emptyModelStats(), date, cost, calls: 1, sessions: 1, editTurns: 0, oneShotTurns: 0,
    models: {}, categories: {}, providers: { amp: { calls: 1, cost, savingsUSD: 0 } },
  })
  const stable = day('2026-09-20', 1)
  const changed = day('2026-09-21', 2)
  const full = { ...emptyCache(), complete: true, days: [stable, changed] }
  await syncDailyHistory(full, 'test')
  const db = database()
  for (const table of ['saved_days', 'saved_whole_days']) {
    db.exec(`CREATE TEMP TRIGGER keep_${table} BEFORE DELETE ON ${table} WHEN old.day=20260920
      BEGIN SELECT RAISE(ABORT, 'deleted stable day'); END`)
  }
  await syncDailyHistory({ ...full, complete: false, days: [day('2026-09-22', 4)] }, 'test')
  await syncDailyHistory({ ...full, days: [stable, day(changed.date, 7)] }, 'test')
  for (const table of ['saved_days', 'saved_whole_days']) {
    expect(db.prepare(`SELECT count(*) n, sum(cost_usd) cost FROM ${table}`).get()).toEqual({ n: 2, cost: 8 })
  }
})

it('resumes at the saved session time when the last turn changes and a new turn arrives', async () => {
  await refreshDbSessions('amp')
  const db = database()
  const earliest = db.prepare('SELECT min(ts) ts FROM calls').get()!.ts
  db.exec(`CREATE TEMP TRIGGER keep_closed BEFORE DELETE ON calls WHEN OLD.ts = ${earliest}
    BEGIN SELECT RAISE(ABORT, 'rewrote a closed turn'); END`)
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  thread.messages.at(-1).usage.inputTokens = 27
  writeFileSync(file, JSON.stringify(thread))
  appendTurn('2026-09-22T13:00:00Z')
  await refreshDbSessions('amp')
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 71 })
  expect(db.prepare('SELECT sum(input_tokens) input_tokens FROM day_totals WHERE day=20260920').get()?.input_tokens).toBe(10)
})

it.each(['2026-09-21T09:00:00.000Z', '2026-09-21T08:59:59.000Z'])('counts arrivals at or behind a saved timestamp once (%s)', async timestamp => {
  await refreshDbSessions('amp')
  appendTurn(timestamp)
  // Amp's fallback key combines time, model and token counts.
  const thread = JSON.parse(readFileSync(file, 'utf8'))
  thread.messages.at(-1).usage.inputTokens = 21
  writeFileSync(file, JSON.stringify(thread))
  await refreshDbSessions('amp')
  await refreshDbSessions('amp')
  expect(summary()).toEqual({ n: 4, tokens: 58 })
})

it('rechecks source labels, and notes a call under the log its session is stored under while that log holds it too', async () => {
  const { parsedTurnsToCachedTurns } = await import('../src/parser.js')
  const [project] = await refreshDbSessions('amp')
  const session = project!.sessions[0]!
  for (const turn of session.turns) for (const call of turn.assistantCalls) call.provider = 'codex'
  const original = {
    fingerprint: { dev: 1, ino: 1, sizeBytes: 120, mtimeMs: 100 },
    turns: parsedTurnsToCachedTurns(session.turns), mcpInventory: [],
  }
  const duplicate = { ...original, fingerprint: { ...original.fingerprint, ino: 2 } }
  const write = async (entries: Record<string, typeof original>, sourceLabel: string) => {
    await writeParsedProjects([{ ...project!, sessions: [session] }], {
      allTime: true, walked: ['codex'], failed: [],
      sections: { codex: { envFingerprint: '', files: entries } },
      discovered: [{ path: 'b', project: 'app', provider: 'codex', sourceLabel }],
    }, true)
    return database().prepare(`SELECT DISTINCT s.path, s.label FROM calls c JOIN sources s ON s.id=c.source_id
      JOIN providers p ON p.id=s.provider_id WHERE p.name='codex'`).all()
  }
  expect(await write({ b: original }, 'saved')).toEqual([{ path: 'b', label: 'saved' }])
  expect(await write({ b: original }, 'renamed')).toEqual([{ path: 'b', label: 'renamed' }])
  // Two logs with the same replies, listed in either order. Nothing moves to the other one until the first is gone.
  expect(await write({ a: duplicate, b: original }, 'renamed')).toEqual([{ path: 'b', label: 'renamed' }])
  expect(await write({ b: original, a: duplicate }, 'renamed')).toEqual([{ path: 'b', label: 'renamed' }])
  expect(await write({ a: duplicate }, 'renamed')).toEqual([{ path: 'a', label: null }])
  expect(await write({ b: original, a: duplicate }, 'renamed')).toEqual([{ path: 'a', label: null }])
  expect(await write({ b: original }, 'renamed')).toEqual([{ path: 'b', label: 'renamed' }])
})

it('takes in an append after the update that met it was rolled back', async () => {
  const { refreshUsageDatabase } = await import('../src/db/refresh.js')
  const { write, jsonl } = await import('./fixtures/served/index.js')
  const worker: import('../src/db/refresh.js').WorkerBaseline = {}
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  const path = join(home, '.claude', 'projects', '-work-app', 'first.jsonl')
  const call = (id: string) => jsonl({
    type: 'assistant', sessionId: 'first', cwd: '/work/app', timestamp: '2026-09-20T12:00:00Z',
    message: { id, role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 110, output_tokens: 1 } },
  })
  write(path, call('a'))
  await refreshUsageDatabase(undefined, worker)
  const db = database()
  const count = () => db.prepare('SELECT count(*) n FROM calls WHERE input_tokens=110').get()!.n
  expect(count()).toBe(1)
  db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'blocked append'); END")
  write(path, call('a') + call('b'))
  await expect(refreshUsageDatabase(undefined, worker)).rejects.toThrow('blocked append')
  expect(count()).toBe(1)
  db.exec('DROP TRIGGER fail')
  await refreshUsageDatabase(undefined, worker)
  expect(count()).toBe(2)
})
