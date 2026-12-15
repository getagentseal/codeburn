import { createRequire } from 'node:module'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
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
const SCHEMA_VERSION = 2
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

/// Reads only, in one snapshot, so a foreign or corrupt file is never touched.
function inspect(db: Db, path: string): Found {
  try {
    return inRead(db, () => {
      const appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
      const objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
      if (appId === 0 && objects === 0) return { kind: 'empty' as const }
      if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined
      const meta = hasMeta ? readMeta(db) : {}
      return { kind: 'ours' as const, version: Number(meta['schema_version'] ?? 0), generation: meta['generation'] ?? '' }
    })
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
    throw new StoreError(`${path} was made by an older CodeBurn; run \`codeburn store build --full\` to replace it`)
  }
}

/// A built store of this schema, or a plain error. Never creates or changes a file.
function openBuilt(path: string, readOnly: boolean): { db: Db; ino: number } {
  const notBuilt = new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider claude\``)
  if (!existsSync(path)) throw notBuilt
  const db = openRaw(path, readOnly)
  try {
    const found = inspect(db, path)
    refuseOtherVersion(found, path)
    if (found.kind !== 'ours') throw notBuilt
    return { db, ino: statSync(path).ino }
  } catch (err) {
    db.close()
    throw err
  }
}

