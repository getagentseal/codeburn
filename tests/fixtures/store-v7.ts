// The store builder as of schema 7, frozen so the upgrade to schema 8 can be tested.

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from '../../src/cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from '../../src/sqlite.js'
import { cachedCallToApiCall, collectJsonlFiles, parseClaudeFileFull } from '../../src/parser.js'
import { dateKey } from '../../src/day-aggregator.js'
import { behavioralCallWeight } from '../../src/behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getModelCosts, getPricingGenerationKey, hasPriceDiscounts, loadPricing, pricingModelAt } from '../../src/models.js'
import type { Speed } from '../../src/types.js'
import { getDailyCacheConfigHash } from '../../src/usage-aggregator.js'
import { DAILY_CACHE_VERSION, dailyCachePath, toDateString, type DailyEntry } from '../../src/daily-cache.js'
import { claude, getClaudeConfigDirs, getDesktopSessionsDirs } from '../../src/providers/claude.js'
import { readConfig } from '../../src/config.js'

const APPLICATION_ID = 1128420145
const LOCK_APPLICATION_ID = 1128420146
const SCHEMA_VERSION = 7
const BUSY_TIMEOUT_MS = 120_000
const PROVIDER = 'claude'
const DERIVE_EVERY_MS = 2_000
const REPRICE_BATCH = 5_000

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

type Found = { kind: 'absent' } | { kind: 'empty' } | { kind: 'ours'; version: number }

