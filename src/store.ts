import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from './sqlite.js'
import { isSessionHydrationComplete, parseAllSessions } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getPricingGenerationKey, hasPriceDiscounts, loadPricing, pricingModelAt } from './models.js'
import type { DateRange, Speed } from './types.js'
import { getDailyCacheConfigHash } from './usage-aggregator.js'
import { DAILY_CACHE_VERSION, dailyCachePath, toDateString, type DailyEntry } from './daily-cache.js'
import { getClaudeConfigDirs } from './providers/claude.js'

const APPLICATION_ID = 1128420145
const SCHEMA_VERSION = 2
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

function inRead<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN')
  try {
    return fn()
  } finally {
    db.exec('COMMIT')
  }
}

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

type Identity = { kind: 'empty' } | { kind: 'ours'; version: number }

/// Reads only, in one snapshot when called outside a transaction, so a foreign
/// or corrupt file is never touched and a store another process is creating is
/// never mistaken for a foreign one.
function identify(db: Db, path: string, inTransaction = false): Identity {
  const read = (): Identity => {
    const appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
    const objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
    if (appId === 0 && objects === 0) return { kind: 'empty' }
    if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined
    const version = hasMeta ? Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.['value'] ?? 0) : 0
    if (version > SCHEMA_VERSION) throw new StoreError(`${path} was written by a newer CodeBurn (store schema ${version}, this one reads ${SCHEMA_VERSION}); update CodeBurn`)
    return { kind: 'ours', version }
  }
  try {
    return inTransaction ? read() : inRead(db, read)
  } catch (err) {
    if (err instanceof StoreError) throw err
    throw new StoreError(`${path} is not a CodeBurn store (${err instanceof Error ? err.message : String(err)}); move it away and run \`codeburn store build\` again`)
  }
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
  cost_basis TEXT,
  repriceable INTEGER NOT NULL,
  price_key TEXT NOT NULL
);
CREATE UNIQUE INDEX calls_key ON calls (provider, dedup_key);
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

function openForWrite(path: string): { db: Db; created: boolean } {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const db = openRaw(path, false)
  try {
    if (identify(db, path).kind === 'empty') {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    }
    db.exec('PRAGMA journal_mode = WAL')
    const created = inWrite(db, () => {
      const id = identify(db, path, true)
      if (id.kind === 'ours' && id.version === SCHEMA_VERSION) return false
      // Schema 1 held nothing the logs and the daily cache cannot give back.
      if (id.kind === 'ours') db.exec('DROP TABLE IF EXISTS calls; DROP TABLE IF EXISTS days; DROP TABLE IF EXISTS meta;')
      db.exec(SCHEMA)
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
      setMeta(db, { schema_version: String(SCHEMA_VERSION), generation: '0' })
      return true
    })
    return { db, created }
  } catch (err) {
    db.close()
    throw err
  }
}

