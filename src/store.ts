import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from './sqlite.js'
import { cachedCallToApiCall, collectJsonlFiles, parseClaudeFileFull } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getModelCosts, getPricingGenerationKey, hasPriceDiscounts, loadPricing, pricingModelAt } from './models.js'
import type { Speed } from './types.js'
import { getDailyCacheConfigHash } from './usage-aggregator.js'
import { DAILY_CACHE_VERSION, dailyCachePath, toDateString, type DailyEntry } from './daily-cache.js'
import { claude } from './providers/claude.js'
import { readConfig } from './config.js'

const APPLICATION_ID = 1128420145
const SCHEMA_VERSION = 5
const BUSY_TIMEOUT_MS = 120_000
const PROVIDER = 'claude'
const DERIVE_EVERY_MS = 2_000
const HEAD_BYTES = 4096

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
  const appId = Number(db.prepare('PRAGMA application_id').get()?.['application_id'])
  const objects = Number(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.['n'])
  if (appId === 0 && objects === 0) return { kind: 'empty' }
  if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
  const meta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() ? readMeta(db) : {}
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
  path TEXT NOT NULL UNIQUE,
  seen_dev INTEGER, seen_ino INTEGER, seen_mtime REAL, seen_size INTEGER,
  read_dev INTEGER, read_ino INTEGER, read_mtime REAL, read_size INTEGER,
  head TEXT,
  read_at TEXT,
  failed_at TEXT,
  gone_at TEXT,
  renamed_from TEXT
);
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
CREATE TABLE days (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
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
/// An id-less call always counts, unless a gone file with a lower id holds the
/// same key with the same tokens: then it is a restored copy of that call.
const COUNTED = `(CASE WHEN c.idless = 1
  THEN NOT EXISTS (SELECT 1 FROM calls g JOIN files gf ON gf.id = g.file_id WHERE g.provider = c.provider AND g.claim_key = c.claim_key
    AND g.file_id < c.file_id AND gf.gone_at IS NOT NULL AND g.input_tokens = c.input_tokens AND g.output_tokens = c.output_tokens
    AND g.cache_read_tokens = c.cache_read_tokens AND g.cache_write_tokens = c.cache_write_tokens)
  ELSE c.file_id = (SELECT min(m.file_id) FROM calls m WHERE m.provider = c.provider AND m.claim_key = c.claim_key) END)`

/// Every statement the per-file write and the day derive run against `calls`;
/// each reaches rows through an index on the file, keys or days it names.
export const STORE_SQL = {
  fileKeys: 'INSERT OR IGNORE INTO temp.touched_keys SELECT claim_key FROM calls WHERE file_id = ?',
  markCopies: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, c.day, 'pending'
    FROM temp.touched_keys k CROSS JOIN calls c INDEXED BY calls_claims WHERE c.provider = :p AND c.claim_key = k.key
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  deleteFile: 'DELETE FROM calls WHERE file_id = ?',
  targetDays: "INSERT INTO temp.target_days SELECT day FROM days WHERE provider = :p AND state = 'pending'",
  clearDays: 'DELETE FROM days WHERE provider = :p AND day IN (SELECT day FROM temp.target_days)',
  deriveDays: `INSERT INTO days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, disputed, state)
    SELECT :p, day,
      CASE WHEN imp THEN l_calls ELSE c_calls END, CASE WHEN imp THEN l_cost ELSE c_cost END,
      CASE WHEN imp THEN l_input ELSE c_input END, CASE WHEN imp THEN l_output ELSE c_output END,
      CASE WHEN imp THEN l_read ELSE c_read END, CASE WHEN imp THEN l_write ELSE c_write END,
      coalesce(disputed, 0), CASE WHEN imp THEN 'imported' ELSE 'current' END
    FROM (
      SELECT t.day AS day, c.day AS c_day, c.disputed AS disputed,
        l.calls AS l_calls, l.cost AS l_cost, l.input_tokens AS l_input, l.output_tokens AS l_output, l.cache_read_tokens AS l_read, l.cache_write_tokens AS l_write,
        c.calls AS c_calls, c.cost AS c_cost, c.input_tokens AS c_input, c.output_tokens AS c_output, c.cache_read_tokens AS c_read, c.cache_write_tokens AS c_write,
        l.day IS NOT NULL AND t.day <= :firstDay AND l.calls > coalesce(c.calls, 0) AS imp
      FROM temp.target_days t
      LEFT JOIN legacy_days l ON l.provider = :p AND l.day = t.day
      LEFT JOIN (SELECT c.day AS day, SUM(c.weight) AS calls, SUM(c.cost) AS cost, SUM(c.input_tokens) AS input_tokens, SUM(c.output_tokens) AS output_tokens,
        SUM(c.cache_read_tokens) AS cache_read_tokens, SUM(c.cache_write_tokens) AS cache_write_tokens,
        MAX(EXISTS (SELECT 1 FROM calls d WHERE d.provider = c.provider AND d.claim_key = c.claim_key AND d.dedup_key = c.dedup_key AND d.id != c.id
          AND (d.input_tokens != c.input_tokens OR d.output_tokens != c.output_tokens OR d.reasoning_tokens != c.reasoning_tokens
            OR d.cache_read_tokens != c.cache_read_tokens OR d.cache_write_tokens != c.cache_write_tokens
            OR d.cache_write_1h_tokens != c.cache_write_1h_tokens OR d.web_search_requests != c.web_search_requests OR d.cost != c.cost))) AS disputed
        FROM calls c WHERE c.provider = :p AND c.day IN (SELECT day FROM temp.target_days) AND ${COUNTED} GROUP BY c.day) c ON c.day = t.day
    )
    WHERE imp OR c_day IS NOT NULL`,
}

function assertTimeZone(meta: Record<string, string>, provider: string): void {
  if (meta['tz'] === timeZoneKey()) return
  throw new StoreError(`the store was built for time zone ${meta['tz']}, not ${timeZoneKey()}; moving days to another zone is not supported yet (\`codeburn store\` ${provider})`)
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

function deriveDays(db: Db): number {
  db.prepare('CREATE TEMP TABLE IF NOT EXISTS target_days (day TEXT PRIMARY KEY)').run()
  db.prepare('DELETE FROM temp.target_days').run()
  db.prepare(STORE_SQL.targetDays).run({ p: PROVIDER })
  const n = Number(db.prepare('SELECT count(*) AS n FROM temp.target_days').get()?.['n'])
  if (n === 0) return 0
  db.prepare(STORE_SQL.clearDays).run({ p: PROVIDER })
  db.prepare(STORE_SQL.deriveDays).run({ p: PROVIDER, firstDay: readMeta(db)['first_fill_day'] ?? '' })
  return n
}

type Fp = { dev: number; ino: number; mtime: number; size: number }
const sameFp = (a: Fp | null, b: Fp | null) => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.mtime === b.mtime && a.size === b.size

async function statFp(path: string): Promise<Fp | 'gone' | null> {
  try {
    const s = await stat(path)
    return { dev: s.dev, ino: s.ino, mtime: s.mtimeMs, size: s.size }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : null
  }
}

const rowFp = (r: Row, prefix: 'seen' | 'read'): Fp | null => r[`${prefix}_ino`] == null ? null : {
  dev: Number(r[`${prefix}_dev`]), ino: Number(r[`${prefix}_ino`]), mtime: Number(r[`${prefix}_mtime`]), size: Number(r[`${prefix}_size`]),
}

/// Discovery exactly as `report` walks Claude transcripts: config and Desktop
/// project folders in provider order, each folder's files in collection order.
async function discoverFiles(): Promise<string[]> {
  const sources = await claude.discoverSessions()
  if (sources.some(s => s.sourceKind === 'claude-desktop-ledger')) {
    throw new StoreError('Claude Desktop usage ledger files were found; ledger sources are not supported by the experimental store yet, nothing was written')
  }
  const out: string[] = []
  for (const s of sources) out.push(...await collectJsonlFiles(s.path))
  return out
}

type FileParse = { rows: unknown[][]; head: string }

async function readHead(path: string, length = HEAD_BYTES): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, 0)
    return `${bytesRead}:${createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex')}`
  } finally {
    await fh.close()
  }
}