function readFound(db: Db, path: string): Found {
  const appId = Number(db.prepare(STORE_SQL.appId).get()?.['application_id'])
  const objects = Number(db.prepare(STORE_SQL.objects).get()?.['n'])
  if (appId === 0 && objects === 0) return { kind: 'empty' }
  if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
  const meta = db.prepare(STORE_SQL.hasMeta).get() ? readMeta(db) : {}
  return { kind: 'ours', version: Number(meta['schema_version'] ?? 0) }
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
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  seen_dev INTEGER, seen_ino INTEGER, seen_mtime REAL, seen_size INTEGER,
  read_dev INTEGER, read_ino INTEGER, read_mtime REAL, read_size INTEGER,
  read_at TEXT,
  failed_at TEXT,
  gone_at TEXT
);
CREATE UNIQUE INDEX files_live_path ON files (path) WHERE gone_at IS NULL;
CREATE TABLE calls (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  idless INTEGER NOT NULL,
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
CREATE UNIQUE INDEX calls_file_key ON calls (file_id, dedup_key);
CREATE INDEX calls_claims ON calls (provider, claim_key, file_id);
CREATE INDEX calls_provider_day ON calls (provider, day);
CREATE INDEX calls_idless ON calls (file_id) WHERE idless = 1;
CREATE TABLE days (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  copies INTEGER NOT NULL DEFAULT 0,
  disputed INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('current', 'pending', 'imported')),
  PRIMARY KEY (provider, day)
) WITHOUT ROWID;
CREATE TABLE legacy_days (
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

const INSERT_CALL = `INSERT INTO calls (file_id, provider, dedup_key, claim_key, idless, session_id, day, ts, model, speed, input_tokens, output_tokens,
  reasoning_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, cost_basis, repriceable, price_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

/// A message belongs to the file with the lowest id among the files holding
/// its id, and every row that file has for it counts (advisor calls included).
/// A call without a message id always counts.
const COUNTED = `(c.idless = 1 OR c.file_id = (SELECT min(m.file_id) FROM calls m WHERE m.provider = c.provider AND m.claim_key = c.claim_key))`

const SAME = (a: string, b: string) => `${a}.day = ${b}.day AND ${a}.input_tokens = ${b}.input_tokens AND ${a}.output_tokens = ${b}.output_tokens
  AND ${a}.reasoning_tokens = ${b}.reasoning_tokens AND ${a}.cache_read_tokens = ${b}.cache_read_tokens AND ${a}.cache_write_tokens = ${b}.cache_write_tokens
  AND ${a}.cache_write_1h_tokens = ${b}.cache_write_1h_tokens AND ${a}.web_search_requests = ${b}.web_search_requests AND ${a}.cost = ${b}.cost`

/// A stored row whose message another file holds differently (another day,
/// other tokens or cost, or a call one copy has and the other lacks).
const DISPUTED = `(c.idless = 0 AND EXISTS (SELECT 1 FROM calls d WHERE d.provider = c.provider AND d.claim_key = c.claim_key AND d.file_id != c.file_id
  AND (NOT EXISTS (SELECT 1 FROM calls e WHERE e.file_id = c.file_id AND e.dedup_key = d.dedup_key AND ${SAME('e', 'd')})
    OR NOT EXISTS (SELECT 1 FROM calls e WHERE e.file_id = d.file_id AND e.dedup_key = c.dedup_key AND ${SAME('e', 'c')}))))`

const UNREAD = `gone_at IS NULL AND (read_at IS NULL OR failed_at IS NOT NULL OR seen_ino IS NULL OR read_mtime IS NULL
  OR read_dev IS NOT seen_dev OR read_ino IS NOT seen_ino OR read_mtime IS NOT seen_mtime OR read_size IS NOT seen_size)`

/// Every statement the store runs. Each one that reads `calls` reaches its
/// rows through an index on the file, keys or days it names; the query-plan
/// test holds all of them to that.
export const STORE_SQL = {
  appId: 'PRAGMA application_id',
  objects: 'SELECT count(*) AS n FROM sqlite_master',
  hasMeta: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  readMeta: 'SELECT key, value FROM meta',
  setMeta: 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  insertLegacy: 'INSERT INTO legacy_days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  pendDay: "INSERT INTO days (provider, day, state) VALUES (?, ?, 'pending')",
  liveFiles: 'SELECT path FROM files WHERE gone_at IS NULL',
  allFiles: 'SELECT * FROM files',
  markGonePath: 'UPDATE files SET gone_at = ? WHERE gone_at IS NULL AND path = ?',
  markGoneId: 'UPDATE files SET gone_at = ? WHERE id = ?',
  markFailed: 'UPDATE files SET failed_at = ? WHERE id = ?',
  upsertFile: `INSERT INTO files (path, seen_dev, seen_ino, seen_mtime, seen_size) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (path) WHERE gone_at IS NULL DO UPDATE SET seen_dev = excluded.seen_dev, seen_ino = excluded.seen_ino,
      seen_mtime = excluded.seen_mtime, seen_size = excluded.seen_size`,
  markAllUnread: 'UPDATE files SET read_mtime = NULL WHERE gone_at IS NULL',
  fileRead: `UPDATE files SET read_dev = ?, read_ino = ?, read_mtime = ?, read_size = ?, seen_dev = ?, seen_ino = ?, seen_mtime = ?, seen_size = ?,
    read_at = ?, failed_at = NULL WHERE id = ?`,
  unreadCount: `SELECT count(*) AS n FROM files WHERE ${UNREAD}`,
  clearKeys: 'DELETE FROM temp.touched_keys',
  addKey: 'INSERT OR IGNORE INTO temp.touched_keys (key) VALUES (?)',
  fileKeys: 'INSERT OR IGNORE INTO temp.touched_keys SELECT claim_key FROM calls WHERE file_id = ?',
  markCopies: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, c.day, 'pending'
    FROM temp.touched_keys k CROSS JOIN calls c INDEXED BY calls_claims WHERE c.provider = :p AND c.claim_key = k.key
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  deleteFile: 'DELETE FROM calls WHERE file_id = ?',
  insertCall: INSERT_CALL,
  clearTargets: 'DELETE FROM temp.target_days',
  targetDays: "INSERT INTO temp.target_days SELECT day FROM days WHERE provider = :p AND state = 'pending'",
  targetCount: 'SELECT count(*) AS n FROM temp.target_days',
  clearDays: 'DELETE FROM days WHERE provider = :p AND day IN (SELECT day FROM temp.target_days)',
  deriveDays: `INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, copies, disputed, state)
    SELECT :p, day,
      CASE WHEN imp THEN l_calls ELSE coalesce(c_calls, 0) END, CASE WHEN imp THEN l_cost ELSE coalesce(c_cost, 0) END,
      CASE WHEN imp THEN l_input ELSE coalesce(c_input, 0) END, CASE WHEN imp THEN l_output ELSE coalesce(c_output, 0) END,
      CASE WHEN imp THEN l_read ELSE coalesce(c_read, 0) END, CASE WHEN imp THEN l_write ELSE coalesce(c_write, 0) END,
      coalesce(copies, 0), coalesce(disputed, 0), CASE WHEN imp THEN 'imported' ELSE 'current' END
    FROM (
      SELECT t.day AS day, c.day AS c_day, n.disputed AS disputed, n.copies AS copies,
        l.calls AS l_calls, l.cost AS l_cost, l.input_tokens AS l_input, l.output_tokens AS l_output, l.cache_read_tokens AS l_read, l.cache_write_tokens AS l_write,
        c.calls AS c_calls, c.cost AS c_cost, c.input_tokens AS c_input, c.output_tokens AS c_output, c.cache_read_tokens AS c_read, c.cache_write_tokens AS c_write,
        l.day IS NOT NULL AND t.day <= :firstDay AND l.calls > coalesce(c.calls, 0) AS imp
      FROM temp.target_days t
      LEFT JOIN legacy_days l ON l.provider = :p AND l.day = t.day
      LEFT JOIN (SELECT c.day AS day, SUM(c.weight) AS calls, SUM(c.cost) AS cost, SUM(c.input_tokens) AS input_tokens, SUM(c.output_tokens) AS output_tokens,
        SUM(c.cache_read_tokens) AS cache_read_tokens, SUM(c.cache_write_tokens) AS cache_write_tokens
        FROM calls c WHERE c.provider = :p AND c.day IN (SELECT day FROM temp.target_days) AND ${COUNTED} GROUP BY c.day) c ON c.day = t.day
      LEFT JOIN (SELECT c.day AS day, count(*) AS copies, MAX(${DISPUTED}) AS disputed
        FROM calls c WHERE c.provider = :p AND c.day IN (SELECT day FROM temp.target_days) GROUP BY c.day) n ON n.day = t.day
    )
    WHERE imp OR c_day IS NOT NULL OR disputed = 1`,
  repriceBatch: `SELECT c.id, c.model, c.ts, c.speed, c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_write_tokens,
    c.cache_write_1h_tokens, c.web_search_requests, c.cost, c.repriceable FROM calls c WHERE c.id > ? ORDER BY c.id LIMIT ${REPRICE_BATCH}`,
  repriceCall: 'UPDATE calls SET cost = ?, price_key = ? WHERE id = ?',
  pendAllDays: "UPDATE days SET state = 'pending' WHERE provider = ?",
  readDays: `SELECT day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, copies, disputed, state
    FROM days WHERE provider = ? AND day >= ? AND day <= ? ORDER BY day`,
  fillState: `SELECT count(*) AS n, count(*) FILTER (WHERE failed_at IS NOT NULL OR seen_ino IS NULL) AS failed,
    count(*) FILTER (WHERE seen_mtime IS NULL) AS untimed, max(seen_mtime) AS newest FROM files WHERE ${UNREAD}`,
  pendingCount: "SELECT count(*) AS n FROM days WHERE state = 'pending'",
  filesCount: 'SELECT count(*) AS n FROM files',
  goneCount: 'SELECT count(*) AS n FROM files WHERE gone_at IS NOT NULL',
  daysCount: 'SELECT count(*) AS n FROM days',
  legacyCount: 'SELECT count(*) AS n FROM legacy_days',
  copiesOnDays: 'SELECT coalesce(sum(copies), 0) AS n FROM days',
  disputedCount: 'SELECT count(*) AS n FROM days WHERE disputed = 1',
  idlessRows: 'SELECT count(*) AS n FROM calls c INDEXED BY calls_idless WHERE c.idless = 1',
}

function assertTimeZone(meta: Record<string, string>, provider: string): void {
  if (meta['tz'] === timeZoneKey()) return
  throw new StoreError(`the store was built for time zone ${meta['tz']}, not ${timeZoneKey()}; moving days to another zone is not supported yet (\`codeburn store\` ${provider})`)
}

