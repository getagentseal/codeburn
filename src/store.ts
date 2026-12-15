import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { getSqliteLoadError, isSqliteAvailable } from './sqlite.js'
import { collectJsonlFiles } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { getPricingGenerationKey, loadPricing, snapshotPricingState } from './models.js'
import type { Speed } from './types.js'
import { getDailyCacheConfigHash } from './usage-aggregator.js'
import { DAILY_CACHE_VERSION, dailyCachePath, toDateString, type DailyEntry } from './daily-cache.js'
import { claude, getClaudeConfigDirs, getDesktopSessionsDirs } from './providers/claude.js'
import { readConfig } from './config.js'
import { identityId, readIdentityLog } from './claude-identity.js'
import { CLASSIFIER_VERSION, COLUMN_GRAMMAR, FIELDS_VERSION, cleanName, configRootName, isUserChosen, textOk } from './store-snapshot.js'
import { workerBootstrap } from './parse-workers.js'
import { NameRef, readSnapshot, snapshotFromJson, tokenPrice, type FileContext, type Snapshot } from './store-read.js'

const APPLICATION_ID = 1128420145
const LOCK_APPLICATION_ID = 1128420146
const SCHEMA_VERSION = 8
const UPGRADES_FROM = 7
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
  const appId = Number(prep(db, STORE_SQL.appId).get()?.['application_id'])
  const objects = Number(prep(db, STORE_SQL.objects).get()?.['n'])
  if (appId === 0 && objects === 0) return { kind: 'empty' }
  if (appId !== APPLICATION_ID) throw new StoreError(`${path} is not a CodeBurn store (application id ${appId}); move it away and run \`codeburn store build\` again`)
  const meta = prep(db, STORE_SQL.hasMeta).get() ? readMeta(db) : {}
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