/// Squares discovery with what the store knows. A known file discovery did
/// not return is gone only when its own stat says so; any other answer keeps it
/// live (unreadable when the stat fails), since a failed folder listing reads
/// as an empty one. A new path whose device and inode belong to a stored file
/// now missing at its old path is that file renamed or moved: it keeps its id
/// and rows. When its size or time changed, its first bytes must match too, so
/// a reused inode is never taken for the old file.
async function reconcileKnown(path: string, discovered: { path: string; fp: Fp | null }[]) {
  const reader = openRaw(path, true)
  let rows: Row[]
  try {
    rows = inRead(reader, () => reader.prepare('SELECT id, path, gone_at, read_at, read_dev, read_ino, read_mtime, read_size, head FROM files').all())
  } finally {
    reader.close()
  }
  const here = new Set(discovered.map(f => f.path))
  const gone: string[] = []
  for (const r of rows) {
    const p = String(r['path'])
    if (r['gone_at'] != null || here.has(p)) continue
    const fp = await statFp(p)
    if (fp === 'gone') { gone.push(p); continue }
    discovered.push({ path: p, fp })
    here.add(p)
  }
  const known = new Set(rows.map(r => String(r['path'])))
  const missing = new Map<string, Row>()
  for (const r of rows) if (r['read_at'] != null && !here.has(String(r['path']))) missing.set(`${r['read_dev']}:${r['read_ino']}`, r)
  const renames: { id: number; from: string; to: string }[] = []
  for (const f of discovered) {
    if (!f.fp || known.has(f.path)) continue
    const r = missing.get(`${f.fp.dev}:${f.fp.ino}`)
    if (!r) continue
    if (!sameFp(rowFp(r, 'read'), f.fp) && await readHead(f.path, Number(String(r['head']).split(':')[0])).catch(() => null) !== r['head']) continue
    missing.delete(`${f.fp.dev}:${f.fp.ino}`)
    renames.push({ id: Number(r['id']), from: String(r['path']), to: f.path })
  }
  return { renames, gone }
}

