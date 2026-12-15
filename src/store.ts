import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from './sqlite.js'
import { isSessionHydrationComplete, parseAllSessions } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getModelCosts, getPricingGenerationKey, hasPriceDiscounts, loadPricing, pricingModelAt } from './models.js'
import type { DateRange, Speed } from './types.js'
import { getDailyCacheConfigHash } from './usage-aggregator.js'
import { DAILY_CACHE_VERSION, dailyCachePath, toDateString, type DailyEntry } from './daily-cache.js'
import { getClaudeConfigDirs, getDesktopSessionsDirs } from './providers/claude.js'

const APPLICATION_ID = 1128420145
const SCHEMA_VERSION = 4
const BUSY_TIMEOUT_MS = 120_000

type Row = Record<string, unknown>
type Statement = { run(...params: unknown[]): unknown; all(...params: unknown[]): Row[]; get(...params: unknown[]): Row | undefined }
type Db = { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
type DbCtor = new (path: string, options?: { readOnly?: boolean }) => Db

export class StoreError extends Error {}

const changedWhileBuilding = () => new StoreError('the store changed while building; run again')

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
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw err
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

type Found = { kind: 'absent' } | { kind: 'empty' } | { kind: 'ours'; version: number; generation: string }

function readFound(db: Db, path: string): Found {
  const appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
  const objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
  if (appId === 0 && objects === 0) return { kind: 'empty' }
  if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
  const meta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() ? readMeta(db) : {}
  return { kind: 'ours', version: Number(meta['schema_version'] ?? 0), generation: meta['generation'] ?? '' }
}

/// Reads only, in one snapshot, so a foreign or corrupt file is never touched.
function inspect(db: Db, path: string): Found {
  try {
    return inRead(db, () => readFound(db, path))
  } catch (err) {
    if (err instanceof StoreError) throw err
    const code = (err as { errcode?: number }).errcode
    if (code !== undefined && [11, 26].includes(code & 0xff)) {
      throw new StoreError(`${path} is not a CodeBurn store (${err instanceof Error ? err.message : String(err)}); move it away and run \`codeburn store build\` again`)
    }
    throw new StoreError(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function inspectPath(path: string): Found {
  if (!existsSync(path)) return { kind: 'absent' }
  const db = openRaw(path, true)
  try {
    return inspect(db, path)
  } finally {
    db.close()
  }
}

function refuseOtherVersion(found: Found, path: string): void {
  if (found.kind === 'ours' && found.version > SCHEMA_VERSION) {
    throw new StoreError(`${path} was made by a newer CodeBurn (store schema ${found.version}, this one reads ${SCHEMA_VERSION}); update CodeBurn`)
  }
  if (found.kind === 'ours' && found.version < SCHEMA_VERSION) {
    throw new StoreError(`${path} was made by an earlier experimental build; delete store.sqlite and run \`codeburn store build\``)
  }
}

/// A built store of this schema, or a plain error. Never creates or changes a file.
function openBuilt(path: string): Db {
  const notBuilt = new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider claude\``)
  if (!existsSync(path)) throw notBuilt
  const db = openRaw(path, true)
  try {
    const found = inspect(db, path)
    refuseOtherVersion(found, path)
    if (found.kind !== 'ours') throw notBuilt
    return db
  } catch (err) {
    db.close()
    throw err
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
CREATE UNIQUE INDEX calls_key ON calls (provider, day, dedup_key);
CREATE INDEX calls_dedup_key ON calls (provider, dedup_key);
CREATE INDEX calls_provider_day ON calls (provider, day);
CREATE TABLE days (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  state TEXT NOT NULL CHECK (state IN ('current', 'pending', 'imported')),
  PRIMARY KEY (provider, day)
) WITHOUT ROWID;
CREATE TABLE saved_days (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL,
  cost REAL NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  PRIMARY KEY (provider, day)
) WITHOUT ROWID;
`

const INSERT_CALL = `INSERT INTO calls (provider, dedup_key, session_id, day, ts, model, speed, input_tokens, output_tokens,
  reasoning_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, cost_basis, repriceable, price_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

function assertTimeZone(meta: Record<string, string>, provider: string): void {
  if (meta['tz'] === timeZoneKey()) return
  throw new StoreError(`the store was built for time zone ${meta['tz']}, not ${timeZoneKey()}; run \`codeburn store build --provider ${provider}\``)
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

function localMidnight(day: string, offsetDays = 0): Date {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y!, m! - 1, d! + offsetDays)
}

type PriceInputs = { model: string; ts: string; input: number; output: number; cacheWrite: number; cacheRead: number; cacheWrite1h: number; webSearch: number; speed: Speed; provider: string }

/// The token price the session cache serves for a call (cachedCallToApiCall):
/// dated pricing model, plan discount, then local-model savings at $0. Null
/// when the price list no longer prices the model.
function tokenPrice(c: PriceInputs): number | null {
  if (calculateLocalModelSavings(c.model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h)) return 0
  const model = pricingModelAt(c.model, c.ts)
  if (!getModelCosts(model)) return null
  return calculateCost(model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h, c.provider, hasPriceDiscounts())
}

/// Every Claude source the parser reads: config folders and Desktop sessions.
async function sourceRoots(): Promise<string> {
  return JSON.stringify({ config: await getClaudeConfigDirs(), desktop: getDesktopSessionsDirs() })
}

const SETTLE_DAYS = 7

/// Day rows from the stored calls and `saved_days`, the store's own record of
/// each day's figure (seeded from the daily cache by a full build, raised by
/// every build that derives the day current with at least as many calls; never
/// lowered, as `report`'s cache never shrinks a sealed day). Today and days
/// inside the settle window are current from their calls; an older day is
/// current only when its calls reach the saved figure, else imported at it; a
/// past day with no calls and a saved figure is imported.
/// The statements an incremental build runs against `calls`; each must reach
/// rows through an index on the days or keys it names, never a scan of the store.
export const STORE_SQL = {
  targetDays: `INSERT INTO temp.target_days SELECT day FROM days WHERE provider = :p AND (state = 'pending' OR day BETWEEN :from AND :to)
    UNION SELECT day FROM calls WHERE provider = :p AND day BETWEEN :from AND :to
    UNION SELECT day FROM saved_days WHERE provider = :p AND day BETWEEN :from AND :to
    UNION SELECT d.day FROM days d JOIN saved_days s ON s.provider = d.provider AND s.day = d.day
      WHERE d.provider = :p AND d.state = 'current' AND d.calls < s.calls`,
  clearDays: 'DELETE FROM days WHERE provider = :p AND day IN (SELECT day FROM temp.target_days)',
  deriveDays: `INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
    SELECT :p, day,
      CASE WHEN imp THEN s_calls ELSE c_calls END, CASE WHEN imp THEN s_cost ELSE c_cost END,
      CASE WHEN imp THEN s_input ELSE c_input END, CASE WHEN imp THEN s_output ELSE c_output END,
      CASE WHEN imp THEN s_read ELSE c_read END, CASE WHEN imp THEN s_write ELSE c_write END,
      CASE WHEN imp THEN 'imported' ELSE 'current' END
    FROM (
      SELECT t.day AS day, c.day AS c_day,
        s.calls AS s_calls, s.cost AS s_cost, s.input_tokens AS s_input, s.output_tokens AS s_output, s.cache_read_tokens AS s_read, s.cache_write_tokens AS s_write,
        c.calls AS c_calls, c.cost AS c_cost, c.input_tokens AS c_input, c.output_tokens AS c_output, c.cache_read_tokens AS c_read, c.cache_write_tokens AS c_write,
        s.day IS NOT NULL AND t.day < :today AND (c.day IS NULL OR (c.calls < s.calls AND t.day < :cutoff)) AS imp
      FROM temp.target_days t
      LEFT JOIN saved_days s ON s.provider = :p AND s.day = t.day
      LEFT JOIN (SELECT day, SUM(weight) AS calls, SUM(cost) AS cost, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
        FROM calls WHERE provider = :p AND day IN (SELECT day FROM temp.target_days) GROUP BY day) c ON c.day = t.day
    )
    WHERE imp OR c_day IS NOT NULL`,
  raiseSaved: `INSERT INTO saved_days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
    SELECT d.provider, d.day, d.calls, d.cost, d.input_tokens, d.output_tokens, d.cache_read_tokens, d.cache_write_tokens
    FROM days d JOIN temp.target_days t ON t.day = d.day WHERE d.provider = :p AND d.state = 'current'
    ON CONFLICT (provider, day) DO UPDATE SET calls = excluded.calls, cost = excluded.cost, input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens
    WHERE excluded.calls >= saved_days.calls`,
  deleteFrom: 'DELETE FROM calls WHERE provider = ? AND day >= ?',
  earlierCopies: 'SELECT day FROM calls INDEXED BY calls_dedup_key WHERE provider = ? AND dedup_key = ? AND day < ?',
  removeCopy: 'DELETE FROM calls WHERE provider = ? AND dedup_key = ? AND day = ?',
  markPending: "UPDATE days SET state = 'pending' WHERE provider = ? AND day = ?",
  unsettled: `SELECT count(*) AS n FROM days d JOIN saved_days s ON s.provider = d.provider AND s.day = d.day
    WHERE d.provider = :p AND d.state = 'current' AND d.day < :cutoff AND d.calls < s.calls`,
  importCounts: `SELECT
      count(*) FILTER (WHERE d.state = 'imported') AS imported,
      coalesce(sum(d.calls) FILTER (WHERE d.state = 'imported'), 0) AS importedCalls,
      count(*) FILTER (WHERE d.state = 'imported' AND EXISTS (SELECT 1 FROM calls c WHERE c.provider = :p AND c.day = d.day)) AS partial,
      count(*) FILTER (WHERE d.state = 'current' AND s.calls IS NOT NULL AND d.calls > s.calls) AS above
    FROM days d LEFT JOIN saved_days s ON s.provider = d.provider AND s.day = d.day
    WHERE d.provider = :p`,
}

function deriveDays(db: Db, provider: string, from: string, to: string, now: Date): void {
  const today = toDateString(now)
  const cutoff = settleCutoff(now)
  db.prepare('CREATE TEMP TABLE IF NOT EXISTS target_days (day TEXT PRIMARY KEY)').run()
  db.prepare('DELETE FROM temp.target_days').run()
  db.prepare(STORE_SQL.targetDays).run({ p: provider, from, to })
  db.prepare(STORE_SQL.clearDays).run({ p: provider })
  db.prepare(STORE_SQL.deriveDays).run({ p: provider, today, cutoff })
  db.prepare(STORE_SQL.raiseSaved).run({ p: provider })
}

function settleCutoff(now: Date): string {
  return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - SETTLE_DAYS))
}

/// Current days past the settle window holding fewer calls than their saved
/// figure: the next build turns them imported without any new input.
function unsettledCount(db: Db, provider: string): number {
  return Number(db.prepare(STORE_SQL.unsettled).get({ p: provider, cutoff: settleCutoff(new Date()) })?.['n'])
}

function finishPending(db: Db, now: Date): void {
  for (const row of db.prepare("SELECT DISTINCT provider FROM days WHERE state = 'pending'").all()) deriveDays(db, String(row['provider']), '', '', now)
}

export type BuildResult = {
  path: string; created: boolean; filesRead: number; calls: number; days: number; seconds: number; mode: 'full' | 'incremental'
} & ImportCounts

type ImportCounts = { importedDays: number; importedCalls: number; importedWithStoredCalls: number; currentAboveSaved: number }

function importCounts(db: Db, provider: string): ImportCounts {
  const r = db.prepare(STORE_SQL.importCounts).get({ p: provider })
  return { importedDays: Number(r?.['imported']), importedCalls: Number(r?.['importedCalls']), importedWithStoredCalls: Number(r?.['partial']), currentAboveSaved: Number(r?.['above']) }
}

const MAX_INCREMENTAL_GAP_DAYS = 7

/// Parses with no lock held, then writes everything in one transaction on
/// store.sqlite, so a failure or a crash leaves the previous store as it was.
/// A full build replaces the provider's calls and builds its day rows from
/// scratch. An incremental build replaces every local day from the start of
/// the settle window (or the day before the last build's day, if earlier) to
/// today: those are the days whose figure still follows their logs, and a
/// ledger copy stored just before the last build's midnight is replaced with its
/// later transcript twin. Its parse starts one day earlier still so the parser's
/// cross-file and ledger matching sees what a full build sees. Either kind
/// writes nothing when another build committed since it planned.
export async function buildStore(provider: string, opts: { full?: boolean } = {}): Promise<BuildResult> {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const found = inspectPath(path)
  refuseOtherVersion(found, path)

  const tz = timeZoneKey()
  const priceKey = getPricingGenerationKey()
  const settings = getDailyCacheConfigHash()
  const roots = await sourceRoots()
  const now = new Date()
  const today = toDateString(now)

  let fromDay: string | null = null
  if (found.kind === 'ours' && !opts.full) {
    const reader = openRaw(path, true)
    try {
      const meta = inRead(reader, () => readMeta(reader))
      const lastDay = meta[`last_build_day:${provider}`]
      const incremental = lastDay !== undefined && lastDay <= today
        && lastDay >= toDateString(localMidnight(today, -MAX_INCREMENTAL_GAP_DAYS))
        && meta['tz'] === tz && meta['price_key'] === priceKey && meta['settings_key'] === settings && meta[`roots:${provider}`] === roots
      if (incremental) {
        const lastBuildEdge = toDateString(localMidnight(lastDay, -1))
        const settleStart = toDateString(localMidnight(today, -SETTLE_DAYS))
        fromDay = settleStart < lastBuildEdge ? settleStart : lastBuildEdge
      }
    } finally {
      reader.close()
    }
  }
  const range: DateRange = {
    start: fromDay ? localMidnight(fromDay, -1) : new Date(1970, 0, 1),
    end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999),
  }
  const projects = await parseAllSessions(range, provider)
  if (!isSessionHydrationComplete()) {
    throw new StoreError('the parse did not see the complete history (a source was skipped or another CodeBurn holds the session cache); nothing was written, run again')
  }
  const { rows, movable, sessions } = collectRows(projects, provider, fromDay, priceKey)
  const saved = fromDay ? [] : savedDays(provider, tz)

  const afterParse = inspectPath(path)
  refuseOtherVersion(afterParse, path)
  if (afterParse.kind !== found.kind || (afterParse.kind === 'ours' && found.kind === 'ours' && afterParse.generation !== found.generation)) throw changedWhileBuilding()
  const db = openRaw(path, false)
  try {
    if (found.kind !== 'ours') {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      db.exec('PRAGMA journal_mode = WAL')
    }
    inWrite(db, () => {
      const nowFound = readFound(db, path)
      refuseOtherVersion(nowFound, path)
      const unchanged = nowFound.kind === 'ours'
        ? found.kind === 'ours' && nowFound.generation === found.generation
        : found.kind !== 'ours'
      if (!unchanged) throw changedWhileBuilding()
      if (nowFound.kind !== 'ours') {
        db.exec(SCHEMA)
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
        setMeta(db, { schema_version: String(SCHEMA_VERSION) })
      }
      finishPending(db, now)
      if (fromDay) {
        replaceFrom(db, provider, fromDay, rows, movable)
        deriveDays(db, provider, fromDay, '9999-12-31', now)
      } else {
        db.prepare('DELETE FROM calls WHERE provider = ?').run(provider)
        db.prepare('DELETE FROM days WHERE provider = ?').run(provider)
        // The store's own record describes the sources and the zone it was read with.
        const before = readMeta(db)
        if (before[`roots:${provider}`] !== roots || before['tz'] !== tz) db.prepare('DELETE FROM saved_days WHERE provider = ?').run(provider)
        const insert = db.prepare(INSERT_CALL)
        for (const r of rows) insert.run(...r)
        const save = db.prepare(`INSERT INTO saved_days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, day) DO UPDATE SET calls = excluded.calls, cost = excluded.cost,
            input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
            cache_write_tokens = excluded.cache_write_tokens WHERE excluded.calls > saved_days.calls`)
        for (const d of saved) save.run(provider, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
        deriveDays(db, provider, '', '9999-12-31', now)
      }
      setMeta(db, {
        generation: String(Number(nowFound.kind === 'ours' ? nowFound.generation : 0) + 1),
        tz, price_key: priceKey, settings_key: settings,
        [`roots:${provider}`]: roots, [`last_build_day:${provider}`]: today,
        [`last_build_at:${provider}`]: now.toISOString(),
        [`last_build_mode:${provider}`]: fromDay ? 'incremental' : 'full',
        [`last_build_seconds:${provider}`]: String(Math.round((performance.now() - started) / 10) / 100),
      })
    })
    const result = inRead(db, () => {
      const days = Number(db.prepare("SELECT count(*) AS n FROM days WHERE provider = ? AND state != 'imported' AND (? IS NULL OR day >= ?)").get(provider, fromDay, fromDay)?.['n'])
      return { days, ...importCounts(db, provider) }
    })
    return {
      path, created: found.kind !== 'ours', filesRead: sessions, calls: rows.length,
      seconds: Math.round((performance.now() - started) / 10) / 100, mode: fromDay ? 'incremental' : 'full', ...result,
    }
  } finally {
    db.close()
  }
}

function collectRows(projects: Awaited<ReturnType<typeof parseAllSessions>>, provider: string, fromDay: string | null, priceKey: string) {
  const rows: unknown[][] = []
  const sessions = new Set<string>()
  const seenKeys = new Map<string, number>()
  const keyCount = new Map<string, number>()
  const rawKeys: string[] = []
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        if (turn.assistantCalls.length === 0) continue
        const turnDay = dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp)
        for (const call of turn.assistantCalls) {
          if (call.provider !== provider) continue
          const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
          // A key the parser repeats (calls without a message id share
          // `claude:<timestamp>`) is two calls to it, so two rows here. Counted
          // per local day, so a build that replaces the day numbers it alike.
          const seen = `${day}\0${call.deduplicationKey}`
          const repeat = seenKeys.get(seen) ?? 0
          seenKeys.set(seen, repeat + 1)
          keyCount.set(call.deduplicationKey, (keyCount.get(call.deduplicationKey) ?? 0) + 1)
          if (fromDay && day < fromDay) continue
          rawKeys.push(call.deduplicationKey)
          sessions.add(`${project.projectPath}\0${session.sessionId}`)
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
            call.provider, repeat === 0 ? call.deduplicationKey : `${call.deduplicationKey}#${repeat}`, session.sessionId, day, call.timestamp, call.model, call.speed,
            inputs.input, inputs.output, u.reasoningTokens, inputs.cacheRead, inputs.cacheWrite, inputs.cacheWrite1h, inputs.webSearch,
            behavioralCallWeight(call), call.costUSD, call.costBasis ?? null, repriceable, priceKey,
          ])
        }
      }
    }
  }
  // Only a key the parse holds once can name the same call as a stored copy:
  // keys with a message id occur once per parse by the parser's own
  // de-duplication, and id-less keys carry their timestamp, so never span days.
  const movable = rawKeys.map(k => keyCount.get(k) === 1)
  return { rows, movable, sessions: sessions.size }
}