/// A store of the previous schema is upgraded in place by a build; reads ask for one.
function refuseOtherVersion(found: Found, path: string, upgrading = false): void {
  if (found.kind === 'ours' && found.version > SCHEMA_VERSION) {
    throw new StoreError(`${path} was made by a newer CodeBurn (store schema ${found.version}, this one reads ${SCHEMA_VERSION}); update CodeBurn`)
  }
  if (found.kind === 'ours' && found.version === UPGRADES_FROM && !upgrading) {
    throw new StoreError(`${path} has store schema ${found.version}; run \`codeburn store build\` to upgrade it in place`)
  }
  if (found.kind === 'ours' && found.version < UPGRADES_FROM) {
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

/// Schema 7 to 8, also run on a new store after SCHEMA, in one transaction.
/// Every existing row is kept; columns a gone file's rows never had stay NULL
/// ("not captured"). Each child row carries its file id and the natural id the
/// log gives its record; `counted` marks the copy in the lowest-id file holding
/// that id (a row without one always counts).
const UPGRADE_8 = `
ALTER TABLE files ADD COLUMN fields_version INTEGER;
ALTER TABLE files ADD COLUMN change_no INTEGER;
ALTER TABLE files ADD COLUMN classifier_version INTEGER;
ALTER TABLE calls ADD COLUMN ord INTEGER;
ALTER TABLE calls ADD COLUMN turn_no INTEGER;
ALTER TABLE calls ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN entrypoint INTEGER;
ALTER TABLE calls ADD COLUMN stop_reason INTEGER;
ALTER TABLE calls ADD COLUMN effort INTEGER;
ALTER TABLE calls ADD COLUMN service_tier INTEGER;
ALTER TABLE calls ADD COLUMN geo INTEGER;
ALTER TABLE calls ADD COLUMN requested_model INTEGER;
ALTER TABLE calls ADD COLUMN web_fetch_requests INTEGER;
ALTER TABLE calls ADD COLUMN attr_skill INTEGER;
ALTER TABLE calls ADD COLUMN attr_mcp INTEGER;
ALTER TABLE calls ADD COLUMN attr_agent INTEGER;
ALTER TABLE calls ADD COLUMN attr_plugin INTEGER;
ALTER TABLE calls ADD COLUMN thinking_ms INTEGER;
ALTER TABLE calls ADD COLUMN api_error INTEGER;
ALTER TABLE calls ADD COLUMN active_ms INTEGER;
ALTER TABLE calls ADD COLUMN wait_ms INTEGER;
ALTER TABLE calls ADD COLUMN loc_added INTEGER;
ALTER TABLE calls ADD COLUMN loc_removed INTEGER;
ALTER TABLE calls ADD COLUMN estimated INTEGER;
ALTER TABLE calls ADD COLUMN savings REAL;
ALTER TABLE calls ADD COLUMN project INTEGER;
CREATE INDEX calls_file_ord ON calls (file_id, ord);
UPDATE calls SET counted = (idless = 1 OR file_id = (SELECT min(m.file_id) FROM calls m WHERE m.provider = calls.provider AND m.claim_key = calls.claim_key));
CREATE TABLE names (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, user_chosen INTEGER NOT NULL);
CREATE UNIQUE INDEX names_kind_name ON names (kind, name);
CREATE TABLE sessions (
  file_id INTEGER PRIMARY KEY, session_id TEXT, agent_id TEXT, parent_session_id TEXT, agent_type INTEGER, version INTEGER,
  source_kind TEXT, config_root INTEGER, project INTEGER, project_digest TEXT, first_ts TEXT, last_ts TEXT,
  turns INTEGER, calls INTEGER, tool_uses INTEGER, events INTEGER, sidechain INTEGER
);
INSERT INTO sessions (file_id, session_id) SELECT file_id, min(session_id) FROM calls GROUP BY file_id;
ALTER TABLE calls DROP COLUMN session_id;
ALTER TABLE calls DROP COLUMN price_key;
CREATE TABLE turns (
  file_id INTEGER NOT NULL, turn_no INTEGER NOT NULL, uuid TEXT, counted INTEGER NOT NULL, ts TEXT, day TEXT, calls INTEGER NOT NULL,
  category INTEGER, retries INTEGER, edits INTEGER, correction INTEGER, prompt_source INTEGER, permission_mode INTEGER,
  prompt_bytes INTEGER, images INTEGER, duration_ms INTEGER, compacted INTEGER, branch INTEGER, skill INTEGER, meta INTEGER,
  PRIMARY KEY (file_id, turn_no)
) WITHOUT ROWID;
CREATE INDEX turns_owner ON turns (uuid, file_id) WHERE uuid IS NOT NULL;
CREATE INDEX turns_idless ON turns (file_id) WHERE uuid IS NULL;
CREATE INDEX turns_day ON turns (day);
CREATE TABLE tool_uses (
  file_id INTEGER NOT NULL, call_ord INTEGER NOT NULL, seq INTEGER NOT NULL, tool_use_id TEXT, counted INTEGER NOT NULL,
  tool INTEGER, mcp INTEGER, skill INTEGER, subagent INTEGER, status TEXT, duration_ms INTEGER, result_bytes INTEGER, ext INTEGER, command INTEGER,
  PRIMARY KEY (file_id, call_ord, seq)
) WITHOUT ROWID;
CREATE INDEX tool_uses_owner ON tool_uses (tool_use_id, file_id) WHERE tool_use_id IS NOT NULL;
CREATE INDEX tool_uses_idless ON tool_uses (file_id) WHERE tool_use_id IS NULL;
CREATE TABLE tool_use_commits (
  file_id INTEGER NOT NULL, call_ord INTEGER NOT NULL, seq INTEGER NOT NULL, commit_id TEXT NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY (file_id, call_ord, seq, commit_id, kind)
) WITHOUT ROWID;
CREATE TABLE turn_prs (
  file_id INTEGER NOT NULL, turn_no INTEGER NOT NULL, host INTEGER NOT NULL, repo INTEGER NOT NULL, number INTEGER NOT NULL, how TEXT NOT NULL, share REAL NOT NULL,
  PRIMARY KEY (file_id, turn_no, host, repo, number)
) WITHOUT ROWID;
CREATE TABLE events (
  file_id INTEGER NOT NULL, ord INTEGER NOT NULL, uuid TEXT, counted INTEGER NOT NULL, ts TEXT, day TEXT, kind TEXT NOT NULL,
  turn_no INTEGER, n1 INTEGER, n2 INTEGER, label INTEGER,
  PRIMARY KEY (file_id, ord)
) WITHOUT ROWID;
CREATE INDEX events_owner ON events (uuid, file_id) WHERE uuid IS NOT NULL;
CREATE INDEX events_idless ON events (file_id) WHERE uuid IS NULL;
CREATE TABLE identity_marks (
  ord INTEGER PRIMARY KEY, config_root INTEGER NOT NULL, account TEXT NOT NULL, label TEXT, plan TEXT, observed_at TEXT NOT NULL, observed_ms INTEGER NOT NULL,
  UNIQUE (config_root, observed_at, account, plan)
);
CREATE INDEX identity_marks_root ON identity_marks (config_root, observed_ms, ord);
CREATE TABLE day_facts (
  provider TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, day, kind, key)
) WITHOUT ROWID;
CREATE TABLE facts_pending (provider TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (provider, day)) WITHOUT ROWID;
UPDATE days SET state = 'pending';
`

const CALL_COLUMNS = ['file_id', 'provider', 'dedup_key', 'claim_key', 'idless', 'day', 'ts', 'model', 'speed', 'input_tokens', 'output_tokens',
  'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_write_1h_tokens', 'web_search_requests', 'weight', 'cost', 'cost_basis', 'repriceable',
  'ord', 'turn_no', 'entrypoint', 'stop_reason', 'effort', 'service_tier', 'geo', 'requested_model', 'web_fetch_requests', 'attr_skill', 'attr_mcp', 'attr_agent',
  'attr_plugin', 'thinking_ms', 'api_error', 'active_ms', 'wait_ms', 'loc_added', 'loc_removed', 'estimated', 'savings', 'project', 'counted'] as const
const INSERT_CALL = `INSERT INTO calls (${CALL_COLUMNS.join(', ')}) VALUES (${CALL_COLUMNS.map(() => '?').join(', ')})`

/// A message belongs to the file with the lowest id among the files holding
/// its id, and every row that file has for it counts (advisor calls included).
/// A call without a message id always counts.
const COUNTED = '(c.counted = 1)'
/// The copy that counts is the best captured: from the file read at the highest
/// fields level, ties to the lowest file id. A row without an id always counts.
const OWNED_CALL = `(calls.idless = 1 OR calls.file_id = (SELECT m.file_id FROM calls m INDEXED BY calls_claims JOIN files mf ON mf.id = m.file_id
  WHERE m.provider = calls.provider AND m.claim_key = calls.claim_key ORDER BY coalesce(mf.fields_version, 0) DESC, m.file_id LIMIT 1))`
const owned = (table: string, id: string) => `(${table}.${id} IS NULL OR ${table}.file_id = (SELECT m.file_id FROM ${table} m INDEXED BY ${table}_owner JOIN files mf ON mf.id = m.file_id
  WHERE m.${id} = ${table}.${id} ORDER BY coalesce(mf.fields_version, 0) DESC, m.file_id LIMIT 1))`

const SAME = (a: string, b: string) => `${a}.day = ${b}.day AND ${a}.input_tokens = ${b}.input_tokens AND ${a}.output_tokens = ${b}.output_tokens
  AND ${a}.reasoning_tokens = ${b}.reasoning_tokens AND ${a}.cache_read_tokens = ${b}.cache_read_tokens AND ${a}.cache_write_tokens = ${b}.cache_write_tokens
  AND ${a}.cache_write_1h_tokens = ${b}.cache_write_1h_tokens AND ${a}.web_search_requests = ${b}.web_search_requests AND ${a}.cost = ${b}.cost`

/// A stored row whose message another file holds differently (another day,
/// other tokens or cost, or a call one copy has and the other lacks).
const DISPUTED = `(c.idless = 0 AND EXISTS (SELECT 1 FROM calls d WHERE d.provider = c.provider AND d.claim_key = c.claim_key AND d.file_id != c.file_id
  AND (NOT EXISTS (SELECT 1 FROM calls e WHERE e.file_id = c.file_id AND e.dedup_key = d.dedup_key AND ${SAME('e', 'd')})
    OR NOT EXISTS (SELECT 1 FROM calls e WHERE e.file_id = d.file_id AND e.dedup_key = c.dedup_key AND ${SAME('e', 'c')}))))`

const UNREAD = `gone_at IS NULL AND (read_at IS NULL OR failed_at IS NOT NULL OR seen_ino IS NULL OR read_mtime IS NULL
  OR read_dev IS NOT seen_dev OR read_ino IS NOT seen_ino OR read_mtime IS NOT seen_mtime OR read_size IS NOT seen_size OR fields_version IS NOT ${FIELDS_VERSION} OR classifier_version IS NOT ${CLASSIFIER_VERSION})`

const FACT_COLUMNS = 'provider, day, kind, key, uses, calls, turns, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens'
const TOKENS = 'sum(c.input_tokens), sum(c.output_tokens), sum(c.cache_read_tokens), sum(c.cache_write_tokens)'
const nameOf = (col: string) => `(SELECT n.name FROM names n WHERE n.id = ${col})`
/// Counted calls of the target days, grouped by a key: calls, cost and tokens.
const callFacts = (kind: string, key: string, upsert = false) => `INSERT INTO day_facts (${FACT_COLUMNS})
  SELECT :p, c.day, '${kind}', ${key} AS k, 0, sum(c.weight), 0, sum(c.cost), ${TOKENS}
  FROM temp.target_days t CROSS JOIN calls c INDEXED BY calls_provider_day LEFT JOIN sessions s ON s.file_id = c.file_id
  WHERE c.provider = :p AND c.day = t.day AND c.counted = 1 AND k IS NOT NULL GROUP BY c.day, k${upsert ? `
  ON CONFLICT (provider, day, kind, key) DO UPDATE SET calls = excluded.calls, cost = excluded.cost, input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens` : ''}`
/// Counted tool uses of the target days by a name column; cost (subagents only)
/// is the counted call of the use's message, once per use.
const useFacts = (kind: string, col: string, withCost: boolean) => `INSERT INTO day_facts (${FACT_COLUMNS})
  SELECT :p, c.day, '${kind}', ${nameOf(`u.${col}`)} AS k, count(*), 0, 0,
    ${withCost ? `sum(coalesce((SELECT o.cost FROM calls o INDEXED BY calls_claims WHERE o.provider = c.provider AND o.claim_key = c.claim_key AND o.counted = 1), 0))` : '0'}, 0, 0, 0, 0
  FROM temp.target_days t CROSS JOIN calls c INDEXED BY calls_provider_day CROSS JOIN tool_uses u ON u.file_id = c.file_id AND u.call_ord = c.ord
  WHERE c.provider = :p AND c.day = t.day AND u.counted = 1 AND u.${col} IS NOT NULL GROUP BY c.day, k`
/// Counted turns of the target days by a key, then the counted calls of their
/// turns: each source aggregated alone so no join multiplies cost.
const turnFacts = (kind: string, key: string, from = '') => `INSERT INTO day_facts (${FACT_COLUMNS})
  SELECT :p, tu.day, '${kind}', ${key} AS k, 0, 0, count(*), 0, 0, 0, 0, 0
  FROM temp.target_days t CROSS JOIN turns tu INDEXED BY turns_day ${from}
  WHERE tu.day = t.day AND tu.counted = 1 AND k IS NOT NULL GROUP BY tu.day, k
  ON CONFLICT (provider, day, kind, key) DO UPDATE SET turns = excluded.turns`
const turnCallFacts = (kind: string, key: string, from = '') => `INSERT INTO day_facts (${FACT_COLUMNS})
  SELECT :p, c.day, '${kind}', ${key} AS k, 0, sum(c.weight), 0, sum(c.cost), ${TOKENS}
  FROM temp.target_days t CROSS JOIN calls c INDEXED BY calls_provider_day CROSS JOIN turns tu ON tu.file_id = c.file_id AND tu.turn_no = c.turn_no ${from}
  WHERE c.provider = :p AND c.day = t.day AND c.counted = 1 AND k IS NOT NULL GROUP BY c.day, k
  ON CONFLICT (provider, day, kind, key) DO UPDATE SET calls = excluded.calls, cost = excluded.cost, input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens`
const PR_FROM = 'CROSS JOIN turn_prs tp ON tp.file_id = tu.file_id AND tp.turn_no = tu.turn_no'
const PR_KEY = `${nameOf('tp.host')} || '/' || ${nameOf('tp.repo')} || '#' || tp.number`
/// Each turn's calls split evenly across the PRs it is attributed to, as
/// attributeSessionPrSpend splits them, so the PRs of a day never add up to
/// more than the day.
const PR_COST = `INSERT INTO day_facts (${FACT_COLUMNS})
  SELECT :p, c.day, 'pr', ${PR_KEY} AS k, 0, sum(c.weight * tp.share), 0, sum(c.cost * tp.share), sum(c.input_tokens * tp.share), sum(c.output_tokens * tp.share),
    sum(c.cache_read_tokens * tp.share), sum(c.cache_write_tokens * tp.share)
  FROM temp.target_days t CROSS JOIN calls c INDEXED BY calls_provider_day CROSS JOIN turns tu ON tu.file_id = c.file_id AND tu.turn_no = c.turn_no ${PR_FROM}
  WHERE c.provider = :p AND c.day = t.day AND c.counted = 1 GROUP BY c.day, k
  ON CONFLICT (provider, day, kind, key) DO UPDATE SET calls = excluded.calls, cost = excluded.cost, input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens`
const ACCOUNT = `coalesce((SELECT im.account FROM identity_marks im WHERE im.config_root = s.config_root
  AND im.observed_ms <= CAST(round(unixepoch(c.ts, 'subsec') * 1000) AS INTEGER) ORDER BY im.observed_ms DESC, im.ord DESC LIMIT 1), 'unattributed')`

export const FACT_KINDS = ['tool', 'mcp', 'skill', 'subagent', 'model', 'project', 'account', 'entrypoint', 'category', 'pr', 'config'] as const
export type FactKind = typeof FACT_KINDS[number]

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
    read_at = ?, failed_at = NULL, fields_version = ?, classifier_version = ?, change_no = ? WHERE id = ?`,
  unreadCount: `SELECT count(*) AS n FROM files WHERE ${UNREAD}`,
  clearKeys: 'DELETE FROM temp.touched_keys',
  fileKeys: 'INSERT OR IGNORE INTO temp.touched_keys SELECT claim_key FROM calls WHERE file_id = ?',
  markCopies: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, c.day, 'pending'
    FROM temp.touched_keys k CROSS JOIN calls c INDEXED BY calls_claims WHERE c.provider = :p AND c.claim_key = k.key
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  deleteFile: 'DELETE FROM calls WHERE file_id = ?',
  insertCall: INSERT_CALL,
  clearIds: 'DELETE FROM temp.touched_ids',
  addKeys: 'INSERT OR IGNORE INTO temp.touched_keys SELECT value FROM json_each(?)',
  addIds: "INSERT OR IGNORE INTO temp.touched_ids SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?)",
  sharedKeys: `DELETE FROM temp.touched_keys WHERE NOT EXISTS (SELECT 1 FROM calls c INDEXED BY calls_claims
    WHERE c.provider = :p AND c.claim_key = touched_keys.key AND c.file_id != :f)`,
  sharedTools: `DELETE FROM temp.touched_ids WHERE kind = 'tool' AND :p IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tool_uses u INDEXED BY tool_uses_owner
    WHERE u.tool_use_id = touched_ids.key AND u.file_id != :f)`,
  sharedTurns: `DELETE FROM temp.touched_ids WHERE kind = 'turn' AND :p IS NOT NULL AND NOT EXISTS (SELECT 1 FROM turns tu INDEXED BY turns_owner
    WHERE tu.uuid = touched_ids.key AND tu.file_id != :f)`,
  sharedEvents: `DELETE FROM temp.touched_ids WHERE kind = 'event' AND :p IS NOT NULL AND NOT EXISTS (SELECT 1 FROM events e INDEXED BY events_owner
    WHERE e.uuid = touched_ids.key AND e.file_id != :f)`,
  markFileCallDays: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, day, 'pending' FROM calls INDEXED BY calls_file_key WHERE file_id = :f AND provider = :p AND :f IS NOT NULL
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  fileToolIds: "INSERT OR IGNORE INTO temp.touched_ids SELECT 'tool', tool_use_id FROM tool_uses WHERE file_id = ? AND tool_use_id IS NOT NULL",
  fileTurnIds: "INSERT OR IGNORE INTO temp.touched_ids SELECT 'turn', uuid FROM turns WHERE file_id = ? AND uuid IS NOT NULL",
  fileEventIds: "INSERT OR IGNORE INTO temp.touched_ids SELECT 'event', uuid FROM events WHERE file_id = ? AND uuid IS NOT NULL",
  markToolDays: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, c.day, 'pending'
    FROM temp.touched_ids k CROSS JOIN tool_uses u INDEXED BY tool_uses_owner CROSS JOIN calls c INDEXED BY calls_file_ord
    WHERE k.kind = 'tool' AND u.tool_use_id = k.key AND c.file_id = u.file_id AND c.ord = u.call_ord AND c.provider = :p
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  markTurnDays: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, tu.day, 'pending'
    FROM temp.touched_ids k CROSS JOIN turns tu INDEXED BY turns_owner WHERE k.kind = 'turn' AND tu.uuid = k.key AND tu.day IS NOT NULL
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  markFileTurnDays: `INSERT INTO days (provider, day, state) SELECT DISTINCT :p, day, 'pending' FROM turns WHERE file_id = :f AND day IS NOT NULL
    ON CONFLICT (provider, day) DO UPDATE SET state = 'pending'`,
  stampShared: `UPDATE files SET change_no = :c WHERE id IN (
    SELECT c.file_id FROM temp.touched_keys k CROSS JOIN calls c INDEXED BY calls_claims WHERE c.provider = :p AND c.claim_key = k.key
    UNION SELECT u.file_id FROM temp.touched_ids k CROSS JOIN tool_uses u INDEXED BY tool_uses_owner WHERE k.kind = 'tool' AND u.tool_use_id = k.key
    UNION SELECT tu.file_id FROM temp.touched_ids k CROSS JOIN turns tu INDEXED BY turns_owner WHERE k.kind = 'turn' AND tu.uuid = k.key
    UNION SELECT e.file_id FROM temp.touched_ids k CROSS JOIN events e INDEXED BY events_owner WHERE k.kind = 'event' AND e.uuid = k.key)`,
  idlessCounts: `SELECT (SELECT count(*) FROM calls c INDEXED BY calls_idless WHERE c.idless = 1) AS calls,
    (SELECT count(*) FROM tool_uses u INDEXED BY tool_uses_idless WHERE u.tool_use_id IS NULL) AS toolUses,
    (SELECT count(*) FROM turns tu INDEXED BY turns_idless WHERE tu.uuid IS NULL) AS turns,
    (SELECT count(*) FROM events e INDEXED BY events_idless WHERE e.uuid IS NULL) AS events`,
  ownCalls: `UPDATE calls SET counted = ${OWNED_CALL} WHERE provider = :p AND claim_key IN (SELECT key FROM temp.touched_keys)`,
  ownTools: `UPDATE tool_uses SET counted = ${owned('tool_uses', 'tool_use_id')} WHERE tool_use_id IN (SELECT key FROM temp.touched_ids WHERE kind = 'tool')`,
  ownTurns: `UPDATE turns SET counted = ${owned('turns', 'uuid')} WHERE uuid IN (SELECT key FROM temp.touched_ids WHERE kind = 'turn')`,
  ownEvents: `UPDATE events SET counted = ${owned('events', 'uuid')} WHERE uuid IN (SELECT key FROM temp.touched_ids WHERE kind = 'event')`,
  deleteUses: 'DELETE FROM tool_uses WHERE file_id = ?',
  deleteCommits: 'DELETE FROM tool_use_commits WHERE file_id = ?',
  deleteTurns: 'DELETE FROM turns WHERE file_id = ?',
  deleteTurnPrs: 'DELETE FROM turn_prs WHERE file_id = ?',
  deleteEvents: 'DELETE FROM events WHERE file_id = ?',
  insertUse: `INSERT INTO tool_uses (file_id, call_ord, seq, tool_use_id, counted, tool, mcp, skill, subagent, status, duration_ms, result_bytes, ext, command)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  insertCommit: 'INSERT OR IGNORE INTO tool_use_commits (file_id, call_ord, seq, commit_id, kind) VALUES (?, ?, ?, ?, ?)',
  insertTurn: `INSERT INTO turns (file_id, turn_no, uuid, counted, ts, day, calls, category, retries, edits, correction, prompt_source, permission_mode,
    prompt_bytes, images, duration_ms, compacted, branch, skill, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  insertTurnPr: 'INSERT OR IGNORE INTO turn_prs (file_id, turn_no, host, repo, number, how, share) VALUES (?, ?, ?, ?, ?, ?, ?)',
  insertEvent: 'INSERT INTO events (file_id, ord, uuid, counted, ts, day, kind, turn_no, n1, n2, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  upsertSession: `INSERT OR REPLACE INTO sessions (file_id, session_id, agent_id, parent_session_id, agent_type, version, source_kind, config_root, project,
    project_digest, first_ts, last_ts, turns, calls, tool_uses, events, sidechain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  findName: 'SELECT id FROM names WHERE kind = ? AND name = ?',
  insertName: 'INSERT INTO names (kind, name, user_chosen) VALUES (?, ?, ?)',
  insertMark: `INSERT OR IGNORE INTO identity_marks (config_root, account, label, plan, observed_at, observed_ms) VALUES (?, ?, ?, ?, ?, ?)`,
  readMarks: 'SELECT ord FROM identity_marks ORDER BY ord DESC LIMIT 1',
  clearFacts: 'DELETE FROM day_facts WHERE provider = :p AND day IN (SELECT day FROM temp.target_days)',
  pendFacts: 'INSERT OR IGNORE INTO facts_pending (provider, day) SELECT :p, day FROM temp.target_days',
  factTargets: 'INSERT INTO temp.target_days SELECT day FROM facts_pending WHERE provider = :p',
  clearFactsPending: 'DELETE FROM facts_pending WHERE provider = :p',
  factsPendingCount: 'SELECT count(*) AS n FROM facts_pending',
  factsModel: callFacts('model', 'c.model'),
  factsProject: callFacts('project', `coalesce(${nameOf('c.project')}, ${nameOf('s.project')}, 'unknown')`),
  factsEntrypoint: callFacts('entrypoint', `coalesce(${nameOf('c.entrypoint')}, 'unknown')`),
  factsConfig: callFacts('config', `coalesce(${nameOf('s.config_root')}, s.source_kind, 'unknown')`),
  factsAccount: callFacts('account', ACCOUNT),
  factsTool: useFacts('tool', 'tool', false),
  factsMcp: useFacts('mcp', 'mcp', false),
  factsSkillUses: useFacts('skill', 'skill', false),
  factsSubagent: useFacts('subagent', 'subagent', false),
  factsSubagentCost: callFacts('subagent', nameOf('s.agent_type'), true),
  factsSkillTurns: turnFacts('skill', nameOf('tu.skill')),
  factsSkillCost: turnCallFacts('skill', nameOf('tu.skill')),
  factsCategoryCost: turnCallFacts('category', nameOf('tu.category')),
  factsCategoryTurns: turnFacts('category', nameOf('tu.category')),
  factsPrCost: PR_COST,
  factsPrTurns: turnFacts('pr', PR_KEY, PR_FROM),
  readFacts: `SELECT key, sum(uses) AS uses, sum(calls) AS calls, sum(turns) AS turns, sum(cost) AS cost, sum(input_tokens) AS input_tokens,
    sum(output_tokens) AS output_tokens, sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens
    FROM day_facts WHERE provider = ? AND day >= ? AND day <= ? AND kind = ? GROUP BY key ORDER BY cost DESC, uses DESC, calls DESC, key`,
  readFactsByDay: `SELECT day, key, uses, calls, turns, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
    FROM day_facts WHERE provider = ? AND day >= ? AND day <= ? AND kind = ? ORDER BY day, cost DESC, uses DESC, calls DESC, key`,
  importedInRange: "SELECT count(*) AS n FROM days WHERE provider = ? AND day >= ? AND day <= ? AND state = 'imported'",
  coverage: `SELECT (SELECT coalesce(sum(calls), 0) FROM days WHERE provider = :p AND day >= :from AND day <= :to) AS dayCalls,
    (SELECT coalesce(sum(cost), 0) FROM days WHERE provider = :p AND day >= :from AND day <= :to) AS dayCost,
    (SELECT coalesce(sum(calls), 0) FROM day_facts WHERE provider = :p AND day >= :from AND day <= :to AND kind = 'model') AS factCalls,
    (SELECT coalesce(sum(cost), 0) FROM day_facts WHERE provider = :p AND day >= :from AND day <= :to AND kind = 'model') AS factCost`,
  namesByKind: 'SELECT kind, count(*) AS n, sum(user_chosen) AS user_chosen FROM names GROUP BY kind ORDER BY kind',
  marksCount: 'SELECT count(*) AS n FROM identity_marks',
  sessionsCount: 'SELECT count(*) AS n FROM sessions',
  nextChange: "SELECT CAST(coalesce((SELECT value FROM meta WHERE key = 'change_no'), '0') AS INTEGER) + 1 AS n",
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
  repriceCall: 'UPDATE calls SET cost = ? WHERE id = ?',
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
  for (const row of prep(db, STORE_SQL.readMeta).all()) out[String(row['key'])] = String(row['value'])
  return out
}

function setMeta(db: Db, values: Record<string, string>): void {
  const stmt = prep(db, STORE_SQL.setMeta)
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
    if (Number(prep(db, STORE_SQL.appId).get()?.['application_id']) !== LOCK_APPLICATION_ID) db.exec(`PRAGMA application_id = ${LOCK_APPLICATION_ID}`)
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

/// Re-derives every pending day's figure. Its facts follow at once, or, during
/// a fill (`facts` false), stay pending in `facts_pending` until the fill's last
/// derive, so a stop or kill leaves them pending, never stale.
function deriveDays(db: Db, facts = true): number {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS target_days (day TEXT PRIMARY KEY)')
  prep(db, STORE_SQL.clearTargets).run()
  prep(db, STORE_SQL.targetDays).run({ p: PROVIDER })
  const n = Number(prep(db, STORE_SQL.targetCount).get()?.['n'])
  if (n > 0) {
    prep(db, STORE_SQL.clearDays).run({ p: PROVIDER })
    prep(db, STORE_SQL.deriveDays).run({ p: PROVIDER, firstDay: readMeta(db)['first_fill_day'] ?? '' })
    prep(db, STORE_SQL.pendFacts).run({ p: PROVIDER })
  }
  if (!facts) return n
  prep(db, STORE_SQL.clearTargets).run()
  prep(db, STORE_SQL.factTargets).run({ p: PROVIDER })
  prep(db, STORE_SQL.clearFacts).run({ p: PROVIDER })
  for (const key of FACT_STATEMENTS) timed(`day_facts ${key}`, () => prep(db, STORE_SQL[key]).run({ p: PROVIDER }))
  prep(db, STORE_SQL.clearFactsPending).run({ p: PROVIDER })
  return n
}

const TIMING = process.env['CODEBURN_STORE_TIMING'] === '1'
const phases: Record<string, number> = {}
const counters: Record<string, number> = {}
function timed<T>(key: string, fn: () => T): T {
  if (!TIMING) return fn()
  const t = performance.now()
  try { return fn() } finally { phases[key] = (phases[key] ?? 0) + (performance.now() - t) / 1000 }
}
async function timedAsync<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (!TIMING) return fn()
  const t = performance.now()
  try { return await fn() } finally { phases[key] = (phases[key] ?? 0) + (performance.now() - t) / 1000 }
}
const count = (key: string, n = 1) => { if (TIMING) counters[key] = (counters[key] ?? 0) + n }

const statements = new WeakMap<Db, Map<string, Statement>>()
/// Each statement compiled once per connection.
function prep(db: Db, sql: string): Statement {
  let byDb = statements.get(db)
  if (!byDb) statements.set(db, byDb = new Map())
  let stmt = byDb.get(sql)
  if (!stmt) byDb.set(sql, stmt = db.prepare(sql))
  return stmt
}

const FACT_STATEMENTS = ['factsModel', 'factsProject', 'factsEntrypoint', 'factsConfig', 'factsAccount', 'factsTool', 'factsMcp', 'factsSkillUses', 'factsSubagent', 'factsSubagentCost',
  'factsSkillTurns', 'factsSkillCost', 'factsCategoryCost', 'factsCategoryTurns', 'factsPrCost', 'factsPrTurns'] as const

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

/// The one place a file's rows are written: inside the file's transaction,
/// replaces every row the file had in every table, recomputes which copy counts
/// for each natural id the file holds now or held before, and marks the days
/// those copies sit on for re-derive.
function writeSnapshot(db: Db, fileId: number, snap: Snapshot, nameId: (v: unknown) => unknown, change: number) {
  const p = { p: PROVIDER }
  const pf = { p: PROVIDER, f: fileId }
  timed('collect ids', () => {
    prep(db, STORE_SQL.clearKeys).run()
    prep(db, STORE_SQL.clearIds).run()
    prep(db, STORE_SQL.fileKeys).run(fileId)
    prep(db, STORE_SQL.fileToolIds).run(fileId)
    prep(db, STORE_SQL.fileTurnIds).run(fileId)
    prep(db, STORE_SQL.fileEventIds).run(fileId)
    prep(db, STORE_SQL.addKeys).run(JSON.stringify(snap.claims))
    prep(db, STORE_SQL.addIds).run(JSON.stringify(snap.ids))
  })
  // Only an id another file also holds can move who counts; every other row of
  // this file counts, and its days are this file's own.
  timed('keep shared ids', () => {
    prep(db, STORE_SQL.sharedKeys).run(pf)
    for (const sql of [STORE_SQL.sharedTools, STORE_SQL.sharedTurns, STORE_SQL.sharedEvents]) prep(db, sql).run(pf)
  })
  const markAll = () => timed('mark days', () => {
    prep(db, STORE_SQL.markFileCallDays).run(pf)
    prep(db, STORE_SQL.markFileTurnDays).run(pf)
    prep(db, STORE_SQL.markCopies).run(p)
    prep(db, STORE_SQL.markToolDays).run(p)
    prep(db, STORE_SQL.markTurnDays).run(p)
  })
  markAll()
  timed('deletes', () => { for (const sql of (['deleteUses', 'deleteCommits', 'deleteTurns', 'deleteTurnPrs', 'deleteEvents', 'deleteFile'] as const).map(k => STORE_SQL[k])) prep(db, sql).run(fileId) })
  const insert = (key: keyof typeof STORE_SQL, rows: unknown[][]) => {
    const sql = STORE_SQL[key]
    const stmt = prep(db, sql)
    const [table, columns] = insertTarget(sql)
    timed(key, () => {
      for (const row of rows) stmt.run(...row.map((v, i) => { const x = nameId(v); return typeof x === 'string' && !textOk(table, columns[i]!, x) ? null : x }))
    })
    count(key, rows.length)
  }
  insert('insertCall', snap.calls)
  insert('insertUse', snap.uses)
  insert('insertCommit', snap.commits)
  insert('insertTurn', snap.turns)
  insert('insertTurnPr', snap.turnPrs)
  insert('insertEvent', snap.events)
  insert('upsertSession', [snap.session])
  timed('counted', () => {
    prep(db, STORE_SQL.ownCalls).run(p)
    prep(db, STORE_SQL.ownTools).run()
    prep(db, STORE_SQL.ownTurns).run()
    prep(db, STORE_SQL.ownEvents).run()
    prep(db, STORE_SQL.stampShared).run({ p: PROVIDER, c: change })
  })
  markAll()
}

const targets = new Map<string, [string, string[]]>()
/// The table and columns an insert writes, read from its own text.
function insertTarget(sql: string): [string, string[]] {
  let t = targets.get(sql)
  if (!t) {
    const m = /INSERT (?:OR \w+ )?INTO (\w+) \(([^)]+)\)/.exec(sql)!
    targets.set(sql, t = [m[1]!, m[2]!.split(',').map(c => c.trim())])
  }
  return t
}