function readMeta(db: Db): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of db.prepare(STORE_SQL.readMeta).all()) out[String(row['key'])] = String(row['value'])
  return out
}

function setMeta(db: Db, values: Record<string, string>): void {
  const stmt = db.prepare(STORE_SQL.setMeta)
  for (const [k, v] of Object.entries(values)) stmt.run(k, v)
}

function fileBytes(path: string): number {
  const size = (p: string) => { try { return statSync(p).size } catch { return 0 } }
  return size(path) + size(path + '-wal')
}

/// One store build or reprice at a time: each holds a write transaction on a
/// small file beside the store for its whole run. The operating system drops
/// the lock with the process, so a killed run leaves nothing to clean up.
const anotherRun = () => new StoreError('another store build or reprice is running; run again when it has finished')

function takeLock(): Db {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const path = join(getCodeburnCacheDir(), 'store.lock.sqlite')
  const notOurs = (appId: number) => new StoreError(`${path} is not a CodeBurn store lock (application id ${appId}); move it away and run again`)
  if (existsSync(path)) {
    const reader = openRaw(path, true)
    try {
      reader.exec('PRAGMA busy_timeout = 0')
      const appId = Number(reader.prepare(STORE_SQL.appId).get()?.['application_id'])
      const objects = Number(reader.prepare(STORE_SQL.objects).get()?.['n'])
      if (appId !== LOCK_APPLICATION_ID && !(appId === 0 && objects === 0)) throw notOurs(appId)
    } catch (err) {
      if (err instanceof StoreError) throw err
      if (((err as { errcode?: number }).errcode ?? 0) % 256 === 5) throw anotherRun()
      throw new StoreError(`${path} is not a CodeBurn store lock (${err instanceof Error ? err.message : String(err)}); move it away and run again`)
    } finally {
      reader.close()
    }
  }
  const db = openRaw(path, false)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    if (Number(db.prepare(STORE_SQL.appId).get()?.['application_id']) !== LOCK_APPLICATION_ID) db.exec(`PRAGMA application_id = ${LOCK_APPLICATION_ID}`)
    db.exec('BEGIN IMMEDIATE')
    return db
  } catch (err) {
    db.close()
    if (((err as { errcode?: number }).errcode ?? 0) % 256 === 5) throw anotherRun()
    throw err
  }
}

function releaseLock(lock: Db): void {
  try { lock.exec('ROLLBACK') } catch { /* closing releases it */ }
  lock.close()
}

type PriceInputs = { model: string; ts: string; input: number; output: number; cacheWrite: number; cacheRead: number; cacheWrite1h: number; webSearch: number; speed: Speed; provider: string }

