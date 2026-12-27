import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { homedir } from 'os'
import { getEditorDataDir } from '../editor-data-dir.js'

import { calculateCost, ownValue } from '../models.js'
import { readCachedResults, readFirstSeen, writeCachedResults, writeFirstSeen } from '../cursor-cache.js'
import { importSource, importSourceParser } from '../cursor-import.js'
import {
  isSqliteAvailable,
  isSqliteBusyError,
  getSqliteLoadError,
  openDatabase,
  blobToText,
  isSqliteReadonlyError,
  warnSqliteReadonlyOnce,
  type SqliteDatabase,
} from '../sqlite.js'
import { estimateTokensFromChars } from '../token-estimate.js'
import type { DateRange } from '../types.js'
import { desktopHostRoots, HOST_SESSION_DB, hostCallDetails, hostMetaTitle, hostMetaWorkspace, hostSessionDirs, readHostMeta, readHostSession, requestedEffort, type HostReply, type HostSession, type HostTurn } from './agent-host-session.js'
import { cursorTool, cursorToolDetails, type CursorTool } from './cursor-tools.js'
import { NO_FOLDER, type ProbeRoot, type Provider, type SessionSource, type SessionParser, type ParsedProviderCall } from './types.js'

/** Matches cli-date.ts "all" period cap (6 months). */
const CURSOR_MAX_LOOKBACK_MONTHS = 6

export function getCursorTimeFloor(dateRange?: DateRange): string {
  const now = new Date()
  const maxStart = new Date(
    now.getFullYear(),
    now.getMonth() - CURSOR_MAX_LOOKBACK_MONTHS,
    now.getDate(),
  )
  const start = dateRange?.start ?? maxStart
  const effective = start < maxStart ? maxStart : start
  return effective.toISOString()
}

const CURSOR_COST_MODEL = 'claude-sonnet-4-5'

const modelDisplayNames: Record<string, string> = {
  'claude-4.5-opus-high-thinking': 'Opus 4.5 (Thinking)',
  'claude-4-opus': 'Opus 4',
  'claude-4-sonnet-thinking': 'Sonnet 4 (Thinking)',
  'claude-4.5-sonnet-thinking': 'Sonnet 4.5 (Thinking)',
  'claude-4.6-sonnet': 'Sonnet 4.6',
  'composer-1': 'Composer 1',
  'grok-code-fast-1': 'Grok Code Fast',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gpt-5.2-low': 'GPT-5.2 Low',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5.1-codex-high': 'GPT-5.1 Codex',
  'gpt-5': 'GPT-5',
  'gpt-4.1': 'GPT-4.1',
  'cursor-auto': 'Cursor (auto)',
}

type BubbleRow = {
  bubble_key: string
  bubble_id?: string | null
  input_tokens: number | null
  output_tokens: number | null
  model: string | null
  created_at: string | null
  request_id: string | null
  user_text: Uint8Array | string | null
  text_length: number | null
  bubble_type: number | null
  code_blocks: Uint8Array | string | null
  /// Only populated on the paged scan path (BUBBLE_QUERY_PAGE) used for very
  /// large databases; undefined on the un-paged BUBBLE_QUERY_SINCE path.
  rid?: number
}

type AgentKvRow = {
  role: string | null
  is_error: number | null
  content: Uint8Array | string | null
  request_id: string | null
  model: string | null
}

// SQLITE_BUSY must reach parser.ts, whose busy path skips the source without
// caching; swallowing it here would stamp a silently degraded parse into the
// results cache under an unchanged DB fingerprint (Cursor writes via WAL, so
// contention does not change the main file's stat).
function rethrowBusy(err: unknown): void {
  if (isSqliteBusyError(err)) throw err
}

export function getCursorDbPath(): string {
  return join(getEditorDataDir('Cursor', homedir(), process.platform), 'User', 'globalStorage', 'state.vscdb')
}

function getCursorWorkspaceStorageDir(globalDbPath: string): string {
  // Sibling of globalStorage. Cursor lays out User/{globalStorage,workspaceStorage}/.
  // We derive the workspaceStorage path from the global DB path so a test or
  // override can supply both consistently from one root.
  // globalDbPath = .../User/globalStorage/state.vscdb
  // workspaceStorage = .../User/workspaceStorage
  const userDir = join(globalDbPath, '..', '..')
  return join(userDir, 'workspaceStorage')
}

/// Per-conversation workspace lookup table. Cursor stores each chat as
/// `bubbleId:<composerId>:<bubbleUuid>` rows in the GLOBAL state.vscdb but
/// does NOT carry a workspace path on the bubble itself. The mapping lives
/// in per-workspace dirs at `workspaceStorage/<hash>/`:
///   - `workspace.json` carries the folder URI (`file:///Users/me/proj`)
///   - `state.vscdb`'s `ItemTable['composer.composerData']` lists every
///     composerId opened in that workspace
/// We walk every workspace dir, pull both, and build composerId -> folder.
type WorkspaceMapping = {
  composerToWorkspace: Map<string, string>     // composerId -> folder URI
  workspaceProjectName: Map<string, string>    // folder URI -> sanitized project name
}

const ORPHAN_TAG = '__orphan__'

/// The folder of a `file://` address; null for one on another machine. Not
/// fileURLToPath: on Windows it rejects an address without a drive.
export function folderOfUri(uri: string | null): string | null {
  if (!uri?.startsWith('file://')) return null
  try {
    const { host, pathname } = new URL(uri)
    return `${host && `//${host}`}${decodeURIComponent(pathname).replace(/^\/(?=[A-Za-z]:)/, '')}`
  } catch {
    return null
  }
}