function replaceFrom(db: Db, provider: string, fromDay: string, rows: unknown[][], movable: boolean[]): void {
  db.prepare(STORE_SQL.deleteFrom).run(provider, fromDay)
  const earlier = db.prepare(STORE_SQL.earlierCopies)
  const markPending = db.prepare(STORE_SQL.markPending)
  const insert = db.prepare(INSERT_CALL)
  const remove = db.prepare(STORE_SQL.removeCopy)
  // A call the parse places once, inside the replaced days, wins over a copy
  // of it stored on an earlier day.
  for (const [i, r] of rows.entries()) {
    if (movable[i]) {
      for (const old of earlier.all(r[0], r[1], fromDay)) {
        markPending.run(r[0], old['day'])
        remove.run(r[0], r[1], old['day'])
      }
    }
    insert.run(...r)
  }
}

type SavedDay = { day: string; calls: number; cost: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null }

/// The provider's saved figure for each day the daily cache remembers, read
/// straight from the current-version file (never written), which must name the
/// same time zone. Slices adopted from caches older than v14 hold calls and cost
/// but no token counts; those stay null.
function savedDays(provider: string, tz: string): SavedDay[] {
  let cache: { version?: unknown; tzKey?: unknown; days?: unknown }
  try {
    cache = JSON.parse(readFileSync(dailyCachePath(), 'utf-8')) as typeof cache
  } catch {
    return []
  }
  if (cache.version !== DAILY_CACHE_VERSION || cache.tzKey !== tz || !Array.isArray(cache.days)) return []
  const out: SavedDay[] = []
  for (const day of cache.days as DailyEntry[]) {
    const s = day?.providers && Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
    if (!s || typeof day.date !== 'string' || typeof s.calls !== 'number' || typeof s.cost !== 'number') continue
    if (s.calls === 0 && s.cost === 0) continue
    out.push({
      day: day.date, calls: s.calls, cost: s.cost,
      inputTokens: s.inputTokens ?? null, outputTokens: s.outputTokens ?? null, cacheReadTokens: s.cacheReadTokens ?? null, cacheWriteTokens: s.cacheWriteTokens ?? null,
    })
  }
  return out
}