/// The token price the session cache serves for a call (cachedCallToApiCall):
/// dated pricing model, plan discount, then local-model savings at $0. Null
/// when the price list does not price the model.
function tokenPrice(c: PriceInputs): number | null {
  if (calculateLocalModelSavings(c.model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h)) return 0
  const model = pricingModelAt(c.model, c.ts)
  if (!getModelCosts(model)) return null
  return calculateCost(model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h, c.provider, hasPriceDiscounts())
}

function deriveDays(db: Db): number {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS target_days (day TEXT PRIMARY KEY)')
  db.prepare(STORE_SQL.clearTargets).run()
  db.prepare(STORE_SQL.targetDays).run({ p: PROVIDER })
  const n = Number(db.prepare(STORE_SQL.targetCount).get()?.['n'])
  if (n === 0) return 0
  db.prepare(STORE_SQL.clearDays).run({ p: PROVIDER })
  db.prepare(STORE_SQL.deriveDays).run({ p: PROVIDER, firstDay: readMeta(db)['first_fill_day'] ?? '' })
  return n
}

type Fp = { dev: number; ino: number; mtime: number; size: number; regular: boolean }
const sameFp = (a: Fp | null, b: Fp | null) => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.mtime === b.mtime && a.size === b.size

async function statFp(path: string): Promise<Fp | 'gone' | null> {
  try {
    const s = await stat(path)
    return { dev: s.dev, ino: s.ino, mtime: s.mtimeMs, size: s.size, regular: s.isFile() }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : null
  }
}

const FP_COLUMNS = ['dev', 'ino', 'mtime', 'size'] as const
const rowFp = (r: Row, prefix: 'seen' | 'read'): Fp | null => FP_COLUMNS.some(k => r[`${prefix}_${k}`] == null) ? null : {
  dev: Number(r[`${prefix}_dev`]), ino: Number(r[`${prefix}_ino`]), mtime: Number(r[`${prefix}_mtime`]), size: Number(r[`${prefix}_size`]), regular: true,
}