function sanitizeWorkspaceUri(uri: string): string {
  // Mirrors Claude's slug convention so two providers reporting the same
  // project path produce identical project keys for cross-provider rollup.
  // file:///Users/me/myproject → -Users-me-myproject
  // vscode-remote://wsl+Ubuntu/home/me/proj → -wsl-Ubuntu-home-me-proj
  let path: string
  if (uri.startsWith('file://')) {
    path = uri.slice('file://'.length)
  } else {
    // Other URI schemes (vscode-remote://, ssh+remote://, etc.): swap "://"
    // for a leading "/" so the slugifier produces a predictable shape.
    path = uri.replace(/^[^:]+:\/\//, '/').replace(/\+/g, '-')
  }
  try {
    path = decodeURIComponent(path)
  } catch {
    // Malformed percent encoding — keep as-is rather than throw.
  }
  return path.replace(/\/+/g, '-')
}

let workspaceMapCache: WorkspaceMapping | null = null
let workspaceMapCacheRoot: string | null = null
let workspaceMapCacheStamp: string | null = null

/// Visible for tests so a fixture can rebuild the map after writing fresh
/// workspace directories.
export function clearCursorWorkspaceMapCache(): void {
  workspaceMapCache = null
  workspaceMapCacheRoot = null
  workspaceMapCacheStamp = null
}

// The directory's mtime moves when a workspace is added or removed, but a chat
// started in a known workspace only rewrites that workspace's state.vscdb.
// The cost is one stat per workspace file per discovery. A same-size rewrite
// within the same millisecond is not detectable here.
function workspaceStorageStamp(workspaceStorageDir: string): string {
  const parts: string[] = []
  try {
    parts.push(String(statSync(workspaceStorageDir).mtimeMs))
    for (const hashDir of readdirSync(workspaceStorageDir)) {
      for (const file of ['state.vscdb', 'state.vscdb-wal']) {
        try {
          const s = statSync(join(workspaceStorageDir, hashDir, file))
          parts.push(`${hashDir}/${file}:${s.mtimeMs}:${s.size}`)
        } catch {}
      }
    }
  } catch {}
  return parts.join('|')
}

/// Discovery passes `recheck` so a resident process picks up new workspaces
/// and chats; parsers reuse the map their discovery built.
function loadWorkspaceMap(workspaceStorageDir: string, recheck = false): WorkspaceMapping {
  const cached = workspaceMapCache && workspaceMapCacheRoot === workspaceStorageDir ? workspaceMapCache : null
  if (cached && !recheck) return cached
  const stamp = workspaceStorageStamp(workspaceStorageDir)
  if (cached && stamp === workspaceMapCacheStamp) return cached
  workspaceMapCacheStamp = stamp
  const result: WorkspaceMapping = {
    composerToWorkspace: new Map(),
    workspaceProjectName: new Map(),
  }

  let entries: string[]
  try {
    entries = readdirSync(workspaceStorageDir)
  } catch {
    workspaceMapCache = result
    workspaceMapCacheRoot = workspaceStorageDir
    return result
  }

  for (const hashDir of entries) {
    const wsJsonPath = join(workspaceStorageDir, hashDir, 'workspace.json')
    const wsDbPath = join(workspaceStorageDir, hashDir, 'state.vscdb')

    let wsJsonRaw: string
    try {
      wsJsonRaw = readFileSync(wsJsonPath, 'utf-8')
    } catch {
      continue
    }

    let folder: string | undefined
    try {
      const parsed = JSON.parse(wsJsonRaw) as { folder?: string }
      folder = parsed.folder
    } catch {
      continue
    }
    if (!folder) continue
    if (!existsSync(wsDbPath)) continue

    let db: SqliteDatabase
    try {
      db = openDatabase(wsDbPath)
    } catch (err) {
      if (isSqliteReadonlyError(err)) warnSqliteReadonlyOnce(wsDbPath)
      continue
    }
    try {
      // Cursor renamed the per-workspace composer list from
      // 'composer.composerData' to 'composer.composerHeaders' in newer builds
      // (identical { allComposers: [{ composerId }] } shape). Read both keys
      // and merge so the composer -> workspace mapping keeps working across
      // Cursor versions. Without this, on builds that only write
      // 'composer.composerHeaders' every composer falls through to the
      // 'cursor' orphan bucket and per-project attribution is lost.
      const rows = db.query<{ value: string }>(
        "SELECT value FROM ItemTable WHERE key IN ('composer.composerData', 'composer.composerHeaders')",
      )
      if (rows.length === 0) continue
      const project = sanitizeWorkspaceUri(folder)
      let added = 0
      for (const row of rows) {
        let parsed: { allComposers?: Array<{ composerId?: string }> }
        try {
          parsed = JSON.parse(row.value)
        } catch {
          continue
        }
        for (const c of parsed.allComposers ?? []) {
          if (typeof c.composerId === 'string') {
            result.composerToWorkspace.set(c.composerId, folder)
            added += 1
          }
        }
      }
      if (added > 0) {
        result.workspaceProjectName.set(folder, project)
      }
    } catch {
      // best-effort
    } finally {
      db.close()
    }
  }

  workspaceMapCache = result
  workspaceMapCacheRoot = workspaceStorageDir
  return result
}

/// Pulls the composer id out of a `bubbleId:<composerId>:<bubbleUuid>` key.
/// Returns null when the composer segment contains a CR/LF, which is the
/// signature Cursor uses for tool-call sub-composer rows in real data —
/// e.g. `bubbleId:task-call_xxxx\nfc_yyyy:<bubbleUuid>` is one key with a
/// literal newline between the `task-call_` and `fc_` halves. Those rows
/// are not standalone composers and would otherwise inflate the orphan
/// project's session count.
function parseComposerIdFromKey(key: string | undefined): string | null {
  if (!key) return null
  const firstColon = key.indexOf(':')
  if (firstColon < 0) return null
  const secondColon = key.indexOf(':', firstColon + 1)
  if (secondColon < 0) return null
  const candidate = key.slice(firstColon + 1, secondColon)
  if (!candidate) return null
  // Reject any multi-line / control-char composer id. Real composer ids
  // (UUIDs) and synthetic fixture ids are both single-line.
  if (/[\r\n\x00]/.test(candidate)) return null
  return candidate
}

// Encodes the active workspace into source.path so the parser knows which
// composers to filter for. `#cursor-ws=` is a private separator: `state.vscdb`
// does not contain `#` (we construct the path ourselves), and the literal
// token only appears in source paths emitted from this provider, so there
// is no realistic collision.
const WORKSPACE_SEP = '#cursor-ws='

function encodeSourcePath(dbPath: string, workspaceTag: string): string {
  return `${dbPath}${WORKSPACE_SEP}${workspaceTag}`
}

function decodeSourcePath(sourcePath: string): { dbPath: string; workspaceTag: string } {
  const idx = sourcePath.indexOf(WORKSPACE_SEP)
  // Backwards-compat: a bare DB path with no workspace tag means "give me
  // every call from this DB". Older cached SessionSource entries and any
  // hand-constructed source from a test land here.
  if (idx < 0) return { dbPath: sourcePath, workspaceTag: '__all__' }
  return {
    dbPath: sourcePath.slice(0, idx),
    workspaceTag: sourcePath.slice(idx + WORKSPACE_SEP.length),
  }
}

type CodeBlock = { languageId?: string }

function extractLanguages(codeBlocksJson: string | null): string[] {
  if (!codeBlocksJson) return []
  try {
    const blocks = JSON.parse(codeBlocksJson) as CodeBlock[]
    if (!Array.isArray(blocks)) return []
    const langs = new Set<string>()
    for (const block of blocks) {
      if (block.languageId && block.languageId !== 'plaintext') {
        langs.add(block.languageId)
      }
    }
    return [...langs]
  } catch {
    return []
  }
}

function resolveModel(raw: string | null): string {
  if (!raw || raw === 'default') return CURSOR_COST_MODEL
  return raw
}

function modelForDisplay(raw: string | null): string {
  if (!raw || raw === 'default') return 'cursor-auto'
  return raw
}

const BUBBLE_QUERY_BASE = `
  SELECT
    key as bubble_key,
    json_extract(value, '$.bubbleId') as bubble_id,
    json_extract(value, '$.tokenCount.inputTokens') as input_tokens,
    json_extract(value, '$.tokenCount.outputTokens') as output_tokens,
    json_extract(value, '$.modelInfo.modelName') as model,
    json_extract(value, '$.createdAt') as created_at,
    json_extract(value, '$.requestId') as request_id,
    CAST(substr(json_extract(value, '$.text'), 1, 500) AS BLOB) as user_text,
    length(json_extract(value, '$.text')) as text_length,
    json_extract(value, '$.type') as bubble_type,
    CAST(json_extract(value, '$.codeBlocks') AS BLOB) as code_blocks
  FROM cursorDiskKV
  WHERE key LIKE 'bubbleId:%' AND json_valid(value, 10)
`

// agentKv blobs are content-addressed and also hold JSONL logs and files that
// start with '{'; one of them makes json_extract throw for the whole query.
// json_valid flag 10 (JSON5 text or strictly valid JSONB) admits exactly what
// json_extract reads; flag 6 checks JSONB only superficially.
const AGENTKV_WHERE = `
  FROM cursorDiskKV
  WHERE key LIKE 'agentKv:blob:%'
    AND hex(substr(value, 1, 1)) = '7B'`
const AGENTKV_QUERY = `
  SELECT
    json_extract(value, '$.role') as role,
    CAST(json_extract(value, '$.content') AS BLOB) as content,
    json_extract(value, '$.providerOptions.cursor.requestId') as request_id,
    json_extract(value, '$.providerOptions.cursor.modelName') as model,
    json_extract(value, '$.providerOptions.cursor.highLevelToolCallResult.isError') as is_error
  ${AGENTKV_WHERE}
    AND json_valid(value, 10)
  ORDER BY ROWID ASC
`
const AGENTKV_MALFORMED_QUERY = `SELECT COUNT(*) as cnt ${AGENTKV_WHERE} AND NOT json_valid(value, 10)`

const BUBBLE_REQUEST_IDS_QUERY = `
  SELECT json_extract(value, '$.requestId') as request_id,
    json_extract(value, '$.createdAt') as created_at
  FROM cursorDiskKV
  WHERE key LIKE 'bubbleId:%'
    AND json_valid(value, 10)
    AND json_extract(value, '$.requestId') IN`
// Under the 999 bound-parameter limit of older SQLite builds. Each chunk is
// one table scan, so many unjoined streams on a huge DB cost several scans.
// About 0.9 s per chunk on a 3.75 GB, 60k-bubble database, so one parse looks
// up at most 9,000 ids (near 9 s). Ids past the cap are left for the next
// parse, which resumes in sorted order because resolved ids are remembered.
const REQUEST_ID_CHUNK = 900
const MAX_REQUEST_ID_CHUNKS = 10
// Sidecar key for a looked-up request's newest bubble time.
const BUBBLE_TIME_KEY = 'bubble:'

// Split into HEAD (predicates we always emit) and TAIL (ORDER BY) so the
// caller can splice in an optional `ROWID >= ?` cutoff without rewriting
// the whole template. The original combined string is preserved as
// BUBBLE_QUERY_SINCE for any caller that doesn't want the cap.
const BUBBLE_QUERY_SINCE_HEAD = BUBBLE_QUERY_BASE + `
    AND json_extract(value, '$.createdAt') IS NOT NULL
    AND json_extract(value, '$.createdAt') > ?`
const BUBBLE_QUERY_SINCE_TAIL = `
  ORDER BY ROWID ASC
`
const BUBBLE_QUERY_SINCE = BUBBLE_QUERY_SINCE_HEAD + BUBBLE_QUERY_SINCE_TAIL

// Paged variant for very large DBs: fetches one ROWID-descending page below a
// cursor. Returns ROWID and createdAt so the caller can stop once it has paged
// past the requested window floor. No date predicate here — the caller filters
// by createdAt in JS so it can see the window boundary.
const BUBBLE_QUERY_PAGE = `
  SELECT
    key as bubble_key,
    json_extract(value, '$.bubbleId') as bubble_id,
    ROWID as rid,
    json_extract(value, '$.tokenCount.inputTokens') as input_tokens,
    json_extract(value, '$.tokenCount.outputTokens') as output_tokens,
    json_extract(value, '$.modelInfo.modelName') as model,
    json_extract(value, '$.createdAt') as created_at,
    json_extract(value, '$.requestId') as request_id,
    CAST(substr(json_extract(value, '$.text'), 1, 500) AS BLOB) as user_text,
    length(json_extract(value, '$.text')) as text_length,
    json_extract(value, '$.type') as bubble_type,
    CAST(json_extract(value, '$.codeBlocks') AS BLOB) as code_blocks
  FROM cursorDiskKV
  WHERE key LIKE 'bubbleId:%' AND ROWID < ? AND json_valid(value, 10)
  ORDER BY ROWID DESC
  LIMIT ?
`

function validateSchema(db: SqliteDatabase): boolean {
  try {
    const rows = db.query<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' LIMIT 1"
    )
    return rows.length > 0
  } catch (err) {
    rethrowBusy(err)
    return false
  }
}

