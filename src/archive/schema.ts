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
export type Tool = { event_id: string | null; name: string | null; path: string | null }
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
}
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
export const SCHEMA_VERSION = 9

export const factTables = ['turns', 'calls', 'tool_uses', 'edits', 'errors'] as const
export type FactTable = typeof factTables[number]
export const derivedTables = ['sessions', 'line_ranges', ...factTables, 'days'] as const
export const tables = ['state', 'sources', 'source_coverage', 'frames', 'blobs', ...derivedTables] as const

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
  PRAGMA user_version = 9;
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
    file_bytes INTEGER NOT NULL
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
  CREATE TABLE turns (${factColumns});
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
    account TEXT
  );
  CREATE INDEX call_groups ON calls(source_id, group_id);
  CREATE INDEX daily_calls ON calls(provider, date) WHERE counted = 1;
  CREATE TABLE tool_uses (${factColumns}, name TEXT, path TEXT);
  CREATE TABLE edits (${factColumns}, path TEXT);
  CREATE TABLE errors (${factColumns}, kind TEXT);
  ${factTables.map(table => `
    CREATE INDEX ${table}_events ON ${table}(provider, ${table === 'calls' ? 'group_id' : 'event_id'});
    CREATE INDEX ${table}_source ON ${table}(source_id);
  `).join('')}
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
  ) WITHOUT ROWID;
  PRAGMA user_version = ${SCHEMA_VERSION};
`