async function listable(dir: string, missingIsFine: boolean): Promise<boolean> {
  try {
    await readdir(dir)
    return true
  } catch (err) {
    return missingIsFine && (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/// Discovery exactly as `report` walks Claude transcripts: config and Desktop
/// project folders in provider order, each folder's files in collection order.
/// The walk reads a folder it cannot list as empty, so every root and project
/// folder is listed once more here and the failures are counted.
async function discoverFiles(configDirs: string[]): Promise<{ paths: string[]; unlistable: number }> {
  const sources = await claude.discoverSessions()
  if (sources.some(s => s.sourceKind === 'claude-desktop-ledger')) {
    throw new StoreError('Claude Desktop usage ledger files were found; ledger sources are not supported by the experimental store yet, nothing was written')
  }
  let unlistable = 0
  for (const dir of configDirs) if (!await listable(join(dir, 'projects'), true)) unlistable++
  for (const dir of getDesktopSessionsDirs()) if (!await listable(dir, true)) unlistable++
  const paths: string[] = []
  for (const s of sources) {
    unlistable += await unlistableIn(s.path)
    paths.push(...await collectJsonlFiles(s.path))
  }
  return { paths, unlistable }
}

/// Folders under a project folder that cannot be listed, walking the same tree
/// collectJsonlFiles walks (it reads such a folder as empty): the folder, its
/// subagents tree, and the subagents tree of every entry that is not a file.
async function unlistableIn(dir: string): Promise<number> {
  let failures = 0
  const list = async (d: string, missingIsFine: boolean) => {
    try {
      return await readdir(d, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!(missingIsFine && (code === 'ENOENT' || code === 'ENOTDIR'))) failures++
      return null
    }
  }
  const walk = async (d: string, missingIsFine: boolean): Promise<void> => {
    for (const e of await list(d, missingIsFine) ?? []) if (e.isDirectory()) await walk(join(d, e.name), false)
  }
  const top = await list(dir, false)
  if (!top) return failures
  await walk(join(dir, 'subagents'), true)
  for (const e of top) if (!e.name.endsWith('.jsonl') && !e.isFile()) await walk(join(dir, e.name, 'subagents'), true)
  return failures
}

/// Plan discounts change every stored price but live outside the price list key.
async function settingsKeyNow(): Promise<string> {
  const discounts = (await readConfig()).discounts ?? {}
  return `${getDailyCacheConfigHash()}\u0002discounts=${JSON.stringify(Object.entries(discounts).sort())}`
}

/// One file's calls as `report` prices and dates them, or null when the read
/// did not reach the end of the file. The message id is the claim; a key
/// repeated inside the file gets a `#n` ordinal on its own key only.
async function parseFile(path: string, fileId: number, priceKey: string): Promise<unknown[][] | null> {
  const testMax = process.env['CODEBURN_STORE_TEST_MAX_BYTES']
  const read = { whole: false, ...(testMax ? { maxBytes: Number(testMax) } : {}) }
  const parsed = await parseClaudeFileFull(path, new Set(), read)
  if (!read.whole) return null
  const rows: unknown[][] = []
  const seen = new Map<string, number>()
  for (const turn of parsed?.turns ?? []) {
    if (turn.calls.length === 0) continue
    const turnDay = dateKey(turn.timestamp || turn.calls[0]!.timestamp)
    for (const cached of turn.calls) {
      const call = cachedCallToApiCall(cached)
      if (call.provider !== PROVIDER) continue
      const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
      const raw = call.deduplicationKey
      const repeat = seen.get(raw) ?? 0
      seen.set(raw, repeat + 1)
      const key = repeat === 0 ? raw : `${raw}#${repeat}`
      const idless = raw.startsWith('claude:')
      const u = call.usage
      const inputs: PriceInputs = {
        model: call.model, ts: call.timestamp, input: u.inputTokens,
        output: billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
        cacheWrite: u.cacheCreationInputTokens, cacheRead: u.cacheReadInputTokens,
        cacheWrite1h: call.cacheCreationOneHourTokens ?? 0, webSearch: u.webSearchRequests, speed: call.speed, provider: call.provider,
      }
      const recorded = call.costBasis === 'recorded' || call.costBasis === 'included'
      const price = recorded ? undefined : tokenPrice(inputs)
      const repriceable = !recorded && (price === null || price === call.costUSD) ? 1 : 0
      rows.push([
        fileId, call.provider, key, idless ? key : raw.replace(/:advisor:\d+$/, ''), idless ? 1 : 0, turn.sessionId ?? '', day, call.timestamp, call.model, call.speed,
        inputs.input, inputs.output, u.reasoningTokens, inputs.cacheRead, inputs.cacheWrite, inputs.cacheWrite1h, inputs.webSearch,
        behavioralCallWeight(call), call.costUSD, call.costBasis ?? null, repriceable, priceKey,
      ])
    }
  }
  return rows
}

export type BuildResult = {
  path: string; created: boolean; mode: 'full' | 'incremental'
  filesFound: number; filesRead: number; filesSkipped: number; filesGone: number; filesUnreadable: number; filesChangedWhileRead: number
  unlistableFolders: number; unreadFiles: number; stopped: boolean; secondsOverLimit: number; storedCopiesWritten: number; daysDerived: number; legacyDays: number; repriced: boolean; seconds: number
}

async function testPause(): Promise<void> {
  const dir = process.env['CODEBURN_STORE_TEST_PAUSE']
  if (!dir) return
  writeFileSync(join(dir, `parsed-${process.pid}`), '')
  while (!existsSync(join(dir, `go-${process.pid}`))) await new Promise(r => setTimeout(r, 25))
}

/// Fills the store file by file, alone (see takeLock). Discovery hands every
/// new path an id in discovery order before anything is read; files are then
/// read newest first, each in its own short transaction that replaces exactly
/// that file's rows. Days touched are marked pending and re-derived every few
/// seconds and at every stop. Vanished files keep their rows. A stop, a kill
/// or a crash leaves the unread files for the next build.
export async function buildStore(provider: string, opts: { full?: boolean; maxSeconds?: number } = {}): Promise<BuildResult> {
  const started = performance.now()
  const elapsed = () => (performance.now() - started) / 1000
  const path = storePath()
  const lock = takeLock()
  try {
    const found = inspectPath(path)
    refuseOtherVersion(found, path)
    await loadPricing()
    return await fill(path, found, provider, opts, elapsed)
  } finally {
    releaseLock(lock)
  }
}

async function fill(path: string, found: Found, provider: string, opts: { full?: boolean; maxSeconds?: number }, elapsed: () => number): Promise<BuildResult> {
  const tz = timeZoneKey()
  const priceKey = getPricingGenerationKey()
  const settingsKey = await settingsKeyNow()
  const configDirs = await getClaudeConfigDirs()

  const { paths, unlistable } = await discoverFiles(configDirs)
  const fps = await Promise.all(paths.map(statFp))
  const discovered = paths.flatMap((p, i) => fps[i] === 'gone' ? [] : [{ path: p, fp: fps[i] as Fp | null }])

  const gone: string[] = []
  if (found.kind === 'ours') {
    const reader = openRaw(path, true)
    let known: Row[]
    let meta: Record<string, string>
    try {
      ({ known, meta } = inRead(reader, () => ({ meta: readMeta(reader), known: reader.prepare(STORE_SQL.liveFiles).all() })))
    } finally {
      reader.close()
    }
    assertTimeZone(meta, provider)
    const recorded = JSON.parse(meta['config_roots'] ?? '[]') as string[]
    if (recorded.length > 0 && !recorded.some(r => configDirs.includes(r))) {
      throw new StoreError(`the store was made from the Claude data folder ${recorded.join(', ')}, and none of it is configured now (CLAUDE_CONFIG_DIR changed?); move store.sqlite away to start a store for this folder`)
    }
    // A failed listing reads as an empty folder: only a file's own stat says it is gone.
    const here = new Set(discovered.map(f => f.path))
    for (const r of known) {
      const p = String(r['path'])
      if (here.has(p)) continue
      const fp = await statFp(p)
      if (fp === 'gone') gone.push(p)
      else discovered.push({ path: p, fp })
    }
  }

  const db = openRaw(path, false)
  try {
    if (found.kind !== 'ours') {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      db.exec('PRAGMA journal_mode = WAL')
    }
    db.exec('CREATE TEMP TABLE IF NOT EXISTS touched_keys (key TEXT PRIMARY KEY)')
    const nowIso = () => new Date().toISOString()

    const plan = inWrite(db, () => {
      const nowFound = readFound(db, path)
      refuseOtherVersion(nowFound, path)
      let created = false
      let legacyDays = 0
      if (nowFound.kind !== 'ours') {
        db.exec(SCHEMA)
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
        setMeta(db, {
          schema_version: String(SCHEMA_VERSION), tz, first_fill_day: toDateString(new Date()), created_at: nowIso(),
          price_key: priceKey, settings_key: settingsKey, config_roots: JSON.stringify(configDirs),
        })
        const save = db.prepare(STORE_SQL.insertLegacy)
        const pend = db.prepare(STORE_SQL.pendDay)
        for (const d of legacyFigures(PROVIDER, tz)) {
          save.run(PROVIDER, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
          pend.run(PROVIDER, d.day)
          legacyDays++
        }
        created = true
      }
      const markGone = db.prepare(STORE_SQL.markGonePath)
      for (const g of gone) markGone.run(nowIso(), g)
      const upsert = db.prepare(STORE_SQL.upsertFile)
      for (const f of discovered) upsert.run(f.path, f.fp?.dev ?? null, f.fp?.ino ?? null, f.fp?.mtime ?? null, f.fp?.size ?? null)
      if (opts.full) db.prepare(STORE_SQL.markAllUnread).run()
      const meta = readMeta(db)
      const repriced = meta['price_key'] !== priceKey || meta['settings_key'] !== settingsKey
      if (repriced) {
        repriceRows(db, priceKey)
        setMeta(db, { price_key: priceKey, settings_key: settingsKey })
      }
      setMeta(db, { unlistable_folders: String(unlistable) })
      deriveDays(db)
      const files = db.prepare(STORE_SQL.allFiles).all()
      const live = files.filter(r => r['gone_at'] == null)
      return {
        created, legacyDays, repriced,
        filesGone: files.length - live.length,
        live: live.map(r => ({ id: Number(r['id']), path: String(r['path']), seen: rowFp(r, 'seen'), read: rowFp(r, 'read'), failed: r['failed_at'] != null })),
      }
    })

    const toRead = plan.live
      .filter(f => f.failed || f.seen === null || !sameFp(f.seen, f.read))
      .sort((a, b) => (b.seen?.mtime ?? Infinity) - (a.seen?.mtime ?? Infinity))
    const result: BuildResult = {
      path, created: plan.created, mode: opts.full ? 'full' : 'incremental',
      filesFound: discovered.length, filesRead: 0, filesSkipped: plan.live.length - toRead.length, filesGone: plan.filesGone, filesUnreadable: 0, filesChangedWhileRead: 0,
      unlistableFolders: unlistable, unreadFiles: toRead.length, stopped: false, secondsOverLimit: 0, storedCopiesWritten: 0, daysDerived: 0,
      legacyDays: plan.legacyDays, repriced: plan.repriced, seconds: 0,
    }

    const stopAfter = Number(process.env['CODEBURN_STORE_TEST_STOP_AFTER'] ?? Infinity)
    const killAfter = Number(process.env['CODEBURN_STORE_TEST_KILL_AFTER'] ?? Infinity)
    const insert = db.prepare(STORE_SQL.insertCall)
    let lastDerive = performance.now()
    let done = 0
    const progress = () => {
      const next = toRead[done]
      const hint = !next ? 'no file left to read' : next.seen ? `days from ${nextDay(dateKey(new Date(next.seen.mtime).toISOString()))} estimated read` : 'no day estimated read yet'
      process.stderr.write(`codeburn store: read ${done} of ${toRead.length} files in ${elapsed().toFixed(1)}s, ${hint}\n`)
    }
    const markGone = (id: number) => { result.filesGone++; inWrite(db, () => db.prepare(STORE_SQL.markGoneId).run(nowIso(), id)) }
    const markFailed = (id: number) => { result.filesUnreadable++; inWrite(db, () => db.prepare(STORE_SQL.markFailed).run(nowIso(), id)) }
    for (const f of toRead) {
      if (opts.maxSeconds !== undefined && elapsed() >= opts.maxSeconds) {
        result.stopped = true
        result.secondsOverLimit = Math.round((elapsed() - opts.maxSeconds) * 100) / 100
        break
      }
      if (done >= stopAfter) { result.stopped = true; break }
      done++
      const before = await statFp(f.path)
      if (before === 'gone') { markGone(f.id); continue }
      if (before === null || !before.regular) { markFailed(f.id); continue }
      let rows = await parseFile(f.path, f.id, priceKey)
      await testPause()
      const after = await statFp(f.path)
      if (after === 'gone') { markGone(f.id); continue }
      if (rows === null || after === null) { markFailed(f.id); continue }
      // Stamped read only from a read the file did not change under. Grown in
      // place, the rows hold everything it had before, so they are written but
      // the file stays unread; replaced or shortened, nothing is written.
      const steady = sameFp(before, after)
      if (!steady) result.filesChangedWhileRead++
      if (!after.regular || after.dev !== before.dev || after.ino !== before.ino || after.size < before.size) continue
      inWrite(db, () => {
        db.prepare(STORE_SQL.clearKeys).run()
        db.prepare(STORE_SQL.fileKeys).run(f.id)
        const addKey = db.prepare(STORE_SQL.addKey)
        for (const row of rows!) addKey.run(row[3])
        db.prepare(STORE_SQL.markCopies).run({ p: PROVIDER })
        db.prepare(STORE_SQL.deleteFile).run(f.id)
        for (const row of rows!) insert.run(...row)
        db.prepare(STORE_SQL.markCopies).run({ p: PROVIDER })
        db.prepare(STORE_SQL.fileRead).run(before.dev, before.ino, before.mtime, before.size, after.dev, after.ino, after.mtime, after.size, nowIso(), f.id)
      })
      result.filesRead++
      result.storedCopiesWritten += rows.length
      rows = null
      if (done >= killAfter) process.kill(process.pid, 'SIGKILL')
      if (performance.now() - lastDerive >= DERIVE_EVERY_MS) {
        result.daysDerived += inWrite(db, () => deriveDays(db))
        lastDerive = performance.now()
        progress()
      }
    }
    if (done > 0 && elapsed() >= DERIVE_EVERY_MS / 1000) progress()

    inWrite(db, () => {
      result.daysDerived += deriveDays(db)
      setMeta(db, { last_build_at: nowIso(), last_build_seconds: String(Math.round(elapsed() * 100) / 100) })
      result.unreadFiles = Number(db.prepare(STORE_SQL.unreadCount).get()?.['n'])
    })
    result.seconds = Math.round(elapsed() * 100) / 100
    return result
  } finally {
    db.close()
  }
}

type LegacyDay = { day: string; calls: number; cost: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null }

/// The provider's figure for each day the daily cache remembers, read straight
/// from the current-version file (never written), which must name the same
/// time zone. Slices adopted from caches older than v14 hold calls and cost but
/// no token counts; those stay null.
function legacyFigures(provider: string, tz: string): LegacyDay[] {
  let cache: { version?: unknown; tzKey?: unknown; days?: unknown }
  try {
    cache = JSON.parse(readFileSync(dailyCachePath(), 'utf-8')) as typeof cache
  } catch {
    return []
  }
  if (cache.version !== DAILY_CACHE_VERSION || cache.tzKey !== tz || !Array.isArray(cache.days)) return []
  const out: LegacyDay[] = []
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
/// list now loaded, in batches, and marks every day for re-derive. A call whose
/// cost was not reproducible from its fields at read time, or whose model the
/// list does not price, keeps its cost.
function repriceRows(db: Db, priceKey: string) {
  const batch = db.prepare(STORE_SQL.repriceBatch)
  const update = db.prepare(STORE_SQL.repriceCall)
  let calls = 0
  let changed = 0
  let kept = 0
  for (let after = 0; ;) {
    const rows = batch.all(after)
    if (rows.length === 0) break
    for (const r of rows) {
      calls++
      const cost = Number(r['repriceable']) !== 1 ? null : tokenPrice({
        model: String(r['model']), ts: String(r['ts']), input: Number(r['input_tokens']), output: Number(r['output_tokens']),
        cacheWrite: Number(r['cache_write_tokens']), cacheRead: Number(r['cache_read_tokens']), cacheWrite1h: Number(r['cache_write_1h_tokens']),
        webSearch: Number(r['web_search_requests']), speed: String(r['speed']) as Speed, provider: PROVIDER,
      })
      if (cost === null) { kept++; continue }
      if (cost !== Number(r['cost'])) changed++
      update.run(cost, priceKey, r['id'])
    }
    after = Number(rows.at(-1)!['id'])
  }
  db.prepare(STORE_SQL.pendAllDays).run(PROVIDER)
  return { calls, changed, kept }
}

/// Reprices every stored call and re-derives every day in one transaction,
/// without reading the logs, alone (see takeLock). Imported days keep their figure.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  const lock = takeLock()
  let db: Db | undefined
  try {
    openBuilt(path).close()
    await loadPricing()
    db = openRaw(path, false)
    const priceKey = getPricingGenerationKey()
    const settingsKey = await settingsKeyNow()
    const result = inWrite(db, () => {
      const found = readFound(db!, path)
      refuseOtherVersion(found, path)
      if (found.kind !== 'ours') throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      const meta = readMeta(db!)
      assertTimeZone(meta, provider)
      const out = repriceRows(db!, priceKey)
      deriveDays(db!)
      setMeta(db!, { price_key: priceKey, settings_key: settingsKey })
      return { ...out, fromPriceKey: meta['price_key'] ?? null }
    })
    return { path, ...result, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db?.close()
    releaseLock(lock)
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; storedCopies: number; state: string; disputed: boolean; stillFillingHint: boolean }

const tokens = (v: unknown): number | null => v == null ? null : Number(v)

/// Files still to read: live files never read, changed since read, or
/// unreadable, plus folders the last build could not list. Modification times
/// only give a hint: a file last modified before local day D should hold no
/// call on D or later, so days after the newest unread file's day are probably
/// read. A file without a time, or a folder not listed, makes every day a
/// candidate. Nothing is final while anything is unread: an older copy of a
/// message can still move it.
function fillState(db: Db) {
  const r = db.prepare(STORE_SQL.fillState).get()
  const unreadFiles = Number(r?.['n'])
  const unlistableFolders = Number(readMeta(db)['unlistable_folders'] ?? 0)
  const everything = unlistableFolders > 0 || Number(r?.['untimed']) > 0 || r?.['newest'] == null
  const hintThrough = everything ? null : dateKey(new Date(Number(r!['newest'])).toISOString())
  const pendingDays = Number(db.prepare(STORE_SQL.pendingCount).get()?.['n'])
  const filling = unreadFiles > 0 || unlistableFolders > 0
  return {
    complete: pendingDays === 0 && !filling, filling, unreadFiles, unreadableFiles: Number(r?.['failed']), unlistableFolders, pendingDays,
    estimatedReadFromHint: !filling || hintThrough === null ? null : nextDay(hintThrough), hintThrough,
  }
}

const nextDay = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return toDateString(new Date(y!, m! - 1, d! + 1))
}

export function readDays(provider: string, fromDay: string, toDay: string, convert: (usd: number) => number) {
  const path = storePath()
  const db = openBuilt(path)
  try {
    return inRead(db, () => {
      const meta = readMeta(db)
      assertTimeZone(meta, provider)
      const { hintThrough, filling, ...fill } = fillState(db)
      const days: DayRow[] = db.prepare(STORE_SQL.readDays).all(provider, fromDay, toDay).map(r => {
        const day = String(r['day'])
        return {
          date: day,
          calls: Number(r['calls']),
          cost: convert(Number(r['cost'])),
          inputTokens: tokens(r['input_tokens']),
          outputTokens: tokens(r['output_tokens']),
          cacheReadTokens: tokens(r['cache_read_tokens']),
          cacheWriteTokens: tokens(r['cache_write_tokens']),
          storedCopies: Number(r['copies']),
          state: String(r['state']),
          disputed: Number(r['disputed']) === 1,
          stillFillingHint: filling && (hintThrough === null || day <= hintThrough),
        }
      })
      const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, storedCopies: 0, pendingDays: 0, stillFillingHintDays: 0, importedDays: 0, importedCalls: 0, disputedDays: 0, daysWithoutTokens: 0 }
      for (const d of days) {
        totals.calls += d.calls
        totals.cost += d.cost
        totals.inputTokens += d.inputTokens ?? 0
        totals.outputTokens += d.outputTokens ?? 0
        totals.cacheReadTokens += d.cacheReadTokens ?? 0
        totals.cacheWriteTokens += d.cacheWriteTokens ?? 0
        totals.storedCopies += d.storedCopies
        if (d.inputTokens === null) totals.daysWithoutTokens++
        if (d.state === 'pending') totals.pendingDays++
        if (d.stillFillingHint) totals.stillFillingHintDays++
        if (d.state === 'imported') { totals.importedDays++; totals.importedCalls += d.calls }
        if (d.disputed) totals.disputedDays++
      }
      return { ...fill, days, totals, store: { path, builtAt: meta['last_build_at'] ?? null, bytes: fileBytes(path) } }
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
      const count = (sql: string) => Number(db.prepare(sql).get()?.['n'])
      const { hintThrough: _h, filling: _f, ...fill } = fillState(db)
      return {
        path,
        bytes: fileBytes(path),
        schemaVersion: Number(meta['schema_version']),
        timeZone: meta['tz'] ?? null,
        priceKey: meta['price_key'] ?? null,
        firstFillDay: meta['first_fill_day'] ?? null,
        configRoots: JSON.parse(meta['config_roots'] ?? '[]') as string[],
        lastBuildAt: meta['last_build_at'] ?? null,
        lastBuildSeconds: meta['last_build_seconds'] !== undefined ? Number(meta['last_build_seconds']) : null,
        tables: { files: count(STORE_SQL.filesCount), days: count(STORE_SQL.daysCount), legacyDays: count(STORE_SQL.legacyCount) },
        storedCopiesOnDays: count(STORE_SQL.copiesOnDays),
        goneFiles: count(STORE_SQL.goneCount),
        idLessRows: count(STORE_SQL.idlessRows),
        disputedDays: count(STORE_SQL.disputedCount),
        ...fill,
      }
    })
  } finally {
    db.close()
  }
}