/// Scans bubbles for very large DBs by paging ROWID-descending (newest first),
/// keeping only rows within the requested window (createdAt > timeFloor), and
/// stopping once a full page lands below the floor. A `budget` caps the number
/// of in-range bubbles collected so a genuinely enormous in-range scan can't
/// stall; `truncated` is set only when that budget is actually hit, so the
/// caller warns only when older in-range sessions were really dropped.
function scanBubblesPaged(
  db: SqliteDatabase,
  timeFloor: string,
  budget: number,
): { rows: BubbleRow[]; truncated: boolean } {
  const BATCH = 25_000
  const collected: BubbleRow[] = []
  let beforeRowId = Number.MAX_SAFE_INTEGER
  let truncated = false

  paging: while (true) {
    let batch: BubbleRow[]
    try {
      batch = db.query<BubbleRow>(BUBBLE_QUERY_PAGE, [beforeRowId, BATCH])
    } catch (err) {
      rethrowBusy(err)
      break
    }
    if (batch.length === 0) break

    for (const row of batch) {
      if (collected.length >= budget) { truncated = true; break paging }
      if (row.created_at != null && row.created_at > timeFloor) collected.push(row)
    }

    const oldest = batch[batch.length - 1]!
    beforeRowId = oldest.rid ?? 0
    if (beforeRowId <= 0) break
    if (batch.length < BATCH) break // exhausted the table
    // Pages are ROWID-descending (~chronological), so once the oldest row in a
    // full page predates the window, every older page does too.
    if (oldest.created_at != null && oldest.created_at <= timeFloor) break
  }

  // Restore ROWID-ascending order to match the un-paged query's row ordering.
  collected.sort((a, b) => (a.rid ?? 0) - (b.rid ?? 0))
  return { rows: collected, truncated }
}

// Cursor leaves the per-bubble tokenCount at {0,0} on current builds. The only
// real input figure on disk is the latest context-window snapshot, which Cursor
// records in composerData.promptTokenBreakdown.totalUsedTokens or
// contextTokensUsed (the in-app context meter). This is not cumulative per-turn,
// so local SQLite undercounts admin-console usage; parity requires the opt-in
// Cursor Admin API: POST api.cursor.com/teams/filtered-usage-events.
// The key-range predicate seeks the primary key instead of scanning the table.
const COMPOSER_META_QUERY = `
  SELECT
    substr(key, length('composerData:') + 1) as composer_id,
    json_extract(value, '$.promptTokenBreakdown.totalUsedTokens') as used,
    json_extract(value, '$.contextTokensUsed') as ctx,
    json_extract(value, '$.createdAt') as created_at,
    json_extract(value, '$.latestChatGenerationUUID') as latest_request_id,
    json_extract(value, '$.subagentInfo.parentRequestId') as parent_request_id
  FROM cursorDiskKV
  WHERE key >= 'composerData:' AND key < 'composerData;' AND json_valid(value, 10)
`

type ComposerMeta = { tokens: number; createdAt: number | null }

// Also maps each request a conversation names (its latest request, or the
// request that spawned it as a subagent) to the conversation's start, which
// dates agent-only requests whose prompt carried no timestamp.
function loadComposerMeta(db: SqliteDatabase): { meta: Map<string, ComposerMeta>; requestStart: Map<string, number> } {
  const map = new Map<string, ComposerMeta>()
  const requestStart = new Map<string, number>()
  try {
    const rows = db.query<{ composer_id: string; used: number | null; ctx: number | null; created_at: number | null; latest_request_id: string | null; parent_request_id: string | null }>(COMPOSER_META_QUERY)
    for (const r of rows) {
      // `||` rather than `??`: a recorded-but-zero breakdown must fall through
      // to the context meter instead of shadowing it.
      const tokens = (r.used || r.ctx) ?? 0
      if (r.composer_id && tokens > 0) map.set(r.composer_id, { tokens, createdAt: r.created_at ?? null })
      if (typeof r.created_at !== 'number' || r.created_at <= 0) continue
      for (const requestId of [r.latest_request_id, r.parent_request_id]) {
        if (typeof requestId !== 'string' || !requestId) continue
        const known = requestStart.get(requestId)
        if (known === undefined || r.created_at < known) requestStart.set(requestId, r.created_at)
      }
    }
  } catch (err) {
    rethrowBusy(err)
    /* best-effort: callers fall back to the per-bubble text estimate */
  }
  return { meta: map, requestStart }
}

