export type RuleDelta = { lines: number; bytesIn: number; bytesKept: number; bytesDropped: number }
export type FilteredLine = {
  kind: string
  serialized?: string
  unchanged?: true
  parsed?: unknown
  invalid?: true
  ruleDeltas: Record<string, RuleDelta>
  redactions: Record<string, number>
  blobs: { hash: string; data: string }[]
  reads: [string, string][]
  unresolved?: string[]
}

export type SourceInput = { path: string; ordinal: number; cursor: string; translator_state: string | null }
export type SourceRow = SourceInput & { id: number; provider: string }
export type KnownSource = SourceRow & { older?: boolean }
export type FilterMetrics = {
  kinds: Record<string, RuleDelta>
  rules: Record<string, RuleDelta>
  redactions: Record<string, number>
}
export type FrameInput = {
  start: number
  end: number
  compression: 'zstd' | 'gzip'
  data: Uint8Array
  metrics: FilterMetrics
  blobs: Map<string, string>
  lines: unknown[]
  status?: string | Uint8Array | null
}
export type FrameRow = Pick<FrameInput, 'start' | 'end' | 'compression'> & {
  file_offset: number
  file_bytes: number
  id: number
  source_id: number
  line_count: number
  filter_version: number
  superseded: number
  metrics: string
}

