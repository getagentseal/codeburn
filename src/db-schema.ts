/** The table text of step 10, the first one people have (the steps are listed in db/connection.ts).
 * Creation and version stamping run under the same writer lock. Connection settings such as WAL must be
 * applied outside that transaction. */
export const DB_TABLES = `-- CodeBurn database, step 10
-- Plain typed columns, no JSON.
-- No table lists the values a text column may take: such a list cannot be changed in place, and a tool can
-- write a new value any day. It is stored as written, and the writer counts it in state.
-- Times: INTEGER ms since 1970 UTC. Day: INTEGER yyyymmdd in the user's time zone.
-- Tokens: INTEGER. Money: REAL USD.
-- Fact rows are found by natural keys (provider + native id, source + dedup hash).

-- =====================================================================
-- 1. Lookup tables (small, integer ids, joined by number)
-- =====================================================================

CREATE TABLE providers (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,          -- 'claude', 'codex', 'copilot', ...
  display_name  TEXT NOT NULL,
  durable       INTEGER NOT NULL DEFAULT 0,    -- rows kept after the source file is gone
  reasoning_in_output INTEGER NOT NULL DEFAULT 0  -- output tokens already include thinking
) STRICT;

CREATE TABLE parsers (                         -- the readers that made the stored calls; a call kept after its log is gone names an old one
  id            INTEGER PRIMARY KEY,
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  version       TEXT NOT NULL,                 -- the reader's version in words
  id_rule       INTEGER NOT NULL,              -- number of the rule its call keys and session ids are built by
  UNIQUE (provider_id, version, id_rule)
) STRICT;

CREATE TABLE models (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,          -- raw id as the tool wrote it
  pricing_name  TEXT,                          -- id used for the price list, when different
  display_name  TEXT
) STRICT;

CREATE TABLE projects (
  id            INTEGER PRIMARY KEY,
  path_key      TEXT NOT NULL UNIQUE,          -- normalised path, the merge key across tools
  path          TEXT NOT NULL,
  name          TEXT NOT NULL,
  canonical_path TEXT,                         -- main repo when path is a worktree
  is_worktree   INTEGER NOT NULL DEFAULT 0,
  repo_key      TEXT,                          -- git origin of the folder (reader looks it up once); checkouts of one repo share it
  repo_by_folder INTEGER NOT NULL DEFAULT 0,   -- repo_key guessed from the folder name, no git origin found
  temporary     INTEGER NOT NULL DEFAULT 0     -- temp folder (one shared row in lists)
) STRICT;

CREATE TABLE accounts (
  id            INTEGER PRIMARY KEY,
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  account_key   TEXT NOT NULL,                 -- identity hash, never an email
  label         TEXT,
  plan          TEXT,
  UNIQUE (provider_id, account_key)
) STRICT;

CREATE TABLE sources (
  id            INTEGER PRIMARY KEY,
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  path          TEXT NOT NULL,                 -- file, or db path + conversation id
  kind          TEXT,                          -- 'jsonl', 'session-store', 'otel', 'chat-session', 'claude-desktop-ledger', ...
  label         TEXT,
  dev           INTEGER, ino INTEGER, mtime_ms INTEGER, size_bytes INTEGER,
  read_offset   INTEGER,                       -- last complete line read
  state         TEXT NOT NULL DEFAULT 'live',  -- live, gone, failed
  failed_at     INTEGER,
  retry_count   INTEGER NOT NULL DEFAULT 0,
  retain_while_present INTEGER NOT NULL DEFAULT 0,
  parser_version TEXT,                         -- reader version that wrote its rows
  root_key      TEXT,                          -- the reader's own id of the folder root it found this source under (Claude config dir, Desktop)
  root_path     TEXT,                          -- that root's path
  covered_from  INTEGER,                       -- ms: earliest time the stored rows cover (Cursor lookback floor); NULL = all
  durable       INTEGER,                       -- this source's own rule: 1 keeps its rows when it changes, 0 replaces them, NULL = the tool's rule
  first_seen    INTEGER NOT NULL,
  last_seen     INTEGER NOT NULL,
  UNIQUE (provider_id, path)
) STRICT;

-- =====================================================================
-- 2. Facts
-- =====================================================================

CREATE TABLE sessions (
  id            INTEGER PRIMARY KEY,
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  source_id     INTEGER REFERENCES sources(id),
  native_id     TEXT NOT NULL,                 -- the tool's own session id
  project_id    INTEGER REFERENCES projects(id),
  account_id    INTEGER REFERENCES accounts(id),
  working_directory TEXT,
  title         TEXT,
  first_ts      INTEGER NOT NULL,
  last_ts       INTEGER NOT NULL,
  -- family
  parent_session_id INTEGER REFERENCES sessions(id),  -- sub-agent or fork parent
  root_session_id   INTEGER REFERENCES sessions(id),
  lineage_role  TEXT,                          -- root, child
  parent_native_id TEXT,                       -- parent id as the tool recorded it (kept when the parent is not stored)
  forked_from   TEXT,                          -- native id of the fork source
  is_sidechain  INTEGER NOT NULL DEFAULT 0,
  agent_type    TEXT,
  agent_name    TEXT,
  agent_started_at INTEGER,
  agent_description TEXT,                      -- sub-agent's task description from its .meta.json (first 200 chars)
  -- where it ran
  tool_version  TEXT,
  platform      TEXT,
  surface       TEXT,                          -- cli, vscode, desktop, jetbrains, web
  sandboxed     INTEGER,
  pr_attribution_source TEXT,                  -- transcript, explicit-reference; NULL: its own log names no pull request
  retained_since INTEGER,                      -- log gone, session kept since (ms); NULL = its log is still read
  UNIQUE (provider_id, native_id)
) STRICT;

CREATE TABLE turns (
  id            INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  project_id    INTEGER REFERENCES projects(id),  -- a session can move between projects
  ordinal       INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  ts_text       TEXT,                          -- the tool's own time text, kept only when it has more detail than ts (microseconds)
  day           INTEGER NOT NULL,                 -- local day yyyymmdd
  user_message  TEXT,                          -- first 2000 chars
  git_branch    TEXT,
  category      TEXT,                          -- coding, debugging, ... (TaskCategory in types.ts)
  sub_category  TEXT,
  counted       INTEGER NOT NULL DEFAULT 1,    -- a real exchange: not a project continuation, not only accounting rows
  retries       INTEGER NOT NULL DEFAULT 0,
  has_edits     INTEGER NOT NULL DEFAULT 0,
  one_shot      INTEGER NOT NULL DEFAULT 0,    -- counted, has edits, no retries
  project_continuation INTEGER NOT NULL DEFAULT 0,
  interaction_key TEXT,                        -- Copilot prompt id
  prompt_at     INTEGER,
  correction    INTEGER NOT NULL DEFAULT 0,    -- the prompt tells the assistant it got something wrong
  calls         INTEGER NOT NULL DEFAULT 0,    -- counted calls in this turn
  cost_usd      REAL NOT NULL DEFAULT 0,       -- sum of counted calls
  record        INTEGER NOT NULL DEFAULT 0,    -- which copy of the session log the turn came from (see session_records)
  native_id     TEXT,                          -- the tool's own turn id
  UNIQUE (session_id, ordinal)
) STRICT;

CREATE TABLE calls (
  id            INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id       INTEGER REFERENCES turns(id) ON DELETE SET NULL,
  source_id     INTEGER NOT NULL REFERENCES sources(id),
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  model_id      INTEGER NOT NULL REFERENCES models(id),
  account_id    INTEGER REFERENCES accounts(id),
  parser_id     INTEGER NOT NULL REFERENCES parsers(id),  -- the reader that made this row
  ts            INTEGER NOT NULL,
  ts_text       TEXT,                          -- the tool's own time text, kept only when it has more detail than ts (microseconds)
  day           INTEGER NOT NULL,                 -- local day yyyymmdd
  -- counting once
  dedup_key     TEXT NOT NULL,                 -- same request in two places = same key (not indexed)
  dedup_hash    INTEGER NOT NULL,              -- 64-bit hash of dedup_key, the indexed form
  counted       INTEGER NOT NULL DEFAULT 1,    -- 1 = the copy that counts, 0 = a kept session already counts this request
  weight        REAL NOT NULL DEFAULT 1,       -- behaviour weight (Copilot pairing)
  row_kind      TEXT NOT NULL DEFAULT 'request',  -- request; daily = one row stands for a day
  supplementary INTEGER NOT NULL DEFAULT 0,    -- money counts, behaviour does not
  twin_of       TEXT,                          -- dedup key of the twin it pairs with
  request_count INTEGER NOT NULL DEFAULT 1,    -- requests this row stands for (Vercel daily)
  in_progress   INTEGER NOT NULL DEFAULT 0,
  -- how it ran
  speed         TEXT NOT NULL DEFAULT 'standard',  -- standard, fast, flex, ultrafast
  effort        TEXT,
  route         TEXT,                          -- 'bedrock', ... ; NULL = direct or unknown
  billing       TEXT,                          -- subscription, metered; NULL = not stated
  failure       TEXT,                          -- quota, unavailable, API error
  interrupted   INTEGER NOT NULL DEFAULT 0,
  -- tokens
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens    INTEGER NOT NULL DEFAULT 0,  -- all cache writes
  cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,  -- part of the above at the 1-hour rate
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens   INTEGER NOT NULL DEFAULT 0,  -- OpenAI style cached input
  web_search_requests   INTEGER NOT NULL DEFAULT 0,
  tokens_estimated      INTEGER NOT NULL DEFAULT 0,  -- guessed from text length
  -- money (USD)
  cost_usd          REAL NOT NULL DEFAULT 0,   -- what screens show
  cost_basis        TEXT NOT NULL DEFAULT 'calculated',  -- recorded, calculated, estimated, included, unpriced
  list_cost_usd     REAL,                      -- before discounts
  tool_cost_usd     REAL,                      -- the tool's own number, when it gave one
  fallback_cost_usd REAL,                      -- tool's number used only while our price is 0
  estimated_cost_usd REAL NOT NULL DEFAULT 0,  -- part of cost_usd that is a guess
  cost_rung         TEXT,                      -- which billing record the tool cost came from
  savings_usd       REAL NOT NULL DEFAULT 0,   -- local model savings
  savings_baseline_model_id INTEGER REFERENCES models(id),
  price_key         TEXT,                      -- price list version used
  -- AI credits the tool reported (Copilot)
  nano_aiu          INTEGER,
  request_multiplier REAL,
  -- timing
  generation_ms         REAL,                   -- some tools record fractions of a millisecond
  active_duration_ms    REAL,
  active_generated_tokens INTEGER,
  tool_wait_ms          REAL,
  -- work
  cwd           TEXT,
  loc_added     INTEGER NOT NULL DEFAULT 0,
  loc_removed   INTEGER NOT NULL DEFAULT 0,
  edit_failed   INTEGER NOT NULL DEFAULT 0,
  tool_errors   INTEGER NOT NULL DEFAULT 0,
  user_modified INTEGER NOT NULL DEFAULT 0,
  has_agent_spawn INTEGER NOT NULL DEFAULT 0,
  has_plan_mode INTEGER NOT NULL DEFAULT 0,
  -- tool specific ids
  api_call_id   TEXT,
  helper_run    TEXT,
  usage_record  TEXT,                          -- the tool's own record of the usage, named alike in every session that copied it (Copilot)
  initiator     TEXT,                          -- 'compaction', ...
  compacted_at  INTEGER,
  project_from_steps INTEGER NOT NULL DEFAULT 0, -- project guessed from tool steps (Antigravity)
  report_flags  INTEGER NOT NULL DEFAULT 0,    -- which optional fields the call carried (CALL_FLAGS)
  UNIQUE (source_id, dedup_hash)
) STRICT;

CREATE TABLE tool_calls (
  id            INTEGER PRIMARY KEY,
  call_id       INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,                 -- name = tool names used, bash = bash commands, seq = ordered tool steps with detail
  step          INTEGER NOT NULL,              -- tool step inside the call
  position      INTEGER NOT NULL,              -- order inside the step
  native_id     TEXT,                          -- tool_use id
  tool          TEXT NOT NULL,                 -- 'Bash', 'Edit', 'mcp__server__tool', ...
  mcp_server    TEXT,
  file_path     TEXT,
  command       TEXT,                          -- full command, capped
  bash_command  TEXT,                          -- first word, for the bash breakdown
  cwd           TEXT,
  at_ms         INTEGER,
  duration_ms   INTEGER,
  output_chars  INTEGER,
  exit_code     INTEGER,
  cause         TEXT,                          -- why the step failed or stopped: non-zero exit, timed out, ...
  UNIQUE (call_id, kind, step, position)
) STRICT;

CREATE TABLE tool_call_refs (                  -- commits made and short ids printed
  tool_call_id  INTEGER NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,                 -- commit, printed
  value         TEXT NOT NULL,
  PRIMARY KEY (tool_call_id, kind, value)
) STRICT, WITHOUT ROWID;

CREATE TABLE call_skills (
  call_id       INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  skill         TEXT NOT NULL,
  PRIMARY KEY (call_id, skill)
) STRICT, WITHOUT ROWID;

CREATE TABLE call_subagents (
  call_id       INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,              -- one row per spawn, in order
  subagent_type TEXT NOT NULL,
  spawn_tool_use_id TEXT,
  child_session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  ambiguous     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (call_id, position)
) STRICT, WITHOUT ROWID;

-- A session id can arrive from more than one log copy (a resumed or forked parent copies its sub-agent logs).
-- Copies whose calls are all repeats add nothing; a copy with new calls is its own record. The old app treats
-- two records of one id in a period as two rows that never fold into a parent.
CREATE TABLE session_records (
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  record        INTEGER NOT NULL,
  parent_native_id TEXT,                       -- parent recorded by this copy
  parent_session_id INTEGER REFERENCES sessions(id),
  title         TEXT,
  agent_type    TEXT,                          -- the sub-agent type this copy names; another copy can name none
  file_rank     INTEGER,                       -- place of its log file in the old app's read order
  own_name      TEXT,                          -- name of the log file's own folder (its slug, or the tool's own project name)
  spawn_anchor  INTEGER NOT NULL DEFAULT 0,    -- parent log with linked agent work: claims its folder name even in ranges with no turns
  own_key       TEXT,                          -- folder key of the log file's own folder
  PRIMARY KEY (session_id, record)
) STRICT, WITHOUT ROWID;

-- The name the reader gives each folder part of a session record. A part in the log's own folder is named after
-- that log folder; a part in another folder takes that folder's project name. The session row shows its main part's name.
CREATE TABLE session_slices (
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  record        INTEGER NOT NULL,
  project_id    INTEGER NOT NULL REFERENCES projects(id),
  name          TEXT NOT NULL,                 -- name over all history
  own           INTEGER NOT NULL DEFAULT 0,    -- 1 when this folder is the log file's own folder
  resolved      TEXT,                          -- name the folder gets when this slice is the first to reach it in a range
  folder_key    TEXT,                          -- the old app's folder key; two keys can share one path and carry different names
  PRIMARY KEY (session_id, record, project_id)
) STRICT, WITHOUT ROWID;

-- Assistant replies that admit a mistake ("my mistake", "I apologize", ...), found by scanning reply text once at load
-- (filled by load-corrections.mts with the old scan's patterns and first-line-per-key rule). Used by the model compare report.
CREATE TABLE self_corrections (
  session_native_id TEXT NOT NULL,             -- log file stem (the session id for Claude)
  model         TEXT NOT NULL,
  ts            TEXT NOT NULL,                 -- reply timestamp as written in the log (dedupe key with model)
  at_ms         INTEGER
) STRICT;
CREATE INDEX self_corrections_at ON self_corrections(at_ms);

CREATE TABLE session_mcp_servers (
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  server        TEXT NOT NULL,
  PRIMARY KEY (session_id, server)
) STRICT, WITHOUT ROWID;

CREATE TABLE pr_links (
  id            INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id       INTEGER REFERENCES turns(id) ON DELETE SET NULL,
  url           TEXT NOT NULL,
  repo          TEXT NOT NULL,
  number        INTEGER NOT NULL,
  how           TEXT NOT NULL,                 -- the session's pr_attribution_source; transcript when it has none
  UNIQUE (session_id, turn_id, url)             -- one row per turn that names the PR; turn_id NULL = named by the session
) STRICT;

CREATE TABLE compactions (
  id            INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  ts            INTEGER NOT NULL,
  trigger       TEXT,                          -- 'auto', 'manual'
  tokens_before INTEGER,
  tokens_after  INTEGER,
  success       INTEGER,
  UNIQUE (session_id, ts)
) STRICT;

CREATE TABLE session_copies (                  -- a fork or copy of another conversation (Antigravity)
  session_id    INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_native_id TEXT NOT NULL,              -- conversation it was copied from
  fork_at_step  INTEGER,                       -- step where the copy starts its own work
  PRIMARY KEY (session_id, parent_native_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE agent_spawn_links (               -- sub-agent id -> the parent's tool_use that launched it
  parent_session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL,                 -- the sub-agent's id (its log is agent-<id>)
  tool_use_id   TEXT,                          -- NULL when the launch could not be paired (ambiguous)
  child_session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  ambiguous     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (parent_session_id, agent_id)
) STRICT, WITHOUT ROWID;

-- =====================================================================
-- 2b. Reader resume state (what a reader picks up from on its next read)
-- =====================================================================

CREATE TABLE usage_cursors (                   -- running totals a reader of cumulative counters subtracts the next snapshot from (Hermes)
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  scope         TEXT NOT NULL,                 -- Hermes profile
  session_native_id TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  cost_basis    TEXT NOT NULL,                 -- actual, estimated, calculated, included
  rebuild       INTEGER NOT NULL DEFAULT 0,    -- carried from an older ledger; reprice on the next snapshot
  PRIMARY KEY (provider_id, scope, session_native_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE source_resume (                   -- Codex: decoder state at the last task boundary of a rollout
  source_id     INTEGER PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  resume_offset INTEGER NOT NULL,              -- byte offset of the complete line the decoder restarts from
  call_count    INTEGER NOT NULL,              -- calls decoded before the offset
  session_model TEXT,
  session_native_id TEXT NOT NULL,
  thread_id     TEXT,
  session_cwd   TEXT,
  forked_from_id TEXT NOT NULL,
  fork_started_at INTEGER,                     -- fork replay window, NULL = none
  fork_last_replay_at INTEGER,
  fork_active   INTEGER,
  prev_cumulative_total INTEGER,
  restart_epoch INTEGER,
  prev_info_identity TEXT,
  has_token_usage_record INTEGER,
  service_tier  TEXT,
  has_effort_context INTEGER NOT NULL DEFAULT 0,
  effort_turn_id TEXT, effort_model TEXT, effort_level TEXT,
  prev_input    INTEGER NOT NULL, prev_cached INTEGER NOT NULL, prev_cache_write INTEGER NOT NULL,
  prev_output   INTEGER NOT NULL, prev_reasoning INTEGER NOT NULL,
  pending_user_message TEXT NOT NULL,
  pending_output_chars INTEGER NOT NULL,
  pending_loc_added INTEGER NOT NULL, pending_loc_removed INTEGER NOT NULL, pending_edit_failed INTEGER NOT NULL,
  est_counter   INTEGER NOT NULL,
  turn_counter  INTEGER NOT NULL,
  current_turn_id TEXT NOT NULL,
  task_started_at INTEGER,
  task_active_started_at INTEGER
) STRICT;

CREATE TABLE log_tails (                       -- Claude: a long log from its last turn on, to go on from there (db/tail.ts)
  session_id    INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  digest        TEXT NOT NULL,                 -- fingerprint of the session's rows it goes on from
  reader        TEXT NOT NULL,                 -- version and settings of the reader that made it
  tail          BLOB NOT NULL                  -- the reader's entry, compressed
) STRICT;

CREATE TABLE source_resume_items (             -- the lists of that state, one row per item
  source_id     INTEGER NOT NULL REFERENCES source_resume(source_id) ON DELETE CASCADE,
  list          TEXT NOT NULL,                 -- tool, sequence, native_event, native_identity, skill, effort
  position      INTEGER NOT NULL,              -- order in the list
  step          INTEGER NOT NULL DEFAULT 0,    -- 'sequence': order inside the step
  value         TEXT,                          -- tool name / identity / skill / effort turn id
  file_path     TEXT, command TEXT, cwd TEXT,  -- 'sequence' tool call detail
  tool_index    INTEGER, sequence_index INTEGER,  -- 'native_event'
  model         TEXT, level TEXT,              -- 'effort'
  PRIMARY KEY (source_id, list, position, step)
) STRICT, WITHOUT ROWID;

CREATE TABLE import_coverage (                 -- time ranges a usage export covers; local rows of the replaced tools inside are dropped (Cursor)
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  origin        TEXT NOT NULL,                 -- 'csv' (imported by hand) or 'sync'
  account       TEXT NOT NULL DEFAULT '',      -- sync account short hash; '' = none
  start_text    TEXT NOT NULL,                 -- the bounds as the store wrote them
  end_text      TEXT NOT NULL,
  PRIMARY KEY (provider_id, start_text, end_text, origin, account)
) STRICT, WITHOUT ROWID;

-- =====================================================================
-- 3. Saved old history (numbers only, logs gone)
-- =====================================================================

CREATE TABLE saved_days (                      -- one tool's saved totals for one day, from the old daily totals file; NULL = the file did not record it
  provider_id   INTEGER NOT NULL REFERENCES providers(id),
  day           INTEGER NOT NULL,
  time_zone     TEXT NOT NULL,
  origin        TEXT NOT NULL,                 -- 'daily-cache.v104', ...
  carried       INTEGER NOT NULL DEFAULT 0,    -- the file marked this day as kept from logs that are gone
  calls         INTEGER NOT NULL,
  sessions      INTEGER,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  cache_write_tokens INTEGER,
  cache_read_tokens INTEGER,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  edit_turns    INTEGER,
  one_shot_turns INTEGER,
  saved_at      INTEGER NOT NULL,
  present       INTEGER NOT NULL DEFAULT 1,    -- 0 when the file had no part for this tool that day (the row is a recorded zero)
  PRIMARY KEY (provider_id, day)
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_day_models (
  provider_id   INTEGER NOT NULL,
  day           INTEGER NOT NULL,
  model_id      INTEGER NOT NULL REFERENCES models(id),   -- raw model name as saved; display name via models.display_name
  position      INTEGER,                       -- place of the model in the saved day (the old app keeps that order on ties)
  calls         INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  PRIMARY KEY (provider_id, day, model_id),
  FOREIGN KEY (provider_id, day) REFERENCES saved_days(provider_id, day) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_day_projects (               -- saved per-project totals; the project may no longer exist on disk
  provider_id   INTEGER NOT NULL,
  day           INTEGER NOT NULL,
  project_key   TEXT NOT NULL,                 -- the key as saved (folder slug, maybe with a path part)
  project_name  TEXT NOT NULL,
  path          TEXT,                          -- absent when the logs were gone before it was recorded
  origin_key    TEXT,                          -- git origin as saved
  repo_key      TEXT,                          -- checkout group, worked out at load like projects.repo_key
  calls         INTEGER NOT NULL,
  sessions      INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  unknown_accounting INTEGER NOT NULL DEFAULT 0,
  position      INTEGER,                       -- place in the saved day (the old app keeps that order on ties)
  PRIMARY KEY (provider_id, day, project_key),
  FOREIGN KEY (provider_id, day) REFERENCES saved_days(provider_id, day) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_day_categories (
  provider_id   INTEGER NOT NULL,
  day           INTEGER NOT NULL,
  category      TEXT NOT NULL,
  turns         INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  edit_turns    INTEGER NOT NULL,
  one_shot_turns INTEGER NOT NULL,
  position      INTEGER,
  PRIMARY KEY (provider_id, day, category),
  FOREIGN KEY (provider_id, day) REFERENCES saved_days(provider_id, day) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_whole_days (              -- one day's saved totals over every tool, as the file stored them
  day           INTEGER PRIMARY KEY,
  carried       INTEGER NOT NULL DEFAULT 0,
  calls         INTEGER NOT NULL,
  sessions      INTEGER,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  cache_write_tokens INTEGER,
  cache_read_tokens INTEGER,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  edit_turns    INTEGER,
  one_shot_turns INTEGER
) STRICT;

CREATE TABLE saved_whole_day_models (
  day           INTEGER NOT NULL REFERENCES saved_whole_days(day) ON DELETE CASCADE,
  model_id      INTEGER NOT NULL REFERENCES models(id),
  position      INTEGER NOT NULL,
  calls         INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  PRIMARY KEY (day, model_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_whole_day_categories (
  day           INTEGER NOT NULL REFERENCES saved_whole_days(day) ON DELETE CASCADE,
  category      TEXT NOT NULL,
  turns         INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  savings_usd   REAL NOT NULL,
  edit_turns    INTEGER NOT NULL,
  one_shot_turns INTEGER NOT NULL,
  position      INTEGER,
  PRIMARY KEY (day, category)
) STRICT, WITHOUT ROWID;

CREATE TABLE saved_whole_day_projects (
  day INTEGER NOT NULL REFERENCES saved_whole_days(day) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  project_key TEXT NOT NULL,
  path TEXT,
  origin_key TEXT,
  calls INTEGER NOT NULL,
  sessions INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  savings_usd REAL NOT NULL,
  PRIMARY KEY (day, position)
) STRICT, WITHOUT ROWID;

CREATE TABLE path_origins (                    -- git origins of each folder, read once at load (repo grouping of project rows)
  path          TEXT PRIMARY KEY,
  linked_origin TEXT,
  own_origin    TEXT,
  folder_origin TEXT,
  temporary     INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Each working folder seen on a Claude call: the old app's folder key for it and the label it gives the folder.
-- A git worktree path gets its own label, so which label a folder shows in a date range depends on which
-- working folders its calls used in that range.
CREATE TABLE cwd_folders (
  cwd           TEXT PRIMARY KEY,
  folder_key    TEXT,                          -- NULL: not a real folder (desktop cowork sessions)
  name          TEXT
) STRICT, WITHOUT ROWID;

-- Notes of the writer, one per key: fingerprints, stamps, what is ready. Among them:
-- 'app:version' = the CodeBurn that wrote last, its whole version with the build number (APP_VERSION_KEY)
-- 'parser:<tool>' = the parser that every call of the tool with a log still there is stamped with
-- 'unknown:<tool>' + NUL + '<session id>' = the values of that session the code does not know, with their count
CREATE TABLE state (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- =====================================================================
-- 4. Order and presence of a completed parse. Row ids follow the order of writing and change when a session is
--    written again, so they cannot settle ties in a report.
-- =====================================================================

CREATE TABLE report_installed (
  name TEXT PRIMARY KEY,
  position INTEGER NOT NULL DEFAULT 0          -- registry order of installed tools
) STRICT, WITHOUT ROWID;

CREATE TABLE report_configs (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  path TEXT NOT NULL
) STRICT;

-- Filesystem timestamps can have fractional milliseconds. Preserve them so
-- the live window boundary and rounded idle seconds match the original.
CREATE TABLE report_live (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  provider TEXT NOT NULL,
  config_id TEXT,
  project TEXT NOT NULL,
  branch TEXT,
  model TEXT,
  context_tokens INTEGER,
  context_window INTEGER,
  started_ms REAL NOT NULL,
  activity_ms REAL NOT NULL
) STRICT;

CREATE TABLE report_live_agents (
  parent INTEGER NOT NULL REFERENCES report_live(position) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  activity_ms REAL NOT NULL,
  PRIMARY KEY (parent,position)
) STRICT, WITHOUT ROWID;

-- Branch reports resolve the displayed project id literally, which differs
-- from the normalized checkout paths in path_origins.
CREATE TABLE report_branch_origins (
  project_key TEXT PRIMARY KEY,
  origin_key TEXT
) STRICT, WITHOUT ROWID;

CREATE TABLE report_projects (
  position INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL
) STRICT;

CREATE TABLE report_slices (
  project_position INTEGER NOT NULL REFERENCES report_projects(position) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  first_ordinal INTEGER NOT NULL,
  turn_count INTEGER NOT NULL,
  name TEXT NOT NULL,
  primary_project TEXT,
  primary_path TEXT,
  is_primary INTEGER,
  account_id INTEGER REFERENCES accounts(id),
  agent_id TEXT,
  source_kind TEXT,
  source_key TEXT,
  source_label TEXT,
  source_path TEXT,
  PRIMARY KEY (project_position, position)
) STRICT, WITHOUT ROWID;
CREATE INDEX report_slices_session ON report_slices(session_id, first_ordinal);

-- A transcript-wide PR is different from a reference found in one turn.
-- An empty spawn key identifies the transcript. A NULL URL records a spawn
-- for which no PR was active, distinct from a missing spawn.
CREATE TABLE report_prs (
  project_position INTEGER NOT NULL,
  position INTEGER NOT NULL,
  spawn_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  url TEXT,
  PRIMARY KEY (project_position,position,spawn_key,ordinal),
  FOREIGN KEY (project_position,position) REFERENCES report_slices ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE report_history (
  day INTEGER PRIMARY KEY REFERENCES saved_whole_days(day) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  has_projects INTEGER NOT NULL
) STRICT;

CREATE TABLE report_providers (
  day INTEGER NOT NULL,
  provider_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  has_models INTEGER NOT NULL,
  has_categories INTEGER NOT NULL,
  has_projects INTEGER NOT NULL,
  PRIMARY KEY (day,provider_id),
  FOREIGN KEY (provider_id,day) REFERENCES saved_days(provider_id,day) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- =====================================================================
-- 5. Stored sums the fast readers answer from. Nothing may read them until the stamp in state says they hold the
--    base rows of the same write (db/store.ts).
-- =====================================================================

CREATE TABLE session_day (
  day INTEGER NOT NULL, session_id INTEGER NOT NULL, record INTEGER NOT NULL, project_id INTEGER NOT NULL, model_id INTEGER NOT NULL,
  git_branch TEXT NOT NULL,                 -- '' = the turn has no branch
  route TEXT NOT NULL,                      -- '' = direct or unknown
  category TEXT NOT NULL,
  skill TEXT NOT NULL,                      -- turns.sub_category; '' = none
  billing TEXT NOT NULL,                    -- '' = not stated
  turn_kind INTEGER NOT NULL,               -- 1 plain turn, 0 plain turn whose first call has no real model, 2 odd turn (its turn counts are in odd_turns)
  provider_id INTEGER NOT NULL,
  calls INTEGER NOT NULL,                   -- weighted: 0 for a supplementary call, request_count when above 0, else 1
  cost_usd REAL NOT NULL, savings_usd REAL NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL,
  cache_read_shown INTEGER NOT NULL,        -- per call the larger of cache_read and cached_input; not a sum of the two
  -- turns: only on the row of the turn's first real model, only for plain turns
  turns INTEGER NOT NULL,                   -- turns.counted = 1
  continued_turns INTEGER NOT NULL,         -- turns.counted = 0 (a turn that goes on in another folder)
  edit_turns INTEGER NOT NULL, one_shot_turns INTEGER NOT NULL, retries INTEGER NOT NULL,
  turn_cost_usd REAL NOT NULL,              -- cost of those turns, all their models together
  edit_cost_usd REAL NOT NULL, retried_edit_cost_usd REAL NOT NULL,
  spawns INTEGER NOT NULL, plan_turns INTEGER NOT NULL, tools INTEGER NOT NULL, fast_calls INTEGER NOT NULL,
  first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, first_call_id INTEGER NOT NULL, first_ordinal INTEGER NOT NULL,
  cost_recorded_usd REAL NOT NULL, cost_calculated_usd REAL NOT NULL, cost_estimated_usd REAL NOT NULL, cost_included_usd REAL NOT NULL, cost_unpriced_usd REAL NOT NULL,
  list_cost_usd REAL NOT NULL, baseline_model_id INTEGER,
  requests INTEGER NOT NULL, cache_write_1h_tokens INTEGER NOT NULL, web_search_requests INTEGER NOT NULL,
  effort_calls INTEGER NOT NULL, no_effort_calls INTEGER NOT NULL, effort_min TEXT, effort_max TEXT,
  credits REAL, credits_unrated INTEGER NOT NULL,               -- Codex only; NULL for other tools
  peak_cost_usd REAL NOT NULL, off_peak_cost_usd REAL NOT NULL, peak_calls INTEGER NOT NULL, off_peak_calls INTEGER NOT NULL,
  audit_input_usd REAL NOT NULL, audit_output_usd REAL NOT NULL, audit_cache_write_usd REAL NOT NULL, audit_cache_read_usd REAL NOT NULL, audit_web_usd REAL NOT NULL,
  PRIMARY KEY (day, session_id, record, project_id, model_id, git_branch, route, category, skill, billing, turn_kind)
) STRICT, WITHOUT ROWID;

CREATE TABLE day_totals (                   -- session_day added up per day, with the session's agent type
  day INTEGER NOT NULL, provider_id INTEGER NOT NULL, project_id INTEGER NOT NULL, model_id INTEGER NOT NULL, route TEXT NOT NULL, category TEXT NOT NULL,
  agent TEXT NOT NULL, billing TEXT NOT NULL, turn_kind INTEGER NOT NULL,
  calls INTEGER NOT NULL, cost_usd REAL NOT NULL, savings_usd REAL NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL, cache_read_shown INTEGER NOT NULL,
  turns INTEGER NOT NULL, continued_turns INTEGER NOT NULL, edit_turns INTEGER NOT NULL, one_shot_turns INTEGER NOT NULL, retries INTEGER NOT NULL,
  turn_cost_usd REAL NOT NULL, edit_cost_usd REAL NOT NULL, retried_edit_cost_usd REAL NOT NULL,
  spawns INTEGER NOT NULL, plan_turns INTEGER NOT NULL, tools INTEGER NOT NULL, fast_calls INTEGER NOT NULL,
  first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, first_call_id INTEGER NOT NULL,
  cost_estimated_usd REAL NOT NULL, list_cost_usd REAL NOT NULL, baseline_model_id INTEGER, web_search_requests INTEGER NOT NULL,
  credits REAL, credits_unrated INTEGER NOT NULL,
  peak_cost_usd REAL NOT NULL, off_peak_cost_usd REAL NOT NULL, peak_calls INTEGER NOT NULL, off_peak_calls INTEGER NOT NULL,
  audit_input_usd REAL NOT NULL, audit_output_usd REAL NOT NULL, audit_cache_write_usd REAL NOT NULL, audit_cache_read_usd REAL NOT NULL, audit_web_usd REAL NOT NULL,
  cost_recorded_usd REAL NOT NULL DEFAULT 0, cost_calculated_usd REAL NOT NULL DEFAULT 0, cost_included_usd REAL NOT NULL DEFAULT 0, cost_unpriced_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider_id, project_id, model_id, route, category, agent, billing, turn_kind)
) STRICT, WITHOUT ROWID;

CREATE TABLE turn_parts (                   -- turns with edits, and odd turns, per day and model
  day INTEGER NOT NULL, turn_id INTEGER NOT NULL, model_id INTEGER NOT NULL,
  odd INTEGER NOT NULL,                     -- 1 = not wholly on its own message day; session_day leaves its turn counts out
  anchor INTEGER NOT NULL,                  -- 1 = this model carries the turn on this day (first real model that day)
  provider_id INTEGER NOT NULL, session_id INTEGER NOT NULL, record INTEGER NOT NULL, project_id INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  message_day INTEGER NOT NULL, first_day INTEGER NOT NULL, last_day INTEGER NOT NULL,   -- day of the message, first and last day with calls
  category TEXT NOT NULL, skill TEXT NOT NULL, counted INTEGER NOT NULL, has_edits INTEGER NOT NULL, one_shot INTEGER NOT NULL, retries INTEGER NOT NULL,
  turn_ts INTEGER NOT NULL, first_call_ts INTEGER NOT NULL,                              -- the message; the turn's first call of this day
  first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, first_call_id INTEGER NOT NULL, first_real_id INTEGER,
  real_calls INTEGER NOT NULL, calls INTEGER NOT NULL, cost_usd REAL NOT NULL, real_cost_usd REAL NOT NULL, savings_usd REAL NOT NULL,
  input_tokens INTEGER NOT NULL, output_shown INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
  reported INTEGER NOT NULL, spawns INTEGER NOT NULL, planned INTEGER NOT NULL, tools INTEGER NOT NULL, fast_calls INTEGER NOT NULL,
  PRIMARY KEY (day, turn_id, model_id)
) STRICT, WITHOUT ROWID;

CREATE VIEW odd_turns AS
  SELECT day, turn_id, provider_id, session_id, record, project_id, ordinal, message_day, first_day, last_day, category, skill, counted, has_edits, one_shot, retries,
    max(CASE WHEN anchor = 1 THEN model_id END) AS model_id, sum(calls) AS calls, sum(cost_usd) AS cost_usd, sum(real_cost_usd) AS real_cost_usd, sum(savings_usd) AS savings_usd,
    sum(spawns) AS spawns, max(planned) AS planned, sum(tools) AS tools, sum(fast_calls) AS fast_calls, min(first_call_id) AS first_call_id
  FROM turn_parts WHERE odd = 1 GROUP BY day, turn_id;

CREATE TABLE model_labels (                 -- names and prices of every (tool, model, route) in session_day
  provider_id INTEGER NOT NULL, model_id INTEGER NOT NULL, route TEXT NOT NULL,
  route_id TEXT, fold_key TEXT NOT NULL, report_name TEXT NOT NULL, plain_name TEXT NOT NULL, row_key TEXT NOT NULL,
  free INTEGER NOT NULL, peak_kind TEXT,
  input_per_token REAL, output_per_token REAL, cache_write_per_token REAL, cache_read_per_token REAL, web_search_per_request REAL, fast_multiplier REAL, cache_write_explicit INTEGER,  -- NULL = no price
  price_key TEXT NOT NULL, route_billing TEXT, unpriced_at_zero INTEGER NOT NULL DEFAULT 0, rates_json TEXT,
  PRIMARY KEY (provider_id, model_id, route)
) STRICT, WITHOUT ROWID;

CREATE TABLE model_names (                  -- one row per name shown on screen (models.display_name)
  name TEXT PRIMARY KEY,
  free INTEGER NOT NULL,                    -- 1 = $0 is its right price: leave its calls out of the coverage total
  unpriced_at_zero INTEGER NOT NULL,        -- 1 = list it as unpriced, but only when its cost in the period is 0
  price_key TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX session_day_session ON session_day(session_id, day);
CREATE INDEX session_day_project ON session_day(project_id, day);
CREATE INDEX session_day_skill ON session_day(day) WHERE skill <> '';
CREATE INDEX turn_parts_odd ON turn_parts(day, turn_id) WHERE odd = 1;
CREATE INDEX turn_parts_session ON turn_parts(session_id, day);
CREATE INDEX session_day_model ON session_day(project_id, model_id, day);

-- =====================================================================
-- Indexes. Each one names the query it serves. Lookups that a UNIQUE or
-- PRIMARY KEY already cover get no extra index.
-- =====================================================================

-- calls
CREATE INDEX calls_day        ON calls(day, provider_id) WHERE counted = 1;  -- counted calls of some days, one tool or all
CREATE INDEX calls_session    ON calls(session_id, ts);                      -- session view, in order
CREATE INDEX calls_turn       ON calls(turn_id);                             -- turn -> calls; turn delete
CREATE INDEX calls_dedup      ON calls(provider_id, dedup_hash);             -- find copies of one request
-- turns: category, one-shot and retry screens read only this index
CREATE INDEX turns_day        ON turns(day, provider_id, category, counted, cost_usd, has_edits, one_shot, retries);
-- sessions
CREATE INDEX sessions_project ON sessions(project_id, last_ts);
CREATE INDEX sessions_last    ON sessions(last_ts);
CREATE INDEX sessions_parent  ON sessions(parent_session_id);
CREATE INDEX sessions_root    ON sessions(root_session_id);
-- PRs
CREATE INDEX pr_links_repo    ON pr_links(repo, number);
CREATE INDEX pr_links_turn    ON pr_links(turn_id);
-- sub-agent links back to the child
CREATE INDEX call_subagents_child ON call_subagents(child_session_id);
CREATE INDEX spawn_links_child ON agent_spawn_links(child_session_id);
-- saved old history
CREATE INDEX saved_days_day   ON saved_days(day);
CREATE INDEX saved_day_projects_path ON saved_day_projects(path);
`

/** The key of state that names the CodeBurn that wrote last. */
export const APP_VERSION_KEY = 'app:version'

/** Keep explicit zero, a missing value and a derived value distinct. These
 * bits are persisted, so never reuse or renumber an existing flag. */
export const CALL_FLAGS = {
  costBasis: 1,
  estimated: 2,
  localSavings: 4,
  cwd: 8,
  estimatedCost: 16,
  savings: 32,
  requestCount: 64,
  oneHour: 128,
} as const