type AgentStream = {
  tools: CursorTool[]
  toolErrors: number
  userChars: number
  contextChars: number
  assistantChars: number
  model: string | null
  promptAt: number | null
}

const streamToolDetails = (stream: AgentStream | undefined) => ({
  ...cursorToolDetails(stream?.tools ?? []),
  ...(stream?.toolErrors ? { toolErrors: stream.toolErrors } : {}),
})

function newAgentStream(): AgentStream {
  return { tools: [], toolErrors: 0, userChars: 0, contextChars: 0, assistantChars: 0, model: null, promptAt: null }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// Cursor opens a text block of each user turn with the send time, e.g.
// <timestamp>Friday, Feb 13, 2026, 9:41 PM (UTC-8)</timestamp>.
const PROMPT_TIME = /^\s*<timestamp>\w+, (\w{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM)( \(UTC(?:([+-]\d{1,2})(?::(\d{2}))?)?\))?<\/timestamp>/

function promptTime(raw: string): number | null {
  let blocks: unknown[]
  try {
    const parsed = JSON.parse(raw) as unknown
    blocks = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    blocks = [raw]
  }
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : (block as { text?: unknown } | null)?.text
    if (typeof text !== 'string') continue
    const m = PROMPT_TIME.exec(text)
    const month = m ? MONTHS.indexOf(m[1]!) : -1
    if (!m || month < 0) continue
    const [year, day, hour12, minute] = [Number(m[3]), Number(m[2]), Number(m[4]), Number(m[5])]
    const offsetHours = Number(m[8] ?? 0)
    const offsetMins = Number(m[9] ?? 0)
    if (hour12 < 1 || hour12 > 12 || minute > 59 || Math.abs(offsetHours) > 14 || offsetMins > 59) continue
    const hour = hour12 % 12 + (m[6] === 'PM' ? 12 : 0)
    // A day past the month's end would roll over into the next month.
    const calendar = new Date(Date.UTC(year, month, day))
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month || calendar.getUTCDate() !== day) continue
    // No zone in the tag: the prompt was written in this machine's zone.
    if (!m[7]) return new Date(year, month, day, hour, minute).getTime()
    const offsetMinutes = offsetHours * 60 + Math.sign(offsetHours || 1) * offsetMins
    return Date.UTC(year, month, day, hour, minute) - offsetMinutes * 60_000
  }
  return null
}

// agentKv rows store content as a plain string or a block array; count only
// the text inside blocks so the JSON envelope and non-text parts are not
// billed as prompt characters.
function contentTextLength(raw: string): number {
  const trimmed = raw.trimStart()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const blocks = Array.isArray(parsed) ? parsed : [parsed]
      let len = 0
      for (const block of blocks) {
        if (block == null || typeof block !== 'object') continue
        const b = block as { text?: unknown; content?: unknown }
        if (typeof b.text === 'string') len += b.text.length
        else if (typeof b.content === 'string') len += b.content.length
      }
      return len
    } catch {
      return raw.length
    }
  }
  return raw.length
}

// Cursor logs the agent's stream (prompt, injected context, tool calls, reply
// deltas) in agentKv blobs keyed by requestId. Bubbles carry the same
// requestId, so the map built from the scanned bubbles joins each request to
// its conversation. Requests with no matching bubble are kept separately:
// they are real sessions (background runs, older builds) that would otherwise
// vanish from totals.
function loadAgentStreams(
  db: SqliteDatabase,
  requestToComposer: Map<string, string>,
): { byComposer: Map<string, AgentStream>; unjoined: Map<string, AgentStream>; order: string[]; malformed: number } {
  const byComposer = new Map<string, AgentStream>()
  const unjoined = new Map<string, AgentStream>()

  let rows: AgentKvRow[]
  let malformed = 0
  try {
    rows = db.query<AgentKvRow>(AGENTKV_QUERY)
    malformed = db.query<{ cnt: number }>(AGENTKV_MALFORMED_QUERY)[0]?.cnt ?? 0
  } catch (err) {
    rethrowBusy(err)
    return { byComposer, unjoined, order: [], malformed }
  }

  const bucketFor = (requestId: string): AgentStream => {
    const composer = requestToComposer.get(requestId)
    const map = composer ? byComposer : unjoined
    const key = composer ?? requestId
    const existing = map.get(key)
    if (existing) return existing
    const fresh = newAgentStream()
    map.set(key, fresh)
    return fresh
  }

  // Only the turn-opening (user) agentKv row carries the requestId; rows that
  // follow inherit it. Rows written BEFORE their request's id appears (the
  // system prompt and opening user prompt at a conversation start) buffer
  // until the next id, and a system row closes the previous request so
  // interleaved sessions cannot inherit across a conversation boundary.
  let currentRequestId: string | null = null
  let pendingUserChars = 0
  let pendingContextChars = 0
  let pendingPromptAt: number | null = null
  // Request ids in the order the stream first wrote them.
  const order: string[] = []
  const ordered = new Set<string>()
  for (const row of rows) {
    if (row.request_id) {
      currentRequestId = row.request_id
      if (!ordered.has(currentRequestId)) {
        ordered.add(currentRequestId)
        order.push(currentRequestId)
      }
      if (pendingUserChars > 0 || pendingContextChars > 0 || pendingPromptAt !== null) {
        const bucket = bucketFor(currentRequestId)
        bucket.userChars += pendingUserChars
        bucket.contextChars += pendingContextChars
        bucket.promptAt ??= pendingPromptAt
        pendingUserChars = 0
        pendingContextChars = 0
        pendingPromptAt = null
      }
    }
    if (row.model && currentRequestId) {
      const bucket = bucketFor(currentRequestId)
      if (!bucket.model) bucket.model = row.model
    }
    if (!row.content) continue

    if (row.role === 'system') {
      pendingContextChars += contentTextLength(blobToText(row.content))
      currentRequestId = null
      continue
    }
    if (row.role === 'user') {
      const text = blobToText(row.content)
      const len = contentTextLength(text)
      const at = promptTime(text)
      if (currentRequestId) {
        const bucket = bucketFor(currentRequestId)
        bucket.userChars += len
        bucket.promptAt ??= at
      } else {
        pendingUserChars += len
        pendingPromptAt ??= at
      }
      continue
    }
    if (row.role === 'tool') {
      if (currentRequestId) {
        const bucket = bucketFor(currentRequestId)
        bucket.contextChars += contentTextLength(blobToText(row.content))
        if (row.is_error) bucket.toolErrors++
      }
      continue
    }
    if (row.role !== 'assistant' || !currentRequestId) continue

    let content: unknown
    try {
      content = JSON.parse(blobToText(row.content))
    } catch {
      continue
    }
    if (!Array.isArray(content)) continue
    const bucket = bucketFor(currentRequestId)
    for (const block of content as Array<{ type?: string; text?: unknown; toolName?: unknown; args?: unknown }>) {
      if (block == null || typeof block !== 'object') continue
      if (typeof block.text === 'string') bucket.assistantChars += block.text.length
      if (block.type !== 'tool-call' || typeof block.toolName !== 'string' || !block.toolName) continue
      bucket.tools.push(cursorTool(block.toolName, block.args))
    }
  }
  return { byComposer, unjoined, order, malformed }
}

// What drives a conversation's input figure, decided once per conversation so
// the sources can never stack on each other:
//   bubbleTokens - some bubble carries a real tokenCount (older builds), so
//                  per-turn counts are authoritative and nothing is estimated.
//   meter        - the composerData context meter exists; one conversation
//                  record carries it.
//   stream       - no meter, but the agent stream holds the prompt/context; one
//                  conversation record carries the estimate.
//   text         - only visible bubble text exists; estimated per bubble.
type InputSource = 'bubbleTokens' | 'meter' | 'stream' | 'text'