export type Pointer = { frame_id: number; position: number }
export type Fact = Pointer & {
  session_id: string
  source_id: number
  turn_number: number
  timestamp: string | null
  event_id: string | null
  filter_version: number
  translator_version: number
  provider: string
}
export type Tool = { event_id: string | null; name: string | null; path: string | null } & Record<string, unknown>
export type Row = { event_id: string | null } & Record<string, unknown>
export type Update = { table: FactTable; where: Record<string, string | number>; set: Record<string, unknown>; anySource?: true }
export type Call = {
  event_id: string | null
  model: string
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  cost: number
  weight?: number
  surface?: string | null
  entrypoint?: string | null
  service_tier?: string | null
  billing?: Billing
  billing_evidence?: string | null
  account?: string | null
} & Record<string, unknown>
export type Billing = 'subscription' | 'api' | 'unknown'
export type IndexedLine = {
  sessionId: string
  turn: number
  anchor: string | null
  cwd?: string | null
  groupId?: string | null
  edits?: Tool[]
  timestamp: string | null
  promptId?: string | null
  turn_facts?: Record<string, unknown>
  facts?: { [T in DetailTable]?: Row[] }
  updates?: Update[]
  calls?: Call[]
  tools?: Tool[]
  errors?: { event_id: string | null; kind: string }[]
}
export type Session = { source_id: number; session_id: string; turn_number: number; anchor: string | null }
export type Day = {
  date: string
  calls: number
  cost: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export const ARCHIVE_APPLICATION_ID = 0x43424152
export const SCHEMA_VERSION = 22

export const detailColumns = {
  git_ops: 'kind TEXT, action TEXT, host TEXT, repository TEXT, pr_number INTEGER, branch TEXT',
  compactions: 'trigger TEXT, pre_tokens INTEGER, post_tokens INTEGER, duration_ms INTEGER, cumulative_dropped INTEGER',
  api_errors: 'error TEXT, api_error TEXT, status INTEGER, api_error_type TEXT, rate_limit_type TEXT, resets_at INTEGER, overage_status TEXT',
  bash_edits: 'tool_use_id TEXT, path TEXT, hunks INTEGER, old_lines INTEGER, new_lines INTEGER, created INTEGER, deleted INTEGER',
  cost_snapshots: `model TEXT, model_cost REAL, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
    cache_write_tokens INTEGER, thinking_tokens INTEGER, web_search_requests INTEGER, total_cost REAL, api_ms INTEGER,
    api_ms_without_retries INTEGER, tool_ms INTEGER, duration_ms INTEGER, lines_added INTEGER, lines_removed INTEGER, unknown_model_cost INTEGER`,
  subagent_runs: 'command_mode TEXT, origin TEXT, duration_ms INTEGER, tool_uses INTEGER, total_tokens INTEGER',
  hook_runs: 'event TEXT, hook TEXT, duration_ms INTEGER, exit_code INTEGER, blocking INTEGER, prevented_continuation INTEGER',
  mcp_failures: 'server TEXT, error_code TEXT',
  session_meta: 'key TEXT, value TEXT',
  local_names: 'kind TEXT, hash TEXT, name TEXT, user_chosen INTEGER',
} as const
export type DetailTable = keyof typeof detailColumns
const detailTables = Object.keys(detailColumns) as DetailTable[]

export const factTables = ['turns', 'calls', 'tool_uses', 'edits', 'errors', ...detailTables] as const
export type FactTable = typeof factTables[number]
export const derivedTables = ['sessions', 'line_ranges', ...factTables, 'days'] as const
export const statusTables = ['status_sources', 'status_days', 'status_turns', 'status_sessions'] as const
export const tables = ['state', 'sources', 'source_coverage', 'frames', 'frame_file', 'blobs', ...derivedTables, ...statusTables] as const
const laterTables: readonly string[] = ['source_coverage', 'frame_file', ...detailTables, ...statusTables]
export const tablesBefore = (version: number) => version >= SCHEMA_VERSION ? tables : tables.filter(table => !laterTables.includes(table))

export const turnColumns = `origin TEXT, human INTEGER, queued INTEGER, prompt_chars INTEGER, images INTEGER,
  permission_mode TEXT, slash_command TEXT, duration_ms INTEGER, message_count INTEGER, interrupted INTEGER`
export const callColumns = `effort TEXT, thinking_ms INTEGER, thinking_tokens INTEGER, stop_reason TEXT, cache_miss_reason TEXT,
  cache_missed_tokens INTEGER, cache_write_1h INTEGER, cache_write_5m INTEGER, requested_model TEXT, attribution_skill TEXT,
  attribution_mcp_server TEXT, attribution_agent TEXT, attribution_plugin TEXT, git_branch TEXT, tool_input_ms INTEGER,
  speed TEXT, inference_geo TEXT, web_search_requests INTEGER, web_fetch_requests INTEGER, thinking_display TEXT, account_source TEXT`
export const toolColumns = `outcome TEXT, result_bytes INTEGER, duration_ms INTEGER, background INTEGER, timeout_ms INTEGER,
  timed_out_ms INTEGER, interrupted INTEGER, permission_decision TEXT, permission_source TEXT, permission_reason_type TEXT,
  denial_kind TEXT, agent_type TEXT, agent_model TEXT, mcp_server TEXT, skill TEXT`
export const editColumns = 'lines_added INTEGER, lines_removed INTEGER'
export const columnNames = (columns: string) => columns.split(',').map(column => column.trim().split(/\s+/)[0])
const addColumns = (table: string, columns: string) => columns.split(',').map(column => `ALTER TABLE ${table} ADD COLUMN ${column.trim()};`).join('\n')
const indexes = (table: string) => `
  CREATE INDEX ${table}_events ON ${table}(provider, ${table === 'calls' ? 'group_id' : 'event_id'});
  CREATE INDEX ${table}_source ON ${table}(source_id);`

const factColumns = `
  provider TEXT NOT NULL,
  source_id INTEGER NOT NULL REFERENCES sources,
  session_id TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  event_id TEXT,
  timestamp TEXT,
  frame_id INTEGER NOT NULL REFERENCES frames,
  position INTEGER NOT NULL,
  filter_version INTEGER NOT NULL,
  translator_version INTEGER NOT NULL,
  counted INTEGER NOT NULL DEFAULT 1,
  missing_id INTEGER GENERATED ALWAYS AS (event_id IS NULL) VIRTUAL`

export const migrateV1 = `
  ALTER TABLE state ADD COLUMN derivation_key TEXT;
  PRAGMA user_version = 2;
`

export const migrateV2 = `
  ALTER TABLE line_ranges RENAME TO line_ranges_v2;
  CREATE TABLE line_ranges (
    provider TEXT NOT NULL,
    frame_id INTEGER NOT NULL REFERENCES frames,
    position INTEGER NOT NULL,
    length INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    turn_number INTEGER NOT NULL,
    PRIMARY KEY (provider, frame_id, position)
  ) WITHOUT ROWID;
  INSERT INTO line_ranges (provider, frame_id, position, length, session_id, turn_number)
    SELECT s.provider, r.frame_id, r.position, r.length, r.session_id, r.turn_number
    FROM line_ranges_v2 r JOIN frames f ON f.id=r.frame_id JOIN sources s ON s.id=f.source_id;
  DROP INDEX IF EXISTS session_ranges;
  DROP INDEX IF EXISTS daily_calls;
  DROP TABLE line_ranges_v2;
  CREATE INDEX session_ranges ON line_ranges(provider, session_id, turn_number);
  CREATE INDEX daily_calls ON calls(provider, date) WHERE counted = 1;
  ALTER TABLE state RENAME TO state_v2;
  CREATE TABLE state (
    provider TEXT PRIMARY KEY,
    complete INTEGER NOT NULL,
    derivation_key TEXT
  ) WITHOUT ROWID;
  INSERT INTO state (provider, complete, derivation_key)
    SELECT sources.provider, old.complete, old.derivation_key
    FROM state_v2 old CROSS JOIN (SELECT DISTINCT provider FROM sources) sources;
  DROP TABLE state_v2;
  PRAGMA user_version = 3;
`

export const migrateV3 = `
  ALTER TABLE sources ADD COLUMN cursor TEXT NOT NULL DEFAULT '';
  UPDATE sources SET cursor=json_object('inode', inode, 'offset', offset, 'size', size);
  ALTER TABLE sources DROP COLUMN inode;
  ALTER TABLE sources DROP COLUMN size;
  ALTER TABLE sources DROP COLUMN offset;
  ALTER TABLE sources ADD COLUMN translator_state TEXT;
  ALTER TABLE calls RENAME COLUMN message_id TO group_id;
  ALTER TABLE calls ADD COLUMN cwd TEXT;
  DROP INDEX streaming_calls;
  CREATE INDEX call_groups ON calls(source_id, group_id);
  PRAGMA user_version = 4;
`

export const migrateV4 = `
  ALTER TABLE frames ADD COLUMN file_offset INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE frames ADD COLUMN file_bytes INTEGER NOT NULL DEFAULT 0;
  WITH locations AS MATERIALIZED (
    SELECT id, sum(length(data)) OVER (ORDER BY id) - length(data) AS offset FROM frames
  )
  UPDATE frames SET file_offset=locations.offset, file_bytes=length(data)
    FROM locations WHERE frames.id=locations.id;
  ALTER TABLE frames DROP COLUMN data;
  PRAGMA user_version = 5;
`

const sourceCoverageColumns = `(
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    affected_from TEXT,
    affected_through TEXT,
    reason TEXT NOT NULL
  )`

export const migrateV5 = `
  CREATE TABLE IF NOT EXISTS source_coverage ${sourceCoverageColumns};

  PRAGMA user_version = 6;
`

export const migrateV6 = `
  ALTER TABLE state ADD COLUMN step_started_at TEXT;
  ALTER TABLE state ADD COLUMN step_completed_at TEXT;
  PRAGMA user_version = 7;
`

export const migrateV7 = `
  ALTER TABLE calls ADD COLUMN weight INTEGER NOT NULL DEFAULT 1;
  PRAGMA user_version = 8;
`

export const migrateV8 = `
  ALTER TABLE calls ADD COLUMN surface TEXT;
  ALTER TABLE calls ADD COLUMN entrypoint TEXT;
  ALTER TABLE calls ADD COLUMN service_tier TEXT;
  ALTER TABLE calls ADD COLUMN billing TEXT;
  ALTER TABLE calls ADD COLUMN billing_evidence TEXT;
  ALTER TABLE calls ADD COLUMN account TEXT;
  UPDATE state SET derivation_key=NULL;
  PRAGMA user_version = 9;
`

export const migrateV9 = `
  ${addColumns('turns', turnColumns)}
  ${addColumns('calls', callColumns)}
  ${addColumns('tool_uses', toolColumns)}
  ${addColumns('edits', editColumns)}
  ${detailTables.map(table => `CREATE TABLE ${table} (${factColumns}, ${detailColumns[table]});${indexes(table)}`).join('\n')}
  CREATE INDEX calls_session ON calls(provider, session_id);
  UPDATE state SET derivation_key=NULL;
  PRAGMA user_version = 10;
`

const accountsTable = `
  CREATE TABLE accounts (
    account TEXT PRIMARY KEY,
    email TEXT,
    first_seen TEXT,
    last_seen TEXT
  ) WITHOUT ROWID;`

export const migrateV10 = `${accountsTable}
  PRAGMA user_version = 11;
`

export const migrateV11 = `
  ALTER TABLE frames ADD COLUMN status BLOB;
  PRAGMA user_version = 12;
`

export const migrateV13 = `
  CREATE TABLE IF NOT EXISTS status_sources (
    source_id INTEGER PRIMARY KEY REFERENCES sources,
    metadata TEXT,
    resume BLOB
  );
  CREATE TABLE IF NOT EXISTS status_days (
    date TEXT NOT NULL,
    provider TEXT NOT NULL,
    source_id INTEGER NOT NULL REFERENCES sources,
    first_turn INTEGER NOT NULL,
    dimension TEXT NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    facts TEXT NOT NULL,
    PRIMARY KEY (date, dimension, name, source_id, first_turn)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS status_days_source ON status_days(source_id, first_turn);
  CREATE TABLE IF NOT EXISTS status_turns (
    source_id INTEGER NOT NULL REFERENCES sources,
    first_day TEXT NOT NULL,
    last_day TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (source_id, ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS status_turns_date ON status_turns(first_day);
  CREATE INDEX IF NOT EXISTS status_turns_span ON status_turns(last_day) WHERE first_day<>last_day;
  CREATE TABLE IF NOT EXISTS status_sessions (
    date TEXT NOT NULL,
    source_id INTEGER NOT NULL REFERENCES sources,
    first_turn INTEGER NOT NULL,
    facts TEXT NOT NULL,
    PRIMARY KEY (date, source_id, first_turn)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS status_sessions_source ON status_sessions(source_id, first_turn);
  PRAGMA user_version = 16;
`

// Compaction writes the kept frames to a new file and switches to it in the same commit that moves their offsets.
// Frames up to status_copies_through were written before status records could point at stored lines.
export const migrateV16 = `
  CREATE TABLE IF NOT EXISTS frame_file (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL,
    status_copies_through INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO frame_file (id, generation, status_copies_through)
    VALUES (1, 0, (SELECT coalesce(max(id), 0) FROM frames WHERE status IS NOT NULL));
  PRAGMA user_version = 17;
`

/** The key's parts let a price change be told apart; a NULL check means no call was checked yet. */
export const migrateV18 = `
  ALTER TABLE state ADD COLUMN derivation_parts TEXT;
  ALTER TABLE state ADD COLUMN unpriceable_calls INTEGER;
  PRAGMA user_version = 18;
`

/** Day facts name the tool they belong to; older status tables are dropped and refilled from the stored frames. */
export const migrateV19 = `
  PRAGMA user_version = 19;
`

/** A served tool also stores its whole session cache entries as `<tool>:entry:<path>` sources. A build
 *  before this would read those as session records, so it must not open the archive. */
export const migrateV20 = `
  PRAGMA user_version = 20;
`

/** A stored turn or command keeps the classifier's reading from before redaction when redaction changed it. Newer
 *  filter versions make the next build read present sources again, so a build before this must not undo that. */
export const migrateV21 = `
  PRAGMA user_version = 21;
`

/** A turn asked on one day whose calls all land on another keeps the day it was asked beside its day facts; older
 *  status tables are dropped and refilled from the stored frames. */
export const migrateV22 = `
  PRAGMA user_version = 22;
`

/** A tool's step keeps what its copy read beside its state, so a later process skips a copy that would read the same.
 *  Added without a schema version: readers treat a missing column as no note, and a step adds it. */
export const copyNote = `
  ALTER TABLE state ADD COLUMN copy_note TEXT;
`

/// Indexes for the lookups every step makes, so a step on an archive the OS has not cached reads a few
/// pages instead of whole tables. An archive written before them gets them when a step opens it.
export const stepIndexes = `
  CREATE INDEX IF NOT EXISTS calls_accounts ON calls(account, timestamp) WHERE account IS NOT NULL;
  CREATE INDEX IF NOT EXISTS frames_redactor ON frames(coalesce(metrics->>'$.redactedBy', filter_version)) WHERE superseded IN (0, 2);
  CREATE INDEX IF NOT EXISTS frames_version ON frames(filter_version) WHERE superseded=0;
  CREATE INDEX IF NOT EXISTS frames_superseded ON frames(superseded) WHERE superseded IN (1, 3);
  CREATE INDEX IF NOT EXISTS status_sources_ids ON status_sources(source_id);
  CREATE INDEX IF NOT EXISTS sources_listing ON sources(provider, id, path, ordinal, cursor);
  CREATE INDEX IF NOT EXISTS sources_stateless ON sources(provider) WHERE translator_state IS NULL;
`

/// Claude's status days summed per day over every source with rows that day, the sources' list beside the sum
/// (day-sums.ts). A trigger marks the day and source of each status row written or removed; the writer sums marked
/// days again before its commit, and a read takes a day that is still marked from the rows themselves.
export const daySums = `
  CREATE TABLE IF NOT EXISTS status_day_sums (
    date TEXT PRIMARY KEY,
    sources TEXT NOT NULL,
    day TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS status_day_marks (
    date TEXT NOT NULL,
    source_id INTEGER NOT NULL,
    PRIMARY KEY (date, source_id)
  ) WITHOUT ROWID;
`

/// Every write path of status rows marks its days, also one a later change adds. A source's rows on a day always
/// include its totals row (dimension ''), so marking on that row alone marks every day it changes.
export const daySumsTriggers = `
  CREATE TRIGGER IF NOT EXISTS status_days_mark_insert AFTER INSERT ON status_days
    WHEN NEW.provider='claude' AND NEW.dimension=''
    BEGIN INSERT OR IGNORE INTO status_day_marks (date, source_id) VALUES (NEW.date, NEW.source_id); END;
  CREATE TRIGGER IF NOT EXISTS status_days_mark_delete AFTER DELETE ON status_days
    WHEN OLD.provider='claude' AND OLD.dimension=''
    BEGIN INSERT OR IGNORE INTO status_day_marks (date, source_id) VALUES (OLD.date, OLD.source_id); END;
  CREATE TRIGGER IF NOT EXISTS status_days_mark_update AFTER UPDATE ON status_days
    WHEN OLD.provider='claude' OR NEW.provider='claude'
    BEGIN INSERT OR IGNORE INTO status_day_marks (date, source_id) VALUES (OLD.date, OLD.source_id), (NEW.date, NEW.source_id); END;
`

export const schema = `
  PRAGMA application_id = ${ARCHIVE_APPLICATION_ID};
  CREATE TABLE state (
    provider TEXT PRIMARY KEY,
    complete INTEGER NOT NULL,
    derivation_key TEXT,
    step_started_at TEXT,
    step_completed_at TEXT
  ) WITHOUT ROWID;
  CREATE TABLE sources (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    cursor TEXT NOT NULL,
    translator_state TEXT,
    UNIQUE (provider, path)
  );
  CREATE TABLE source_coverage ${sourceCoverageColumns};
  CREATE TABLE frames (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES sources,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    filter_version INTEGER NOT NULL,
    line_count INTEGER NOT NULL,
    compression TEXT NOT NULL,
    metrics TEXT NOT NULL,
    superseded INTEGER NOT NULL DEFAULT 0,
    file_offset INTEGER NOT NULL,
    file_bytes INTEGER NOT NULL,
    status BLOB
  );
  CREATE INDEX source_frames ON frames(source_id, superseded, start);
  CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    data TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE sessions (
    source_id INTEGER NOT NULL REFERENCES sources,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn_number INTEGER NOT NULL,
    anchor TEXT,
    PRIMARY KEY (source_id, session_id)
  ) WITHOUT ROWID;
  CREATE TABLE line_ranges (
    provider TEXT NOT NULL,
    frame_id INTEGER NOT NULL REFERENCES frames,
    position INTEGER NOT NULL,
    length INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    turn_number INTEGER NOT NULL,
    PRIMARY KEY (provider, frame_id, position)
  ) WITHOUT ROWID;
  CREATE INDEX session_ranges ON line_ranges(provider, session_id, turn_number);
  CREATE TABLE turns (${factColumns}, ${turnColumns});
  CREATE TABLE calls (
    ${factColumns},
    group_id TEXT,
    date TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost REAL NOT NULL,
    cwd TEXT,
    weight INTEGER NOT NULL DEFAULT 1,
    surface TEXT,
    entrypoint TEXT,
    service_tier TEXT,
    billing TEXT,
    billing_evidence TEXT,
    account TEXT,
    ${callColumns}
  );
  CREATE INDEX call_groups ON calls(source_id, group_id);
  CREATE INDEX daily_calls ON calls(provider, date) WHERE counted = 1;
  CREATE TABLE tool_uses (${factColumns}, name TEXT, path TEXT, ${toolColumns});
  CREATE TABLE edits (${factColumns}, path TEXT, ${editColumns});
  CREATE TABLE errors (${factColumns}, kind TEXT);
  ${detailTables.map(table => `CREATE TABLE ${table} (${factColumns}, ${detailColumns[table]});`).join('\n')}
  ${factTables.map(indexes).join('')}
  CREATE INDEX calls_session ON calls(provider, session_id);
  CREATE TABLE days (
    provider TEXT NOT NULL,
    date TEXT NOT NULL,
    calls INTEGER NOT NULL,
    cost REAL NOT NULL,
    inputTokens INTEGER NOT NULL,
    outputTokens INTEGER NOT NULL,
    cacheReadTokens INTEGER NOT NULL,
    cacheWriteTokens INTEGER NOT NULL,
    PRIMARY KEY (provider, date)
  ) WITHOUT ROWID;${accountsTable}
  ${migrateV13}
  ${migrateV16}
  ${migrateV18}
  ${migrateV19}
  ${migrateV20}
  ${migrateV21}
  ${migrateV22}
  ${copyNote}
  ${stepIndexes}
  ${daySums}
  ${daySumsTriggers}
`