function assertSameFile(path: string, ino: number): void {
  let now: number
  try { now = statSync(path).ino } catch { throw changedWhileBuilding() }
  if (now !== ino) throw changedWhileBuilding()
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

const INSERT_CALL = `INSERT INTO calls (provider, dedup_key, session_id, day, ts, model, speed, input_tokens, output_tokens,
  reasoning_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, cost_basis, repriceable, price_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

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

/// Same-day re-sum of pending days from the calls the store holds.
function resumPending(db: Db): void {
  db.exec(`INSERT OR REPLACE INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
    SELECT c.provider, c.day, SUM(c.weight), SUM(c.cost), SUM(c.input_tokens), SUM(c.output_tokens), SUM(c.cache_read_tokens), SUM(c.cache_write_tokens), 'current'
    FROM calls c JOIN days d ON d.provider = c.provider AND d.day = c.day AND d.state = 'pending'
    GROUP BY c.provider, c.day`)
  db.exec("DELETE FROM days WHERE state = 'pending'")
}

export type BuildResult = {
  path: string; created: boolean; filesRead: number; calls: number; days: number; seconds: number; mode: 'full' | 'incremental'
  importedDays: number; importedCalls: number
}

type Plan = { generation: string; ino: number | null; fromDay: string | null; replacing: Found }

/// A full build writes a new file beside the store and swaps it in with one
/// rename; the old store is never changed in place. An incremental build
/// replaces every local day from the day before the last build's day to today
/// inside one transaction of the existing store, so a ledger copy stored just
/// before that build's midnight is replaced together with its later transcript
/// twin. Its parse starts one day earlier still, so the parser's cross-file and
/// ledger matching sees what a full build sees; calls on that day are not written. Either kind writes nothing when another build
/// committed since it started planning.
export async function buildStore(provider: string, opts: { full?: boolean } = {}): Promise<BuildResult> {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const found = inspectPath(path)
  if (found.kind === 'ours' && found.version > SCHEMA_VERSION) refuseOtherVersion(found, path)
  if (!opts.full) refuseOtherVersion(found, path)

  const tz = timeZoneKey()
  const priceKey = getPricingGenerationKey()
  const settings = getDailyCacheConfigHash()
  const roots = await sourceRoots()
  const now = new Date()
  const today = toDateString(now)

  let db: Db | null = null
  let plan: Plan = { generation: '', ino: null, fromDay: null, replacing: found }
  try {
    if (found.kind === 'ours' && found.version === SCHEMA_VERSION) {
      const opened = openBuilt(path, false)
      db = opened.db
      inWrite(db, () => resumPending(db!))
      const meta = inRead(db, () => readMeta(db!))
      const lastDay = meta[`last_build_day:${provider}`]
      const incremental = !opts.full && lastDay !== undefined && lastDay <= today
        && meta['tz'] === tz && meta['price_key'] === priceKey && meta['settings_key'] === settings && meta[`roots:${provider}`] === roots
      plan = { generation: meta['generation'] ?? '', ino: opened.ino, fromDay: incremental ? toDateString(localMidnight(lastDay, -1)) : null, replacing: found }
    }
    const range: DateRange = {
      start: plan.fromDay ? localMidnight(plan.fromDay, -1) : new Date(1970, 0, 1),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999),
    }
    const projects = await parseAllSessions(range, provider)
    if (!isSessionHydrationComplete()) {
      throw new StoreError('the parse did not see the complete history (a source was skipped or another CodeBurn holds the session cache); nothing was written, run again')
    }
    const { rows, sessions } = collectRows(projects, provider, plan.fromDay, priceKey)
    const metaOut = (generation: number): Record<string, string> => ({
      generation: String(generation), tz, price_key: priceKey, settings_key: settings,
      [`roots:${provider}`]: roots, [`last_build_day:${provider}`]: today,
      [`last_build_at:${provider}`]: now.toISOString(),
      [`last_build_mode:${provider}`]: plan.fromDay ? 'incremental' : 'full',
      [`last_build_seconds:${provider}`]: String(Math.round((performance.now() - started) / 10) / 100),
    })
    if (plan.fromDay) {
      const fromDay = plan.fromDay
      inWrite(db!, () => {
        assertSameFile(path, plan.ino!)
        const meta = readMeta(db!)
        if ((meta['generation'] ?? '') !== plan.generation) throw changedWhileBuilding()
        replaceFrom(db!, provider, fromDay, rows)
        resumPending(db!)
        setMeta(db!, metaOut(Number(plan.generation || 0) + 1))
      })
    } else {
      db?.close()
      db = null
      fullBuild(path, provider, rows, tz, plan, metaOut)
    }
    const result = summary(path, provider, plan.fromDay)
    return {
      path, created: found.kind !== 'ours' || found.version !== SCHEMA_VERSION, filesRead: sessions, calls: rows.length,
      seconds: Math.round((performance.now() - started) / 10) / 100, mode: plan.fromDay ? 'incremental' : 'full', ...result,
    }
  } finally {
    db?.close()
  }
}

function collectRows(projects: Awaited<ReturnType<typeof parseAllSessions>>, provider: string, fromDay: string | null, priceKey: string) {
  const rows: unknown[][] = []
  const sessions = new Set<string>()
  const seenKeys = new Map<string, number>()
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        if (turn.assistantCalls.length === 0) continue
        const turnDay = dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp)
        for (const call of turn.assistantCalls) {
          if (call.provider !== provider) continue
          // A key the parser repeats (calls without a message id share
          // `claude:<timestamp>`) is two calls to the parser, so two rows here.
          const repeat = seenKeys.get(call.deduplicationKey) ?? 0
          seenKeys.set(call.deduplicationKey, repeat + 1)
          const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
          if (fromDay && day < fromDay) continue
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
  return { rows, sessions: sessions.size }
}

function replaceFrom(db: Db, provider: string, fromDay: string, rows: unknown[][]): void {
  db.prepare('DELETE FROM calls WHERE provider = ? AND day >= ?').run(provider, fromDay)
  db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND day >= ? AND state = 'current'").run(provider, fromDay)
  const existingDay = db.prepare('SELECT day FROM calls WHERE provider = ? AND dedup_key = ?')
  const markPending = db.prepare("UPDATE days SET state = 'pending' WHERE provider = ? AND day = ? AND state = 'current'")
  const insert = db.prepare(INSERT_CALL)
  const remove = db.prepare('DELETE FROM calls WHERE provider = ? AND dedup_key = ?')
  // The parse's copy of a call wins over one stored outside the replaced days.
  for (const r of rows) {
    const old = existingDay.get(r[0], r[1])
    if (old) {
      markPending.run(r[0], old['day'])
      remove.run(r[0], r[1])
    }
    insert.run(...r)
  }
  db.prepare(`INSERT INTO days (provider, day, state) SELECT DISTINCT provider, day, 'pending' FROM calls WHERE provider = ? AND day >= ?
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending' WHERE state IN ('current', 'imported')`).run(provider, fromDay)
}