type ComposerScan = {
  hasRealTokens: boolean
  firstBubbleTs: string | null
  assistantTextChars: number
  model: string | null
}

function parseBubbles(
  db: SqliteDatabase,
  seenKeys: Set<string>,
  timeFloor: string,
  agentKvTimestamp: string,
  firstSeen: Map<string, string>,
): { calls: ParsedProviderCall[]; lookupPending?: boolean } {
  const results: ParsedProviderCall[] = []
  let skipped = 0

  const { meta: composerMeta, requestStart } = loadComposerMeta(db)

  // The bubble timestamp lives inside the JSON value (no index), so the date
  // filter forces a full JSON decode per row. Multi-GB Cursor DBs (500k+
  // bubbles) were producing 30s+ parse stalls, so the scan is bounded. The old
  // approach kept only the most-recent MAX_BUBBLES by ROWID, which dropped
  // in-range older sessions and warned even when the requested window fit
  // comfortably. Instead, for large DBs we page the requested window
  // (ROWID-descending, stopping past the window floor) and only fall back to a
  // hard budget — warning — when the in-range scan genuinely exceeds it.
  // Override the budget in tests via CODEBURN_CURSOR_MAX_BUBBLES.
  const MAX_BUBBLES = Number(process.env['CODEBURN_CURSOR_MAX_BUBBLES']) || 250_000

  let total = 0
  try {
    const countRows = db.query<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'"
    )
    total = countRows[0]?.cnt ?? 0
  } catch (err) {
    rethrowBusy(err)
  }

  let rows: BubbleRow[]
  try {
    if (total > MAX_BUBBLES) {
      const scan = scanBubblesPaged(db, timeFloor, MAX_BUBBLES)
      rows = scan.rows
      if (scan.truncated) {
        process.stderr.write(
          `codeburn: Cursor database has ${total.toLocaleString()} bubbles and the ` +
          `requested range exceeds the ${MAX_BUBBLES.toLocaleString()}-bubble scan budget; ` +
          `the oldest sessions in range may be missing from this report.\n`
        )
      }
    } else {
      rows = db.query<BubbleRow>(BUBBLE_QUERY_SINCE, [timeFloor])
    }
  } catch (err) {
    rethrowBusy(err)
    return { calls: results }
  }

  // Pre-pass: per-conversation facts the crediting decisions need, plus the
  // requestId join for the agent stream — all from the rows already fetched,
  // so no extra unbudgeted table scans.
  const scans = new Map<string, ComposerScan>()
  const requestToComposer = new Map<string, string>()
  for (const row of rows) {
    const cid = parseComposerIdFromKey(row.bubble_key)
    if (!cid) continue
    if (row.request_id) requestToComposer.set(row.request_id, cid)
    let scan = scans.get(cid)
    if (!scan) {
      scan = { hasRealTokens: false, firstBubbleTs: null, assistantTextChars: 0, model: null }
      scans.set(cid, scan)
    }
    if ((row.input_tokens ?? 0) > 0 || (row.output_tokens ?? 0) > 0) scan.hasRealTokens = true
    if (!scan.firstBubbleTs && row.created_at) scan.firstBubbleTs = row.created_at
    if (row.bubble_type !== 1) scan.assistantTextChars += row.text_length ?? 0
    if (!scan.model && row.model) scan.model = row.model
  }

  const { byComposer: agentStreams, unjoined, order: streamOrder, malformed } = loadAgentStreams(db, requestToComposer)
  skipped += malformed
  const lastUserMsg = new Map<string, string>()

  const inputSource = (cid: string): InputSource => {
    if (scans.get(cid)?.hasRealTokens) return 'bubbleTokens'
    if (composerMeta.has(cid)) return 'meter'
    const stream = agentStreams.get(cid)
    if ((stream?.userChars ?? 0) + (stream?.contextChars ?? 0) > 0) return 'stream'
    return 'text'
  }

  const emit = (call: Omit<ParsedProviderCall, 'provider' | 'speed' | 'cacheCreationInputTokens' | 'cacheReadInputTokens' | 'cachedInputTokens' | 'reasoningTokens' | 'webSearchRequests' | 'costIsEstimated'>): void => {
    results.push({
      provider: 'cursor',
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: 0,
      speed: 'standard',
      // Output is a reply-text estimate and the input meter is the latest
      // context snapshot, not a per-turn sum, so no cursor figure is exact.
      costIsEstimated: true,
      ...call,
    })
  }

  const toolsAttached = new Set<string>()
  for (const row of rows) {
    try {
      // The real composerId lives in the row key `bubbleId:<composerId>:<uuid>`
      // (the JSON conversationId field is empty in current builds).
      // parseComposerIdFromKey returns null for non-UUID composer segments
      // (tool-call output rows and similar shapes), which are NOT sessions.
      const conversationId = parseComposerIdFromKey(row.bubble_key)
      if (!conversationId) {
        skipped++
        continue
      }
      const createdAt = row.created_at
      if (!createdAt) continue

      // Pair each user turn with its own prompt (even when the turn itself
      // emits nothing) so the assistant reply that follows classifies against
      // the right question.
      if (row.bubble_type === 1) {
        lastUserMsg.set(conversationId, blobToText(row.user_text))
      }

      let inputTokens = row.input_tokens ?? 0
      let outputTokens = row.output_tokens ?? 0
      if (inputTokens === 0 && outputTokens === 0) {
        const textLen = row.text_length ?? 0
        if (row.bubble_type === 1) {
          // Conversation-level input (meter or stream) is emitted once after
          // this loop; per-bubble text only counts when it is the
          // conversation's best available signal.
          if (inputSource(conversationId) === 'text' && textLen > 0) {
            inputTokens = estimateTokensFromChars(textLen)
          }
        } else {
          outputTokens = estimateTokensFromChars(textLen)
        }
        if (inputTokens === 0 && outputTokens === 0) continue
      }

      // Use the SQLite row key (bubbleId:<unique>) as the dedup key.
      // Cursor mutates token counts on the row in place when streaming
      // completes — including tokens in the dedup key (the previous
      // implementation) caused the same bubble to be counted twice once
      // its tokens stabilized.
      const dedupKey = `cursor:bubble:${row.bubble_id ?? row.bubble_key}`
      if (seenKeys.has(dedupKey)) continue
      seenKeys.add(dedupKey)

      // User bubbles (type=1) carry no modelInfo, so fall back to the
      // conversation's model seen on its assistant bubbles or agent stream.
      const effectiveModel = row.model ?? scans.get(conversationId)?.model ?? agentStreams.get(conversationId)?.model ?? null
      const pricingModel = resolveModel(effectiveModel)
      const costUSD = calculateCost(pricingModel, inputTokens, outputTokens, 0, 0, 0)

      const userQuestion = lastUserMsg.get(conversationId) ?? ''
      const assistantText = blobToText(row.user_text)
      const userText = (userQuestion + ' ' + assistantText).trim()

      const languages = extractLanguages(blobToText(row.code_blocks))
      const hasCode = languages.length > 0

      // Meter/stream conversations carry their agent tools on the synthetic
      // conversation record below; the rest attach them to their first
      // emitted call so they are counted exactly once.
      let agentTurn: AgentStream | undefined
      const source = inputSource(conversationId)
      if ((source === 'text' || source === 'bubbleTokens') && !toolsAttached.has(conversationId)) {
        agentTurn = agentStreams.get(conversationId)
        if (agentTurn) toolsAttached.add(conversationId)
      }
      const agentTools = streamToolDetails(agentTurn)

      emit({
        model: modelForDisplay(effectiveModel),
        inputTokens,
        outputTokens,
        costUSD,
        ...agentTools,
        tools: [
          ...(hasCode ? ['cursor:edit', ...languages.map(l => `lang:${l}`)] : []),
          ...agentTools.tools,
        ],
        timestamp: createdAt,
        deduplicationKey: dedupKey,
        userMessage: userText,
        sessionId: conversationId,
      })
    } catch {
      skipped++
    }
  }

  // One conversation-level input record per metered/stream conversation,
  // anchored to the conversation's own start (composerData.createdAt) so the
  // credited day never depends on the parse window or cache state, and keyed
  // by composerId so re-parses and daily-cache gap fills dedupe instead of
  // multiplying. The meter is the LATEST context size, not a per-turn sum;
  // growth after the anchor day is finalized stays uncounted, which keeps the
  // documented undercount-vs-admin-console tradeoff but never double counts.
  for (const [cid, scan] of scans) {
    const source = inputSource(cid)
    if (source !== 'meter' && source !== 'stream') continue
    const stream = agentStreams.get(cid)
    const meta = composerMeta.get(cid)
    const inputTokens = source === 'meter'
      ? meta?.tokens ?? 0
      : estimateTokensFromChars((stream?.userChars ?? 0) + (stream?.contextChars ?? 0))
    // Reply text normally lives on assistant bubbles; count the stream's
    // reply deltas only when the bubbles carried none.
    const outputTokens = scan.assistantTextChars > 0 ? 0 : estimateTokensFromChars(stream?.assistantChars ?? 0)
    if (inputTokens === 0 && outputTokens === 0) continue

    const dedupKey = `cursor:composer-input:${cid}`
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)

    const createdAtMs = meta?.createdAt
    const timestamp = typeof createdAtMs === 'number' && createdAtMs > 0 ? new Date(createdAtMs).toISOString() : scan.firstBubbleTs
    if (!timestamp) continue

    const effectiveModel = scan.model ?? stream?.model ?? null
    emit({
      model: modelForDisplay(effectiveModel),
      inputTokens,
      outputTokens,
      costUSD: calculateCost(resolveModel(effectiveModel), inputTokens, outputTokens, 0, 0, 0),
      ...streamToolDetails(stream),
      timestamp,
      deduplicationKey: dedupKey,
      userMessage: '',
      sessionId: cid,
    })
  }

  // Sessions recorded only in the agent stream (no scanned bubble carries
  // their requestId). A request whose bubbles predate the window belongs to
  // that older conversation, not here; one whose bubbles the scan budget cut
  // takes its newest bubble's time. agentKv stores no timestamps, so a request
  // with no dated bubble takes the DB file's mtime and keeps it on every later
  // parse; re-stamping would move it to the latest write each time. Both
  // outcomes are kept in `firstSeen`, so each id is looked up once.
  const billable = [...unjoined].filter(([, stream]) => stream.userChars + stream.contextChars + stream.assistantChars > 0)
  const bubbleTimes = new Map<string, string | null>()
  const unresolvedIds = billable
    .map(([requestId]) => requestId)
    .filter(requestId => !firstSeen.has(requestId) && !firstSeen.has(BUBBLE_TIME_KEY + requestId))
    .sort()
  const unjoinedIds = unresolvedIds.slice(0, REQUEST_ID_CHUNK * MAX_REQUEST_ID_CHUNKS)
  const lookedUp = new Set(unjoinedIds)
  try {
    for (let i = 0; i < unjoinedIds.length; i += REQUEST_ID_CHUNK) {
      const chunk = unjoinedIds.slice(i, i + REQUEST_ID_CHUNK)
      const sql = `${BUBBLE_REQUEST_IDS_QUERY} (${chunk.map(() => '?').join(',')})`
      // The newest time per request is taken here: GROUP BY with MAX re-reads
      // every bubble's JSON and ran 3.4x slower on a real database.
      for (const row of db.query<{ request_id: string | null; created_at: unknown }>(sql, chunk)) {
        if (!row.request_id) continue
        // A numeric or unparseable createdAt counts as undated.
        const ms = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
        const at = Number.isFinite(ms) ? new Date(ms).toISOString() : null
        const known = bubbleTimes.get(row.request_id)
        if (!known || (at && at > known)) bubbleTimes.set(row.request_id, at)
      }
    }
  } catch (err) {
    rethrowBusy(err)
  }
  for (const [requestId, at] of bubbleTimes) {
    if (at) firstSeen.set(BUBBLE_TIME_KEY + requestId, at)
  }
  // A request with no bubble is dated from its own prompt, else from the
  // conversation that names it, else from the dated requests written just
  // before and after it in the stream when both fall on the same day. Only
  // undated requests fall back to the first-seen stamp.
  const ownDate = (requestId: string): number | null => {
    const at = unjoined.get(requestId)?.promptAt ?? requestStart.get(requestId) ?? null
    return at !== null && Number.isFinite(at) ? at : null
  }
  const bubbleAt = new Map<string, number>()
  for (const row of rows) {
    const ms = row.request_id && row.created_at ? Date.parse(row.created_at) : NaN
    if (Number.isFinite(ms) && ms > (bubbleAt.get(row.request_id!) ?? -Infinity)) bubbleAt.set(row.request_id!, ms)
  }
  const anchors = streamOrder.map((requestId): number | null => {
    const scanned = bubbleAt.get(requestId)
    if (scanned !== undefined) return scanned
    const lookedUpAt = Date.parse(firstSeen.get(BUBBLE_TIME_KEY + requestId) ?? '')
    return Number.isFinite(lookedUpAt) ? lookedUpAt : ownDate(requestId)
  })
  const nextAnchor: Array<number | null> = []
  for (let i = anchors.length - 1, after: number | null = null; i >= 0; i--) {
    nextAnchor[i] = after
    after = anchors[i] ?? after
  }
  const between = new Map<string, number>()
  for (let i = 0, before: number | null = null; i < anchors.length; i++) {
    const after = nextAnchor[i] ?? null
    if (anchors[i] === null && before !== null && after !== null && new Date(before).toDateString() === new Date(after).toDateString()) {
      between.set(streamOrder[i]!, before)
    }
    before = anchors[i] ?? before
  }
  const streamDate = (requestId: string): string | null => {
    const at = ownDate(requestId) ?? between.get(requestId) ?? null
    return at === null ? null : new Date(at).toISOString()
  }
  for (const [requestId, stream] of billable) {
    // Request ids are UUIDs, so a historic bubble sharing one with a billable
    // agent-only stream is not expected.
    const bubbleTime = firstSeen.get(BUBBLE_TIME_KEY + requestId)
    if (bubbleTime && bubbleTime <= timeFloor) continue
    if (!bubbleTime && !firstSeen.has(requestId) && !lookedUp.has(requestId)) continue
    const datedAt = bubbleTime ? null : streamDate(requestId)
    if (datedAt && datedAt <= timeFloor) continue
    const inputTokens = estimateTokensFromChars(stream.userChars + stream.contextChars)
    const outputTokens = estimateTokensFromChars(stream.assistantChars)
    if (inputTokens === 0 && outputTokens === 0) continue

    const dedupKey = `cursor:agentKv:${requestId}`
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    if (!bubbleTime && !datedAt && !firstSeen.has(requestId)) firstSeen.set(requestId, agentKvTimestamp)

    emit({
      model: modelForDisplay(stream.model),
      inputTokens,
      outputTokens,
      costUSD: calculateCost(resolveModel(stream.model), inputTokens, outputTokens, 0, 0, 0),
      ...streamToolDetails(stream),
      timestamp: bubbleTime ?? datedAt ?? firstSeen.get(requestId)!,
      deduplicationKey: dedupKey,
      userMessage: '',
      sessionId: requestId,
    })
  }

  if (skipped > 0) {
    process.stderr.write(`codeburn: skipped ${skipped} unreadable Cursor entries\n`)
  }

  return { calls: results, lookupPending: unresolvedIds.length > unjoinedIds.length }
}