/// Name ids for one build, written into `names` the first time a name is seen.
/// Every name passes cleanName here; nothing else writes `names`.
function nameIds(db: Db): (v: unknown) => unknown {
  const cache = new Map<string, number | null>()
  const find = prep(db, STORE_SQL.findName)
  const add = prep(db, STORE_SQL.insertName)
  return v => {
    if (!(v instanceof NameRef)) return v
    const name = cleanName(v.kind, v.name)
    if (name === null) return null
    const key = `${v.kind}\u0000${name}`
    let id = cache.get(key)
    if (id === undefined) {
      const row = find.get(v.kind, name)
      id = row ? Number(row['id']) : Number((add.run(v.kind, name, isUserChosen(v.kind, name) ? 1 : 0) as { lastInsertRowid: number | bigint }).lastInsertRowid)
      cache.set(key, id)
    }
    return id
  }
}

/// Reads files on worker threads so parsing runs beside the writes; each read
/// is the same readSnapshot the main thread would run. A failed worker read
/// falls back to reading on the main thread.
class SnapshotReaders {
  private idle: Worker[] = []
  private all: Worker[] = []
  private queue: { job: { path: string; fileId: number; ctx: FileContext }; resolve: (s: Snapshot | null) => void }[] = []

  constructor(private readonly size: number) {
    this.spawn()
  }