/// Plan discounts change every stored price but live outside the price list key.
async function settingsKeyNow(): Promise<string> {
  const discounts = (await readConfig()).discounts ?? {}
  return `${getDailyCacheConfigHash()}\u0002discounts=${JSON.stringify(Object.entries(discounts).sort())}`
}

/// One file's calls as `report` prices and dates them, keyed by message id;
/// a key repeated inside the file gets a `#n` ordinal.
async function parseFile(path: string, fileId: number, priceKey: string): Promise<FileParse> {
  const head = await readHead(path)
  const parsed = await parseClaudeFileFull(path, new Set())
  const rows: unknown[][] = []
  const seen = new Map<string, number>()
  for (const turn of parsed?.turns ?? []) {
    if (turn.calls.length === 0) continue
    const turnDay = dateKey(turn.timestamp || turn.calls[0]!.timestamp)
    for (const cached of turn.calls) {
      const call = cachedCallToApiCall(cached)
      if (call.provider !== PROVIDER) continue
      const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
      const repeat = seen.get(call.deduplicationKey) ?? 0
      seen.set(call.deduplicationKey, repeat + 1)
      const u = call.usage
      const inputs: PriceInputs = {
        model: call.model, ts: call.timestamp, input: u.inputTokens,
        output: billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
        cacheWrite: u.cacheCreationInputTokens, cacheRead: u.cacheReadInputTokens,
        cacheWrite1h: call.cacheCreationOneHourTokens ?? 0, webSearch: u.webSearchRequests, speed: call.speed, provider: call.provider,
      }
      const recorded = call.costBasis === 'recorded' || call.costBasis === 'included'
      const repriceable = !recorded && tokenPrice(inputs) === call.costUSD ? 1 : 0
      const key = repeat === 0 ? call.deduplicationKey : `${call.deduplicationKey}#${repeat}`
      const idless = key.startsWith('claude:')
      rows.push([
        fileId, call.provider, key, idless ? key : key.replace(/:advisor:\d+$/, ''), idless ? 1 : 0, turn.sessionId ?? '', day, call.timestamp, call.model, call.speed,
        inputs.input, inputs.output, u.reasoningTokens, inputs.cacheRead, inputs.cacheWrite, inputs.cacheWrite1h, inputs.webSearch,
        behavioralCallWeight(call), call.costUSD, call.costBasis ?? null, repriceable, priceKey,
      ])
    }
  }
  return { rows, head }
}