// Always the full lookback, never the requested range: the session cache keys
// this parse on the DB fingerprint alone and serves it to every later range.
function createParser(
  source: SessionSource,
  seenKeys: Set<string>,
): SessionParser {
  const timeFloor = getCursorTimeFloor()
  let lookupPending = false

  return {
    incomplete: () => lookupPending,
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      if (!isSqliteAvailable()) {
        process.stderr.write(getSqliteLoadError() + '\n')
        return
      }

      const { dbPath, workspaceTag } = decodeSourcePath(source.path)
      const projectPath = folderOfUri(workspaceTag)

      // Decide which composers belong to this source. The workspace map is
      // built once per process from `workspaceStorage/*` and reused across
      // every workspace-scoped source, so we pay the directory walk cost
      // only once per CLI run regardless of how many projects the user has.
      // `composerFilter` holds the set of composers EITHER allowed (workspace
      // source) or denied (orphan source); `filterMode` says which.
      let composerFilter: Set<string> | null = null
      let filterMode: 'include' | 'exclude' = 'include'
      if (workspaceTag !== '__all__') {
        const wsMap = loadWorkspaceMap(getCursorWorkspaceStorageDir(dbPath))
        if (workspaceTag === ORPHAN_TAG) {
          // Orphan source: every composer that is mapped to SOME workspace
          // is excluded here, so unmapped composers (and any non-UUID
          // sub-composer ids that slip through) land in this bucket.
          composerFilter = new Set(wsMap.composerToWorkspace.keys())
          filterMode = 'exclude'
        } else {
          composerFilter = new Set()
          for (const [composerId, folder] of wsMap.composerToWorkspace) {
            if (folder === workspaceTag) composerFilter.add(composerId)
          }
          filterMode = 'include'
        }
      }

      // Cache is keyed on the bare DB path so multiple workspace-scoped
      // sources reuse one parsed bubble set per CLI run. Filtering happens
      // post-cache so each source emits only its own composers.
      let allCalls: ParsedProviderCall[] | null = null
      const cached = await readCachedResults(dbPath, timeFloor)
      if (cached) {
        allCalls = cached
      } else {
        let db: SqliteDatabase
        try {
          db = openDatabase(dbPath)
        } catch (err) {
          rethrowBusy(err)
          process.stderr.write(`codeburn: cannot open Cursor database: ${err instanceof Error ? err.message : err}\n`)
          return
        }
        try {
          if (!validateSchema(db)) {
            process.stderr.write('codeburn: Cursor storage format not recognized. You may need to update CodeBurn.\n')
            return
          }
          // Use a fresh local Set for intra-parse dedup so the global
          // seenKeys is not mutated by calls that the workspace filter is
          // about to drop. Cross-source dedup happens at yield time.
          const localSeen = new Set<string>()
          // agentKv rows carry no timestamps; sessions found only there get
          // the DB's last-write time.
          let agentKvTimestamp: string
          try {
            agentKvTimestamp = new Date(statSync(dbPath).mtimeMs).toISOString()
          } catch {
            agentKvTimestamp = new Date().toISOString()
          }
          const firstSeen = await readFirstSeen()
          const knownFirstSeen = firstSeen.size
          const parsed = parseBubbles(db, localSeen, timeFloor, agentKvTimestamp, firstSeen)
          if (firstSeen.size > knownFirstSeen) await writeFirstSeen(firstSeen)
          allCalls = parsed.calls
          lookupPending = parsed.lookupPending === true
          // Keyed on the DB alone, a stored result would serve this partial
          // one to an unchanged DB for good; the next parse resumes the lookup.
          if (!lookupPending) await writeCachedResults(dbPath, allCalls, timeFloor)
        } finally {
          db.close()
        }
      }

      for (const call of allCalls) {
        if (composerFilter !== null) {
          const inSet = composerFilter.has(call.sessionId)
          if (filterMode === 'include' && !inSet) continue
          if (filterMode === 'exclude' && inSet) continue
        }
        if (seenKeys.has(call.deduplicationKey)) continue
        seenKeys.add(call.deduplicationKey)
        yield { ...call, project: source.project, ...(projectPath ? { projectPath } : {}) }
      }
    },
  }
}