  private spawn(): void {
    const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
    const boot = workerBootstrap(new URL(`./store-worker${ext}`, import.meta.url).href)
    for (let i = 0; i < this.size; i++) {
      const w = new Worker(boot.source, { eval: boot.eval, workerData: { pricing: snapshotPricingState() } })
      w.unref()
      this.all.push(w)
      this.idle.push(w)
    }
  }

  /// Stops the threads, giving back the memory their reads left behind, while
  /// the main thread reads a very large file alone; the next read starts new ones.
  async pause(): Promise<void> {
    await this.close()
    this.all = []
    this.idle = []
  }

  read(path: string, fileId: number, ctx: FileContext): Promise<Snapshot | null> {
    if (this.all.length === 0) this.spawn()
    return new Promise(resolve => { this.queue.push({ job: { path, fileId, ctx }, resolve }); this.pump() })
  }

  private pump(): void {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const w = this.idle.pop()!
      const task = this.queue.shift()!
      const done = (msg: { json?: string; error?: string }) => {
        w.off('message', done)
        w.off('error', failed)
        this.idle.push(w)
        if (msg.json !== undefined) task.resolve(snapshotFromJson(msg.json))
        else readSnapshot(task.job.path, task.job.fileId, task.job.ctx).then(task.resolve, () => task.resolve(null))
        this.pump()
      }
      const failed = (err: Error) => {
        w.off('message', done)
        this.all = this.all.filter(x => x !== w)
        readSnapshot(task.job.path, task.job.fileId, task.job.ctx).then(task.resolve, () => task.resolve(null))
        void err
      }
      w.on('message', done)
      w.once('error', failed)
      w.postMessage(task.job)
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.all.map(w => w.terminate()))
  }
}

