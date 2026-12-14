import { createRequire } from 'node:module'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from './sqlite.js'
import { parseAllSessions } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getPricingGenerationKey, loadPricing } from './models.js'
import type { Speed } from './types.js'
import { getDailyCacheConfigHash } from './usage-aggregator.js'
import { toDateString } from './daily-cache.js'
import type { DateRange } from './types.js'

const APPLICATION_ID = 1128420145
const SCHEMA_VERSION = 1
const BUSY_TIMEOUT_MS = 120_000

type Row = Record<string, unknown>
type Statement = { run(...params: unknown[]): unknown; all(...params: unknown[]): Row[]; get(...params: unknown[]): Row | undefined }
type Db = { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
type DbCtor = new (path: string, options?: { readOnly?: boolean }) => Db

export class StoreError extends Error {}

export function storePath(): string {
  return join(getCodeburnCacheDir(), 'store.sqlite')
}

function timeZoneKey(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

function openRaw(path: string, readOnly: boolean): Db {
  if (!isSqliteAvailable()) throw new StoreError(getSqliteLoadError())
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: DbCtor }
  const db = new DatabaseSync(path, { readOnly })
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  return db
}

/// Inspect without writing, so a foreign or corrupt file is never touched.
function identify(db: Db, path: string): 'ours' | 'empty' {
  let appId: number
  let objects: number
  try {
    appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
    objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
  } catch (err) {
    throw new StoreError(`${path} is not a CodeBurn store (${err instanceof Error ? err.message : String(err)}); move it away and run \`codeburn store build\` again`)
  }
  if (appId === APPLICATION_ID) return 'ours'
  if (appId === 0 && objects === 0) return 'empty'
  throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE calls (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  day TEXT NOT NULL,
  ts TEXT NOT NULL,
  model TEXT NOT NULL,
  speed TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  web_search_requests INTEGER NOT NULL,
  weight INTEGER NOT NULL,
  cost REAL NOT NULL,
  price_key TEXT NOT NULL
);
CREATE INDEX calls_provider_day ON calls (provider, day);
CREATE TABLE days (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('current', 'pending', 'imported')),
  PRIMARY KEY (provider, day)
) WITHOUT ROWID;
`

function inWrite<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw err
  }
}

function openForWrite(path: string): { db: Db; created: boolean } {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const db = openRaw(path, false)
  try {
    if (identify(db, path) === 'empty') {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    }
    db.exec('PRAGMA journal_mode = WAL')
    const created = inWrite(db, () => {
      if (identify(db, path) === 'ours') return false
      db.exec(SCHEMA)
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION))
      return true
    })
    const version = readMeta(db)['schema_version']
    if (version !== String(SCHEMA_VERSION)) throw new StoreError(`${path} has schema version ${version}; this CodeBurn reads version ${SCHEMA_VERSION}`)
    return { db, created }
  } catch (err) {
    db.close()
    throw err
  }
}

function openForRead(path: string): Db {
  if (!existsSync(path)) throw new StoreError(`no store at ${path}; run \`codeburn store build --provider claude\` first`)
  const db = openRaw(path, true)
  try {
    identify(db, path)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function readMeta(db: Db): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of db.prepare('SELECT key, value FROM meta').all()) out[String(row['key'])] = String(row['value'])
  return out
}

function setMeta(db: Db, values: Record<string, string>): void {
  const stmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
  for (const [k, v] of Object.entries(values)) stmt.run(k, v)
}

function fileBytes(path: string): number {
  const size = (p: string) => { try { return statSync(p).size } catch { return 0 } }
  return size(path) + size(path + '-wal')
}