/// Recomputes each call's token price from its stored fields with the price
/// list now loaded, then re-sums the days, in one transaction and without
/// reading the logs. A call whose cost was not reproducible from its fields at
/// build time, or whose model the list no longer prices, keeps its cost.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  openBuilt(path).close()
  const db = openRaw(path, false)
  try {
    const priceKey = getPricingGenerationKey()
    const now = new Date()
    const result = inWrite(db, () => {
      const found = readFound(db, path)
      refuseOtherVersion(found, path)
      if (found.kind !== 'ours') throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      const meta = readMeta(db)
      assertTimeZone(meta, provider)
      if (meta[`last_build_day:${provider}`] === undefined) throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      const rows = db.prepare(`SELECT id, model, ts, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, web_search_requests, cost, repriceable FROM calls WHERE provider = ?`).all(provider)
      const update = db.prepare('UPDATE calls SET cost = ?, price_key = ? WHERE id = ?')
      let changed = 0
      let kept = 0
      for (const r of rows) {
        const cost = Number(r['repriceable']) !== 1 ? null : tokenPrice({
          model: String(r['model']), ts: String(r['ts']), input: Number(r['input_tokens']), output: Number(r['output_tokens']),
          cacheWrite: Number(r['cache_write_tokens']), cacheRead: Number(r['cache_read_tokens']), cacheWrite1h: Number(r['cache_write_1h_tokens']),
          webSearch: Number(r['web_search_requests']), speed: String(r['speed']) as Speed, provider,
        })
        if (cost === null) { kept++; continue }
        if (cost !== Number(r['cost'])) changed++
        update.run(cost, priceKey, r['id'])
      }
      deriveDays(db, provider, '', '9999-12-31', now)
      setMeta(db, { generation: String(Number(meta['generation'] ?? 0) + 1), price_key: priceKey, settings_key: getDailyCacheConfigHash() })
      return { calls: rows.length, changed, kept, fromPriceKey: meta['price_key'] ?? null }
    })
    return { path, ...result, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db.close()
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; state: string }

const tokens = (v: unknown): number | null => v == null ? null : Number(v)

export function readDays(provider: string, fromDay: string, toDay: string, convert: (usd: number) => number) {
  const path = storePath()
  const db = openBuilt(path)
  try {
    return inRead(db, () => {
      const meta = readMeta(db)
      if (meta[`last_build_day:${provider}`] === undefined) throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      assertTimeZone(meta, provider)
      const days: DayRow[] = db.prepare(`SELECT day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state
        FROM days WHERE provider = ? AND day >= ? AND day <= ? ORDER BY day`).all(provider, fromDay, toDay).map(r => ({
        date: String(r['day']),
        calls: Number(r['calls']),
        cost: convert(Number(r['cost'])),
        inputTokens: tokens(r['input_tokens']),
        outputTokens: tokens(r['output_tokens']),
        cacheReadTokens: tokens(r['cache_read_tokens']),
        cacheWriteTokens: tokens(r['cache_write_tokens']),
        state: String(r['state']),
      }))
      const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, pendingDays: 0, importedDays: 0, importedCalls: 0, daysWithoutTokens: 0 }
      for (const d of days) {
        totals.calls += d.calls
        totals.cost += d.cost
        totals.inputTokens += d.inputTokens ?? 0
        totals.outputTokens += d.outputTokens ?? 0
        totals.cacheReadTokens += d.cacheReadTokens ?? 0
        totals.cacheWriteTokens += d.cacheWriteTokens ?? 0
        if (d.inputTokens === null) totals.daysWithoutTokens++
        if (d.state === 'pending') totals.pendingDays++
        if (d.state === 'imported') { totals.importedDays++; totals.importedCalls += d.calls }
      }
      const calls = Number(db.prepare('SELECT count(*) AS n FROM calls WHERE provider = ?').get(provider)?.['n'])
      const unsettledDays = unsettledCount(db, provider)
      return { complete: totals.pendingDays === 0 && unsettledDays === 0, days, totals: { ...totals, unsettledDays }, store: { path, builtAt: meta[`last_build_at:${provider}`] ?? null, calls, bytes: fileBytes(path) } }
    })
  } finally {
    db.close()
  }
}

export function storeStatus() {
  const path = storePath()
  const db = openBuilt(path)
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
      return {
        path,
        bytes: fileBytes(path),
        schemaVersion: Number(meta['schema_version']),
        generation: Number(meta['generation']),
        timeZone: meta['tz'] ?? null,
        priceKey: meta['price_key'] ?? null,
        tables: { meta: count('meta'), calls: count('calls'), days: count('days') },
        lastBuild,
        pendingDays: Number(db.prepare("SELECT count(*) AS n FROM days WHERE state = 'pending'").get()?.['n']),
        unsettledDays: Object.keys(lastBuild).reduce((n, p) => n + unsettledCount(db, p), 0),
        imports: Object.fromEntries(Object.keys(lastBuild).map(p => [p, importCounts(db, p)])),
      }
    })
  } finally {
    db.close()
  }
}