function openForRead(path: string): Db {
  const notBuilt = `store not built yet at ${path}; run \`codeburn store build --provider claude\``
  if (!existsSync(path)) throw new StoreError(notBuilt)
  const db = openRaw(path, true)
  try {
    const id = identify(db, path)
    if (id.kind === 'empty' || id.version < SCHEMA_VERSION) throw new StoreError(notBuilt)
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

function bumpGeneration(db: Db, meta: Record<string, string>): void {
  setMeta(db, { generation: String(Number(meta['generation'] ?? 0) + 1) })
}

function fileBytes(path: string): number {
  const size = (p: string) => { try { return statSync(p).size } catch { return 0 } }
  return size(path) + size(path + '-wal')
}

function localMidnight(day: string, offsetDays = 0): Date {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y!, m! - 1, d! + offsetDays)
}

type PriceInputs = { model: string; ts: string; input: number; output: number; cacheWrite: number; cacheRead: number; cacheWrite1h: number; webSearch: number; speed: Speed; provider: string }

/// The token price the session cache serves for a call (cachedCallToApiCall):
/// dated pricing model, plan discount, then local-model savings at $0.
function tokenPrice(c: PriceInputs): number {
  if (calculateLocalModelSavings(c.model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h)) return 0
  return calculateCost(pricingModelAt(c.model, c.ts), c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h, c.provider, hasPriceDiscounts())
}

function settingsKey(): string {
  return getDailyCacheConfigHash()
}

export type BuildResult = {
  path: string; created: boolean; filesRead: number; calls: number; days: number; seconds: number; mode: 'full' | 'incremental'
  importedDays: number; importedCalls: number
}

class StoreChanged extends Error {}

/// Incremental rule: every local day from the last build's day to today is
/// replaced wholesale from the parser. The parse starts one day earlier so the
/// parser's cross-file and ledger matching sees what it would see in a full
/// build; calls on that context day are not written. Earlier days are never
/// re-read, so a change to a call dated before the last build's day is not seen
/// until a full build, which runs by itself when the time zone, price list,
/// pricing settings or Claude data folders differ from the store's.
export async function buildStore(provider: string, opts: { full?: boolean } = {}): Promise<BuildResult> {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  const { db, created } = openForWrite(path)
  try {
    resumDays(db)
    try {
      return await buildOnce(db, provider, opts, created, started)
    } catch (err) {
      if (!(err instanceof StoreChanged)) throw err
      try {
        return await buildOnce(db, provider, opts, created, started)
      } catch (again) {
        if (again instanceof StoreChanged) throw new StoreError('the store changed while building; run again')
        throw again
      }
    }
  } finally {
    db.close()
  }
}

async function buildOnce(db: Db, provider: string, opts: { full?: boolean }, created: boolean, started: number): Promise<BuildResult> {
  const path = storePath()
  const planned = inRead(db, () => readMeta(db))
  const priceKey = getPricingGenerationKey()
  const settings = settingsKey()
  const tz = timeZoneKey()
  const roots = JSON.stringify(await getClaudeConfigDirs())
  const now = new Date()
  const today = toDateString(now)
  const lastDay = planned[`last_build_day:${provider}`]
  const incremental = !opts.full && lastDay !== undefined
    && planned['tz'] === tz && planned['price_key'] === priceKey && planned['settings_key'] === settings
    && planned[`roots:${provider}`] === roots && lastDay <= today
  const fromDay = incremental ? lastDay : null
  const range: DateRange = {
    start: fromDay ? localMidnight(fromDay, -1) : new Date(1970, 0, 1),
    end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999),
  }

  const projects = await parseAllSessions(range, provider)
  if (!isSessionHydrationComplete()) {
    throw new StoreError('the parse did not see the complete history (a source was skipped or another CodeBurn holds the session cache); nothing was written, run again')
  }
  const rows: unknown[][] = []
  const sessionFiles = new Set<string>()
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        if (turn.assistantCalls.length === 0) continue
        const turnDay = dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp)
        for (const call of turn.assistantCalls) {
          if (call.provider !== provider) continue
          const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
          if (fromDay && day < fromDay) continue
          sessionFiles.add(`${project.projectPath}\0${session.sessionId}`)
          const u = call.usage
          const inputs: PriceInputs = {
            model: call.model, ts: call.timestamp, input: u.inputTokens,
            output: billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
            cacheWrite: u.cacheCreationInputTokens, cacheRead: u.cacheReadInputTokens,
            cacheWrite1h: call.cacheCreationOneHourTokens ?? 0, webSearch: u.webSearchRequests, speed: call.speed, provider: call.provider,
          }
          const recorded = call.costBasis === 'recorded' || call.costBasis === 'included'
          const repriceable = !recorded && tokenPrice(inputs) === call.costUSD ? 1 : 0
          rows.push([
            call.provider, call.deduplicationKey, session.sessionId, day, call.timestamp, call.model, call.speed,
            inputs.input, inputs.output, u.reasoningTokens, inputs.cacheRead, inputs.cacheWrite, inputs.cacheWrite1h, inputs.webSearch,
            behavioralCallWeight(call), call.costUSD, call.costBasis ?? null, repriceable, priceKey,
          ])
        }
      }
    }
  }
  const imported = fromDay ? [] : importableDays(provider, tz)

  inWrite(db, () => {
    const meta = readMeta(db)
    if (meta['generation'] !== planned['generation']) throw new StoreChanged()
    if (fromDay) {
      db.prepare('DELETE FROM calls WHERE provider = ? AND day >= ?').run(provider, fromDay)
      db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND day >= ? AND state = 'current'").run(provider, fromDay)
    } else {
      db.prepare('DELETE FROM calls WHERE provider = ?').run(provider)
      db.prepare("DELETE FROM days WHERE provider = ? AND state = 'imported'").run(provider)
      db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND state = 'current'").run(provider)
    }
    const existingDay = db.prepare('SELECT day FROM calls WHERE provider = ? AND dedup_key = ?')
    const markPending = db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND day = ? AND state = 'current'")
    // The parse's copy of a call wins over one stored outside the replaced days.
    const upsert = db.prepare(`INSERT INTO calls (provider, dedup_key, session_id, day, ts, model, speed, input_tokens, output_tokens,
      reasoning_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, cost_basis, repriceable, price_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, dedup_key) DO UPDATE SET session_id = excluded.session_id, day = excluded.day, ts = excluded.ts, model = excluded.model,
        speed = excluded.speed, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, reasoning_tokens = excluded.reasoning_tokens,
        cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens, cache_write_1h_tokens = excluded.cache_write_1h_tokens,
        web_search_requests = excluded.web_search_requests, weight = excluded.weight, cost = excluded.cost, cost_basis = excluded.cost_basis,
        repriceable = excluded.repriceable, price_key = excluded.price_key`)
    for (const r of rows) {
      if (fromDay) {
        const old = existingDay.get(r[0], r[1])
        if (old) markPending.run(r[0], old['day'])
      }
      upsert.run(...r)
    }
    db.prepare(`INSERT INTO days (provider, day, state) SELECT DISTINCT provider, day, 'pending' FROM calls WHERE provider = ? AND day >= ?
      ON CONFLICT (provider, day) DO UPDATE SET state = 'pending' WHERE state IN ('current', 'imported')`).run(provider, fromDay ?? '')
    if (!fromDay) {
      const oldest = db.prepare('SELECT min(day) AS d FROM calls WHERE provider = ?').get(provider)?.['d']
      const insert = db.prepare(`INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'imported') ON CONFLICT (provider, day) DO NOTHING`)
      for (const d of imported) {
        if (oldest != null && d.day >= String(oldest)) continue
        insert.run(provider, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
      }
    }
    bumpGeneration(db, meta)
    setMeta(db, {
      tz, price_key: priceKey, settings_key: settings,
      [`roots:${provider}`]: roots,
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
  return inRead(db, () => {
    const days = Number(db.prepare("SELECT count(*) AS n FROM days WHERE provider = ? AND state != 'imported' AND (? IS NULL OR day >= ?)").get(provider, fromDay, fromDay)?.['n'])
    const imp = db.prepare("SELECT count(*) AS n, coalesce(sum(calls), 0) AS c FROM days WHERE provider = ? AND state = 'imported'").get(provider)
    return {
      path, created, filesRead: sessionFiles.size, calls: rows.length, days, seconds, mode: fromDay ? 'incremental' as const : 'full' as const,
      importedDays: Number(imp?.['n']), importedCalls: Number(imp?.['c']),
    }
  })
}

type ImportDay = { day: string; calls: number; cost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/// Days the daily cache still remembers after their logs are gone. Read straight
/// from the current-version file (never written). Only a provider slice with
/// its token breakdown can be split off the day exactly; any other day is left out.
function importableDays(provider: string, tz: string): ImportDay[] {
  let cache: { version?: unknown; tzKey?: unknown; days?: unknown }
  try {
    cache = JSON.parse(readFileSync(dailyCachePath(), 'utf-8')) as typeof cache
  } catch {
    return []
  }
  if (cache.version !== DAILY_CACHE_VERSION || (cache.tzKey !== undefined && cache.tzKey !== tz) || !Array.isArray(cache.days)) return []
  const out: ImportDay[] = []
  for (const day of cache.days as DailyEntry[]) {
    const s = day?.providers && Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
    if (!s || typeof day.date !== 'string' || s.inputTokens === undefined || s.outputTokens === undefined
      || s.cacheReadTokens === undefined || s.cacheWriteTokens === undefined) continue
    if (s.calls === 0 && s.cost === 0) continue
    out.push({ day: day.date, calls: s.calls, cost: s.cost, inputTokens: s.inputTokens, outputTokens: s.outputTokens, cacheReadTokens: s.cacheReadTokens, cacheWriteTokens: s.cacheWriteTokens })
  }
  return out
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

/// Recomputes each call's token price from its stored fields with the price
/// list now loaded, then re-sums the days, without reading the logs. A call
/// whose stored cost was not reproducible from its fields at build time (a
/// recorded cost, for one) keeps its cost and is counted as kept.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  if (!existsSync(path)) throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
  await loadPricing()
  const { db } = openForWrite(path)
  try {
    resumDays(db)
    const priceKey = getPricingGenerationKey()
    const result = inWrite(db, () => {
      const meta = readMeta(db)
      if (meta[`last_build_day:${provider}`] === undefined) throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      const rows = db.prepare(`SELECT id, model, ts, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, web_search_requests, cost, repriceable FROM calls WHERE provider = ?`).all(provider)
      const update = db.prepare('UPDATE calls SET cost = ? WHERE id = ?')
      let changed = 0
      let kept = 0
      for (const r of rows) {
        if (Number(r['repriceable']) !== 1) { kept++; continue }
        const cost = tokenPrice({
          model: String(r['model']), ts: String(r['ts']), input: Number(r['input_tokens']), output: Number(r['output_tokens']),
          cacheWrite: Number(r['cache_write_tokens']), cacheRead: Number(r['cache_read_tokens']), cacheWrite1h: Number(r['cache_write_1h_tokens']),
          webSearch: Number(r['web_search_requests']), speed: String(r['speed']) as Speed, provider,
        })
        if (cost === Number(r['cost'])) continue
        update.run(cost, r['id'])
        changed++
      }
      db.prepare('UPDATE calls SET price_key = ? WHERE provider = ? AND repriceable = 1').run(priceKey, provider)
      db.prepare(`INSERT INTO days (provider, day, state) SELECT DISTINCT provider, day, 'pending' FROM calls WHERE provider = ?
        ON CONFLICT (provider, day) DO UPDATE SET state = 'pending' WHERE state = 'current'`).run(provider)
      bumpGeneration(db, meta)
      setMeta(db, { price_key: priceKey, settings_key: settingsKey() })
      return { calls: rows.length, changed, kept, fromPriceKey: meta['price_key'] ?? null }
    })
    resumDays(db)
    return { path, ...result, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db.close()
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; state: string }

export function readDays(provider: string, fromDay: string, toDay: string, convert: (usd: number) => number) {
  const path = storePath()
  const db = openForRead(path)
  try {
    return inRead(db, () => {
      const meta = readMeta(db)
      if (meta[`last_build_day:${provider}`] === undefined) throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      if (meta['tz'] !== timeZoneKey()) {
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
      const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, pendingDays: 0, importedDays: 0, importedCalls: 0 }
      for (const d of days) {
        totals.calls += d.calls
        totals.cost += d.cost
        totals.inputTokens += d.inputTokens
        totals.outputTokens += d.outputTokens
        totals.cacheReadTokens += d.cacheReadTokens
        totals.cacheWriteTokens += d.cacheWriteTokens
        if (d.state === 'pending') totals.pendingDays++
        if (d.state === 'imported') { totals.importedDays++; totals.importedCalls += d.calls }
      }
      const calls = Number(db.prepare('SELECT count(*) AS n FROM calls WHERE provider = ?').get(provider)?.['n'])
      return { complete: totals.pendingDays === 0, days, totals, store: { path, builtAt: meta[`last_build_at:${provider}`] ?? null, calls, bytes: fileBytes(path) } }
    })
  } finally {
    db.close()
  }
}

export function storeStatus() {
  const path = storePath()
  const db = openForRead(path)
  try {
    return inRead(db, () => {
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
      const imp = db.prepare("SELECT count(*) AS n, coalesce(sum(calls), 0) AS c FROM days WHERE state = 'imported'").get()
      return {
        path,
        bytes: fileBytes(path),
        schemaVersion: Number(meta['schema_version']),
        timeZone: meta['tz'] ?? null,
        priceKey: meta['price_key'] ?? null,
        tables: { meta: count('meta'), calls: count('calls'), days: count('days') },
        lastBuild,
        pendingDays: Number(db.prepare("SELECT count(*) AS n FROM days WHERE state = 'pending'").get()?.['n']),
        importedDays: Number(imp?.['n']),
        importedCalls: Number(imp?.['c']),
      }
    })
  } finally {
    db.close()
  }
}