export type BuildResult = {
  path: string; created: boolean; mode: 'full' | 'incremental'
  filesFound: number; filesRead: number; filesSkipped: number; filesGone: number; filesMoved: number; filesUnreadable: number
  unreadFiles: number; stopped: boolean; secondsOverLimit: number; calls: number; daysDerived: number; legacyDays: number; repriced: boolean; seconds: number
}

/// Fills the store file by file. Discovery hands every new path an id in
/// discovery order before anything is read; files are then read newest first,
/// each parsed with no lock held and written in its own short transaction that
/// replaces exactly that file's rows. Days touched are marked pending and
/// re-derived every few seconds and at every stop. Vanished files keep their
/// rows. A stop, a kill or a crash leaves the unread files for the next build.
export async function buildStore(provider: string, opts: { full?: boolean; maxSeconds?: number } = {}): Promise<BuildResult> {
  const started = performance.now()
  const elapsed = () => (performance.now() - started) / 1000
  const path = storePath()
  await loadPricing()
  const found = inspectPath(path)
  refuseOtherVersion(found, path)
  if (found.kind === 'ours') {
    const reader = openRaw(path, true)
    try { assertTimeZone(inRead(reader, () => readMeta(reader)), provider) } finally { reader.close() }
  }
  const tz = timeZoneKey()
  const priceKey = getPricingGenerationKey()
  const settingsKey = await settingsKeyNow()

  const paths = await discoverFiles()
  const fps = await Promise.all(paths.map(statFp))
  const discovered = paths.flatMap((p, i) => fps[i] === 'gone' ? [] : [{ path: p, fp: fps[i] as Fp | null }])

  const { renames, gone } = found.kind === 'ours' ? await reconcileKnown(path, discovered) : { renames: [], gone: [] }

  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  const db = openRaw(path, false)
  try {
    if (found.kind !== 'ours') {
      db.exec('PRAGMA page_size = 4096')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      db.exec('PRAGMA journal_mode = WAL')
    }
    db.exec('CREATE TEMP TABLE IF NOT EXISTS touched_keys (key TEXT PRIMARY KEY)')
    db.exec('CREATE TEMP TABLE IF NOT EXISTS found_paths (path TEXT PRIMARY KEY)')
    const nowIso = () => new Date().toISOString()

    const plan = inWrite(db, () => {
      const nowFound = readFound(db, path)
      refuseOtherVersion(nowFound, path)
      let created = false
      let legacyDays = 0
      if (nowFound.kind !== 'ours') {
        db.exec(SCHEMA)
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
        setMeta(db, { schema_version: String(SCHEMA_VERSION), tz, first_fill_day: toDateString(new Date()), created_at: nowIso(), price_key: priceKey, settings_key: settingsKey })
        const save = db.prepare(`INSERT INTO legacy_days (provider, day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        const pend = db.prepare("INSERT INTO days (provider, day, state) VALUES (?, ?, 'pending')")
        for (const d of legacyFigures(PROVIDER, tz)) {
          save.run(PROVIDER, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
          pend.run(PROVIDER, d.day)
          legacyDays++
        }
        created = true
      } else {
        assertTimeZone(readMeta(db), provider)
      }
      const at = nowIso()
      let filesMoved = 0
      const rename = db.prepare('UPDATE files SET path = ?, renamed_from = path WHERE id = ? AND path = ? AND NOT EXISTS (SELECT 1 FROM files WHERE path = ?)')
      for (const r of renames) filesMoved += Number((rename.run(r.to, r.id, r.from, r.to) as { changes: number }).changes)
      db.prepare('DELETE FROM temp.found_paths').run()
      const mark = db.prepare('INSERT OR IGNORE INTO temp.found_paths (path) VALUES (?)')
      for (const f of discovered) mark.run(f.path)
      const flipped = db.prepare('SELECT id FROM files WHERE gone_at IS NOT NULL AND path IN (SELECT path FROM temp.found_paths)').all()
      const upsert = db.prepare(`INSERT INTO files (path, seen_dev, seen_ino, seen_mtime, seen_size) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (path) DO UPDATE SET seen_dev = excluded.seen_dev, seen_ino = excluded.seen_ino, seen_mtime = excluded.seen_mtime,
          seen_size = excluded.seen_size, gone_at = NULL`)
      for (const f of discovered) upsert.run(f.path, f.fp?.dev ?? null, f.fp?.ino ?? null, f.fp?.mtime ?? null, f.fp?.size ?? null)
      const markGone = db.prepare('UPDATE files SET gone_at = ? WHERE gone_at IS NULL AND path = ? RETURNING id')
      for (const g of gone) flipped.push(...markGone.all(at, g))
      if (opts.full) db.prepare('UPDATE files SET read_mtime = NULL WHERE gone_at IS NULL').run()
      // Whether a file is gone decides whether an id-less copy elsewhere counts.
      db.prepare('DELETE FROM temp.touched_keys').run()
      const ownKeys = db.prepare(STORE_SQL.fileKeys)
      for (const r of flipped) ownKeys.run(r['id'])
      if (flipped.length > 0) db.prepare(STORE_SQL.markCopies).run({ p: PROVIDER })
      const meta = readMeta(db)
      const repriced = meta['price_key'] !== priceKey || meta['settings_key'] !== settingsKey
      if (repriced) {
        repriceRows(db, priceKey)
        setMeta(db, { price_key: priceKey, settings_key: settingsKey })
      }
      deriveDays(db)
      const files = db.prepare('SELECT * FROM files').all()
      const live = files.filter(r => r['gone_at'] == null)
      return {
        created, legacyDays, filesMoved, repriced,
        filesGone: files.length - live.length,
        live: live.map(r => ({ id: Number(r['id']), path: String(r['path']), seen: rowFp(r, 'seen'), read: rowFp(r, 'read'), failed: r['failed_at'] != null })),
      }
    })

    const toRead = plan.live
      .filter(f => f.failed || f.seen === null || !sameFp(f.seen, f.read))
      .sort((a, b) => (b.seen?.mtime ?? Infinity) - (a.seen?.mtime ?? Infinity))
    const result: BuildResult = {
      path, created: plan.created, mode: opts.full ? 'full' : 'incremental',
      filesFound: discovered.length, filesRead: 0, filesSkipped: plan.live.length - toRead.length, filesGone: plan.filesGone, filesMoved: plan.filesMoved, filesUnreadable: 0,
      unreadFiles: toRead.length, stopped: false, secondsOverLimit: 0, calls: 0, daysDerived: 0, legacyDays: plan.legacyDays, repriced: plan.repriced, seconds: 0,
    }

    const stopAfter = Number(process.env['CODEBURN_STORE_TEST_STOP_AFTER'] ?? Infinity)
    const killAfter = Number(process.env['CODEBURN_STORE_TEST_KILL_AFTER'] ?? Infinity)
    const insert = db.prepare(INSERT_CALL)
    let lastDerive = performance.now()
    let done = 0
    const progress = () => {
      const next = toRead[done]?.seen?.mtime
      const hint = next === undefined ? 'no file left to read' : `days from ${nextDay(dateKey(new Date(next).toISOString()))} estimated read`
      process.stderr.write(`codeburn store: read ${done} of ${toRead.length} files in ${elapsed().toFixed(1)}s, ${hint}\n`)
    }
    for (const f of toRead) {
      if (opts.maxSeconds !== undefined && elapsed() >= opts.maxSeconds) {
        result.stopped = true
        result.secondsOverLimit = Math.round((elapsed() - opts.maxSeconds) * 100) / 100
        break
      }
      if (done >= stopAfter) { result.stopped = true; break }
      const before = await statFp(f.path)
      if (before === 'gone') { done++; continue }
      let parsed: FileParse | null = null
      try {
        if (before === null) throw new Error('unreadable')
        parsed = await parseFile(f.path, f.id, priceKey)
      } catch {
        inWrite(db, () => db.prepare('UPDATE files SET failed_at = ? WHERE id = ?').run(nowIso(), f.id))
        result.filesUnreadable++
        done++
        continue
      }
      const wrote = inWrite(db, () => {
        const r = db.prepare('SELECT * FROM files WHERE id = ?').get(f.id)!
        if (r['failed_at'] == null && sameFp(rowFp(r, 'read'), before)) return 'same'
        db.prepare('DELETE FROM temp.touched_keys').run()
        db.prepare(STORE_SQL.fileKeys).run(f.id)
        const addKey = db.prepare('INSERT OR IGNORE INTO temp.touched_keys (key) VALUES (?)')
        for (const row of parsed!.rows) addKey.run(row[3])
        const markCopies = db.prepare(STORE_SQL.markCopies)
        markCopies.run({ p: PROVIDER })
        db.prepare(STORE_SQL.deleteFile).run(f.id)
        for (const row of parsed!.rows) insert.run(...row)
        markCopies.run({ p: PROVIDER })
        db.prepare(`UPDATE files SET read_dev = ?, read_ino = ?, read_mtime = ?, read_size = ?, seen_dev = ?, seen_ino = ?, seen_mtime = ?, seen_size = ?,
          head = ?, read_at = ?, failed_at = NULL WHERE id = ?`)
          .run(before.dev, before.ino, before.mtime, before.size, before.dev, before.ino, before.mtime, before.size, parsed!.head, nowIso(), f.id)
        return 'written'
      })
      done++
      if (wrote === 'written') { result.filesRead++; result.calls += parsed.rows.length }
      if (wrote === 'same') result.filesSkipped++
      parsed = null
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
      result.unreadFiles = Number(db.prepare(`SELECT count(*) AS n FROM files WHERE ${UNREAD}`).get()?.['n'])
    })
    result.seconds = Math.round(elapsed() * 100) / 100
    return result
  } finally {
    db.close()
  }
}

const UNREAD = `gone_at IS NULL AND (read_at IS NULL OR failed_at IS NOT NULL OR seen_ino IS NULL
  OR read_dev IS NOT seen_dev OR read_ino IS NOT seen_ino OR read_mtime IS NOT seen_mtime OR read_size IS NOT seen_size)`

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
/// list now loaded and marks every day for re-derive. A call whose cost was not
/// reproducible from its fields at read time, or whose model the list no
/// longer prices, keeps its cost.
function repriceRows(db: Db, priceKey: string) {
  const rows = db.prepare(`SELECT id, model, ts, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    cache_write_1h_tokens, web_search_requests, cost, repriceable FROM calls WHERE provider = ?`).all(PROVIDER)
  const update = db.prepare('UPDATE calls SET cost = ?, price_key = ? WHERE id = ?')
  let changed = 0
  let kept = 0
  for (const r of rows) {
    const cost = Number(r['repriceable']) !== 1 ? null : tokenPrice({
      model: String(r['model']), ts: String(r['ts']), input: Number(r['input_tokens']), output: Number(r['output_tokens']),
      cacheWrite: Number(r['cache_write_tokens']), cacheRead: Number(r['cache_read_tokens']), cacheWrite1h: Number(r['cache_write_1h_tokens']),
      webSearch: Number(r['web_search_requests']), speed: String(r['speed']) as Speed, provider: PROVIDER,
    })
    if (cost === null) { kept++; continue }
    if (cost !== Number(r['cost'])) changed++
    update.run(cost, priceKey, r['id'])
  }
  db.prepare("UPDATE days SET state = 'pending' WHERE provider = ?").run(PROVIDER)
  return { calls: rows.length, changed, kept }
}

/// Reprices every stored call and re-derives every day in one transaction,
/// without reading the logs. Imported days keep their figure.
export async function repriceStore(provider: string) {
  const started = performance.now()
  const path = storePath()
  await loadPricing()
  openBuilt(path).close()
  const db = openRaw(path, false)
  try {
    const priceKey = getPricingGenerationKey()
    const settingsKey = await settingsKeyNow()
    const result = inWrite(db, () => {
      const found = readFound(db, path)
      refuseOtherVersion(found, path)
      if (found.kind !== 'ours') throw new StoreError(`store not built yet at ${path}; run \`codeburn store build --provider ${provider}\``)
      const meta = readMeta(db)
      assertTimeZone(meta, provider)
      const out = repriceRows(db, priceKey)
      deriveDays(db)
      setMeta(db, { price_key: priceKey, settings_key: settingsKey })
      return { ...out, fromPriceKey: meta['price_key'] ?? null }
    })
    return { path, ...result, toPriceKey: priceKey, seconds: Math.round((performance.now() - started) / 10) / 100 }
  } finally {
    db.close()
  }
}

type DayRow = { date: string; calls: number; cost: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; state: string; disputed: boolean; stillFillingHint: boolean }

const tokens = (v: unknown): number | null => v == null ? null : Number(v)

/// Files still to read: live files never read, changed since read, or
/// unreadable. Modification times only give a hint: a file last modified
/// before local day D should hold no call on D or later, so days after the
/// newest unread file's day are probably read. Nothing is final while any file
/// is unread: an older copy of a message can still move it.
function fillState(db: Db) {
  const r = db.prepare(`SELECT count(*) AS n, count(*) FILTER (WHERE failed_at IS NOT NULL OR seen_ino IS NULL) AS failed, max(seen_mtime) AS newest FROM files WHERE ${UNREAD}`).get()
  const unreadFiles = Number(r?.['n'])
  const hintThrough = r?.['newest'] == null ? null : dateKey(new Date(Number(r['newest'])).toISOString())
  return { unreadFiles, unreadableFiles: Number(r?.['failed']), hintThrough }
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
      const fill = fillState(db)
      const days: DayRow[] = db.prepare(`SELECT day, calls, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, disputed, state
        FROM days WHERE provider = ? AND day >= ? AND day <= ? ORDER BY day`).all(provider, fromDay, toDay).map(r => {
        const day = String(r['day'])
        const state = String(r['state'])
        return {
          date: day,
          calls: Number(r['calls']),
          cost: convert(Number(r['cost'])),
          inputTokens: tokens(r['input_tokens']),
          outputTokens: tokens(r['output_tokens']),
          cacheReadTokens: tokens(r['cache_read_tokens']),
          cacheWriteTokens: tokens(r['cache_write_tokens']),
          state,
          disputed: Number(r['disputed']) === 1,
          stillFillingHint: fill.unreadFiles > 0 && (fill.hintThrough === null || day <= fill.hintThrough),
        }
      })
      const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, pendingDays: 0, stillFillingHintDays: 0, importedDays: 0, importedCalls: 0, disputedDays: 0, daysWithoutTokens: 0 }
      for (const d of days) {
        totals.calls += d.calls
        totals.cost += d.cost
        totals.inputTokens += d.inputTokens ?? 0
        totals.outputTokens += d.outputTokens ?? 0
        totals.cacheReadTokens += d.cacheReadTokens ?? 0
        totals.cacheWriteTokens += d.cacheWriteTokens ?? 0
        if (d.inputTokens === null) totals.daysWithoutTokens++
        if (d.state === 'pending') totals.pendingDays++
        if (d.stillFillingHint) totals.stillFillingHintDays++
        if (d.state === 'imported') { totals.importedDays++; totals.importedCalls += d.calls }
        if (d.disputed) totals.disputedDays++
      }
      const calls = Number(db.prepare('SELECT count(*) AS n FROM calls WHERE provider = ?').get(provider)?.['n'])
      return {
        complete: totals.pendingDays === 0 && fill.unreadFiles === 0,
        unreadFiles: fill.unreadFiles,
        unreadableFiles: fill.unreadableFiles,
        estimatedReadFromHint: fill.unreadFiles === 0 || fill.hintThrough === null ? null : nextDay(fill.hintThrough),
        days, totals,
        store: { path, builtAt: meta['last_build_at'] ?? null, calls, bytes: fileBytes(path) },
      }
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
      return {
        path,
        bytes: fileBytes(path),
        schemaVersion: Number(meta['schema_version']),
        timeZone: meta['tz'] ?? null,
        priceKey: meta['price_key'] ?? null,
        firstFillDay: meta['first_fill_day'] ?? null,
        lastBuildAt: meta['last_build_at'] ?? null,
        lastBuildSeconds: meta['last_build_seconds'] !== undefined ? Number(meta['last_build_seconds']) : null,
        tables: {
          files: count('SELECT count(*) AS n FROM files'), calls: count('SELECT count(*) AS n FROM calls'),
          days: count('SELECT count(*) AS n FROM days'), legacyDays: count('SELECT count(*) AS n FROM legacy_days'),
        },
        goneFiles: count('SELECT count(*) AS n FROM files WHERE gone_at IS NOT NULL'),
        renamedFiles: count('SELECT count(*) AS n FROM files WHERE renamed_from IS NOT NULL'),
        idLessCalls: count("SELECT count(*) AS n FROM calls WHERE substr(dedup_key, 1, 7) = 'claude:'"),
        pendingDays: count("SELECT count(*) AS n FROM days WHERE state = 'pending'"),
        disputedDays: count('SELECT count(*) AS n FROM days WHERE disputed = 1'),
        ...fillState(db),
      }
    })
  } finally {
    db.close()
  }
}