function fullBuild(path: string, provider: string, rows: unknown[][], tz: string, plan: Plan, metaOut: (generation: number) => Record<string, string>): void {
  const temp = `${path}.build-${process.pid}-${randomBytes(6).toString('hex')}`
  const dropTemp = () => { for (const p of [temp, temp + '-wal', temp + '-shm']) { try { unlinkSync(p) } catch { /* not there */ } } }
  try {
    const db = openRaw(temp, false)
    try {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      db.exec('PRAGMA journal_mode = WAL')
      inWrite(db, () => {
        db.exec(SCHEMA)
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
        const insert = db.prepare(INSERT_CALL)
        for (const r of rows) insert.run(...r)
        db.exec(`INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
          SELECT provider, day, SUM(weight), SUM(cost), SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens), 'current'
          FROM calls GROUP BY provider, day`)
        const imp = db.prepare(`INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'imported') ON CONFLICT (provider, day) DO NOTHING`)
        for (const d of importableDays(provider, tz)) imp.run(provider, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
        setMeta(db, { schema_version: String(SCHEMA_VERSION), ...metaOut(Number(plan.generation || 0) + 1) })
      })
      const check = db.prepare('PRAGMA quick_check').get()?.['quick_check']
      const stored = Number(db.prepare('SELECT count(*) AS n FROM calls').get()?.['n'])
      if (check !== 'ok' || stored !== rows.length) throw new StoreError(`the new store failed its check (${String(check)}, ${stored} of ${rows.length} calls); the old store is unchanged`)
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
    swapIn(temp, path, plan)
  } finally {
    dropTemp()
  }
}

/// Replaces the store with the finished file in one rename, only while holding
/// the old store's write lock, with its WAL empty and its generation (or, for
/// a store of another schema, its file identity) unchanged since planning.
function swapIn(temp: string, path: string, plan: Plan): void {
  if (plan.replacing.kind === 'absent') {
    try {
      linkSync(temp, path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw changedWhileBuilding()
      throw err
    }
    return
  }
  const old = openRaw(path, false)
  try {
    old.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    inWrite(old, () => {
      const now = inspectInTransaction(old, path)
      const same = plan.replacing.kind === 'ours' && plan.replacing.version === SCHEMA_VERSION
        ? now.kind === 'ours' && now.generation === plan.generation && plan.ino === statSync(path).ino
        : now.kind === plan.replacing.kind && (now.kind !== 'ours' || (plan.replacing.kind === 'ours' && now.version === plan.replacing.version))
      if (!same) throw changedWhileBuilding()
      if (existsSync(path + '-wal') && statSync(path + '-wal').size > 0) throw new StoreError('the store is being read by another CodeBurn; nothing was replaced, run again')
      renameSync(temp, path)
    })
  } finally {
    old.close()
  }
}

function inspectInTransaction(db: Db, path: string): Found {
  const appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
  const objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
  if (appId === 0 && objects === 0) return { kind: 'empty' }
  if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
  const meta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() ? readMeta(db) : {}
  return { kind: 'ours', version: Number(meta['schema_version'] ?? 0), generation: meta['generation'] ?? '' }
}

function summary(path: string, provider: string, fromDay: string | null) {
  const { db } = openBuilt(path, true)
  try {
    return inRead(db, () => {
      const days = Number(db.prepare("SELECT count(*) AS n FROM days WHERE provider = ? AND state != 'imported' AND (? IS NULL OR day >= ?)").get(provider, fromDay, fromDay)?.['n'])
      const imp = db.prepare("SELECT count(*) AS n, coalesce(sum(calls), 0) AS c FROM days WHERE provider = ? AND state = 'imported'").get(provider)
      return { days, importedDays: Number(imp?.['n']), importedCalls: Number(imp?.['c']) }
    })
  } finally {
    db.close()
  }
}

type ImportDay = { day: string; calls: number; cost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/// Days the daily cache remembers, read straight from the current-version file
/// (never written). The cache must name the same time zone, and only a provider
/// slice with its token breakdown can be split off the day exactly.
function importableDays(provider: string, tz: string): ImportDay[] {
  let cache: { version?: unknown; tzKey?: unknown; days?: unknown }
  try {
    cache = JSON.parse(readFileSync(dailyCachePath(), 'utf-8')) as typeof cache
  } catch {
    return []
  }
  if (cache.version !== DAILY_CACHE_VERSION || cache.tzKey !== tz || !Array.isArray(cache.days)) return []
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

/// Recomputes each call's token price from its stored fields with the price
/// list now loaded, then re-sums the days, in one transaction and without
/// reading the logs. A call whose cost was not reproducible from its fields at
/// build time, or whose model the list no longer prices, keeps its cost.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  const { db, ino } = openBuilt(path, false)
  try {
    const priceKey = getPricingGenerationKey()
    const result = inWrite(db, () => {
      assertSameFile(path, ino)
      const meta = readMeta(db)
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
      db.prepare(`UPDATE days SET state = 'pending' WHERE provider = ? AND state = 'current'`).run(provider)
      resumPending(db)
      setMeta(db, { generation: String(Number(meta['generation'] ?? 0) + 1), price_key: priceKey, settings_key: getDailyCacheConfigHash() })
      return { calls: rows.length, changed, kept, fromPriceKey: meta['price_key'] ?? null }
    })
    return { path, ...result, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db.close()
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; state: string }

export function readDays(provider: string, fromDay: string, toDay: string, convert: (usd: number) => number) {
  const path = storePath()
  const { db } = openBuilt(path, true)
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
  const { db } = openBuilt(path, true)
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
        generation: Number(meta['generation']),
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