function fromStateDb<T>(dbPath: string, read: (db: SqliteDatabase) => T): T | undefined {
  if (!existsSync(dbPath)) return undefined
  let db: SqliteDatabase | undefined
  try {
    db = openDatabase(dbPath)
    return read(db)
  } catch (err) {
    rethrowBusy(err)
    return undefined
  } finally {
    db?.close()
  }
}

/// The names Cursor gave these chats. Null while Cursor is writing.
export function cursorChatNames(chatIds: string[], dbPath = getCursorDbPath()): Map<string, string> | null {
  try {
    return fromStateDb(dbPath, db => new Map(chatIds.flatMap((id): Array<[string, string]> => {
      const [chat] = db.query<{ name: unknown }>("SELECT json_extract(value, '$.name') AS name FROM cursorDiskKV WHERE key = ? AND json_valid(value, 10)", [`composerData:${id}`])
      return typeof chat?.name === 'string' && chat.name.trim() ? [[id, chat.name]] : []
    }))) ?? new Map()
  } catch {
    return null
  }
}

// The requests state.vscdb holds for one chat, or for every chat.
function requestsIn(db: SqliteDatabase, chatId?: string): Set<string | null> {
  const prefix = chatId === undefined ? 'bubbleId' : `bubbleId:${chatId}`
  return new Set(db.query<{ request_id: string | null }>(
    "SELECT DISTINCT json_extract(value, '$.requestId') AS request_id FROM cursorDiskKV WHERE key >= ? AND key < ? AND json_valid(value, 10)",
    [`${prefix}:`, `${prefix};`],
  ).map(row => row.request_id))
}

let allRequests: { key: string; ids: ReadonlySet<string | null> } | undefined

// Read once per version of the database, and only when a chat is a fork: nothing
// leads from a request to the chat that made it.
function everyRequestIn(dbPath: string): ReadonlySet<string | null> {
  const st = existsSync(dbPath) ? statSync(dbPath) : undefined
  const key = `${dbPath}:${st?.size}:${st?.mtimeMs}`
  if (allRequests?.key !== key) allRequests = { key, ids: fromStateDb(dbPath, db => requestsIn(db)) ?? new Set() }
  return allRequests.ids
}

// Since its rename to Grok Build (2026-11-30) the desktop app keeps new chats in
// its agent host's store and copies older ones there; state.vscdb gets neither.
// A copied chat's earlier turns stay counted from state.vscdb, so its history
// never moves: only turns made after the copy count here, with the context they
// added. A fork is a new chat that starts with another's turns, dated before it.
function turnsMadeInHost(session: HostSession, dbPath: string): { turns: HostTurn[]; countedContext: number } {
  const { copiedAt, createdAt } = session
  if (copiedAt !== undefined) {
    const later = session.turns.filter(turn => turn.at !== undefined && turn.at > copiedAt)
    const older = later.length === 0 ? undefined : fromStateDb(dbPath, db => ({
      requests: requestsIn(db, session.id),
      meter: db.query<{ used: number | null; ctx: number | null }>(
        "SELECT json_extract(value, '$.promptTokenBreakdown.totalUsedTokens') AS used, json_extract(value, '$.contextTokensUsed') AS ctx FROM cursorDiskKV WHERE key = ? AND json_valid(value, 10)",
        [`composerData:${session.id}`],
      )[0],
    }))
    return {
      turns: later.filter(turn => !turn.requestId || !older?.requests.has(turn.requestId)),
      countedContext: (older?.meter?.used || older?.meter?.ctx) ?? 0,
    }
  }
  // A turn made in the host always has a time, and one copied from the older store may not.
  const inherited = (turn: HostTurn) => createdAt !== undefined && !(turn.at !== undefined && turn.at >= createdAt)
  if (!session.turns.some(inherited)) return { turns: session.turns, countedContext: 0 }
  const counted = everyRequestIn(dbPath)
  return { turns: session.turns.filter(turn => !inherited(turn) || !turn.requestId || !counted.has(turn.requestId)), countedContext: 0 }
}