function localMidnight(day: string): Date {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

export type BuildResult = { path: string; created: boolean; filesRead: number; calls: number; days: number; seconds: number; mode: 'full' | 'incremental' }

/// Incremental rule: every local day from the last build's day to today is
/// re-read from the parser and replaced wholesale. Earlier days are never
/// re-read, so a change to a call dated before that day is not seen until a
/// full build (which runs on its own when the time zone, price list or pricing
/// settings differ from the ones the store was built with).
export async function buildStore(provider: string, opts: { full?: boolean } = {}): Promise<BuildResult> {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  const { db, created } = openForWrite(path)
  try {
    const meta = readMeta(db)
    const priceKey = getPricingGenerationKey()
    const settingsKey = getDailyCacheConfigHash()
    const tz = timeZoneKey()
    const now = new Date()
    const today = toDateString(now)
    const lastDay = meta[`last_build_day:${provider}`]
    const incremental = !opts.full && lastDay !== undefined
      && meta['tz'] === tz && meta['price_key'] === priceKey && meta['settings_key'] === settingsKey
      && lastDay <= today
    const fromDay = incremental ? lastDay : null
    const range: DateRange = { start: fromDay ? localMidnight(fromDay) : new Date(1970, 0, 1), end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999) }

    const projects = await parseAllSessions(range, provider)
    const rows: unknown[][] = []
    const sessionFiles = new Set<string>()
    for (const project of projects) {
      for (const session of project.sessions) {
        sessionFiles.add(`${project.projectPath}\0${session.sessionId}`)
        for (const turn of session.turns) {
          if (turn.assistantCalls.length === 0) continue
          const turnDay = dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp)
          for (const call of turn.assistantCalls) {
            if (call.provider !== provider) continue
            const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
            if (fromDay && day < fromDay) continue
            const u = call.usage
            rows.push([
              call.provider, call.deduplicationKey, session.sessionId, day, call.timestamp, call.model, call.speed,
              u.inputTokens, billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens), u.reasoningTokens,
              u.cacheReadInputTokens, u.cacheCreationInputTokens, call.cacheCreationOneHourTokens ?? 0, u.webSearchRequests,
              behavioralCallWeight(call), call.costUSD, priceKey,
            ])
          }
        }
      }
    }

    inWrite(db, () => {
      if (fromDay) {
        db.prepare('DELETE FROM calls WHERE provider = ? AND day >= ?').run(provider, fromDay)
        db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND day >= ? AND state = 'current'").run(provider, fromDay)
      } else {
        db.prepare('DELETE FROM calls WHERE provider = ?').run(provider)
        db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND state = 'current'").run(provider)
      }
      const insert = db.prepare(`INSERT INTO calls (provider, dedup_key, session_id, day, ts, model, speed, input_tokens, output_tokens,
        reasoning_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, price_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const r of rows) insert.run(...r)
      db.prepare(`INSERT INTO days (provider, day, state) SELECT DISTINCT provider, day, 'pending' FROM calls WHERE provider = ? AND day >= ?
        ON CONFLICT (provider, day) DO UPDATE SET state = 'pending' WHERE state = 'current'`).run(provider, fromDay ?? '')
      setMeta(db, {
        tz, price_key: priceKey, settings_key: settingsKey,
        [`last_build_day:${provider}`]: today,
      })
    })
    resumDays(db)

    const seconds = Math.round((performance.now() - started) / 10) / 100
    inWrite(db, () => setMeta(db, {
      [`last_build_at:${provider}`]: now.toISOString(),
      [`last_build_mode:${provider}`]: fromDay ? 'incremental' : 'full',
      [`last_build_seconds:${provider}`]: String(seconds),
    }))
    const days = Number(db.prepare("SELECT count(*) AS n FROM days WHERE provider = ? AND (? IS NULL OR day >= ?)").get(provider, fromDay, fromDay)?.['n'])
    return { path, created, filesRead: sessionFiles.size, calls: rows.length, days, seconds, mode: fromDay ? 'incremental' : 'full' }
  } finally {
    db.close()
  }
}

/// A day turns current only by being summed from the calls the store holds in
/// the same transaction; a pending day with no calls left is dropped.
function resumDays(db: Db): void {
  inWrite(db, () => {
    db.exec(`INSERT OR REPLACE INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
      SELECT c.provider, c.day, SUM(c.weight), SUM(c.cost), SUM(c.input_tokens), SUM(c.output_tokens), SUM(c.cache_read_tokens), SUM(c.cache_write_tokens), 'current'
      FROM calls c JOIN days d ON d.provider = c.provider AND d.day = c.day AND d.state = 'pending'
      GROUP BY c.provider, c.day`)
    db.exec("DELETE FROM days WHERE state = 'pending'")
  })
}

/// Recomputes every call's cost from its stored fields with the price list now
/// loaded, the way the Claude reader prices a call, then re-sums the days. The
/// logs are not read.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  if (!existsSync(path)) throw new StoreError(`no store at ${path}; run \`codeburn store build --provider ${provider}\` first`)
  await loadPricing()
  const { db } = openForWrite(path)
  try {
    const priceKey = getPricingGenerationKey()
    const fromPriceKey = readMeta(db)['price_key'] ?? null
    const rows = db.prepare(`SELECT id, model, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cache_write_1h_tokens, web_search_requests, cost FROM calls WHERE provider = ?`).all(provider)
    const changes: [number, number][] = []
    for (const r of rows) {
      const args = [String(r['model']), Number(r['input_tokens']), Number(r['output_tokens']), Number(r['cache_write_tokens']),
        Number(r['cache_read_tokens']), Number(r['web_search_requests']), String(r['speed']) as Speed, Number(r['cache_write_1h_tokens'])] as const
      const cost = calculateLocalModelSavings(...args) ? 0 : calculateCost(...args, provider)
      if (cost !== Number(r['cost'])) changes.push([Number(r['id']), cost])
    }
    inWrite(db, () => {
      const update = db.prepare('UPDATE calls SET cost = ? WHERE id = ?')
      for (const [id, cost] of changes) update.run(cost, id)
      db.prepare('UPDATE calls SET price_key = ? WHERE provider = ?').run(priceKey, provider)
      db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND state = 'current'").run(provider)
      setMeta(db, { price_key: priceKey, settings_key: getDailyCacheConfigHash() })
    })
    resumDays(db)
    return { path, calls: rows.length, changed: changes.length, fromPriceKey, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db.close()
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; state: string }

export function readDays(provider: string, fromDay: string, toDay: string, convert: (usd: number) => number) {
  const path = storePath()
  const db = openForRead(path)
  try {
    const meta = readMeta(db)
    if (meta['tz'] !== undefined && meta['tz'] !== timeZoneKey()) {
      throw new StoreError(`the store was built for time zone ${meta['tz']}, not ${timeZoneKey()}; run \`codeburn store build --provider ${provider}\``)
    }
    const days: DayRow[] = db.prepare(`SELECT day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state
      FROM days WHERE provider = ? AND day >= ? AND day <= ? ORDER BY day`).all(provider, fromDay, toDay).map(r => ({
      date: String(r['day']),
      calls: Number(r['calls']),
      cost: convert(Number(r['cost'])),
      inputTokens: Number(r['input_tokens']),
      outputTokens: Number(r['output_tokens']),
      cacheReadTokens: Number(r['cache_read_tokens']),
      cacheWriteTokens: Number(r['cache_write_tokens']),
      state: String(r['state']),
    }))
    const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    for (const d of days) {
      totals.calls += d.calls
      totals.cost += d.cost
      totals.inputTokens += d.inputTokens
      totals.outputTokens += d.outputTokens
      totals.cacheReadTokens += d.cacheReadTokens
      totals.cacheWriteTokens += d.cacheWriteTokens
    }
    const calls = Number(db.prepare('SELECT count(*) AS n FROM calls WHERE provider = ?').get(provider)?.['n'])
    return { days, totals, store: { path, builtAt: meta[`last_build_at:${provider}`] ?? null, calls, bytes: fileBytes(path) } }
  } finally {
    db.close()
  }
}

export function storeStatus() {
  const path = storePath()
  const db = openForRead(path)
  try {
    const meta = readMeta(db)
    const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.['n'])
    const lastBuild: Record<string, { at: string | null; mode: string | null; day: string | null; seconds: number | null }> = {}
    for (const key of Object.keys(meta)) {
      const m = /^last_build_day:(.+)$/.exec(key)
      if (!m) continue
      const p = m[1]!
      lastBuild[p] = {
        at: meta[`last_build_at:${p}`] ?? null,
        mode: meta[`last_build_mode:${p}`] ?? null,
        day: meta[key] ?? null,
        seconds: meta[`last_build_seconds:${p}`] !== undefined ? Number(meta[`last_build_seconds:${p}`]) : null,
      }
    }
    return {
      path,
      bytes: fileBytes(path),
      schemaVersion: Number(meta['schema_version']),
      timeZone: meta['tz'] ?? null,
      priceKey: meta['price_key'] ?? null,
      tables: { meta: count('meta'), calls: count('calls'), days: count('days') },
      lastBuild,
      pendingDays: Number(db.prepare("SELECT count(*) AS n FROM days WHERE state = 'pending'").get()?.['n']),
    }
  } finally {
    db.close()
  }
}