const READ_AHEAD_BYTES = 48 * 1024 * 1024
/// A file this large is read alone on the main thread, so at most one very
/// large read is in memory at a time.
const SOLO_BYTES = 128 * 1024 * 1024

/// Worker threads for a large first fill; small builds read on the main thread.
function readerCount(pendingBytes: number): number {
  const forced = process.env['CODEBURN_STORE_WORKERS']
  if (forced !== undefined) return Math.max(0, Math.floor(Number(forced)) || 0)
  return pendingBytes < 64 * 1024 * 1024 ? 0 : Math.max(0, Math.min(2, availableParallelism() - 2))
}

export type BuildResult = {
  path: string; created: boolean; mode: 'full' | 'incremental'
  filesFound: number; filesRead: number; filesSkipped: number; filesGone: number; filesUnreadable: number; filesChangedWhileRead: number
  unlistableFolders: number; unreadFiles: number; stopped: boolean; secondsOverLimit: number; storedCopiesWritten: number; daysDerived: number; legacyDays: number; repriced: boolean
  upgradedFrom: number | null; bytesRead: number; seconds: number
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
    refuseOtherVersion(found, path, true)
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
  const identityLog = await readIdentityLog().catch(() => null)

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
    // In WAL mode a kill keeps every committed file and never corrupts; only a
    // power loss can drop the last commits, which the next build re-reads.
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA wal_autocheckpoint = 16384')
    db.exec('CREATE TEMP TABLE IF NOT EXISTS touched_keys (key TEXT PRIMARY KEY)')
    db.exec('CREATE TEMP TABLE IF NOT EXISTS touched_ids (kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, key))')
    const nowIso = () => new Date().toISOString()

    const plan = inWrite(db, () => {
      const nowFound = readFound(db, path)
      refuseOtherVersion(nowFound, path, true)
      let created = false
      let upgradedFrom: number | null = null
      let legacyDays = 0
      if (nowFound.kind !== 'ours') {
        db.exec(SCHEMA)
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
        setMeta(db, {
          schema_version: String(SCHEMA_VERSION), tz, first_fill_day: toDateString(new Date()), created_at: nowIso(),
          price_key: priceKey, settings_key: settingsKey, config_roots: JSON.stringify(configDirs),
        })
        const save = prep(db, STORE_SQL.insertLegacy)
        const pend = prep(db, STORE_SQL.pendDay)
        for (const d of legacyFigures(PROVIDER, tz)) {
          save.run(PROVIDER, d.day, d.calls, d.cost, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens)
          pend.run(PROVIDER, d.day)
          legacyDays++
        }
        created = true
      }
      if (created || (nowFound.kind === 'ours' && nowFound.version === UPGRADES_FROM)) {
        db.exec(UPGRADE_8)
        setMeta(db, { schema_version: String(SCHEMA_VERSION), path_secret: randomBytes(16).toString('hex'), change_no: '0' })
        if (!created) { upgradedFrom = UPGRADES_FROM; setMeta(db, { upgraded_from: String(UPGRADES_FROM), upgraded_at: nowIso() }) }
      }
      const nameId = nameIds(db)
      const lastMark = Number(prep(db, STORE_SQL.readMarks).get()?.['ord'] ?? 0)
      const addMark = prep(db, STORE_SQL.insertMark)
      for (const e of identityLog?.entries ?? []) {
        const ms = Date.parse(e.observedAt)
        if (!Number.isFinite(ms)) continue
        addMark.run(nameId(new NameRef('config_root', configRootName(e.configDir, readMeta(db)['path_secret']!))), identityId(e), e.label || null, e.plan ?? '', e.observedAt, ms)
      }
      if (Number(prep(db, STORE_SQL.readMarks).get()?.['ord'] ?? 0) !== lastMark) prep(db, STORE_SQL.pendAllDays).run(PROVIDER)
      const markGone = prep(db, STORE_SQL.markGonePath)
      for (const g of gone) markGone.run(nowIso(), g)
      const upsert = prep(db, STORE_SQL.upsertFile)
      for (const f of discovered) upsert.run(f.path, f.fp?.dev ?? null, f.fp?.ino ?? null, f.fp?.mtime ?? null, f.fp?.size ?? null)
      if (opts.full) prep(db, STORE_SQL.markAllUnread).run()
      const meta = readMeta(db)
      const repriced = meta['price_key'] !== priceKey || meta['settings_key'] !== settingsKey
      if (repriced) {
        repriceRows(db)
        setMeta(db, { price_key: priceKey, settings_key: settingsKey })
      }
      setMeta(db, { unlistable_folders: String(unlistable), fields_version: String(FIELDS_VERSION), classifier_version: String(CLASSIFIER_VERSION) })
      deriveDays(db)
      const files = prep(db, STORE_SQL.allFiles).all()
      const live = files.filter(r => r['gone_at'] == null)
      return {
        created, legacyDays, repriced, upgradedFrom, secret: readMeta(db)['path_secret']!,
        filesGone: files.length - live.length,
        live: live.map(r => ({
          id: Number(r['id']), path: String(r['path']), seen: rowFp(r, 'seen'), read: rowFp(r, 'read'), failed: r['failed_at'] != null,
          fieldsVersion: r['fields_version'] == null ? null : Number(r['fields_version']),
          classifierVersion: r['classifier_version'] == null ? null : Number(r['classifier_version']),
        })),
      }
    })

    const toRead = plan.live
      .filter(f => f.failed || f.seen === null || !sameFp(f.seen, f.read) || f.fieldsVersion !== FIELDS_VERSION || f.classifierVersion !== CLASSIFIER_VERSION)
      .sort((a, b) => (b.seen?.mtime ?? Infinity) - (a.seen?.mtime ?? Infinity))
    const result: BuildResult = {
      path, created: plan.created, mode: opts.full ? 'full' : 'incremental',
      filesFound: discovered.length, filesRead: 0, filesSkipped: plan.live.length - toRead.length, filesGone: plan.filesGone, filesUnreadable: 0, filesChangedWhileRead: 0,
      unlistableFolders: unlistable, unreadFiles: toRead.length, stopped: false, secondsOverLimit: 0, storedCopiesWritten: 0, daysDerived: 0,
      legacyDays: plan.legacyDays, repriced: plan.repriced, upgradedFrom: plan.upgradedFrom, bytesRead: 0, seconds: 0,
    }

    const stopAfter = Number(process.env['CODEBURN_STORE_TEST_STOP_AFTER'] ?? Infinity)
    const killAfter = Number(process.env['CODEBURN_STORE_TEST_KILL_AFTER'] ?? Infinity)
    const ctx: FileContext = { secret: plan.secret, configDirs }
    const nameId = nameIds(db)
    let lastDerive = performance.now()
    let done = 0
    const progress = () => {
      const next = toRead[done]
      const hint = !next ? 'no file left to read' : next.seen ? `days from ${nextDay(dateKey(new Date(next.seen.mtime).toISOString()))} estimated read` : 'no day estimated read yet'
      process.stderr.write(`codeburn store: read ${done} of ${toRead.length} files in ${elapsed().toFixed(1)}s, ${hint}\n`)
    }
    const markGone = (id: number) => { result.filesGone++; inWrite(db, () => prep(db, STORE_SQL.markGoneId).run(nowIso(), id)) }
    const markFailed = (id: number) => { result.filesUnreadable++; inWrite(db, () => prep(db, STORE_SQL.markFailed).run(nowIso(), id)) }
    // Reads run ahead of the writes, within a byte window; the stat before a
    // read is taken when the read starts and the stat after once it ends, so a
    // file is still stamped read only from a read it did not change under.
    const readers = readerCount(toRead.reduce((n, f) => n + (f.seen?.size ?? 0), 0))
    const pool = readers > 0 ? new SnapshotReaders(readers) : null
    type Ahead = Promise<{ before: Fp | 'gone' | null; snap: Snapshot | null }>
    const ahead = new Map<number, Ahead>()
    let next = 0
    let inFlight = 0
    const startRead = (i: number): Ahead => {
      const f = toRead[i]!
      const bytes = f.seen?.size ?? 0
      inFlight += bytes
      return (async () => {
        const solo = bytes > SOLO_BYTES
        if (solo) await pool?.pause()
        const before = await statFp(f.path)
        const snap = before === 'gone' || before === null || !before.regular ? null : pool && !solo ? await pool.read(f.path, f.id, ctx) : await readSnapshot(f.path, f.id, ctx)
        inFlight -= bytes
        return { before, snap }
      })()
    }
    const fillAhead = (from: number) => {
      if (!pool) return
      next = Math.max(next, from)
      while (next < toRead.length && next - from < readers * 2 && (inFlight === 0 || inFlight + (toRead[next]!.seen?.size ?? 0) <= READ_AHEAD_BYTES)) {
        const solo = (toRead[next]!.seen?.size ?? 0) > SOLO_BYTES
        if (next >= stopAfter || (solo && next !== from)) break
        ahead.set(next, startRead(next))
        next++
        if (solo) break
      }
    }
    try {
      for (const [index, f] of toRead.entries()) {
        if (opts.maxSeconds !== undefined && elapsed() >= opts.maxSeconds) {
          result.stopped = true
          result.secondsOverLimit = Math.round((elapsed() - opts.maxSeconds) * 100) / 100
          break
        }
        if (done >= stopAfter) { result.stopped = true; break }
        done++
        fillAhead(index)
        const read = await timedAsync('read (wait)', () => ahead.get(index) ?? startRead(index))
        ahead.delete(index)
        fillAhead(index + 1)
        const before = read.before
        if (before === 'gone') { markGone(f.id); continue }
        if (before === null || !before.regular) { markFailed(f.id); continue }
        let snap = read.snap
        await testPause()
        const after = await statFp(f.path)
        if (after === 'gone') { markGone(f.id); continue }
        if (snap === null || after === null) { markFailed(f.id); continue }
        // Stamped read only from a read the file did not change under. Grown in
        // place, the rows hold everything it had before, so they are written but
        // the file stays unread; replaced or shortened, nothing is written.
        const steady = sameFp(before, after)
        if (!steady) result.filesChangedWhileRead++
        if (!after.regular || after.dev !== before.dev || after.ino !== before.ino || after.size < before.size) continue
        timed('file transaction', () => inWrite(db, () => {
          const change = Number(prep(db, STORE_SQL.nextChange).get()?.['n'])
          setMeta(db, { change_no: String(change) })
          prep(db, STORE_SQL.fileRead).run(before.dev, before.ino, before.mtime, before.size, after.dev, after.ino, after.mtime, after.size, nowIso(), FIELDS_VERSION, CLASSIFIER_VERSION, change, f.id)
          writeSnapshot(db, f.id, snap!, nameId, change)
        }))
        result.filesRead++
        result.bytesRead += after.size
        result.storedCopiesWritten += snap.calls.length
        snap = null
        if (done >= killAfter) process.kill(process.pid, 'SIGKILL')
        if (performance.now() - lastDerive >= DERIVE_EVERY_MS) {
          result.daysDerived += timed('periodic derive', () => inWrite(db, () => deriveDays(db, false)))
          lastDerive = performance.now()
          progress()
        }
      }
    } finally {
      await pool?.close()
    }
    if (done > 0 && elapsed() >= DERIVE_EVERY_MS / 1000) progress()

    inWrite(db, () => {
      result.daysDerived += deriveDays(db)
      setMeta(db, { last_build_at: nowIso(), last_build_seconds: String(Math.round(elapsed() * 100) / 100) })
      result.unreadFiles = Number(prep(db, STORE_SQL.unreadCount).get()?.['n'])
    })
    result.seconds = Math.round(elapsed() * 100) / 100
    if (TIMING) Object.assign(result, { timing: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v * 10) / 10])), rows: counters })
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
function repriceRows(db: Db) {
  const batch = prep(db, STORE_SQL.repriceBatch)
  const update = prep(db, STORE_SQL.repriceCall)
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
      update.run(cost, r['id'])
    }
    after = Number(rows.at(-1)!['id'])
  }
  prep(db, STORE_SQL.pendAllDays).run(PROVIDER)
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
      const out = repriceRows(db!)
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
  const r = prep(db, STORE_SQL.fillState).get()
  const unreadFiles = Number(r?.['n'])
  const unlistableFolders = Number(readMeta(db)['unlistable_folders'] ?? 0)
  const everything = unlistableFolders > 0 || Number(r?.['untimed']) > 0 || r?.['newest'] == null
  const hintThrough = everything ? null : dateKey(new Date(Number(r!['newest'])).toISOString())
  const pendingDays = Number(prep(db, STORE_SQL.pendingCount).get()?.['n'])
  const pendingFactDays = Number(prep(db, STORE_SQL.factsPendingCount).get()?.['n'])
  const filling = unreadFiles > 0 || unlistableFolders > 0
  return {
    complete: pendingDays === 0 && !filling, filling, pendingFactDays, unreadFiles, unreadableFiles: Number(r?.['failed']), unlistableFolders, pendingDays,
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
      const days: DayRow[] = prep(db, STORE_SQL.readDays).all(provider, fromDay, toDay).map(r => {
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
      const count = (sql: string) => Number(prep(db, sql).get()?.['n'])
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
        tables: { files: count(STORE_SQL.filesCount), days: count(STORE_SQL.daysCount), legacyDays: count(STORE_SQL.legacyCount), sessions: count(STORE_SQL.sessionsCount), identityMarks: count(STORE_SQL.marksCount) },
        names: prep(db, STORE_SQL.namesByKind).all().map(r => ({ kind: String(r['kind']), count: Number(r['n']), userChosen: Number(r['user_chosen']) })),
        fieldsVersion: FIELDS_VERSION,
        changeNo: Number(meta['change_no'] ?? 0),
        storedCopiesOnDays: count(STORE_SQL.copiesOnDays),
        goneFiles: count(STORE_SQL.goneCount),
        idLessRows: count(STORE_SQL.idlessRows),
        idLessByTable: Object.fromEntries(Object.entries(prep(db, STORE_SQL.idlessCounts).get() ?? {}).map(([k, v]) => [k, Number(v)])),
        disputedDays: count(STORE_SQL.disputedCount),
        ...fill,
      }
    })
  } finally {
    db.close()
  }
}