const NO_REPLY: HostReply = { ownStart: false, writtenChars: 0, thinkingChars: 0, tools: [] }

// The host records no token totals, only the chat's messages and the size of its
// context, so the figures are estimated: what each model call was sent and the
// text it wrote. One call per model reply.
function hostSessionCalls(session: HostSession, dbPath: string): ParsedProviderCall[] {
  const { turns, countedContext } = turnsMadeInHost(session, dbPath)
  const knownModel = turns.find(turn => turn.model)?.model ?? session.requested?.model ?? null
  const calls: ParsedProviderCall[] = []
  // Without the messages, the context counts once, as it does from state.vscdb.
  const measured = turns.some(turn => turn.replies.some(reply => reply.newTokens !== undefined))
  const context = Math.max(0, session.contextTokens - countedContext)
  // On a turn of the chat's own: a fork's first turns are another chat's.
  const ownTurn = turns.find(turn => turn.replies.length > 0 && (turn.at ?? 0) >= (session.createdAt ?? 0)) ?? turns.find(turn => turn.replies.length > 0)
  for (const turn of turns) {
    // A turn that failed before the model answered is one call of no output.
    const replies = turn.replies.length > 0 ? turn.replies : turn.failure ? [NO_REPLY] : []
    let model = turn.model ?? knownModel
    replies.forEach((reply, i) => {
      model = reply.model ?? model
      const effort = requestedEffort(session, model ?? undefined)
      const at = reply.at ?? turn.at ?? session.createdAt
      if (at === undefined) return
      const inputTokens = session.contextTokens > 0 && measured ? reply.newTokens ?? 0
        : i > 0 ? 0 : session.contextTokens === 0 ? estimateTokensFromChars(turn.promptChars) : turn === ownTurn ? context : 0
      const rereadTokens = reply.rereadTokens ?? 0
      const outputTokens = estimateTokensFromChars(reply.writtenChars)
      const reasoningTokens = estimateTokensFromChars(reply.thinkingChars)
      calls.push({
        provider: 'cursor',
        model: modelForDisplay(model),
        inputTokens,
        outputTokens,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: rereadTokens,
        cachedInputTokens: rereadTokens,
        reasoningTokens,
        webSearchRequests: 0,
        costUSD: calculateCost(resolveModel(model), inputTokens, outputTokens + reasoningTokens, 0, rereadTokens, 0),
        costIsEstimated: true,
        speed: 'standard',
        ...hostCallDetails(turn, [reply], { first: i === 0, last: i === replies.length - 1 }),
        timestamp: new Date(at).toISOString(),
        // Not named by chat: a fork repeats the turns it started from, and they
        // are served once, from the oldest chat that still holds them.
        deduplicationKey: `cursor:host:${turn.requestId ?? `${session.id}:${turn.index}`}:${i}`,
        turnId: turn.requestId ?? `turn:${turn.index}`,
        userMessage: i === 0 ? turn.prompt : '',
        sessionId: session.id,
        ...(effort ? { effort } : {}),
        ...(session.branch ? { gitBranch: session.branch } : {}),
        ...(session.workspace
          ? { project: folderProject(session.workspace), projectPath: session.workspace, workingDirectory: session.workspace }
          : { project: NO_FOLDER }),
      })
    })
  }
  return calls
}

function createHostSessionParser(source: SessionSource, dbPath: string): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const session = readHostSession(dirname(source.path))
      if (session) yield* hostSessionCalls(session, dbPath)
    },
  }
}

// Oldest first, so a turn a fork repeats counts in the chat that made it.
function discoverHostSessions(roots: readonly string[]): SessionSource[] {
  return hostSessionDirs(roots)
    .map(dir => ({ dir, meta: readHostMeta(dir) }))
    .sort((a, b) => Number(a.meta?.createdAtMs ?? 0) - Number(b.meta?.createdAtMs ?? 0))
    .map(({ dir, meta }) => {
      const workspace = hostMetaWorkspace(meta)
      return { path: join(dir, HOST_SESSION_DB), project: workspace ? folderProject(workspace) : NO_FOLDER, provider: 'cursor' }
    })
}

// A folder in the form its project name takes from state.vscdb's folder URIs.
function folderProject(folder: string): string {
  const path = folder.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}:`)
  return sanitizeWorkspaceUri(`file://${encodeURI(path)}`)
}

const isHostSource = (path: string) => basename(path) === HOST_SESSION_DB

export function createCursorProvider(dbPathOverride?: string, hostRootsOverride?: string[]): Provider {
  // A caller that names its own database gets no chats from this machine's store.
  const hostRoots = () => hostRootsOverride ?? (dbPathOverride ? [] : desktopHostRoots())
  return {
    name: 'cursor',
    displayName: 'Grok Build',

    modelDisplayName(model: string): string {
      return ownValue(modelDisplayNames, model) ?? model
    },

    toolDisplayName(rawTool: string): string {
      return rawTool
    },

    async probeRoots(): Promise<ProbeRoot[]> {
      return [
        { path: dbPathOverride ?? getCursorDbPath(), label: 'db' },
        ...hostRoots().map(root => ({ path: join(root, 'sessions'), label: 'agent host chats' })),
      ]
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const imported = importSource('cursor')
      if (!isSqliteAvailable()) return imported

      const hosted = [...discoverHostSessions(hostRoots()), ...imported]
      const dbPath = dbPathOverride ?? getCursorDbPath()
      if (!existsSync(dbPath)) return hosted

      const wsMap = loadWorkspaceMap(getCursorWorkspaceStorageDir(dbPath), true)
      const sources: SessionSource[] = []
      for (const [folder, project] of wsMap.workspaceProjectName) {
        sources.push({
          path: encodeSourcePath(dbPath, folder),
          project,
          provider: 'cursor',
        })
      }
      // Always emit a catch-all source for composers with no workspace
      // mapping. About a third of composers in real-world Cursor installs
      // are unmapped (multi-root workspaces, "no folder open" sessions,
      // deleted workspaces with surviving global rows).
      sources.push({
        path: encodeSourcePath(dbPath, ORPHAN_TAG),
        project: NO_FOLDER,
        provider: 'cursor',
      })
      return [...sources, ...hosted]
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      if (isHostSource(source.path)) return createHostSessionParser(source, dbPathOverride ?? getCursorDbPath())
      return importSourceParser(source, seenKeys, 'cursor') ?? createParser(source, seenKeys)
    },

    sessionTitle(sourcePath: string): string | undefined {
      return isHostSource(sourcePath) ? hostMetaTitle(readHostMeta(dirname(sourcePath))) : undefined
    },

    async sessionView(session, stored) {
      // Today's folder comes first, and its copy of a chat is the one kept up.
      const dirs = new Map(hostSessionDirs(hostRoots()).reverse().map(dir => [basename(dir), dir]))
      const { agentHostSessionWhy, readHostChat } = await import('./agent-host-session-why.js')
      return agentHostSessionWhy(session, stored, id => readHostChat(dirs.get(id)))
    },
  }
}

export const cursor = createCursorProvider()