const FACT_FIELDS = (r: Row, convert: (usd: number) => number) => ({
  uses: Number(r['uses']), calls: Number(r['calls']), turns: Number(r['turns']), cost: convert(Number(r['cost'])),
  inputTokens: Number(r['input_tokens']), outputTokens: Number(r['output_tokens']), cacheReadTokens: Number(r['cache_read_tokens']), cacheWriteTokens: Number(r['cache_write_tokens']),
})

/// Per key of one dimension, from counted rows only: tool uses for tools, MCP
/// servers and skills; calls, cost and tokens for models, projects, accounts,
/// entry points and config folders; turns and the cost of their calls for
/// categories, skills and PRs. Imported days hold no facts.
export function readFacts(provider: string, by: FactKind, fromDay: string, toDay: string, byDay: boolean, convert: (usd: number) => number) {
  const path = storePath()
  const db = openBuilt(path)
  try {
    return inRead(db, () => {
      const meta = readMeta(db)
      assertTimeZone(meta, provider)
      const { hintThrough: _h, filling: _f, ...fill } = fillState(db)
      const importedDays = Number(prep(db, STORE_SQL.importedInRange).get(provider, fromDay, toDay)?.['n'])
      const facts = byDay
        ? prep(db, STORE_SQL.readFactsByDay).all(provider, fromDay, toDay, by).map(r => ({ date: String(r['day']), key: String(r['key']), ...FACT_FIELDS(r, convert) }))
        : prep(db, STORE_SQL.readFacts).all(provider, fromDay, toDay, by).map(r => ({ key: String(r['key']), ...FACT_FIELDS(r, convert) }))
      const cov = prep(db, STORE_SQL.coverage).get({ p: provider, from: fromDay, to: toDay })!
      // Facts come from stored calls only; an imported day's total is a legacy figure they cannot split.
      const coverage = { callsInDayTotals: Number(cov['dayCalls']), callsCoveredByFacts: Number(cov['factCalls']), costInDayTotals: convert(Number(cov['dayCost'])), costCoveredByFacts: convert(Number(cov['factCost'])) }
      return { by, ...fill, complete: fill.complete && fill.pendingFactDays === 0, importedDays, coverage, facts }
    })
  } finally {
    db.close()
  }
}

/// Every check the store's rules allow, over the whole store, one count of
/// violations each: the counted flag of every table against the ownership
/// rule; each current day's calls, cost and tokens against its counted calls;
/// day_facts against a fresh derive from the base tables; rows without their
/// parent; files read without a change number; text values outside their
/// column's grammar. It reads every row.
export function verifyStore() {
  const path = storePath()
  const db = openBuilt(path)
  try {
    const n = (sql: string) => Number(prep(db, sql).get()?.['n'])
    const out: Record<string, number> = {
      calls: n(`SELECT count(*) AS n FROM calls WHERE counted IS NOT ${OWNED_CALL}`),
      toolUses: n(`SELECT count(*) AS n FROM tool_uses WHERE counted IS NOT ${owned('tool_uses', 'tool_use_id')}`),
      turns: n(`SELECT count(*) AS n FROM turns WHERE counted IS NOT ${owned('turns', 'uuid')}`),
      events: n(`SELECT count(*) AS n FROM events WHERE counted IS NOT ${owned('events', 'uuid')}`),
      dayTotals: n(`SELECT count(*) AS n FROM days d LEFT JOIN (SELECT day, sum(weight) AS w, sum(cost) AS c, sum(input_tokens) AS i, sum(output_tokens) AS o,
        sum(cache_read_tokens) AS r, sum(cache_write_tokens) AS cw FROM calls WHERE provider = '${PROVIDER}' AND counted = 1 GROUP BY day) x ON x.day = d.day
        WHERE d.state = 'current' AND (d.calls IS NOT coalesce(x.w, 0) OR abs(d.cost - coalesce(x.c, 0)) > 1e-9 OR d.input_tokens IS NOT coalesce(x.i, 0)
          OR d.output_tokens IS NOT coalesce(x.o, 0) OR d.cache_read_tokens IS NOT coalesce(x.r, 0) OR d.cache_write_tokens IS NOT coalesce(x.cw, 0))`),
      daysMissing: n(`SELECT count(DISTINCT day) AS n FROM calls WHERE counted = 1 AND day NOT IN (SELECT day FROM days)`),
      useWithoutCall: n('SELECT count(*) AS n FROM tool_uses u WHERE NOT EXISTS (SELECT 1 FROM calls c WHERE c.file_id = u.file_id AND c.ord = u.call_ord)'),
      commitWithoutUse: n('SELECT count(*) AS n FROM tool_use_commits m WHERE NOT EXISTS (SELECT 1 FROM tool_uses u WHERE u.file_id = m.file_id AND u.call_ord = m.call_ord AND u.seq = m.seq)'),
      callWithoutTurn: n('SELECT count(*) AS n FROM calls c WHERE c.turn_no IS NOT NULL AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.file_id = c.file_id AND t.turn_no = c.turn_no)'),
      prWithoutTurn: n('SELECT count(*) AS n FROM turn_prs p WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.file_id = p.file_id AND t.turn_no = p.turn_no)'),
      eventWithoutTurn: n('SELECT count(*) AS n FROM events e WHERE e.turn_no IS NOT NULL AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.file_id = e.file_id AND t.turn_no = e.turn_no)'),
      rowWithoutFile: n(`SELECT (SELECT count(*) FROM calls WHERE file_id NOT IN (SELECT id FROM files)) + (SELECT count(*) FROM tool_uses WHERE file_id NOT IN (SELECT id FROM files))
        + (SELECT count(*) FROM turns WHERE file_id NOT IN (SELECT id FROM files)) + (SELECT count(*) FROM events WHERE file_id NOT IN (SELECT id FROM files))
        + (SELECT count(*) FROM sessions WHERE file_id NOT IN (SELECT id FROM files)) AS n`),
      readWithoutChange: n('SELECT count(*) AS n FROM files WHERE read_at IS NOT NULL AND fields_version IS NOT NULL AND change_no IS NULL'),
    }
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS target_days (day TEXT PRIMARY KEY);
      CREATE TEMP TABLE day_facts (provider TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (provider, day, kind, key)) WITHOUT ROWID;
      DELETE FROM temp.target_days;
      INSERT INTO temp.target_days SELECT day FROM main.days WHERE provider = '${PROVIDER}' AND day NOT IN (SELECT day FROM main.facts_pending)`)
    for (const key of FACT_STATEMENTS) prep(db, STORE_SQL[key]).run({ p: PROVIDER })
    const cols = 'uses, calls, turns, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens'
    const same = cols.split(', ').map(c => c === 'cost' ? 'abs(a.cost - b.cost) < 1e-9' : `a.${c} IS b.${c}`).join(' AND ')
    const factsIn = (a: string, b: string) => `SELECT count(*) AS n FROM ${a} a WHERE a.day IN (SELECT day FROM temp.target_days)
      AND NOT EXISTS (SELECT 1 FROM ${b} b WHERE b.provider = a.provider AND b.day = a.day AND b.kind = a.kind AND b.key = a.key AND ${same})`
    out['dayFacts'] = n(factsIn('main.day_facts', 'temp.day_facts')) + n(factsIn('temp.day_facts', 'main.day_facts'))
    db.exec('DROP TABLE temp.day_facts')
    let badText = 0
    for (const [table, columns] of Object.entries(COLUMN_GRAMMAR)) {
      for (const column of Object.keys(columns)) {
        const kindCol = table === 'names' && column === 'name' ? ', kind' : ''
        for (const r of prep(db, `SELECT ${column} AS v${kindCol} FROM ${table} WHERE typeof(${column}) = 'text'`).all()) {
          if (!textOk(table, column, String(r['v']), r['kind'] === undefined ? undefined : String(r['kind']))) badText++
        }
      }
    }
    out['textOutsideGrammar'] = badText
    out['textColumnsWithoutGrammar'] = undeclaredTextColumns(db).length
    return out
  } finally {
    db.close()
  }
}

/// Text columns of the store that the privacy registry does not declare.
function undeclaredTextColumns(db: Db): string[] {
  const out: string[] = []
  for (const t of prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(r => String(r['name']))) {
    for (const c of prep(db, `SELECT name, type FROM pragma_table_info('${t}')`).all()) {
      if (String(c['type']).toUpperCase() === 'TEXT' && COLUMN_GRAMMAR[t]?.[String(c['name'])] === undefined) out.push(`${t}.${c['name']}`)
    }
  }
  return out
}
