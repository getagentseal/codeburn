import { createHash } from 'crypto'
import { readdir, stat } from 'fs/promises'
import { createInterface } from 'readline'
import { basename, join, resolve } from 'path'
import { homedir } from 'os'

import { createTextReadStream, FS_SCAN_CONCURRENCY, mapWithConcurrency, readSessionLines } from '../fs-utils.js'
import { billableOutputTokens, calculateCost, getModelCosts, ownValue, pricingModelAt } from '../models.js'
import { readCachedCodexResults, writeCachedCodexResults, getCachedCodexProject, fingerprintFile, type CodexFileFingerprint } from '../codex-cache.js'
import { mergeToolIntervals } from '../codex-throughput.js'
import { codexReplayNativeToolIdentity, codexReplayResponseIdentity, codexReplayUsageIdentity, forgetMissingCodexRollouts, isCodexForkReplay, isCodexForkReplayState, loadCodexParentReplayIndex, startCodexForkReplay, type CodexForkReplayState, type CodexParentReplayIndex } from '../codex-fork-replay.js'
import { findRawObjectField, getRawJsonStringFieldAtObject, getRawObjectFieldWindow } from '../codex-jsonl-fields.js'
import { codeModeToolCalls, codexPromptText, isCodexWrapperText, patchFilePaths, scriptPatchFiles } from '../codex-code-mode.js'
import { codexArgvCommand, codexDurationMs, codexErrorFailure, codexFileChangeLines, codexFolderPath, codexOutputOutcome, codexPromptTitle, type CodexFileChangeLines, type CodexOutputOutcome } from '../codex-steps.js'
import { extractBashCommands } from '../bash-utils.js'
import { normalizeContentBlocks } from '../content-utils.js'
import { estimateTokensFromChars } from '../token-estimate.js'
import { wslHomes } from '../wsl.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type LimitHit, type SessionLineage, type ToolCall, type ToolStep } from '../types.js'
import type { Provider, ProbeRoot, SessionSource, SessionParser, ParsedProviderCall } from './types.js'
import { defaultBilledCodexHome, defaultLauncherRoots, FIRST_LINE_READ_CAP, isNestedLauncherCodexHome, isRolloutFileName, listRolloutSessionIds, rolloutFileSessionId, rolloutStem, sameCodexHome } from '../launcher-homes.js'

const modelDisplayNames: Record<string, string> = {
  'codex-auto-review': 'Codex Auto Review',
  'gpt-5.5': 'GPT-5.5',
  'gpt-5.4-mini': 'GPT-5.4 Mini',
  'gpt-5.4': 'GPT-5.4',
  'gpt-5.3-codex-spark': 'GPT-5.3 Codex Spark',
  'gpt-5.3-codex': 'GPT-5.3 Codex',
  'gpt-5.2-low': 'GPT-5.2 Low',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5': 'GPT-5',
  'gpt-4o-mini': 'GPT-4o Mini',
  'gpt-4o': 'GPT-4o',
}

// Longest-first + version-boundary match so an unlisted future minor (gpt-5.6)
// falls through to its raw id instead of collapsing into the base "GPT-5" entry.
const modelDisplayEntries = Object.entries(modelDisplayNames).sort((a, b) => b[0].length - a[0].length)

const toolNameMap: Record<string, string> = {
  exec_command: 'Bash',
  // Codex Desktop's custom-tool transport uses the shorter `exec` name for
  // the same shell tool that CLI rollouts record as `exec_command`.
  exec: 'Bash',
  read_file: 'Read',
  write_file: 'Edit',
  apply_diff: 'Edit',
  apply_patch: 'Edit',
  // Only a spawn starts a helper; waiting on one or closing it is not another
  // Agent call.
  spawn_agent: 'Agent',
  update_plan: 'TodoWrite',
  read_dir: 'Glob',
}

/// The common name of a Codex tool call. A call under an `mcp__<server>__`
/// namespace is that server's MCP tool.
function codexToolName(rawName: string, namespace: unknown): string {
  if (typeof namespace === 'string' && namespace.startsWith('mcp__') && rawName) {
    return namespace.endsWith('__') ? `${namespace}${rawName}` : `${namespace}__${rawName}`
  }
  return ownValue(toolNameMap, rawName) ?? rawName
}

/// What one `tools.<name>(` call inside a code-mode script counts as: a tool
/// name, 'stdin' for input written to a running command (part of that
/// command, not a call of its own), or null for anything else the script calls.
function codeModeToolKind(name: string): string | 'stdin' | null {
  if (name.startsWith('mcp__')) return name
  const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name
  if (base === 'write_stdin') return 'stdin'
  if (base === 'exec_command') return 'Bash'
  if (base === 'apply_patch') return 'Edit'
  if (base === 'update_plan') return 'TodoWrite'
  if (base === 'spawn_agent') return 'Agent'
  return null
}

// CLI-based MCP wrappers (e.g. philschmid/mcp-cli) let Codex call an MCP tool
// through a shell command instead of registering the server natively. Codex
// then logs a plain exec_command with no `mcp_tool_call_end` event, so the MCP
// usage would only appear as a shell command and be absent from the MCP
// breakdown (issue #478). Recognize the `mcp-cli [options] call <server>
// <tool>` form and return the canonical mcp__<server>__<tool> so the call is
// also attributed to MCP. Only the `call` subcommand (an actual tool execution)
// is matched; info / grep / bare listing are lookups. The exec_command still
// counts as Bash since it genuinely is a shell exec. Scoped to the mcp-cli
// binary; other wrappers would need their own pattern.
//
// `mcp-cli` must be the command being run: the first word of a command
// segment (text start, after a shell separator, `(`, a backtick, a `-c`/`-lc`
// shell flag, or the exec tool's `cmd:`), optionally behind a directory prefix.
// Options before `call` are skipped, and the server and tool must be
// identifier-shaped, so a commit message or an echo that mentions it is not a call.
// Read in two steps so the time stays linear in the command's length: find
// each `mcp-cli`, look back for what opens the command, then match the rest
// at that spot. A single pattern with all of this backtracked over every run
// of whitespace.
const MCP_CLI_REST = /mcp-cli(?:\s+(?!call\b)[^\s;|&]+)*\s+call\s+(['"]?)([\w.-]+)\1\s+(['"]?)([\w.-]+)\3(?=[\s'"`;|&)]|$)/y
// The words after `mcp-cli` up to the first `call`, a separator or the end.
const MCP_CLI_WORDS = /mcp-cli(?:\s+(?!call\b)[^\s;|&]+)*/y
const SPACE_CHAR = /\s/
const PATH_CHAR = /[\w.~/-]/
const NAME_CHAR = /[\w.-]/
/// Whether the `mcp-cli` at `at` is the command being run: behind an optional
/// directory prefix and spaces, the text starts, or a separator, `(`, a
/// backtick, a line break, `cmd:` or a `-c`/`-lc` flag (each of the last two
/// optionally followed by a quote) comes before it.
function mcpCliOpensCommand(text: string, at: number): boolean {
  let start = at
  const prev = text[at - 1]
  if (prev === '/') {
    while (start > 0 && PATH_CHAR.test(text[start - 1]!)) start--
  } else if (prev !== undefined && NAME_CHAR.test(prev)) {
    return false
  }
  let q = start
  let lineBreak = false
  while (q > 0 && SPACE_CHAR.test(text[q - 1]!)) {
    if (text[q - 1] === '\n') lineBreak = true
    q--
  }
  if (q === 0 || lineBreak || ';|&(`'.includes(text[q - 1]!)) return true
  let end = q
  let gap = start - q
  if (text[q - 1] === '"' || text[q - 1] === "'") {
    end = q - 1
    while (end > 0 && SPACE_CHAR.test(text[end - 1]!)) end--
    gap = q - 1 - end
  }
  if (text.slice(Math.max(0, end - 4), end) === 'cmd:') return true
  if (gap === 0 || text[end - 1] !== 'c') return false
  const dash = text[end - 2] === 'l' ? end - 3 : end - 2
  return dash > 0 && text[dash] === '-' && SPACE_CHAR.test(text[dash - 1]!)
}
function mcpToolFromShellCommand(text: string): string | null {
  for (let at = text.indexOf('mcp-cli'); at !== -1;) {
    let next = at + 1
    if (mcpCliOpensCommand(text, at)) {
      MCP_CLI_REST.lastIndex = at
      const m = MCP_CLI_REST.exec(text)
      if (m) return `mcp__${m[2]}__${m[4]}`
      // Every later `mcp-cli` among these words ends on the same word, so it
      // fails the same way.
      MCP_CLI_WORDS.lastIndex = at
      MCP_CLI_WORDS.exec(text)
      next = Math.max(next, MCP_CLI_WORDS.lastIndex)
    }
    at = text.indexOf('mcp-cli', next)
  }
  return null
}

// Codex has no dedicated skill tool: loading a skill is an ordinary shell exec
// that reads the skill's `SKILL.md`, so the usage landed entirely under Bash and
// the Skills dimension stayed empty (#478). Recognize only a *read* of a
// SKILL.md, deliberately narrowly:
//   - the command segment must start with a file-reading binary (cat/sed/head/
//     tail/less/more/bat) — a `grep`/`rg`/`ls` that merely mentions a SKILL.md
//     is a search near the file, not a skill load, and stays plain Bash;
//   - the path it reads must END in `<name>/SKILL.md`, so `<name>` is the skill.
// The name is the parent directory, the same key `src/providers/pi.ts` derives
// for a native skill read (#588) and the same vocabulary the Claude parser
// records from the `Skill` tool, so the Skills breakdown stays cross-provider
// coherent. Substring matching, so a command that merely quotes the phrase can
// false-positive, an accepted tradeoff for this matcher.
const SKILL_MD_READ = /(?<![\w.-])(?:cat|bat|sed|head|tail|less|more)\b[^;|&]*?[\s'"]([^\s;|&'"]*[\\/]([^\\/;|&'"]+)[\\/]SKILL\.md)\b/
function skillFromShellCommand(text: string): string | null {
  const m = SKILL_MD_READ.exec(text)
  const name = m?.[2]?.trim()
  return name ? name : null
}

/// Flatten every shape Codex records a shell command in to one string:
/// `function_call` arguments carry it as a plain string, the item model's
/// `CommandExecution` item as an argv array (`["/bin/zsh","-lc","..."]`), and
/// the `exec` custom tool as the JS program that calls `tools.exec_command`.
/// One text, one classification pipeline (#478).
function shellCommandText(command: unknown): string {
  if (typeof command === 'string') return command
  if (Array.isArray(command)) return command.filter(x => typeof x === 'string').join(' ')
  return ''
}

// Count added/removed lines from a Codex `patch_apply_end` change's
// `unified_diff`. A leading '+' is an added line and '-' a removed line; the
// '+++'/'---' file headers and '@@' hunk headers are excluded. Numbers only —
// the diff text is never stored. Rich-session-capture (capture-only).
export function countUnifiedDiffLoc(diff: unknown): { added: number; removed: number } {
  let added = 0
  let removed = 0
  if (typeof diff !== 'string') return { added, removed }
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

type CodexEntry = {
  type: string
  timestamp?: string
  /// Paginated rollouts number every line; a helper's lines below its
  /// session_meta `subagent_history_start_ordinal` are copied history.
  ordinal?: number
  payload?: {
    type?: string
    id?: string
    turn_id?: string
    call_id?: string
    started_at?: number
    duration_ms?: number
    duration?: { secs?: number; nanos?: number } | string
    role?: string
    cwd?: string
    response_id?: string
    model_provider?: string
    model_name?: string
    originator?: string
    session_id?: string
    forked_from_id?: string
    /// Parent of a spawned sub-agent thread; its rollout replays the parent's
    /// history like a fork does, but names the parent under `source`, not
    /// `forked_from_id`.
    parent_thread_id?: string
    source?: { subagent?: { thread_spawn?: { parent_thread_id?: string; agent_role?: unknown; agent_path?: unknown; agent_nickname?: unknown }; other?: string } }
    /// session_meta: the helper's role (`agent_type` in older builds).
    agent_role?: unknown
    /// session_meta: the helper's address, which its spawn message names.
    agent_path?: unknown
    /// session_meta: the helper's nickname.
    agent_nickname?: unknown
    /// session_meta of an oversized line: `source` when it is a plain name
    /// (exec, cli, vscode).
    source_kind?: unknown
    /// agent_message: the address the message went to.
    recipient?: unknown
    /// session_meta: the repository state the thread started in.
    git?: { branch?: unknown }
    /// task_complete: how long the first token took.
    time_to_first_token_ms?: number
    /// function_call_output / custom_tool_call_output: the tool's output.
    output?: unknown
    /// An oversized output line: how its step ended, read off the head of
    /// the output by the compact decoder.
    outcome?: CodexOutputOutcome
    /// token_count: the account's rate-limit state.
    rate_limits?: unknown
    /// session_meta: who started the thread (`guardian_review` for a reviewer).
    thread_source?: string
    /// event_msg/raw_response_completed: a reviewer response forwarded into
    /// its parent's rollout, with the reviewer's model and usage.
    guardian?: { parent_turn_id?: unknown; model?: unknown; incomplete_error?: unknown }
    token_usage?: unknown
    /// session_meta: `paginated` when every line carries its ordinal.
    history_mode?: string
    /// session_meta of a helper: the ordinal of its first own line.
    subagent_history_start_ordinal?: number
    /// session_meta: the Codex build that wrote the rollout.
    cli_version?: string
    history_base?: unknown
    model?: string
    name?: string
    /// function_call: the tool's namespace (`mcp__<server>__` for an MCP tool).
    namespace?: string
    /// custom_tool_call on an oversized line: its `input`, decoded apart from
    /// `input` so the ping estimate keeps reading the compact size.
    toolInput?: string
    /// event_msg/thread_settings_applied: the thread's service tier, flattened
    /// out of `thread_settings.service_tier` (#1616) so both the full-JSON and
    /// the compact-head decoders surface it at payload depth 1.
    serviceTier?: string
    /// Raw shape of the `thread_settings_applied` payload; only the service
    /// tier is read off it.
    thread_settings?: { service_tier?: string }
    /// turn_context: the reasoning effort recorded for the turn. Validated
    /// against the known level vocabulary where it is bound to a call.
    effort?: string
    item?: Record<string, unknown>
    /// web_search_call: what the call did (`search`, `open_page`, `find_in_page`).
    action?: { type?: string }
    /// web_search_call: `completed`, or `failed` / `in_progress` / `searching`.
    status?: string
    /// configuration_update: a reasoning effort chosen mid-turn.
    reasoning?: { effort?: unknown }
    invocation?: { server?: string; tool?: string }
    content?: Array<{ type?: string; text?: string }>
    info?: {
      model?: string
      model_name?: string
      last_token_usage?: CodexTokenUsage
      total_token_usage?: CodexTokenUsage
    }
    usage?: CodexTokenUsage
  }
}

type CodexNativeToolEvent = {
  tool: 'WebSearch' | 'ToolSearch' | 'ImageGeneration'
  identity?: string
  /// A web search that ran a query and completed. Opening or reading a page
  /// is tool use but not a search, and a failed or interrupted search costs
  /// nothing, so neither is priced per search.
  search?: true
  /// A web_search_call record, which carries the status its WebSearch item
  /// lacks: whether it completed.
  completed?: boolean
  /// A WebSearch item, whose call record (same id, or the id-less mirror
  /// after it) says whether it completed.
  searchItem?: true
}

type CodexPendingNativeToolEvent = {
  tool: CodexNativeToolEvent['tool']
  toolIndex: number
  sequenceIndex: number
  search?: true
}

const isSearchAction = (action: unknown): boolean =>
  !!action && typeof action === 'object' && (action as Record<string, unknown>)['type'] === 'search'

function nativeToolEvent(entry: CodexEntry): CodexNativeToolEvent | null {
  const payload = entry.payload
  if (!payload) return null

  let tool: CodexNativeToolEvent['tool'] | null = null
  let identity: string | undefined
  let search = false
  if (entry.type === 'response_item') {
    if (payload.type === 'web_search_call') tool = 'WebSearch'
    else if (payload.type === 'tool_search_call') tool = 'ToolSearch'
    else if (payload.type === 'image_generation_call') tool = 'ImageGeneration'
    if (!tool) return null
    identity = typeof payload.id === 'string' && payload.id
      ? payload.id
      : typeof payload.call_id === 'string' && payload.call_id
        ? payload.call_id
        : undefined
    if (tool === 'WebSearch') {
      const completed = payload.status === 'completed'
      search = isSearchAction(payload.action) && completed
      return { tool, ...(identity ? { identity: codexReplayNativeToolIdentity(tool, identity) } : {}), ...(search ? { search: true as const } : {}), completed }
    }
  } else if (entry.type === 'event_msg' && payload.type === 'item_completed') {
    const item = payload.item
    if (!item) return null
    const standalone = item['type'] === 'Extension' && item['kind'] === 'web.search'
    if (item['type'] !== 'WebSearch' && !standalone) return null
    tool = 'WebSearch'
    identity = typeof item['id'] === 'string' && item['id'] ? item['id'] : undefined
    // A standalone search that failed comes back without results.
    search = isSearchAction(item['action']) && (!standalone || Array.isArray(item['results']))
    if (!standalone) {
      return { tool, ...(identity ? { identity: codexReplayNativeToolIdentity(tool, identity) } : {}), ...(search ? { search: true as const } : {}), searchItem: true }
    }
  }

  if (!tool) return null
  return { tool, ...(identity ? { identity: codexReplayNativeToolIdentity(tool, identity) } : {}), ...(search ? { search: true as const } : {}) }
}

type CodexTokenUsage = {
  input_tokens?: number
  cached_input_tokens?: number
  /// Portion of `input_tokens` that was WRITTEN to the prompt cache this call
  /// (codex PR #33454). Like `cached_input_tokens`, it is carved out of
  /// `input_tokens`, not added on top.
  cache_write_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

const RAW_HEAD_BYTES = 64 * 1024
const LARGE_TEXT_CAP = 2000

function getCodexDir(override?: string): string {
  return override ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex')
}

function sanitizeProject(cwd: string): string {
  return cwd.replace(/^\//, '').replace(/\//g, '-')
}

// Cap how many bytes we'll read while looking for the first newline. Real
// Codex session_meta lines are ~22-27 KB; this leaves plenty of headroom while
// keeping memory bounded if a corrupt file has no newline at all.
// FIRST_LINE_READ_CAP is shared with rolloutFileSessionId.

async function readFirstLine(filePath: string): Promise<CodexEntry | null> {
  // Codex CLI 0.128+ writes a session_meta line that can exceed 20 KB because
  // it embeds the full base_instructions / system prompt. A fixed-size buffer
  // would miss the trailing newline and reject the session as invalid.
  // Stream the file via readline so we can read the first line up to
  // FIRST_LINE_READ_CAP, which keeps memory bounded if the file has no newline.
  const stream = createTextReadStream(filePath, {
    start: 0,
    end: FIRST_LINE_READ_CAP - 1,
  })
  // Silence stream errors so a late read-ahead error after we've already
  // returned the first line cannot escape as an unhandled 'error' event.
  // readline's async iterator re-throws underlying stream errors (ENOENT,
  // EACCES, etc.) on Node 16+, which the catch below handles for the cases
  // that matter for validation.
  stream.on('error', () => {})
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  let firstLine: string | undefined
  try {
    for await (const line of rl) {
      firstLine = line
      break
    }
  } catch {
    return null
  } finally {
    rl.close()
    stream.destroy()
  }
  if (!firstLine || !firstLine.trim()) return null
  try {
    return JSON.parse(firstLine) as CodexEntry
  } catch {
    return null
  }
}

/// How a rollout that is its own session links to another. A helper names
/// the thread that spawned it, and a guardian forked from a thread names that
/// thread: both are children of it. A fork the user made names the thread it
/// came from and stays a session of its own. A rollout filed under its
/// parent's session (its session id is the parent's) is part of that session.
export async function codexSessionLinks(filePath: string): Promise<{ lineage?: SessionLineage; forkedFrom?: string }> {
  const meta = await readFirstLine(filePath)
  if (meta?.type !== 'session_meta' || !meta.payload) return {}
  const { id, session_id: sessionId } = meta.payload
  if (typeof sessionId === 'string' && sessionId && typeof id === 'string' && id && sessionId !== id) return {}
  const own = sessionId || id
  const valid = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value !== own
  const spawner = meta.payload.source?.subagent?.thread_spawn?.parent_thread_id || meta.payload.parent_thread_id
  const forkedFrom = meta.payload.forked_from_id
  const guardian = meta.payload.thread_source === 'guardian_review' || meta.payload.source?.subagent?.other === 'guardian'
  const parent = valid(spawner) ? spawner : guardian && valid(forkedFrom) ? forkedFrom : undefined
  if (parent) return { lineage: { parentSessionId: parent.slice(0, 256), role: 'child', evidence: 'provider-recorded' } }
  return valid(forkedFrom) ? { forkedFrom: forkedFrom.slice(0, 256) } : {}
}

// Validation is STRUCTURAL, never string-matching on `payload.originator`.
// `originator` is a free-form CLIENT IDENTITY string, not a format marker: any
// tool driving `codex app-server` writes structurally identical rollouts under
// ~/.codex/sessions with its own value ("codex-tui", "Codex Desktop",
// "t3code_desktop", "JetBrains.IntelliJ IDEA", ...). Gating on the spelling
// silently dropped every third-party frontend and needed a new allowlist entry
// per client (issues #626, #873).
//
// A `session_meta` first line with a well-formed payload object is signal
// enough: the walker only visits `rollout-*.jsonl` under the strict
// YYYY/MM/DD path or `archived_sessions/`, and codex.ts is the only provider
// that reads ~/.codex, so directory ownership — not originator content —
// decides the provider. Genuinely foreign files (wrong entry type, missing or
// non-object payload, malformed JSON) are still rejected.
async function isValidCodexSession(filePath: string): Promise<{ valid: boolean; meta?: CodexEntry }> {
  const entry = await readFirstLine(filePath)
  if (!entry) return { valid: false }
  // `entry` comes from an unchecked JSON.parse cast, so re-check the payload
  // shape at runtime instead of trusting the declared type.
  const payload: unknown = entry.payload
  const valid = entry.type === 'session_meta' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
  return { valid, meta: valid ? entry : undefined }
}

function getRawJsonStringField(head: string, field: string): string | undefined {
  const re = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
  const match = re.exec(head)
  if (!match) return undefined
  try {
    return JSON.parse(`"${match[1]}"`) as string
  } catch {
    return match[1]
  }
}

function getRawJsonNumberField(head: string, field: string): number | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(head)
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) ? value : undefined
}

function getRawPayloadObjectStart(source: Buffer): number | undefined {
  const payload = findRawObjectField(source, 0, 'payload')
  return payload && source[payload.valueStart] === 0x7b ? payload.valueStart : undefined
}

function getRawPayloadFieldWindow(source: Buffer, field: string, windowBytes = 4096): string | undefined {
  const payloadStart = getRawPayloadObjectStart(source)
  return payloadStart === undefined ? undefined : getRawObjectFieldWindow(source, payloadStart, field, windowBytes)
}

/// Whether the payload's `field` is present and not null, read without decoding it.
function rawPayloadFieldIsSet(source: Buffer, field: string): boolean {
  const payloadStart = getRawPayloadObjectStart(source)
  if (payloadStart === undefined) return false
  const bounds = findRawObjectField(source, payloadStart, field)
  return !!bounds && source[bounds.valueStart] !== 0x6e
}

/// Whether the payload item's `field` holds an array, read without decoding it.
function rawPayloadItemFieldIsArray(source: Buffer, field: string): boolean {
  const payloadStart = getRawPayloadObjectStart(source)
  if (payloadStart === undefined) return false
  const item = findRawObjectField(source, payloadStart, 'item')
  if (!item || source[item.valueStart] !== 0x7b) return false
  const bounds = findRawObjectField(source, item.valueStart, field)
  return !!bounds && source[bounds.valueStart] === 0x5b
}

function getRawPayloadItemFieldWindow(source: Buffer, field: string, windowBytes = 4096): string | undefined {
  const payloadStart = getRawPayloadObjectStart(source)
  if (payloadStart === undefined) return undefined
  const item = findRawObjectField(source, payloadStart, 'item')
  if (!item || source[item.valueStart] !== 0x7b) return undefined
  return getRawObjectFieldWindow(source, item.valueStart, field, windowBytes)
}

/// Where the JSON value starting at `start` ends (exclusive), strings and
/// nesting respected, without decoding it.
function rawJsonValueEnd(source: Buffer, start: number): number | undefined {
  const first = source[start]
  if (first === 0x22) {
    let escaped = false
    for (let i = start + 1; i < source.length; i++) {
      const byte = source[i]!
      if (escaped) escaped = false
      else if (byte === 0x5c) escaped = true
      else if (byte === 0x22) return i + 1
    }
    return undefined
  }
  if (first !== 0x7b && first !== 0x5b) {
    let i = start
    while (i < source.length && source[i] !== 0x2c && source[i] !== 0x7d && source[i] !== 0x5d) i++
    return i
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i++) {
    const byte = source[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (byte === 0x5c) escaped = true
      else if (byte === 0x22) inString = false
      continue
    }
    if (byte === 0x22) inString = true
    else if (byte === 0x7b || byte === 0x5b) depth++
    else if (byte === 0x7d || byte === 0x5d) { depth--; if (depth === 0) return i + 1 }
  }
  return undefined
}

function getRawDurationMs(head: string): number | undefined {
  const objectMatch = /"duration"\s*:\s*\{\s*"secs"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"nanos"\s*:\s*(-?\d+(?:\.\d+)?)\s*\}/.exec(head)
  if (objectMatch) {
    const seconds = Number(objectMatch[1])
    const nanos = Number(objectMatch[2])
    if (Number.isFinite(seconds) && Number.isFinite(nanos)) return seconds * 1000 + nanos / 1e6
  }
  const text = getRawJsonStringField(head, 'duration')
  if (text) {
    const match = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(text.trim())
    if (match) {
      const value = Number(match[1])
      if (Number.isFinite(value)) return value * (match[2] === 's' ? 1000 : 1)
    }
  }
  return undefined
}

function durationValueMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'object' && value) {
    const record = value as Record<string, unknown>
    const seconds = record['secs']
    const nanos = record['nanos']
    if (typeof seconds === 'number' && typeof nanos === 'number' && Number.isFinite(seconds) && Number.isFinite(nanos)) {
      return seconds * 1000 + nanos / 1e6
    }
  }
  if (typeof value === 'string') {
    const match = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(value.trim())
    if (match) {
      const parsed = Number(match[1])
      if (Number.isFinite(parsed)) return parsed * (match[2] === 's' ? 1000 : 1)
    }
  }
  return undefined
}

function getRawTokenUsage(head: string, field: 'last_token_usage' | 'total_token_usage'): CodexTokenUsage | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*\\{([^}]*)\\}`).exec(head)
  if (!match) return undefined
  const body = match[1]!
  return {
    input_tokens: getRawJsonNumberField(body, 'input_tokens'),
    cached_input_tokens: getRawJsonNumberField(body, 'cached_input_tokens'),
    cache_write_input_tokens: getRawJsonNumberField(body, 'cache_write_input_tokens'),
    output_tokens: getRawJsonNumberField(body, 'output_tokens'),
    reasoning_output_tokens: getRawJsonNumberField(body, 'reasoning_output_tokens'),
    total_tokens: getRawJsonNumberField(body, 'total_tokens'),
  }
}

function payloadHead(source: Buffer): string {
  const payloadStart = getRawPayloadObjectStart(source)
  return payloadStart === undefined
    ? ''
    : source.subarray(payloadStart, Math.min(source.length, payloadStart + RAW_HEAD_BYTES)).toString('utf-8')
}

function getRawInvocation(head: string): { server?: string; tool?: string } | undefined {
  const idx = head.indexOf('"invocation"')
  if (idx === -1) return undefined
  // Server/tool are shallow fields and precede the potentially huge arguments
  // object in Codex MCP records. Limit this scan to keep compact parsing cheap.
  const invocationHead = head.slice(idx, idx + 8192)
  const server = getRawJsonStringField(invocationHead, 'server')
  const tool = getRawJsonStringField(invocationHead, 'tool')
  return server || tool ? { server, tool } : undefined
}

function countJsonStringBytes(source: Buffer, valueStart: number): number {
  let count = 0
  for (let i = valueStart; i < source.length; i++) {
    const ch = source[i]
    if (ch === 0x5c) {
      i++
      count++
      continue
    }
    if (ch === 0x22) return count
    count++
  }
  return count
}

// The tail kept of a text cut at LARGE_TEXT_CAP, so a block that closes with
// a tag (`</external_...>`, `</image>`) still reads as closed.
const LARGE_TEXT_TAIL = 256
const LARGE_TEXT_BLOCKS = 16

/// Every `"text"` string of an oversized message, in order, decoded. A text
/// longer than LARGE_TEXT_CAP keeps its first LARGE_TEXT_CAP bytes and its
/// last LARGE_TEXT_TAIL, joined by a line break, so a wrapper block is told
/// apart by both of its tags as in a fully parsed line.
function extractJsonTexts(source: Buffer): string[] {
  const key = Buffer.from('"text"')
  const texts: string[] = []
  let from = 0
  while (texts.length < LARGE_TEXT_BLOCKS) {
    const idx = source.indexOf(key, from)
    if (idx === -1) break
    let i = idx + key.length
    while (source[i] === 0x20 || source[i] === 0x09 || source[i] === 0x0a || source[i] === 0x0d) i++
    if (source[i] !== 0x3a) { from = idx + key.length; continue }
    i++
    while (source[i] === 0x20 || source[i] === 0x09 || source[i] === 0x0a || source[i] === 0x0d) i++
    if (source[i] !== 0x22) { from = i; continue }
    const head: number[] = []
    let tail: number[] = []
    let cut = false
    for (i++; i < source.length; i++) {
      let ch = source[i]!
      if (ch === 0x22) break
      if (ch === 0x5c) {
        const next = source[++i]
        if (next === undefined) break
        ch = next === 0x6e ? 0x0a : next === 0x72 ? 0x0d : next === 0x74 ? 0x09 : next
      }
      if (head.length < LARGE_TEXT_CAP) { head.push(ch); continue }
      cut = true
      tail.push(ch)
      if (tail.length > 4 * LARGE_TEXT_TAIL) tail = tail.slice(-LARGE_TEXT_TAIL)
    }
    from = i + 1
    if (!cut) { texts.push(Buffer.from(head).toString('utf-8')); continue }
    tail = tail.slice(-LARGE_TEXT_TAIL)
    // Start the tail on a character, not inside one.
    let start = 0
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++
    texts.push(`${Buffer.from(head).toString('utf-8')}\n${Buffer.from(tail.slice(start)).toString('utf-8')}`)
  }
  return texts
}

function countFirstJsonText(source: Buffer): number {
  const key = Buffer.from('"text"')
  const idx = source.indexOf(key)
  if (idx === -1) return 0
  const colon = source.indexOf(0x3a, idx + key.length)
  if (colon === -1) return 0
  const qStart = source.indexOf(0x22, colon + 1)
  if (qStart === -1) return 0
  return countJsonStringBytes(source, qStart + 1)
}

// `thread_settings.service_tier` (#1616). The field comes off an unchecked
// JSON.parse cast, so only a genuine non-empty string reads as a tier; anything
// else is "the rollout states no tier", which prices as standard.
function serviceTierFromThreadSettings(payload: CodexEntry['payload']): string | undefined {
  const tier = payload?.thread_settings?.service_tier
  return typeof tier === 'string' && tier ? tier : undefined
}

// The billable speed a service tier maps to (#1616). `"priority"` is Codex's
// Fast speed setting and bills through the priority tier; `"fast"` is accepted
// too in case a build writes the speed name where the tier name belongs.
// `"flex"` bills at the model's published Flex rates, or standard without them.
// Everything else - `"default"`, an unrecognised value, no tier at all - is
// standard, never a guess.
function speedForServiceTier(tier: string): 'standard' | 'fast' | 'flex' | 'ultrafast' {
  if (tier === 'flex') return 'flex'
  if (tier === 'ultrafast') return 'ultrafast'
  return tier === 'priority' || tier === 'fast' ? 'fast' : 'standard'
}

const CODEX_EFFORT_LEVELS: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])

// The effort recorded on a turn_context payload, validated against the known
// vocabulary. Anything else (missing, null, unknown, non-string) records no
// level: the turn's calls stay unrecorded rather than inheriting an older
// setting or a guessed default.
function codexRecordedEffort(payload: CodexEntry['payload']): string | undefined {
  const effort = payload?.effort
  return typeof effort === 'string' && CODEX_EFFORT_LEVELS.has(effort) ? effort : undefined
}

// The model writes a custom tool's input, so its line stays far below this;
// anything larger is left undecoded rather than turned into one huge string.
const TOOL_INPUT_DECODE_CAP = 4 * 1024 * 1024

function compactToolInput(line: Buffer): string | undefined {
  if (line.length > TOOL_INPUT_DECODE_CAP) return undefined
  try {
    const input = (JSON.parse(line.toString('utf-8')) as CodexEntry & { payload?: { input?: unknown } }).payload?.input
    return typeof input === 'string' ? input : undefined
  } catch {
    return undefined
  }
}

/// What an oversized tool item (a command, MCP call, file change or dynamic
/// tool call) records about its step, read off a full decode, which the cap
/// keeps bounded: its id, status, exit code, length, command and folder, and
/// for a file change the files it names and the lines it changed. Past the
/// cap each field is decoded alone. Outputs and file contents stay behind.
function compactStepItem(line: Buffer): Record<string, unknown> {
  if (line.length > TOOL_INPUT_DECODE_CAP) {
    const field = (name: string): string => getRawPayloadItemFieldWindow(line, name, 256) ?? ''
    const exit = getRawJsonNumberField(field('exit_code'), 'exit_code')
    const success = /"success"\s*:\s*(true|false)/.exec(field('success'))?.[1]
    // The big part is an output or a file's content: the fields around it
    // are decoded one at a time, a file change's lines counted off its own
    // decode, and nothing kept but the counts.
    const value = (name: string, maxBytes: number): unknown => {
      const payloadStart = getRawPayloadObjectStart(line)
      const item = payloadStart === undefined ? undefined : findRawObjectField(line, payloadStart, 'item')
      if (!item || line[item.valueStart] !== 0x7b) return undefined
      const bounds = findRawObjectField(line, item.valueStart, name)
      const end = bounds ? rawJsonValueEnd(line, bounds.valueStart) : undefined
      if (!bounds || end === undefined || end - bounds.valueStart > maxBytes) return undefined
      try { return JSON.parse(line.subarray(bounds.valueStart, end).toString('utf-8')) } catch { return undefined }
    }
    const command = codexArgvCommand(value('command', 1024 * 1024))
    const cwd = value('cwd', 64 * 1024)
    const changes = value('changes', Number.MAX_SAFE_INTEGER)
    return {
      ...(getRawJsonStringField(field('id'), 'id') ? { id: getRawJsonStringField(field('id'), 'id') } : {}),
      ...(getRawJsonStringField(field('status'), 'status') ? { status: getRawJsonStringField(field('status'), 'status') } : {}),
      ...(exit !== undefined ? { exit_code: exit } : {}),
      ...(success ? { success: success === 'true' } : {}),
      ...(command ? { command } : {}),
      ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
      ...(changes && typeof changes === 'object' && !Array.isArray(changes)
        ? { changes: Object.fromEntries(Object.keys(changes).map(file => [file, {}])), lines: codexFileChangeLines(changes) }
        : {}),
    }
  }
  try {
    const item = (JSON.parse(line.toString('utf-8')) as { payload?: { item?: Record<string, unknown> } }).payload?.item
    if (!item || typeof item !== 'object') return {}
    const out: Record<string, unknown> = {}
    for (const key of ['id', 'status', 'exit_code', 'duration', 'cwd', 'success'] as const) {
      if (item[key] !== undefined && item[key] !== null) out[key] = item[key]
    }
    const command = codexArgvCommand(item['command'])
    if (command) out['command'] = command
    if (item['error']) out['error'] = true
    const changes = item['changes']
    if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
      out['changes'] = Object.fromEntries(Object.keys(changes).map(file => [file, {}]))
      out['lines'] = codexFileChangeLines(changes)
    }
    return out
  } catch {
    return {}
  }
}

// How much of an oversized output is decoded to read how its step ended. The
// status lines Codex writes come first.
const OUTPUT_HEAD_CHARS = 2048

/// An oversized task_complete's error kind (`codex_error_info`), a name or the
/// key of an object.
function compactTaskError(line: Buffer): { error?: { codex_error_info: string } } {
  const window = getRawPayloadFieldWindow(line, 'error', 4096)
  if (!window || /^"error"\s*:\s*null/.test(window)) return {}
  const kind = /"codex_error_info"\s*:\s*(?:"([a-z_]+)"|\{\s*"([a-z_]+)")/.exec(window)
  return { error: { codex_error_info: kind ? (kind[1] ?? kind[2])! : 'other' } }
}

/// The start of a JSON string value, decoded, from a window that begins at
/// its key; undefined when the value is not a string.
function jsonStringPrefix(window: string, maxChars: number): string | undefined {
  const open = /^"[^"]*"\s*:\s*"/.exec(window)
  if (!open) return undefined
  let out = ''
  for (let i = open[0].length; i < window.length && out.length < maxChars; i++) {
    const ch = window[i]!
    if (ch === '"') break
    if (ch !== '\\') { out += ch; continue }
    const next = window[++i]
    if (next === undefined) break
    if (next === 'n') out += '\n'
    else if (next === 't') out += '\t'
    else if (next === 'r') out += '\r'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === 'u') {
      const code = parseInt(window.slice(i + 1, i + 5), 16)
      if (!Number.isFinite(code)) break
      out += String.fromCharCode(code)
      i += 4
    } else out += next
  }
  return out
}

/// How the step of an oversized output line ended, from the head of its
/// output; a JSON-shaped output keeps its exit code at the end.
function compactOutputOutcome(line: Buffer): CodexOutputOutcome | undefined {
  const window = getRawPayloadFieldWindow(line, 'output', OUTPUT_HEAD_CHARS * 6 + 64)
  const head = window ? jsonStringPrefix(window, OUTPUT_HEAD_CHARS) : undefined
  if (head === undefined) return undefined
  let metadataExitCode: number | undefined
  if (head.startsWith('{"output"')) {
    const tail = line.subarray(Math.max(0, line.length - 4096)).toString('utf-8')
    const code = /\\"exit_code\\"\s*:\s*(-?\d+)/.exec(tail)?.[1]
    if (code !== undefined) metadataExitCode = Number(code)
  }
  return codexOutputOutcome(head, metadataExitCode)
}

function parseCodexLine(line: string | Buffer): CodexEntry | null {
  if (typeof line === 'string') {
    const trimmed = line.trim()
    if (!trimmed) return null
    try {
      const entry = JSON.parse(trimmed) as CodexEntry
      // #1616: `thread_settings.service_tier` sits at payload depth 2, which
      // the compact path below cannot express; flatten it the same way for the
      // fully-parsed path so both decoders agree.
      const tier = serviceTierFromThreadSettings(entry.payload)
      if (tier !== undefined && entry.payload) entry.payload.serviceTier = tier
      return entry
    } catch {
      return null
    }
  }

  if (line.length === 0) return null
  const head = line.subarray(0, RAW_HEAD_BYTES).toString('utf-8')
  const type = getRawJsonStringField(head, 'type')
  if (!type) return null
  const pHead = payloadHead(line)
  // The depth-1 scan walks past large values when the key is missing (compacted
  // history has no payload type), so only native tool candidates pay for it.
  const headPayloadType = getRawJsonStringField(pHead, 'type')
  const payloadType = headPayloadType === 'web_search_call' || headPayloadType === 'tool_search_call'
    || headPayloadType === 'image_generation_call' || headPayloadType === 'item_completed'
    ? getRawJsonStringField(getRawPayloadFieldWindow(line, 'type') ?? '', 'type')
    : headPayloadType
  const role = getRawJsonStringField(pHead, 'role')
  // task_complete appends the potentially huge final assistant message before
  // its duration fields. Fall back to the full Buffer only for this event so
  // timing metadata is not lost when the compact head stops early.
  const needsTimingTail = type === 'event_msg' && (payloadType === 'task_complete' || payloadType === 'mcp_tool_call_end')
  const timingTail = needsTimingTail && line.length > RAW_HEAD_BYTES
    ? line.subarray(Math.max(0, line.length - 16 * 1024)).toString('utf-8')
    : pHead
  const timingNumber = (field: string): number | undefined =>
    getRawJsonNumberField(pHead, field) ?? getRawJsonNumberField(timingTail, field)
  // MCP records can place a large invocation.arguments object before duration
  // and a large result after it. Searching a small window around the field
  // avoids materializing the middle of the Buffer while still preserving wait
  // timing for those records.
  const payloadDuration = payloadType === 'mcp_tool_call_end'
    ? getRawDurationMs(getRawPayloadFieldWindow(line, 'duration') ?? '')
    : undefined
  const timingDuration = payloadDuration ?? getRawDurationMs(pHead) ?? getRawDurationMs(timingTail)
  // session_meta can embed same-name keys under base_instructions /
  // dynamic_tools (including provenance.model). A depth-agnostic scan of the
  // compact head steals the first nested hit and can overwrite turn_context.
  // Restrict every session_meta string field to payload depth 1. Other event
  // types keep the cheap first-match scan.
  const payloadString = (field: string): string | undefined =>
    type === 'session_meta'
      ? getRawJsonStringField(getRawPayloadFieldWindow(line, field) ?? '', field)
      : getRawJsonStringField(pHead, field)
  const compactModel = payloadString('model')
  const compactModelName = getRawJsonStringField(pHead, 'model_name')
  const compactLastUsage = getRawTokenUsage(pHead, 'last_token_usage')
  const compactTotalUsage = getRawTokenUsage(pHead, 'total_token_usage')
  const itemTypeWindow = type === 'event_msg' && payloadType === 'item_completed'
    ? getRawPayloadItemFieldWindow(line, 'type')
    : undefined
  const compactItemType = itemTypeWindow ? getRawJsonStringField(itemTypeWindow, 'type') : undefined
  const isSearchItem = compactItemType === 'WebSearch' || compactItemType === 'Extension'
  const isMcpItem = compactItemType === 'McpToolCall'
  const isStepItem = isMcpItem || compactItemType === 'FileChange' || compactItemType === 'CommandExecution' || compactItemType === 'DynamicToolCall'
  const stepItem = isStepItem ? compactStepItem(line) : undefined
  const itemIdWindow = isSearchItem ? getRawPayloadItemFieldWindow(line, 'id') : undefined
  const itemKindWindow = isSearchItem ? getRawPayloadItemFieldWindow(line, 'kind') : undefined
  const itemActionWindow = isSearchItem ? getRawPayloadItemFieldWindow(line, 'action') : undefined
  const compactItemAction = itemActionWindow ? getRawJsonStringField(itemActionWindow, 'type') : undefined
  const compactItemId = itemIdWindow ? getRawJsonStringField(itemIdWindow, 'id') : undefined
  const compactItemKind = itemKindWindow ? getRawJsonStringField(itemKindWindow, 'kind') : undefined
  const compactItemHasResults = compactItemType === 'Extension' && rawPayloadItemFieldIsArray(line, 'results')
  // An MCP item's server and tool, and the first file a file change names,
  // sit ahead of its arguments, results and file contents.
  const itemServerWindow = isMcpItem ? getRawPayloadItemFieldWindow(line, 'server') : undefined
  const itemToolWindow = isMcpItem ? getRawPayloadItemFieldWindow(line, 'tool') : undefined
  const compactItemServer = itemServerWindow ? getRawJsonStringField(itemServerWindow, 'server') : undefined
  const compactItemTool = itemToolWindow ? getRawJsonStringField(itemToolWindow, 'tool') : undefined
  const compactItem = compactItemType
    ? {
      ...stepItem,
      type: compactItemType,
      ...(compactItemId ? { id: compactItemId } : {}),
      ...(compactItemKind ? { kind: compactItemKind } : {}),
      ...(compactItemAction ? { action: { type: compactItemAction } } : {}),
      ...(compactItemHasResults ? { results: [] } : {}),
      ...(compactItemServer ? { server: compactItemServer } : {}),
      ...(compactItemTool ? { tool: compactItemTool } : {}),
    }
    : undefined
  const isNativeResponseTool = type === 'response_item' && (
    payloadType === 'web_search_call' || payloadType === 'tool_search_call' || payloadType === 'image_generation_call'
  )
  const nativeIdWindow = isNativeResponseTool ? getRawPayloadFieldWindow(line, 'id') : undefined
  const nativeCallIdWindow = isNativeResponseTool ? getRawPayloadFieldWindow(line, 'call_id') : undefined
  const nativeActionWindow = isNativeResponseTool ? getRawPayloadFieldWindow(line, 'action') : undefined
  const nativeStatusWindow = isNativeResponseTool && payloadType === 'web_search_call' ? getRawPayloadFieldWindow(line, 'status', 256) : undefined
  const compactStatus = nativeStatusWindow ? getRawJsonStringField(nativeStatusWindow, 'status') : undefined
  const compactAction = nativeActionWindow ? getRawJsonStringField(nativeActionWindow, 'type') : undefined
  const compactId = nativeIdWindow ? getRawJsonStringField(nativeIdWindow, 'id') : undefined
  const compactCallId = isNativeResponseTool
    ? nativeCallIdWindow ? getRawJsonStringField(nativeCallIdWindow, 'call_id') : undefined
    : getRawJsonStringField(pHead, 'call_id')
  const compactInfo = compactModel || compactModelName || compactLastUsage || compactTotalUsage
    ? { model: compactModel, model_name: compactModelName, last_token_usage: compactLastUsage, total_token_usage: compactTotalUsage }
    : undefined
  const invocation = getRawInvocation(pHead) ?? getRawInvocation(timingTail)
  const payloadStart = getRawPayloadObjectStart(line)

  const ordinalWindow = getRawObjectFieldWindow(line, 0, 'ordinal', 64)
  const ordinal = ordinalWindow ? getRawJsonNumberField(ordinalWindow, 'ordinal') : undefined
  const historyStartWindow = type === 'session_meta' ? getRawPayloadFieldWindow(line, 'subagent_history_start_ordinal', 128) : undefined
  const entry: CodexEntry = {
    type,
    timestamp: getRawJsonStringField(head, 'timestamp'),
    ...(ordinal !== undefined ? { ordinal } : {}),
    payload: {
      ...(type === 'session_meta' ? {
        history_mode: payloadString('history_mode'),
        subagent_history_start_ordinal: historyStartWindow ? getRawJsonNumberField(historyStartWindow, 'subagent_history_start_ordinal') : undefined,
      } : {}),
      type: payloadType,
      id: compactId ?? (type === 'session_meta' ? payloadString('id') : undefined),
      role,
      cwd: payloadString('cwd'),
      model_provider: payloadString('model_provider'),
      originator: payloadString('originator'),
      session_id: payloadString('session_id'),
      forked_from_id: payloadString('forked_from_id'),
      parent_thread_id: type === 'session_meta'
        ? getRawJsonStringField(getRawPayloadFieldWindow(line, 'source') ?? '', 'parent_thread_id')
        : undefined,
      ...(type === 'session_meta' ? {
        thread_source: payloadString('thread_source'),
        cli_version: payloadString('cli_version'),
        ...(rawPayloadFieldIsSet(line, 'history_base') ? { history_base: true } : {}),
        source: { subagent: {
          other: getRawJsonStringField(getRawPayloadFieldWindow(line, 'source') ?? '', 'other'),
          thread_spawn: {
            agent_role: getRawJsonStringField(getRawPayloadFieldWindow(line, 'source') ?? '', 'agent_role'),
            agent_path: getRawJsonStringField(getRawPayloadFieldWindow(line, 'source') ?? '', 'agent_path'),
            agent_nickname: getRawJsonStringField(getRawPayloadFieldWindow(line, 'source') ?? '', 'agent_nickname'),
          },
        } },
        agent_role: payloadString('agent_role'),
        agent_path: payloadString('agent_path'),
        agent_nickname: payloadString('agent_nickname'),
        source_kind: payloadString('source'),
        git: { branch: getRawJsonStringField(getRawPayloadFieldWindow(line, 'git') ?? '', 'branch') },
      } : {}),
      ...(type === 'response_item' && (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output')
        ? { outcome: compactOutputOutcome(line) }
        : {}),
      ...(type === 'event_msg' && payloadType === 'task_complete'
        ? { time_to_first_token_ms: timingNumber('time_to_first_token_ms'), ...compactTaskError(line) }
        : {}),
      ...(type === 'event_msg' && payloadType === 'item_completed' ? {
        started_at_ms: getRawJsonNumberField(getRawPayloadFieldWindow(line, 'started_at_ms', 64) ?? '', 'started_at_ms'),
        completed_at_ms: getRawJsonNumberField(getRawPayloadFieldWindow(line, 'completed_at_ms', 64) ?? '', 'completed_at_ms'),
      } : {}),
      model: compactModel,
      name: payloadString('name'),
      namespace: type === 'response_item' && payloadType === 'function_call'
        ? getRawJsonStringField(getRawPayloadFieldWindow(line, 'namespace') ?? '', 'namespace')
        : undefined,
      toolInput: type === 'response_item' && payloadType === 'custom_tool_call' ? compactToolInput(line) : undefined,
      item: compactItem,
      ...(compactAction ? { action: { type: compactAction } } : {}),
      ...(compactStatus ? { status: compactStatus } : {}),
      ...(type === 'response_item' && payloadType === 'configuration_update'
        ? { reasoning: { effort: getRawJsonStringField(getRawPayloadFieldWindow(line, 'reasoning') ?? '', 'effort') } }
        : {}),
      invocation,
      call_id: compactCallId,
      turn_id: getRawJsonStringField(pHead, 'turn_id'),
      // #1616: oversized thread_settings_applied records (a fat permission
      // profile or plugin list can push them past the buffer threshold) still
      // carry `service_tier` within the first few hundred bytes of the
      // thread_settings object, so the windowed scan reaches it. Scanning
      // inside the payload-depth-1 `thread_settings` window - the session_meta
      // treatment above - keeps this decoder agreeing with the full-JSON path
      // (which reads the nested field) even if a same-name key ever appears in
      // an earlier payload field, and the payload-type guard keeps a
      // coincidental same-name key inside another event's bulk from reading as
      // a tier.
      serviceTier: type === 'event_msg' && payloadType === 'thread_settings_applied'
        ? getRawJsonStringField(getRawPayloadFieldWindow(line, 'thread_settings') ?? '', 'service_tier')
        : undefined,
      // turn_context effort sits at payload depth 1; the type guard keeps a
      // same-name key inside another event's bulk from reading as a level.
      effort: type === 'turn_context' && payloadStart !== undefined
        ? getRawJsonStringFieldAtObject(line, payloadStart, 'effort')
        : undefined,
      // On mcp_tool_call_end a coincidental `duration_ms` inside the large
      // invocation.arguments object can shadow the payload-level duration, so the
      // depth-aware value wins. The naive scan stays as the fallback for
      // task_complete, which records duration_ms at the payload level directly.
      duration_ms: timingDuration ?? timingNumber('duration_ms'),
      started_at: timingNumber('started_at'),
      info: compactInfo,
    },
  }

  if (type === 'response_item' && ((payloadType === 'message' && role === 'user') || payloadType === 'agent_message')) {
    entry.payload!.content = extractJsonTexts(line).map(text => ({ type: 'input_text', text }))
    if (payloadType === 'agent_message') {
      const recipient = getRawJsonStringField(getRawPayloadFieldWindow(line, 'recipient', 600) ?? '', 'recipient')
      if (recipient) entry.payload!.recipient = recipient
    }
  } else if (type === 'response_item' && payloadType === 'message' && role === 'assistant') {
    entry.payload!.content = [{ type: 'output_text', text: 'x'.repeat(Math.min(countFirstJsonText(line), LARGE_TEXT_CAP)) }]
  }

  return entry
}

/// Whether the timestamp burst after a child rollout's meta line is history
/// copied from its parent. A helper spawned without history, and a fork that
/// wrote no copy, open with their own lines, and those must count. A copy
/// opens with the parent's session_meta line (newer builds) or with the
/// parent's own records: the first usage record of the burst is one the
/// parent file holds. A burst with no usage record copied nothing that is
/// priced. A parent with usage records, none before the child started, had
/// none to copy, so the burst is the child's own. Where the parent holds no
/// usage record at all, is missing (it may have been deleted after the child
/// copied it, and its own parent may still be counted), cannot be read now,
/// or the file ends inside the burst, there is nothing to tell by, and the
/// burst stays a copy as before: an undercount at worst, never a double count.
/// `onUndecided` hears when the file ended before the burst could be told,
/// for a caller that must not carry what it counted to the next read.
async function codexBurstIsCopy(path: string, threadId: string, state: CodexForkReplayState, parentIndex: () => Promise<CodexParentReplayIndex | null>, onUndecided?: () => void): Promise<boolean> {
  const burst = { ...state }
  let sawMeta = false
  for await (const raw of readSessionLines(path, undefined, { largeLineAsBuffer: true })) {
    const entry = parseCodexLine(raw)
    if (!entry) continue
    if (!sawMeta) { sawMeta = entry.type === 'session_meta'; continue }
    if (entry.type === 'session_meta') {
      const id = entry.payload?.id ?? entry.payload?.session_id
      if (id && id !== threadId) return true
      continue
    }
    if (!isCodexForkReplay(burst, entry.timestamp)) return false
    const responseId = entry.type === 'token_usage_record' ? entry.payload?.response_id : undefined
    const info = entry.type === 'event_msg' && entry.payload?.type === 'token_count' ? entry.payload.info : undefined
    const identity = typeof responseId === 'string' && responseId ? codexReplayResponseIdentity(responseId)
      : info ? codexReplayUsageIdentity(info)
      : undefined
    if (identity === undefined) continue
    const index = await parentIndex()
    if (!index) return true
    return index.usageIdentities.has(identity)
  }
  onUndecided?.()
  return true
}

async function discoverSessionFile(filePath: string): Promise<SessionSource | null> {
  const s = await stat(filePath).catch(() => null)
  if (!s?.isFile()) return null

  // Fast path: cached results already know the project, so avoid opening the
  // file. This keeps discovery cheap on large session directories.
  const cachedProject = await getCachedCodexProject(filePath)
  if (cachedProject) {
    return { path: filePath, project: cachedProject, provider: 'codex' }
  }

  const { valid, meta } = await isValidCodexSession(filePath)
  if (!valid || !meta) return null

  // Same unchecked-cast caveat as the payload check above: `cwd` is declared
  // `string` but comes straight off JSON.parse. A rollout carrying a number,
  // object or array here would throw out of sanitizeProject, escape
  // discoverSessions, and make safeDiscoverSessions return [] for the WHOLE
  // codex provider — every Codex report reading zero because of one bad file.
  const rawCwd: unknown = meta.payload?.cwd
  const cwd = typeof rawCwd === 'string' && rawCwd ? rawCwd : 'unknown'
  return { path: filePath, project: sanitizeProject(cwd), provider: 'codex' }
}

async function discoverSessionsInDir(codexDir: string): Promise<SessionSource[]> {
  const sources: SessionSource[] = []
  // Codex archives a session by moving it from sessions/YYYY/MM/DD/ to
  // archived_sessions/, keeping the same basename. Deduplicate by basename so
  // a session does not appear twice while it exists in both roots. This avoids
  // reading every file to extract session_id and preserves the cheap cached
  // fast path.
  const seenBasenames = new Set<string>()
  const sessionsDir = join(codexDir, 'sessions')

  const years = (await readdir(sessionsDir).catch(() => [] as string[])).filter(y => /^\d{4}$/.test(y))

  const monthDirs = (await mapWithConcurrency(years, FS_SCAN_CONCURRENCY, async year => {
    const yearDir = join(sessionsDir, year)
    return (await readdir(yearDir).catch(() => [] as string[]))
      .filter(m => /^\d{2}$/.test(m))
      .map(m => join(yearDir, m))
  })).flat()

  const dayDirs = (await mapWithConcurrency(monthDirs, FS_SCAN_CONCURRENCY, async monthDir =>
    (await readdir(monthDir).catch(() => [] as string[]))
      .filter(d => /^\d{2}$/.test(d))
      .map(d => join(monthDir, d)),
  )).flat()

  const dated = (await mapWithConcurrency(dayDirs, FS_SCAN_CONCURRENCY, async dayDir =>
    (await readdir(dayDir).catch(() => [] as string[]))
      .filter(isRolloutFileName)
      .map(f => ({ file: f, path: join(dayDir, f) })),
  )).flat()

  // Codex moves archived sessions into a flat directory. Keep them in usage
  // reports so archiving a conversation does not erase its historical usage.
  // Call-level deduplication (seenKeys) already collapses any remaining
  // archived copies, while basename dedup below prevents double discovery.
  const archivedDir = join(codexDir, 'archived_sessions')
  const archived = (await readdir(archivedDir).catch(() => [] as string[]))
    .filter(isRolloutFileName)
    .map(f => ({ file: f, path: join(archivedDir, f) }))

  // Dedup before the reads so a basename is opened once, and keep the dated
  // pass ahead of the archived one — the same precedence the serial walk had.
  // While Codex compresses a rollout both forms exist briefly; the plain one
  // wins because it may still be growing.
  const candidates: Array<{ file: string; path: string }> = []
  const all = [...dated, ...archived]
  const plain = new Set(all.filter(e => !e.file.endsWith('.zst')).map(e => e.file))
  for (const entry of all) {
    if (seenBasenames.has(entry.file)) continue
    if (entry.file.endsWith('.zst') && plain.has(entry.file.slice(0, -'.zst'.length))) continue
    seenBasenames.add(entry.file)
    candidates.push(entry)
  }
  const discovered = await mapWithConcurrency(candidates, FS_SCAN_CONCURRENCY, c => discoverSessionFile(c.path))
  for (const source of discovered) if (source) sources.push(source)

  return sources
}

// The model fields come off an unchecked JSON.parse cast, so a third-party
// rollout can carry a non-string `model`. It flows straight into calculateCost,
// which calls `.replace()` on it, so pick the first genuine string and never let
// a number/object/array through.
function firstModelString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

function resolveModel(info: CodexEntry['payload'], sessionModel?: string): string {
  return firstModelString(info?.model, info?.model_name, info?.info?.model, info?.info?.model_name, sessionModel) ?? 'gpt-5'
}

/// Whether a `cli_version` such as `0.166.0-alpha.3` is at least major.minor.
function codexBuildAtLeast(version: unknown, major: number, minor: number): boolean {
  if (typeof version !== 'string') return false
  const match = /^(\d+)\.(\d+)\./.exec(version)
  if (!match) return false
  const [maj, min] = [Number(match[1]), Number(match[2])]
  return maj > major || (maj === major && min >= minor)
}

/// A response id names one API response wherever it is recorded: a reviewer's
/// rollout and its parent's both record the reviewer's responses, under keys
/// with different thread prefixes. Every response-keyed call also claims this
/// thread-free alias, so either file counts it once, while the call itself
/// keeps the key 0.9.29 gave it (keys are what sync pushes).
const codexResponseKey = (responseId: string): string => `codex:response:${responseId}`
export function codexDedupAlias(key: string): string | undefined {
  const match = /^codex:([^:]+):response:(.+)$/.exec(key)
  return match && match[1] !== 'response' ? codexResponseKey(match[2]!) : undefined
}

/// Tokens and cost of one response's usage, normalized the way every Codex
/// call is: cached input carved out of input, cache writes billed only where
/// the pricing source publishes a rate, reasoning inside output.
function priceCodexUsage(model: string, timestamp: string, usage: CodexTokenUsage, speed: 'standard' | 'fast') {
  const inputTokens = usage.input_tokens ?? 0
  const cachedInputTokens = usage.cached_input_tokens ?? 0
  const outputTokens = usage.output_tokens ?? 0
  const reasoningTokens = usage.reasoning_output_tokens ?? 0
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
  const cacheWriteInputTokens = Math.max(0, Math.min(usage.cache_write_input_tokens ?? 0, uncachedInputTokens))
  const pricingModel = pricingModelAt(model, timestamp)
  const cacheCreationInputTokens = cacheWriteInputTokens > 0 && getModelCosts(pricingModel)?.cacheWriteCostIsExplicit ? cacheWriteInputTokens : 0
  const billedInputTokens = uncachedInputTokens - cacheCreationInputTokens
  return {
    inputTokens: billedInputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens: cachedInputTokens,
    cachedInputTokens,
    reasoningTokens,
    costUSD: calculateCost(pricingModel, billedInputTokens, billableOutputTokens('codex', outputTokens, reasoningTokens), cacheCreationInputTokens, cachedInputTokens, 0, speed, 0, 'codex'),
  }
}

function isValidCodexTokenUsage(value: unknown): value is CodexTokenUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const usage = value as Record<string, unknown>
  const fields = [
    usage['input_tokens'],
    usage['cached_input_tokens'],
    usage['cache_write_input_tokens'],
    usage['output_tokens'],
    usage['reasoning_output_tokens'],
  ]
  const hasCounter = fields.some(field => typeof field === 'number' && Number.isFinite(field) && field >= 0)
  return hasCounter && fields.every(field =>
    field === undefined || (typeof field === 'number' && Number.isFinite(field) && field >= 0),
  )
}

// Everything the single-pass decode carries across a `task_started` boundary.
// A rollout is append-only, so recording this at such a boundary (where the
// previous task has been flushed to `results` and the per-task accumulators are
// empty) lets a later run restart there and produce byte-identical output
// instead of re-reading the whole file. Every field the loop below reads from a
// PRIOR line must appear here, or a resumed decode silently diverges.
type CodexResumeState = {
  sessionModel?: string
  sessionId: string
  threadId?: string
  sessionCwd?: string
  forkedFromId: string
  /// The thread and session ids dedup keys are built from, as 0.9.29 read
  /// them: from the last session_meta line, copied ones included. Required: a
  /// state without them cannot rebuild the keys, so its file is read whole.
  keyThread: string
  keySessionId: string
  forkReplayState?: CodexForkReplayState
  prevCumulativeTotal: number | null
  /// Counter restarts seen so far; keys a repeated cumulative state after one.
  restartEpoch?: number
  /// Byte-identity of the last token_count info payload (#257 re-emission
  /// collapse). Optional so resume states written before it still decode.
  prevInfoIdentity?: string | null
  /// Newer Codex builds emit one token_usage_record before each token_count
  /// twin. Persist the source handover across append resumes.
  hasTokenUsageRecord?: boolean
  /// #1616: service tier the thread currently runs under
  /// (`thread_settings_applied`), so an append resume keeps pricing Fast
  /// (priority) turns as Fast. Optional so a resume state written before the
  /// field existed still decodes; absent reads as the default (standard) tier.
  serviceTier?: string
  /// Recorded effort of the most recent turn_context, as [turn_id, model,
  /// level] with level null when that context recorded none. Rides the
  /// resume so an appended tail binds effort exactly as a full decode
  /// would. Optional so older resume states still decode (absent reads as
  /// no context, i.e. unrecorded).
  effortContext?: [string | null, string | null, string | null]
  /// Bounded turn_id -> [model, level] map for contexts whose usage records
  /// arrive after later contexts. Optional like effortContext.
  effortContexts?: Record<string, [string | null, string | null]>
  prevInput: number
  prevCached: number
  prevCacheWrite: number
  prevOutput: number
  prevReasoning: number
  pendingTools: string[]
  pendingToolSequence: ToolCall[][]
  /// What each pending tool recorded so far, in the order of pendingTools.
  /// Optional so older states decode (each tool then has recorded nothing).
  pendingToolSteps?: ToolStep[]
  /// Compactions and limit hits not yet stamped on a call. Optional so older
  /// states decode.
  pendingCompactions?: string[]
  pendingLimitHits?: LimitHit[]
  /// From the rollout's own session_meta: its branch, client, helper run id
  /// and helper role. Optional so older states decode.
  gitBranch?: string
  client?: string
  helperRun?: string
  helperRole?: string
  /// Native tool identities make response_item / item_completed mirrors one
  /// attribution after an append resume or a task-boundary checkpoint.
  pendingNativeToolEvents?: CodexPendingNativeToolEvent[]
  nativeToolEventIdentities?: string[]
  /// Web searches not yet priced on a call. Optional so older states decode.
  pendingWebSearches?: number
  /// A paginated helper's copy boundary, whether a line at or past it has been
  /// read, and whether the first turn still waits for its spawn prompt.
  historyStartOrdinal?: number
  historyBoundaryReached?: boolean
  awaitSpawnPrompt?: boolean
  /// A helper with no copy boundary: the address its spawn message goes to
  /// while its first turn still waits for that message ('' when the helper
  /// records no address).
  spawnRecipient?: string
  burstPrompt?: string
  oldPaginatedHelper?: boolean
  /// What titles the rollout's own session: a label for a guardian or helper
  /// run, or that it is an exec run (titled by its first prompt).
  rolloutTitle?: { label?: string; exec?: boolean }
  /// The rollout of a reviewer (guardian) thread, whose responses its parent
  /// may also record. Optional so older states decode.
  reviewerRollout?: boolean
  /// The boundary decides copied lines from the first line on (Codex 0.156+
  /// helpers, whose meta line comes first). Optional so older states decode.
  historyFromStart?: boolean
  /// Parent lines a fork copied in, for the session view, and whether the
  /// copy check was still undecided when that read ended. Optional so older
  /// states decode.
  copiedItems?: number
  copyUndecided?: boolean
  /// Level the latest turn_context recorded, which a successful compaction
  /// restores after a mid-turn update. Optional so older states decode.
  effortBase?: string | null
  /// Optional so a resume state written before skills attribution existed still
  /// decodes (isResumeState does not require it); absent reads as "no skills".
  pendingSkills?: string[]
  pendingUserMessage: string
  /// Length of the last user-role text whatever it holds, which the ping
  /// estimate prices as input. Optional for older states (reads as the length
  /// of pendingUserMessage, which was that text).
  pendingEstChars?: number
  pendingOutputChars: number
  pendingLocAdded: number
  pendingLocRemoved: number
  pendingEditFailed: number
  estCounter: number
  turnCounter: number
  currentTurnId: string
  /// The user-message counter turn every user-role text starts, which a ping
  /// estimate is matched against. Equals currentTurnId when the task has no
  /// id. Optional for older states (reads as currentTurnId).
  legacyTurnId?: string
  /// The running task's turn id as `<session>:<task id>`, absent when the task
  /// has none (older CLIs), whose turns follow the user-message counter.
  taskTurnBase?: string
  /// Prompts typed into the running task after its first turn had a call.
  taskSubTurn?: number
  turnHasCall?: boolean
  turnPromptSeen?: boolean
  taskStartedAt?: number
  // #1088 BUG-1: timestamp of the first request-context event (turn_context,
  // world_state, event_msg/user_message, or response_item/message) seen since
  // the last task_started. Codex fires task_started before it assembles the
  // request, so the gap up to this event is CLI/harness startup, not model
  // wait -- the active window for Tok/s starts here, not at task_started.
  taskActiveStartedAt?: number
}

// The state comes back off our own JSON cache; a truncated or hand-edited file
// must fall back to a full re-parse rather than decode against nonsense.
function isResumeState(value: unknown): value is CodexResumeState {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  const pendingTools = v['pendingTools']
  const pendingToolSequence = v['pendingToolSequence']
  const pendingNativeToolEvents = v['pendingNativeToolEvents']
  const nativeToolEventIdentities = v['nativeToolEventIdentities']
  const validPendingNativeToolEvents = pendingNativeToolEvents === undefined || (
    Array.isArray(pendingNativeToolEvents)
    && Array.isArray(pendingTools)
    && Array.isArray(pendingToolSequence)
    && pendingNativeToolEvents.every(event => {
      if (!event || typeof event !== 'object') return false
      const item = event as Record<string, unknown>
      const toolIndex = item['toolIndex']
      const sequenceIndex = item['sequenceIndex']
      return (item['tool'] === 'WebSearch' || item['tool'] === 'ToolSearch' || item['tool'] === 'ImageGeneration')
        && typeof toolIndex === 'number'
        && Number.isInteger(toolIndex)
        && toolIndex >= 0
        && toolIndex < pendingTools.length
        && pendingTools[toolIndex] === item['tool']
        && typeof sequenceIndex === 'number'
        && Number.isInteger(sequenceIndex)
        && sequenceIndex >= 0
        && sequenceIndex < pendingToolSequence.length
        && Array.isArray(pendingToolSequence[sequenceIndex])
    })
  )
  return typeof v['sessionId'] === 'string'
    && (v['threadId'] === undefined || typeof v['threadId'] === 'string')
    && typeof v['forkedFromId'] === 'string'
    && typeof v['keyThread'] === 'string'
    && typeof v['keySessionId'] === 'string'
    && (v['forkReplayState'] === undefined || isCodexForkReplayState(v['forkReplayState']))
    && (v['prevCumulativeTotal'] === null || typeof v['prevCumulativeTotal'] === 'number')
    && (v['restartEpoch'] === undefined || typeof v['restartEpoch'] === 'number')
    && (v['prevInfoIdentity'] === undefined || v['prevInfoIdentity'] === null || typeof v['prevInfoIdentity'] === 'string')
    && (v['hasTokenUsageRecord'] === undefined || typeof v['hasTokenUsageRecord'] === 'boolean')
    && (v['serviceTier'] === undefined || typeof v['serviceTier'] === 'string')
    && (v['effortContext'] === undefined || (
      Array.isArray(v['effortContext'])
      && v['effortContext'].length === 3
      && v['effortContext'].every(part => part === null || typeof part === 'string')
    ))
    && (v['effortContexts'] === undefined || (
      typeof v['effortContexts'] === 'object'
      && v['effortContexts'] !== null
      && !Array.isArray(v['effortContexts'])
      && Object.values(v['effortContexts'] as Record<string, unknown>).every(pair =>
        Array.isArray(pair)
        && pair.length === 2
        && pair.every(part => part === null || typeof part === 'string'))
    ))
    && typeof v['prevInput'] === 'number'
    && typeof v['prevCached'] === 'number'
    && typeof v['prevCacheWrite'] === 'number'
    && typeof v['prevOutput'] === 'number'
    && typeof v['prevReasoning'] === 'number'
    && Array.isArray(pendingTools)
    && Array.isArray(pendingToolSequence)
    && (v['pendingToolSteps'] === undefined || (Array.isArray(v['pendingToolSteps']) && v['pendingToolSteps'].length === pendingTools.length
      && v['pendingToolSteps'].every(step => !!step && typeof step === 'object' && !Array.isArray(step))))
    && (v['pendingCompactions'] === undefined || (Array.isArray(v['pendingCompactions']) && v['pendingCompactions'].every(stamp => typeof stamp === 'string')))
    && (v['pendingLimitHits'] === undefined || (Array.isArray(v['pendingLimitHits']) && v['pendingLimitHits'].every(hit => !!hit && typeof hit === 'object' && typeof (hit as Record<string, unknown>)['at'] === 'string')))
    && (v['gitBranch'] === undefined || typeof v['gitBranch'] === 'string')
    && (v['client'] === undefined || typeof v['client'] === 'string')
    && (v['helperRun'] === undefined || typeof v['helperRun'] === 'string')
    && (v['helperRole'] === undefined || typeof v['helperRole'] === 'string')
    && validPendingNativeToolEvents
    && (nativeToolEventIdentities === undefined || (Array.isArray(nativeToolEventIdentities) && nativeToolEventIdentities.every(id => typeof id === 'string')))
    && (v['pendingWebSearches'] === undefined || (typeof v['pendingWebSearches'] === 'number' && Number.isInteger(v['pendingWebSearches']) && v['pendingWebSearches'] >= 0))
    && (v['historyStartOrdinal'] === undefined || (typeof v['historyStartOrdinal'] === 'number' && Number.isInteger(v['historyStartOrdinal'])))
    && (v['historyBoundaryReached'] === undefined || typeof v['historyBoundaryReached'] === 'boolean')
    && (v['awaitSpawnPrompt'] === undefined || typeof v['awaitSpawnPrompt'] === 'boolean')
    && (v['spawnRecipient'] === undefined || typeof v['spawnRecipient'] === 'string')
    && (v['burstPrompt'] === undefined || typeof v['burstPrompt'] === 'string')
    && (v['oldPaginatedHelper'] === undefined || typeof v['oldPaginatedHelper'] === 'boolean')
    && (v['rolloutTitle'] === undefined || (!!v['rolloutTitle'] && typeof v['rolloutTitle'] === 'object'))
    && (v['reviewerRollout'] === undefined || typeof v['reviewerRollout'] === 'boolean')
    && (v['historyFromStart'] === undefined || typeof v['historyFromStart'] === 'boolean')
    && (v['copiedItems'] === undefined || (typeof v['copiedItems'] === 'number' && Number.isInteger(v['copiedItems']) && v['copiedItems'] >= 0))
    && (v['copyUndecided'] === undefined || typeof v['copyUndecided'] === 'boolean')
    && (v['effortBase'] === undefined || v['effortBase'] === null || typeof v['effortBase'] === 'string')
    && typeof v['pendingUserMessage'] === 'string'
    && (v['pendingEstChars'] === undefined || typeof v['pendingEstChars'] === 'number')
    && (v['legacyTurnId'] === undefined || typeof v['legacyTurnId'] === 'string')
    && (v['taskTurnBase'] === undefined || typeof v['taskTurnBase'] === 'string')
    && (v['taskSubTurn'] === undefined || typeof v['taskSubTurn'] === 'number')
    && (v['turnHasCall'] === undefined || typeof v['turnHasCall'] === 'boolean')
    && (v['turnPromptSeen'] === undefined || typeof v['turnPromptSeen'] === 'boolean')
    && typeof v['pendingOutputChars'] === 'number'
    && typeof v['pendingLocAdded'] === 'number'
    && typeof v['pendingLocRemoved'] === 'number'
    && typeof v['pendingEditFailed'] === 'number'
    && typeof v['estCounter'] === 'number'
    && typeof v['turnCounter'] === 'number'
    && typeof v['currentTurnId'] === 'string'
}

/// The rate-limit records of a token_count that say a limit was reached: a
/// window at 100% or more, or a reason Codex names.
function codexLimitHits(raw: unknown, at: string | undefined): LimitHit[] {
  if (!at || !raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const limits = raw as Record<string, unknown>
  const hits: LimitHit[] = []
  for (const name of ['primary', 'secondary']) {
    const window = limits[name]
    if (!window || typeof window !== 'object') continue
    const { used_percent: used, window_minutes: minutes } = window as Record<string, unknown>
    if (typeof used === 'number' && used >= 100) hits.push({ at, ...(typeof minutes === 'number' && Number.isFinite(minutes) ? { window: minutes } : {}) })
  }
  const reached = limits['rate_limit_reached_type']
  if (typeof reached === 'string' && reached) hits.push({ at, reached: reached.slice(0, 64) })
  if (limits['spend_control_reached'] === true) hits.push({ at, reached: 'spend_control' })
  return hits
}

const limitHitKey = (hit: LimitHit): string => `${hit.window ?? ''}\0${hit.reached ?? ''}`

/// Add hits to a list, once per window or reason.
function addLimitHits(list: LimitHit[], hits: LimitHit[]): void {
  for (const hit of hits) if (!list.some(seen => limitHitKey(seen) === limitHitKey(hit))) list.push(hit)
}

/// An opaque id for a helper rollout's run: its thread id, hashed.
const codexHelperRunId = (threadId: string): string => createHash('sha256').update(`helper\0${threadId}`).digest('hex').slice(0, 16)

/// A step's exit code: a non-zero one is a failure (for a shell, a non-zero exit).
function applyExitCode(step: ToolStep, tool: string, code: number): void {
  if (!Number.isInteger(code) || code === 0) return
  step.exitCode = code
  step.cause ??= tool === 'Bash' ? 'non-zero exit' : 'failure'
}

/// A completed item's status as a step cause.
function statusCause(status: unknown): ToolStep['cause'] | undefined {
  if (status === 'failed') return 'failure'
  if (status === 'declined') return 'denied'
  return undefined
}

/** What the serial path would have written to the codex cache for one file. */
export type CodexCacheWrite = {
  project: string
  fingerprint: CodexFileFingerprint
  resume?: { offset: number; state: unknown; callCount: number }
}

// When `capture` is passed the parse is a whole-file decode that never touches
// the codex cache: no hit lookup (so no resume), and the entry it would have
// written comes back through `capture` for the caller to install. That is what
// lets a worker thread run this exact decode without owning the cache module's
// per-directory state.
function createParser(source: SessionSource, seenKeys: Set<string>, capture?: { write?: CodexCacheWrite }): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const claimed = (key: string): boolean => {
        const alias = codexDedupAlias(key)
        return seenKeys.has(key) || (alias !== undefined && seenKeys.has(alias))
      }
      const claim = (key: string): void => {
        seenKeys.add(key)
        const alias = codexDedupAlias(key)
        if (alias !== undefined) seenKeys.add(alias)
      }
      const hit = capture ? null : await readCachedCodexResults(source.path)
      if (hit?.kind === 'exact') {
        for (const call of hit.calls) {
          if (claimed(call.deduplicationKey)) continue
          claim(call.deduplicationKey)
          yield call
        }
        return
      }
      const resume = hit && isResumeState(hit.state)
        ? { offset: hit.offset, state: hit.state, calls: hit.calls.slice(0, hit.callCount) }
        : null

      const fp = await fingerprintFile(source.path)
      if (!fp) return

      let sessionModel: string | undefined = resume?.state.sessionModel
      let sessionId = resume?.state.sessionId ?? ''
      let threadId = resume?.state.threadId ?? sessionId
      let sessionCwd: string | undefined = resume?.state.sessionCwd
      let forkedFromId = resume?.state.forkedFromId ?? ''
      let keyThread = resume?.state.keyThread ?? (forkedFromId || threadId)
      let keySessionId = resume?.state.keySessionId ?? sessionId
      let forkReplayState = resume?.state.forkReplayState ? { ...resume.state.forkReplayState } : undefined
      // What the parent rollout recorded before the fork. Usage records use
      // their conservative replay anchor; native items use exact ID membership.
      // Loaded on the first relevant record; null drops the whole replay burst.
      let parentReplay: Set<string> | null | undefined
      let parentNativeReplay: Set<string> | null | undefined
      let parentReplayAnchored = false
      // Paginated helpers name where their own history starts. Codex 0.156+
      // writes it as the ordinal of the first own line, so with the meta line
      // first every line below it is copied. Older builds wrote the line count
      // of the whole file, own calls included: there the field is used only
      // once a line at or past it is read, and the timestamp rule decides
      // before that.
      let historyStartOrdinal: number | undefined = resume?.state.historyStartOrdinal
      let historyFromStart = resume?.state.historyFromStart ?? false
      let sawEntry = resume !== null
      let historyBoundaryReached = resume?.state.historyBoundaryReached ?? false
      let awaitSpawnPrompt = resume?.state.awaitSpawnPrompt ?? false
      let spawnRecipient: string | undefined = resume?.state.spawnRecipient
      // A helper or guardian from a build before 0.156 whose burst the copy
      // check calls copied wrote its task last inside that burst: the burst's
      // last prompt is the task. A burst that is its own needs nothing here.
      let oldPaginatedHelper = resume?.state.oldPaginatedHelper ?? false
      let burstPrompt: string | undefined = resume?.state.burstPrompt
      let rolloutTitle: { label?: string; exec?: boolean } | undefined = resume?.state.rolloutTitle
      let sawSessionMeta = resume !== null && resume.state.sessionId !== ''
      // A reviewer's responses can also reach its parent's rollout; both key
      // them by response id alone so either file counts each one once.
      let reviewerRollout = resume?.state.reviewerRollout ?? false
      // The parent's index, read once per rollout: the copy check at the meta
      // line and the replay masking share it.
      let parentIndexLoad: Promise<CodexParentReplayIndex | null> | undefined
      const parentIndex = (): Promise<CodexParentReplayIndex | null> => parentIndexLoad ??= forkedFromId && forkReplayState
        ? loadCodexParentReplayIndex(source.path, forkedFromId, forkReplayState.startedAtMs)
        : Promise.resolve(null)
      // Parent lines this fork or helper copied in, counted for the session view.
      let copiedItems = resume?.state.copiedItems ?? 0
      // The copy check could not decide yet (the file ended inside the burst).
      // The next read asks it again, for the count only.
      let copyUndecided = false
      const loadParentReplay = async (): Promise<void> => {
        if (parentReplay !== undefined) return
        const index = await parentIndex()
        parentReplay = index?.usageIdentities.size ? index.usageIdentities : null
        parentNativeReplay = index?.nativeIdentities ?? null
      }
      const isParentReplay = async (identity: string | undefined): Promise<boolean> => {
        await loadParentReplay()
        if (!parentReplay || identity === undefined) return true
        if (parentReplay.has(identity)) { parentReplayAnchored = true; return true }
        // A burst that opens with a record the parent lacks was not copied from
        // this parent file; fall back to dropping the burst.
        if (!parentReplayAnchored) { parentReplay = null; return true }
        return false
      }
      const isParentNativeReplay = async (identity: string | undefined): Promise<boolean> => {
        await loadParentReplay()
        // Without a readable parent set or a stable item ID, retain the old
        // burst suppression. A loaded set makes membership an exact decision,
        // independent of whether a token record has anchored the fork yet.
        return !parentNativeReplay || identity === undefined || parentNativeReplay.has(identity)
      }
      // Null sentinel rather than `0` so the FIRST event is never confused
      // with a duplicate. A session that only emits last_token_usage (no
      // total_token_usage) reports cumulativeTotal=0 on every event; with a
      // 0-initialized prev, the first event would have matched and been
      // dropped. Once we've observed any event, we record its cumulative
      // total and dedup on equality regardless of whether it is zero.
      let prevCumulativeTotal: number | null = resume?.state.prevCumulativeTotal ?? null
      let prevInfoIdentity: string | null = resume?.state.prevInfoIdentity ?? null
      let restartEpoch = resume?.state.restartEpoch ?? 0
      let hasTokenUsageRecord = resume?.state.hasTokenUsageRecord ?? false
      // #1616: the service tier `thread_settings_applied` last set. Everything
      // the loop reads from a PRIOR line must ride CodexResumeState, and this
      // one can change mid-file, so a resume that starts after the change must
      // not fall back to standard.
      let serviceTier: string = resume?.state.serviceTier ?? 'default'
      // Recorded effort contexts from turn_context lines: the latest context
      // plus a bounded turn_id map for usage records that arrive after later
      // contexts. Both ride CodexResumeState so an append resume binds the
      // same levels a full decode would.
      let effortContext: [string | null, string | null, string | null] | undefined = resume?.state.effortContext
        ? [...resume.state.effortContext] as [string | null, string | null, string | null]
        : undefined
      let effortBase: string | null = resume?.state.effortBase !== undefined ? resume.state.effortBase : effortContext?.[2] ?? null
      const effortContexts = new Map<string, [string | null, string | null]>(
        resume?.state.effortContexts
          ? Object.entries(resume.state.effortContexts).map(([k, pair]) => [k, [...pair] as [string | null, string | null]])
          : [],
      )
      const effortForTurn = (turnId: string | undefined, model: string): string | undefined => {
        if (turnId) {
          const hit = effortContexts.get(turnId)
          return hit && hit[0] === model ? hit[1] ?? undefined : undefined
        }
        return effortContext && effortContext[1] === model ? effortContext[2] ?? undefined : undefined
      }
      let prevInput = resume?.state.prevInput ?? 0
      let prevCached = resume?.state.prevCached ?? 0
      let prevCacheWrite = resume?.state.prevCacheWrite ?? 0
      let prevOutput = resume?.state.prevOutput ?? 0
      let prevReasoning = resume?.state.prevReasoning ?? 0
      let pendingTools: string[] = resume ? [...resume.state.pendingTools] : []
      let pendingToolSequence: ToolCall[][] = resume ? [...resume.state.pendingToolSequence] : []
      // What each pending tool recorded (pendingTools order): how it ended,
      // when it started, how long it ran, the lines an edit changed.
      let pendingToolSteps: ToolStep[] = resume?.state.pendingToolSteps
        ? resume.state.pendingToolSteps.map(step => ({ ...step }))
        : pendingTools.map(() => ({}))
      const pushTool = (name: string, step: ToolStep = {}): ToolStep => {
        pendingTools.push(name)
        pendingToolSteps.push(step)
        return step
      }
      // The steps of each call this decode made, and the call each step went
      // to. A step's outcome can arrive after its call; it is written there.
      const stepsOf = new WeakMap<ParsedProviderCall, ToolStep[]>()
      const stepOwner = new WeakMap<ToolStep, ParsedProviderCall>()
      // Tool calls of the running task by call id: the tool's name and step.
      // Cleared at each task start, where a resumed decode starts too.
      const stepCalls = new Map<string, { name: string; step?: ToolStep; started?: number; scriptSteps?: ToolStep[]; stdin?: string }>()
      // Commands still running, by the id their stdin writes name.
      const execSessions = new Map<string, ToolStep>()
      // Patches whose lines are counted: a classic patch event and a file
      // change item can record the same one, in either order.
      const countedPatchIds = new Set<string>()
      // Steps of code-mode scripts waiting for the item that completes them,
      // oldest first, one queue per item kind (commands, MCP calls) so an
      // item never scans steps of the other kind.
      type ScriptEntry = { kind: string; step: ToolStep; call?: ToolCall }
      let scriptQueues: Record<'Bash' | 'mcp', { entries: ScriptEntry[]; head: number }> = { Bash: { entries: [], head: 0 }, mcp: { entries: [], head: 0 } }
      // Edit steps of the running task waiting for their file change, oldest
      // first: code-mode edits, and patches made directly. A change whose id
      // names no patch completes the oldest code-mode edit, else the oldest
      // direct patch; a patch completed so is not completed again by its own id.
      let openScriptEdits: ToolStep[] = []
      let openDirectEdits = new Set<ToolStep>()
      const doneEdits = new WeakSet<ToolStep>()
      let pendingCompactions: string[] = resume?.state.pendingCompactions ? [...resume.state.pendingCompactions] : []
      let pendingLimitHits: LimitHit[] = resume?.state.pendingLimitHits ? resume.state.pendingLimitHits.map(hit => ({ ...hit })) : []
      // A compaction writes a `compacted` line and a ContextCompaction item
      // next to each other: one compaction.
      let lastCompaction: { kind: 'line' | 'item'; line: number } | undefined
      let lineNo = 0
      let gitBranch: string | undefined = resume?.state.gitBranch
      let client: string | undefined = resume?.state.client
      let helperRun: string | undefined = resume?.state.helperRun
      let helperRole: string | undefined = resume?.state.helperRole
      const noteCompaction = (kind: 'line' | 'item', timestamp: string | undefined): void => {
        if (lastCompaction && lastCompaction.kind !== kind && lineNo - lastCompaction.line <= 5) {
          lastCompaction = undefined
          return
        }
        lastCompaction = { kind, line: lineNo }
        if (timestamp) pendingCompactions.push(timestamp)
      }
      // A limit hit follows the call it came after; before any call of the
      // task it waits for the next one.
      const noteLimitHits = (hits: LimitHit[]): void => {
        if (hits.length === 0) return
        const target = pendingTaskCalls.at(-1)
        if (target) addLimitHits(target.limitHits ??= [], hits)
        else addLimitHits(pendingLimitHits, hits)
      }
      // Lines an edit changed: on its step, and on the call that holds the
      // step, or the next call while the step waits for one.
      // A change with no step belongs to the task's last call, unless an edit
      // still waits for its call.
      const editOwner = (step: ToolStep | undefined): ParsedProviderCall | undefined =>
        step ? stepOwner.get(step) : pendingTools.includes('Edit') ? undefined : pendingTaskCalls.at(-1)
      const addLines = (step: ToolStep | undefined, lines: CodexFileChangeLines): void => {
        if (step) {
          if (lines.added) step.added = (step.added ?? 0) + lines.added
          if (lines.removed) step.removed = (step.removed ?? 0) + lines.removed
          if (lines.newFiles) step.newFiles = (step.newFiles ?? 0) + lines.newFiles
        }
        const owner = editOwner(step)
        if (owner) {
          if (lines.added) owner.locAdded = (owner.locAdded ?? 0) + lines.added
          if (lines.removed) owner.locRemoved = (owner.locRemoved ?? 0) + lines.removed
        } else {
          pendingLocAdded += lines.added
          pendingLocRemoved += lines.removed
        }
      }
      const addEditFailed = (step: ToolStep | undefined): void => {
        const owner = editOwner(step)
        if (owner) owner.editFailed = (owner.editFailed ?? 0) + 1
        else pendingEditFailed++
      }
      // Fields every call of this rollout carries, and what a new call takes
      // of the pending steps, compactions and limit hits.
      const rolloutFields = (): Partial<ParsedProviderCall> => ({
        ...(gitBranch ? { gitBranch } : {}),
        ...(client ? { client } : {}),
        ...(helperRun ? { helperRun } : {}),
        ...(helperRole ? { subagentTypes: [helperRole] } : {}),
        ...(copiedItems > 0 ? { copiedItems } : {}),
        ...(reviewerRollout ? { reviewer: true } : {}),
      })
      const takePending = (call: ParsedProviderCall): void => {
        stepsOf.set(call, pendingToolSteps)
        for (const step of pendingToolSteps) stepOwner.set(step, call)
        if (pendingCompactions.length > 0) call.compactions = pendingCompactions
        if (pendingLimitHits.length > 0) call.limitHits = pendingLimitHits
        pendingToolSteps = []
        pendingCompactions = []
        pendingLimitHits = []
      }
      // A call's step record, failure count and interrupted flag, and the
      // commands its shell steps ran, once its task is over.
      const finishCall = (call: ParsedProviderCall): void => {
        const steps = stepsOf.get(call)
        if (steps && steps.length === call.tools.length && steps.some(step => Object.keys(step).length > 0)) {
          call.toolSteps = steps
          const failed = steps.filter(step => step.cause && step.cause !== 'interrupted' && step.cause !== 'canceled').length
          if (failed > 0) call.toolErrors = failed
          if (steps.some(step => step.cause === 'interrupted' || step.cause === 'canceled')) call.interrupted = true
        }
        const commands = (call.toolSequence ?? []).flat().flatMap(tool => tool.tool === 'Bash' && tool.command ? extractBashCommands(tool.command) : [])
        if (commands.length > 0) call.bashCommands = commands
      }
      // What a tool's output says about its step. Input written to a running
      // command reports for that command; a script's output speaks for the
      // steps of the script that have no outcome of their own.
      const recordOutput = (tool: { name: string; step?: ToolStep; started?: number; scriptSteps?: ToolStep[]; stdin?: string }, outcome: CodexOutputOutcome, ended: number | undefined): void => {
        if (tool.stdin !== undefined) {
          const target = execSessions.get(tool.stdin)
          if (!target) return
          if (outcome.exitCode !== undefined) {
            applyExitCode(target, 'Bash', outcome.exitCode)
            if (ended !== undefined && target.at !== undefined && ended >= target.at) target.ms = ended - target.at
            execSessions.delete(tool.stdin)
          } else if (outcome.stopped) {
            target.cause ??= outcome.stopped
          }
          return
        }
        if (tool.scriptSteps) {
          if (outcome.stopped) for (const step of tool.scriptSteps) if (!step.cause && step.ms === undefined) step.cause = outcome.stopped
          return
        }
        const step = tool.step
        if (!step) return
        if (step.ms === undefined && ended !== undefined && tool.started !== undefined && ended >= tool.started) step.ms = ended - tool.started
        // Exit codes come from the exec wrapper of Codex's shell and patch
        // tools only; another tool's output may quote one.
        if (outcome.exitCode !== undefined) { if (tool.name === 'Bash' || tool.name === 'Edit') applyExitCode(step, tool.name, outcome.exitCode) }
        else if (outcome.stopped) step.cause ??= outcome.stopped
        else if (outcome.parseFailed) step.cause ??= 'step error'
        else if (outcome.running && tool.name === 'Bash') execSessions.set(outcome.running, step)
      }
      // What a completed tool item records about its step. An item whose id is
      // a direct call's id completes that call's step; any other completes the
      // oldest waiting code-mode step of its kind.
      const recordStepItem = (item: Record<string, unknown>, startedAtMs?: unknown, completedAtMs?: unknown): void => {
        const type = item['type']
        const kind = type === 'CommandExecution' ? 'Bash'
          : type === 'FileChange' ? 'Edit'
            : type === 'McpToolCall' ? 'mcp'
              : type === 'DynamicToolCall' ? 'dynamic' : undefined
        if (!kind) return
        const id = typeof item['id'] === 'string' ? item['id'] : undefined
        const direct = id ? stepCalls.get(id) : undefined
        let step: ToolStep | undefined
        let call: ToolCall | undefined
        let stepName = kind
        if (kind === 'Edit') {
          if (direct?.step && direct.name === 'Edit') {
            step = doneEdits.has(direct.step) ? undefined : direct.step
            openDirectEdits.delete(direct.step)
            if (!step) return
          } else if (!direct) {
            step = openScriptEdits.shift()
            if (!step) {
              step = openDirectEdits.values().next().value
              if (step) openDirectEdits.delete(step)
            }
          }
          if (step) doneEdits.add(step)
        } else if (direct?.step) {
          step = direct.step
          stepName = direct.name
        } else if (!direct && kind !== 'dynamic' && item['source'] !== 'user_shell') {
          // A command the user ran from the prompt is no step of the model's.
          const queue = kind === 'Bash' || kind === 'mcp' ? scriptQueues[kind] : undefined
          const entry = queue ? queue.entries[queue.head] : undefined
          if (queue && entry) {
            ({ step, call } = entry)
            stepName = entry.kind
            queue.head++
          }
        }
        if (kind === 'Edit' && !(id && countedPatchIds.has(id))) {
          if (id) countedPatchIds.add(id)
          const changes = item['changes']
          const lines = item['lines'] as CodexFileChangeLines | undefined
            ?? (changes && typeof changes === 'object' && !Array.isArray(changes) ? codexFileChangeLines(changes) : undefined)
          // Only an applied change wrote lines; a failed one counts as failed.
          if (item['status'] === 'failed') addEditFailed(step)
          else if (lines && (item['status'] === undefined || item['status'] === 'completed')) addLines(step, lines)
        }
        if (!step) return
        // The item's own start and completion times are exact to the ms.
        const ms = typeof startedAtMs === 'number' && typeof completedAtMs === 'number' && startedAtMs > 0 && completedAtMs >= startedAtMs
          ? completedAtMs - startedAtMs
          : codexDurationMs(item['duration'])
        if (ms !== undefined) step.ms = ms
        // A declined command never ran: Codex writes a placeholder exit code.
        const exitCode = item['status'] === 'declined' ? undefined : item['exit_code']
        if (item['status'] === 'declined') step.cause ??= 'denied'
        if (typeof exitCode === 'number') applyExitCode(step, stepName === 'mcp' ? 'failure' : stepName, exitCode)
        const cause = item['success'] === false ? 'failure' : statusCause(item['status'])
        if (cause && !step.cause) step.cause = stepName === 'Bash' && typeof exitCode === 'number' ? 'non-zero exit' : cause
        if (call && kind === 'Bash') {
          const command = codexArgvCommand(item['command'])
          if (command) call.command = command
          const folder = codexFolderPath(item['cwd'])
          if (folder && folder !== sessionCwd) call.cwd = folder
        }
      }
      // Flush the running task's calls: stamps still waiting go to its last call.
      const flushTask = (): void => {
        const last = pendingTaskCalls.at(-1)
        attachPendingNativeToolEvents(last)
        if (last && pendingCompactions.length > 0) { last.compactions = [...(last.compactions ?? []), ...pendingCompactions]; pendingCompactions = [] }
        if (last && pendingLimitHits.length > 0) { addLimitHits(last.limitHits ??= [], pendingLimitHits); pendingLimitHits = [] }
        for (const call of pendingTaskCalls) finishCall(call)
        results.push(...pendingTaskCalls, ...pendingReviewCalls)
        pendingTaskCalls = []
        pendingReviewCalls = []
      }
      let pendingNativeToolEvents: CodexPendingNativeToolEvent[] = resume?.state.pendingNativeToolEvents
        ? resume.state.pendingNativeToolEvents.map(event => ({ ...event }))
        : []
      const nativeToolEventIdentities = new Set(resume?.state.nativeToolEventIdentities ?? [])
      // Searches since the last call, priced on the next one (or, written
      // after a task's last call, on that call).
      let pendingWebSearches = resume?.state.pendingWebSearches ?? 0
      // Searches are priced only where the pricing source publishes a price
      // for the call's model; elsewhere they stay tool use.
      const pricedSearches = (pricingModel: string, searches: number): number =>
        searches > 0 && getModelCosts(pricingModel)?.webSearchCostIsExplicit ? searches : 0
      let afterSearchItem = false
      let pendingSkills: string[] = resume?.state.pendingSkills ? [...resume.state.pendingSkills] : []
      // Attribution names already emitted from a `response_item` tool call.
      // Codex's item model repeats a finished shell command as
      // `item_completed`/`CommandExecution`; a rollout that carries BOTH shapes
      // must attribute the call once, and one that carries ONLY the item must
      // still attribute it. Counting per derived name (not per command text,
      // which the two shapes spell differently - argv array vs plain string)
      // makes repeats of the same call line up one-for-one. The response item is
      // always written first (the model requests the call, the item completes
      // it), so the item side only ever cancels an attribution, never adds a
      // duplicate. Both shapes of one call sit in one task, so the counts
      // start over at each task start, which is also where a resumed parse
      // starts: nothing carries over to save.
      const itemDedup = new Map<string, number>()
      const claimItem = (name: string, viaItem: boolean): boolean => {
        const pending = itemDedup.get(name) ?? 0
        if (!viaItem) { itemDedup.set(name, pending + 1); return true }
        if (pending === 0) return true
        itemDedup.set(name, pending - 1)
        return false
      }
      // The same for an MCP call's `mcp_tool_call_end` event: a call already
      // counted from its request or its item ends with one, and only an end
      // with neither counts on its own.
      const endDedup = new Map<string, number>()
      const claimEnd = (name: string): void => { endDedup.set(name, (endDedup.get(name) ?? 0) + 1) }
      const endIsRepeat = (name: string): boolean => {
        const pending = endDedup.get(name) ?? 0
        if (pending === 0) return false
        endDedup.set(name, pending - 1)
        return true
      }

      /// The single classification pipeline every Codex shell-command shape
      /// feeds (#478): `function_call` arguments, the `exec` custom tool's JS
      /// `input`, and the item model's `CommandExecution` item. It adds MCP and
      /// Skill attribution only - the exec itself is counted as Bash by its
      /// response item, and `viaItem` calls never add a tool of their own, so
      /// call/token/cost totals cannot move.
      const attributeShellCommand = (text: string, viaItem: boolean): void => {
        if (!text) return
        const claim = (name: string): boolean => claimItem(name, viaItem)
        const mcpTool = mcpToolFromShellCommand(text)
        if (mcpTool && claim(mcpTool)) {
          pushTool(mcpTool)
          pendingToolSequence.push([{ tool: mcpTool }])
        }
        const skill = skillFromShellCommand(text)
        if (skill && claim(`skill:${skill}`)) {
          pendingSkills.push(skill)
          pushTool('Skill')
          pendingToolSequence.push([{ tool: 'Skill', file: skill }])
        }
      }

      /// A code-mode `exec` script counts the tools it calls: each shell
      /// command is a Bash call, each patch an Edit of the files it names, each
      /// MCP call that tool and each plan update a TodoWrite. Writing to a
      /// running command adds nothing. A script that calls none of these stays
      /// one Bash call.
      const attributeCodeModeScript = (source: string, started: number | undefined): ToolStep[] => {
        const kinds = codeModeToolCalls(source).map(codeModeToolKind)
        const editCount = kinds.filter(kind => kind === 'Edit').length
        const editFiles = editCount > 0 ? scriptPatchFiles(source, editCount) : []
        let edit = 0
        let counted = false
        const steps: ToolStep[] = []
        for (const kind of kinds) {
          if (kind === null || kind === 'stdin') continue
          counted = true
          const toolStep = pushTool(kind, started !== undefined ? { at: started } : {})
          steps.push(toolStep)
          if (kind === 'Edit') {
            openScriptEdits.push(toolStep)
            const files = editFiles[edit++] ?? []
            if (files.length > 0) {
              for (const file of files) pendingToolSequence.push([{ tool: 'Edit', file }])
              continue
            }
            const step: ToolCall = { tool: 'Edit' }
            pathlessEdits.push({ step, sequence: pendingToolSequence, script: true })
            pendingToolSequence.push([step])
            continue
          }
          if (kind.startsWith('mcp__')) { claimItem(kind, false); claimEnd(kind) }
          const call: ToolCall = { tool: kind }
          if (kind === 'Bash' || kind.startsWith('mcp__')) scriptQueues[kind === 'Bash' ? 'Bash' : 'mcp'].entries.push({ kind, step: toolStep, call })
          pendingToolSequence.push([call])
        }
        if (!counted && !kinds.includes('stdin')) {
          steps.push(pushTool('Bash', started !== undefined ? { at: started } : {}))
          pendingToolSequence.push([{ tool: 'Bash' }])
        }
        return steps
      }

      /// A task that carries its id is one turn. A prompt left over from the
      /// previous task stays as a fallback until this task's own arrives;
      /// wrapper text written before the first task never becomes one.
      // The last user message read before any task id, whole and as typed.
      // When a task follows, its prompt is the typed part only: the same
      // message can carry AGENTS.md or session context first.
      let preTaskMessage: { joined: string; prompt: string } | undefined
      const beginTaskTurn = (taskId: unknown): void => {
        if (typeof taskId === 'string' && taskId && taskId.length <= 512) {
          taskTurnBase = `${sessionId}:${taskId}`
          currentTurnId = taskTurnBase
          taskSubTurn = 0
          turnHasCall = false
          turnPromptSeen = false
          if (preTaskMessage && pendingUserMessage === preTaskMessage.joined) pendingUserMessage = preTaskMessage.prompt
          else if (isCodexWrapperText(pendingUserMessage)) pendingUserMessage = ''
          preTaskMessage = undefined
        } else {
          taskTurnBase = undefined
        }
      }

      // Web search records by identity, so a later record of the same search
      // (a status change, or the item a call record repeats) can settle its
      // price: the latest call status wins, and a completed search is priced
      // once. The latest search item also stands for an id-less mirror.
      const searchEvents = new Map<string, CodexPendingNativeToolEvent>()
      let lastSearchItemEvent: CodexPendingNativeToolEvent | undefined
      const unpriceSearch = (pending: CodexPendingNativeToolEvent | undefined): void => {
        if (!pending?.search || !pendingNativeToolEvents.includes(pending)) return
        delete pending.search
        if (pendingWebSearches > 0) pendingWebSearches--
      }
      const priceSearch = (pending: CodexPendingNativeToolEvent | undefined): void => {
        if (!pending || pending.search || !pendingNativeToolEvents.includes(pending)) return
        pending.search = true
        pendingWebSearches++
      }
      const attributeNativeToolEvent = (event: CodexNativeToolEvent): void => {
        if (event.identity && nativeToolEventIdentities.has(event.identity)) {
          // Only a call record carries a status; an item never changes it.
          if (event.completed === true && event.search) priceSearch(searchEvents.get(event.identity))
          else if (event.completed === false) unpriceSearch(searchEvents.get(event.identity))
          return
        }
        if (event.identity) nativeToolEventIdentities.add(event.identity)
        const toolIndex = pendingTools.length
        const sequenceIndex = pendingToolSequence.length
        pushTool(event.tool)
        pendingToolSequence.push([{ tool: event.tool }])
        const pending: CodexPendingNativeToolEvent = { tool: event.tool, toolIndex, sequenceIndex, ...(event.search ? { search: true as const } : {}) }
        pendingNativeToolEvents.push(pending)
        if (event.search) pendingWebSearches++
        if (event.tool === 'WebSearch' && event.identity) searchEvents.set(event.identity, pending)
        if (event.searchItem && event.search) lastSearchItemEvent = pending
      }
      let pendingUserMessage = resume?.state.pendingUserMessage ?? ''
      let pendingEstChars = resume?.state.pendingEstChars ?? pendingUserMessage.length
      let pendingOutputChars = resume?.state.pendingOutputChars ?? 0
      // Rich-session-capture: edit LOC deltas and failed-patch count accumulated
      // across a turn's patch_apply_end events, flushed onto the turn's call.
      let pendingLocAdded = resume?.state.pendingLocAdded ?? 0
      let pendingLocRemoved = resume?.state.pendingLocRemoved ?? 0
      let pendingEditFailed = resume?.state.pendingEditFailed ?? 0
      let estCounter = resume?.state.estCounter ?? 0
      let turnCounter = resume?.state.turnCounter ?? 0
      let currentTurnId = resume?.state.currentTurnId ?? `${sessionId}:t0`
      let legacyTurnId = resume?.state.legacyTurnId ?? currentTurnId
      // Turns by task id: a task is a turn, and a prompt typed while it runs
      // (after its turn already has a call) starts the next one.
      let taskTurnBase: string | undefined = resume?.state.taskTurnBase
      let taskSubTurn = resume?.state.taskSubTurn ?? 0
      let turnHasCall = resume?.state.turnHasCall ?? false
      let turnPromptSeen = resume?.state.turnPromptSeen ?? false
      // What a ping estimate was made from: the counter turn it is replaced
      // within and the prompt length it priced. Kept off the call so turns
      // and prompts can follow task ids without moving an estimate.
      const estimateBasis = new WeakMap<ParsedProviderCall, { turn: string; chars: number }>()
      // Edits inside a script whose patch is built at run time name no file;
      // the file-change items that follow give it, oldest edit first. Items of
      // a direct apply_patch carry its call id and are left alone.
      let pathlessEdits: Array<{ step: ToolCall; sequence: ToolCall[][]; callId?: string; script?: boolean }> = []
      const directEditCallIds = new Set<string>()
      let sawAnyLine = false
      const results: ParsedProviderCall[] = []
      // Calls already decoded before the resume boundary. They pass through the
      // same cross-provider dedup a full decode would have applied to them.
      if (resume) {
        for (const call of resume.calls) {
          if (claimed(call.deduplicationKey)) continue
          claim(call.deduplicationKey)
          results.push(call)
        }
      }
      // Calls decoded since the last task_started, held back so task_complete can
      // stamp active/toolWait timing before they are appended to results. Emitting
      // a task only once its timing is known keeps single-pass and split/resume
      // decodes in agreement instead of back-patching already-emitted calls.
      // Bounded by one task's calls; flushed at the next task_started and at EOF.
      let pendingTaskCalls: ParsedProviderCall[] = []
      // Reviewer responses of the open task. They carry no prompt, and a turn
      // takes the prompt of its first call, so they follow the task's own
      // calls. Flushed with them; empty at every resume point.
      let pendingReviewCalls: ParsedProviderCall[] = []
      // Null-info ping estimates. Measured usage later in the same turn and
      // task replaces all of them, so the turn is measured calls only.
      let pingEstimates: ParsedProviderCall[] = []
      let taskGeneratedTokens = 0
      let taskToolIntervals: Array<[number, number]> = []
      let taskStartedAt: number | undefined = resume?.state.taskStartedAt
      let taskActiveStartedAt: number | undefined = resume?.state.taskActiveStartedAt
      const openToolStarts = new Map<string, number>()

      // Tool items can be serialized after their response's usage record. Keep
      // normal forward attribution as the first choice, but attach any still
      // pending native items to the last call in this task before it is flushed.
      // The parallel indexes let this move just the native items without
      // disturbing other pending tool attribution across a resume boundary.
      const attachPendingNativeToolEvents = (target: ParsedProviderCall | undefined): void => {
        if (!target || pendingNativeToolEvents.length === 0) return
        const ordered = [...pendingNativeToolEvents].sort((a, b) => a.sequenceIndex - b.sequenceIndex)
        const searches = Math.min(pendingWebSearches, ordered.filter(event => event.search).length)
        if (searches > 0) {
          pendingWebSearches -= searches
          const priced = pricedSearches(pricingModelAt(target.model, target.timestamp), searches)
          if (priced > 0) {
            target.webSearchRequests += priced
            target.costUSD += calculateCost(pricingModelAt(target.model, target.timestamp), 0, 0, 0, 0, priced, target.speed, 0, 'codex')
          }
        }
        target.tools.push(...ordered.map(event => event.tool))
        stepsOf.get(target)?.push(...ordered.map(() => ({})))
        target.toolSequence = [
          ...(target.toolSequence ?? []),
          ...ordered.map(event => [{ tool: event.tool }]),
        ]
        for (const event of [...pendingNativeToolEvents].sort((a, b) => b.toolIndex - a.toolIndex)) {
          pendingTools.splice(event.toolIndex, 1)
          pendingToolSteps.splice(event.toolIndex, 1)
        }
        for (const event of [...pendingNativeToolEvents].sort((a, b) => b.sequenceIndex - a.sequenceIndex)) {
          pendingToolSequence.splice(event.sequenceIndex, 1)
        }
        pendingNativeToolEvents = []
      }

      const accountUsage = (entry: CodexEntry, usage: CodexTokenUsage, dedupKey: string): void => {
        const inputTokens = usage.input_tokens ?? 0
        const cachedInputTokens = usage.cached_input_tokens ?? 0
        const cacheWriteTokens = usage.cache_write_input_tokens ?? 0
        const outputTokens = usage.output_tokens ?? 0
        const reasoningTokens = usage.reasoning_output_tokens ?? 0
        const totalTokens = inputTokens + cachedInputTokens + outputTokens + reasoningTokens
        // A record with empty counters prices nothing, even when the running
        // total jumped past it. Codex writes one after it recounts the context
        // (compaction, a cut of the history) and when the context window
        // overflows. On real rollouts every jump of the first kind comes at a
        // turn start, before any response, and equals the usage of turns cut
        // from this file that another rollout still holds (the parent's calls
        // after a fork point, or the fork taken before a cut), so pricing it
        // would count those calls twice. An overflow resets the total.
        if (totalTokens === 0) return

        const ests = pingEstimates.filter(est => estimateBasis.get(est)?.turn === legacyTurnId && pendingTaskCalls.includes(est))
        pingEstimates = []
        if (ests.length > 0) {
          pendingTaskCalls = pendingTaskCalls.filter(call => !ests.includes(call))
          for (const est of ests) taskGeneratedTokens -= est.outputTokens
          pendingTools = [...ests.flatMap(est => est.tools), ...pendingTools]
          const estSteps = ests.flatMap(est => stepsOf.get(est) ?? est.tools.map(() => ({})))
          for (const step of estSteps) stepOwner.delete(step)
          pendingToolSteps = [...estSteps, ...pendingToolSteps]
          pendingCompactions = [...ests.flatMap(est => est.compactions ?? []), ...pendingCompactions]
          addLimitHits(pendingLimitHits, ests.flatMap(est => est.limitHits ?? []))
          pendingToolSequence = [...ests.flatMap(est => est.toolSequence ?? []), ...pendingToolSequence]
          pendingSkills = [...ests.flatMap(est => est.skills ?? []), ...pendingSkills]
          pendingUserMessage = ests.find(est => est.userMessage)?.userMessage || pendingUserMessage
          const restored = ests.find(est => (estimateBasis.get(est)?.chars ?? 0) > 0)
          if (restored) pendingEstChars = estimateBasis.get(restored)!.chars
          for (const est of ests) {
            pendingLocAdded += est.locAdded ?? 0
            pendingLocRemoved += est.locRemoved ?? 0
            pendingEditFailed += est.editFailed ?? 0
            pendingWebSearches += est.webSearchRequests
          }
        }
        if (claimed(dedupKey)) {
          // The response was counted from another rollout, with the searches
          // that led to it. They leave with it, or the next new call of this
          // file would price them a second time.
          pendingWebSearches = 0
          pendingNativeToolEvents = pendingNativeToolEvents.filter(event => event.tool !== 'WebSearch')
          return
        }

        // OpenAI includes cached tokens inside input_tokens; Anthropic does not.
        // Normalize to Anthropic semantics: inputTokens = non-cached only.
        const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)

        // Cache writes are carved out of the uncached input, never added to
        // it: clamp so a malformed or lagging count can never drive the plain
        // input bucket negative.
        const cacheWriteInputTokens = Math.max(0, Math.min(cacheWriteTokens, uncachedInputTokens))

        const model = resolveModel(entry.payload, sessionModel)
        const recordedEffort = effortForTurn(entry.payload?.turn_id, model)
        const timestamp = entry.timestamp ?? ''
        const pricingModel = pricingModelAt(model, timestamp)
        // Only move tokens into the cache-write bucket when the pricing
        // source publishes a real cache-write rate for this model (gpt-5.6+)
        // charges 1.25x input; otherwise don't invent an unbilled surcharge.
        const billedCacheWriteTokens = cacheWriteInputTokens > 0 && getModelCosts(pricingModel)?.cacheWriteCostIsExplicit
          ? cacheWriteInputTokens
          : 0
        const billedInputTokens = uncachedInputTokens - billedCacheWriteTokens
        claim(dedupKey)

        // Reasoning tokens are already inside output_tokens, so they are NOT
        // added here. The cache-rehydration twin of this line lives in
        // src/parser.ts (cachedCallToApiCall); both call billableOutputTokens
        // so a fresh parse and a cache read can never price differently.
        // #1616: a turn running under the priority service tier (Codex's Fast
        // speed setting) bills at the priority rates via the fast multiplier.
        const speed = speedForServiceTier(serviceTier)
        const webSearchRequests = pricedSearches(pricingModel, pendingWebSearches)
        const costUSD = calculateCost(
          pricingModel,
          billedInputTokens,
          billableOutputTokens('codex', outputTokens, reasoningTokens),
          billedCacheWriteTokens,
          cachedInputTokens,
          webSearchRequests,
          speed,
          0,
          'codex',
        )

        const call: ParsedProviderCall = {
          provider: 'codex',
          model,
          inputTokens: billedInputTokens,
          outputTokens,
          cacheCreationInputTokens: billedCacheWriteTokens,
          cacheReadInputTokens: cachedInputTokens,
          cachedInputTokens,
          reasoningTokens,
          webSearchRequests,
          costUSD,
          tools: pendingTools,
          bashCommands: [],
          timestamp,
          speed,
          deduplicationKey: dedupKey,
          turnId: currentTurnId,
          toolSequence: pendingToolSequence.length > 0 ? pendingToolSequence : undefined,
          ...(pendingSkills.length > 0 ? { skills: pendingSkills } : {}),
          userMessage: pendingUserMessage,
          sessionId,
          ...(sessionCwd ? { projectPath: sessionCwd, workingDirectory: sessionCwd } : {}),
          ...(pendingLocAdded ? { locAdded: pendingLocAdded } : {}),
          ...(pendingLocRemoved ? { locRemoved: pendingLocRemoved } : {}),
          ...(pendingEditFailed ? { editFailed: pendingEditFailed } : {}),
          ...(model.toLowerCase() === 'gpt-reserve' ? { costIsEstimated: true } : {}),
          ...(recordedEffort ? { effort: recordedEffort } : {}),
          ...rolloutFields(),
        }
        pendingTaskCalls.push(call)
        takePending(call)
        taskGeneratedTokens += billableOutputTokens('codex', outputTokens, reasoningTokens)
        turnHasCall = true
        awaitSpawnPrompt = false
        spawnRecipient = undefined

        pendingTools = []
        pendingToolSequence = []
        pendingNativeToolEvents = []
        pendingWebSearches = 0
        pendingSkills = []
        pendingUserMessage = ''
        pendingEstChars = 0
        pendingOutputChars = 0
        pendingLocAdded = 0
        pendingLocRemoved = 0
        pendingEditFailed = 0
      }

      // Resume point for the NEXT run, refreshed at every task boundary.
      const tracker = { lastCompleteLineOffset: resume?.offset ?? 0 }
      let resumeOffset = resume?.offset ?? 0
      let resumeState: CodexResumeState | null = resume?.state ?? null
      let resumeCallCount = results.length

      // Stream the session file line by line. Heavy Codex sessions can exceed
      // 250 MB on disk; reading the entire file into a string would either hit
      // the readSessionFile cap or push V8 toward its 512 MB string limit
      // after split('\n'). readSessionLines streams raw buffers and hands
      // huge lines to the compact parser without full string conversion.
      // A count kept while the copy check was undecided: the file may tell now.
      // A burst that turns out to be the helper's own copied nothing.
      if (resume?.state.copyUndecided && forkReplayState && copiedItems > 0) {
        const { startedAtMs } = forkReplayState
        let undecided = false
        if (!await codexBurstIsCopy(source.path, threadId, { startedAtMs, lastReplayAtMs: startedAtMs, active: true }, parentIndex, () => { undecided = true })) copiedItems = 0
        copyUndecided = undecided
      }
      for await (const rawLine of readSessionLines(source.path, undefined, {
        largeLineAsBuffer: true,
        byteOffsetTracker: tracker,
        ...(resume ? { startByteOffset: resume.offset } : {}),
      })) {
        sawAnyLine = true
        const entry = parseCodexLine(rawLine)
        if (!entry) continue
        lineNo++
        const firstEntry = !sawEntry
        sawEntry = true

        if (entry.type === 'session_meta') {
          // The first session_meta is the rollout's own. A later one naming
          // another thread is a copy: a fork, sub-agent or reviewer keeps its
          // parent's meta line in the history it copies, and that must not
          // turn the rollout into its parent (a reviewer would key its
          // responses per thread and bill them a second time).
          const metaThreadId = entry.payload?.id ?? entry.payload?.session_id
          // Dedup keys follow every start line, copied ones included, exactly
          // as 0.9.29 read them: a key that moved would be synced again.
          keySessionId = entry.payload?.session_id ?? rolloutStem(basename(source.path))
          keyThread = entry.payload?.forked_from_id
            || entry.payload?.parent_thread_id
            || entry.payload?.source?.subagent?.thread_spawn?.parent_thread_id
            || (entry.payload?.id ?? entry.payload?.session_id ?? keySessionId)
          if (sawSessionMeta && metaThreadId && metaThreadId !== threadId) {
            copiedItems++
            continue
          }
          if (!sawSessionMeta) {
            sawSessionMeta = true
            const start = entry.payload?.subagent_history_start_ordinal
            if (entry.payload?.history_mode === 'paginated' && typeof entry.ordinal === 'number'
              && typeof start === 'number' && Number.isInteger(start) && start > entry.ordinal) {
              historyStartOrdinal = start
              historyFromStart = firstEntry && codexBuildAtLeast(entry.payload.cli_version, 0, 156)
            }
          }
          sessionId = entry.payload?.session_id ?? rolloutStem(basename(source.path))
          reviewerRollout = entry.payload?.thread_source === 'guardian_review' || entry.payload?.source?.subagent?.other === 'guardian'
          // `id` is the thread UUID a fork names in `forked_from_id` (older
          // rollouts carry only `id`). Dedup keys use it so a fork's replayed
          // history collides with the parent's own records.
          threadId = entry.payload?.id ?? entry.payload?.session_id ?? sessionId
          // Guarded for the same reason as discoverSessionFile: parseCodexLine
          // hands back an unchecked JSON.parse cast, and a non-string cwd would
          // ride into projectPath/workingDirectory where the parser's path
          // helpers (normalizeProjectPathKey, resolveCanonicalProjectPath) call
          // string methods on it.
          const rawSessionCwd: unknown = entry.payload?.cwd
          if (typeof rawSessionCwd === 'string' && rawSessionCwd) sessionCwd = rawSessionCwd
          // The branch, the client, and for a helper its role; a helper whose
          // calls Codex files under its parent's session gets an opaque run id.
          const branch = entry.payload?.git?.branch
          gitBranch = typeof branch === 'string' && branch ? branch.slice(0, 256) : undefined
          const originator = entry.payload?.originator
          client = typeof originator === 'string' && originator ? originator.slice(0, 128) : undefined
          const spawn = entry.payload?.source?.subagent?.thread_spawn
          const parentThread = entry.payload?.parent_thread_id || spawn?.parent_thread_id
          const role = [entry.payload?.agent_role, spawn?.agent_role].find((value): value is string => typeof value === 'string' && value.length > 0)
          helperRole = parentThread && role ? role.slice(0, 128) : undefined
          // Filed under another thread's session: its session id is not its own id.
          const folded = typeof entry.payload?.session_id === 'string' && typeof entry.payload?.id === 'string'
            && !!entry.payload.session_id && entry.payload.session_id !== entry.payload.id
          helperRun = (parentThread || reviewerRollout) && folded ? codexHelperRunId(threadId) : undefined
          // A helper with no copy boundary still receives the message that
          // spawned it, addressed to its path.
          const path = [entry.payload?.agent_path, spawn?.agent_path].find((value): value is string => typeof value === 'string' && value.length > 0)
          // Titles for a rollout that is its own session: a guardian or helper
          // label, or an exec run's first prompt. A rollout filed under another
          // session titles nothing.
          const nickname = [entry.payload?.agent_nickname, spawn?.agent_nickname].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim()
          const sourceValue: unknown = entry.payload?.source
          const sourceKind = typeof sourceValue === 'string' ? sourceValue : entry.payload?.source_kind
          const helperLabel = nickname && role ? `${nickname} (${role})` : nickname ?? (parentThread ? role : undefined)
          rolloutTitle = folded ? undefined
            : reviewerRollout ? { label: 'Guardian review' }
              : helperLabel ? { label: helperLabel.slice(0, 200) }
                : sourceKind === 'exec' ? { exec: true } : undefined
          // A boundary from a build before 0.156 is never reached, so it marks
          // nothing either.
          spawnRecipient = parentThread && (historyStartOrdinal === undefined || !historyFromStart) && results.length === 0 && pendingTaskCalls.length === 0 ? (path ?? '') : undefined
          oldPaginatedHelper = (!!parentThread || reviewerRollout) && historyStartOrdinal !== undefined && !historyFromStart
          burstPrompt = undefined
          // Small lines arrive fully parsed (nested `source`), oversized ones
          // through the compact head decoder (flattened `parent_thread_id`).
          forkedFromId = entry.payload?.forked_from_id
            || entry.payload?.parent_thread_id
            || entry.payload?.source?.subagent?.thread_spawn?.parent_thread_id
            || ''
          parentReplay = undefined
          parentNativeReplay = undefined
          parentReplayAnchored = false
          parentIndexLoad = undefined
          if (forkedFromId) {
            forkReplayState = startCodexForkReplay(entry.timestamp)
            // Newer helpers mark the copy by ordinal, and a history base names
            // it; otherwise the burst is a copy only if it opens like one.
            // Read once, at the rollout's own first line.
            if (forkReplayState && firstEntry && !historyFromStart && entry.payload?.history_base == null
              && !await codexBurstIsCopy(source.path, threadId, forkReplayState, parentIndex, () => { copyUndecided = true })) {
              forkReplayState = { ...forkReplayState, active: false }
            }
            // Byte identity only collapses consecutive records inside one
            // stream. A fork's first real no-cumulative request may have the
            // same token breakdown as its last copied parent request.
            prevInfoIdentity = null
          }
          if (typeof entry.payload?.model === 'string') sessionModel = entry.payload.model
          continue
        }

        // #1088 BUG-1: the first request-context event since task_started marks
        // where model-request assembly actually began. Checked before any of
        // these types `continue` below, and unconditionally (like turn_context's
        // model capture above) so a forked replay's own request-context events
        // still mark it before the replay-specific task, tool, message, and usage
        // records are skipped.
        if (taskActiveStartedAt === undefined && (
          entry.type === 'turn_context'
          || entry.type === 'world_state'
          || (entry.type === 'event_msg' && entry.payload?.type === 'user_message')
          || (entry.type === 'response_item' && entry.payload?.type === 'message')
        )) {
          const ctxAt = entry.timestamp ? Date.parse(entry.timestamp) : NaN
          if (Number.isFinite(ctxAt)) taskActiveStartedAt = ctxAt
        }

        // From the first line at or past a paginated helper's boundary on,
        // every line is its own: the copy ended there, whatever the timestamps.
        const pastHistoryBoundary = historyStartOrdinal !== undefined && typeof entry.ordinal === 'number' && entry.ordinal >= historyStartOrdinal
        if (pastHistoryBoundary && !historyBoundaryReached) {
          historyBoundaryReached = true
          awaitSpawnPrompt = true
          if (forkReplayState) forkReplayState = { ...forkReplayState, active: false }
        }
        const isForkReplay = pastHistoryBoundary ? false
          : historyFromStart && typeof entry.ordinal === 'number' ? true
          : isCodexForkReplay(forkReplayState, entry.timestamp)
        if (isForkReplay) copiedItems++
        const nativeEvent = nativeToolEvent(entry)
        // Codex builds of May 2026 follow each item_completed WebSearch with an
        // id-less web_search_call repeating its action: the same search.
        const searchMirror = afterSearchItem && entry.type === 'response_item' && nativeEvent?.tool === 'WebSearch' && !nativeEvent.identity
        afterSearchItem = entry.type === 'event_msg' && nativeEvent?.tool === 'WebSearch'
        if (searchMirror) {
          if (nativeEvent.completed === false) unpriceSearch(lastSearchItemEvent)
          continue
        }

        if (burstPrompt !== undefined && !isForkReplay) {
          if (!turnHasCall && !turnPromptSeen) {
            pendingUserMessage = burstPrompt
            turnPromptSeen = true
          }
          burstPrompt = undefined
        }

        if (nativeEvent && isForkReplay && await isParentNativeReplay(nativeEvent.identity)) continue

        if (entry.type === 'turn_context' && typeof entry.payload?.model === 'string') {
          sessionModel = entry.payload.model
          // Record the turn's effort evidence. A context with no usable
          // level clears the active setting rather than carrying an older
          // one forward.
          const ctxTurnId = typeof entry.payload.turn_id === 'string' && entry.payload.turn_id && entry.payload.turn_id.length <= 512 ? entry.payload.turn_id : null
          const ctxLevel = codexRecordedEffort(entry.payload) ?? null
          effortContext = [ctxTurnId, entry.payload.model, ctxLevel]
          effortBase = ctxLevel
          if (ctxTurnId) {
            effortContexts.delete(ctxTurnId)
            effortContexts.set(ctxTurnId, [entry.payload.model, ctxLevel])
            while (effortContexts.size > 32) {
              const oldest = effortContexts.keys().next().value
              if (oldest === undefined) break
              effortContexts.delete(oldest)
            }
          }
          continue
        }

        // A reasoning effort chosen mid-turn applies to the calls after it, in
        // the turn the latest context opened, until the next update or a
        // successful compaction. An update naming no known level leaves the
        // level as it was; one copied with a parent's history is the parent's.
        if (entry.type === 'response_item' && entry.payload?.type === 'configuration_update') {
          if (isForkReplay) continue
          const effort = entry.payload.reasoning?.effort
          const level = typeof effort === 'string' ? codexRecordedEffort({ effort }) : undefined
          if (level) {
            const [ctxTurnId, ctxModel] = effortContext ?? [null, sessionModel ?? null]
            effortContext = [ctxTurnId, ctxModel, level]
            if (ctxTurnId && ctxModel !== null) effortContexts.set(ctxTurnId, [ctxModel, level])
          }
          continue
        }

        // A successful compaction retires mid-turn updates: the next requests
        // run at the level the step itself selected, which its context records.
        if (entry.type === 'compacted') {
          if (!isForkReplay) noteCompaction('line', entry.timestamp)
          if (!isForkReplay && effortContext) {
            const [ctxTurnId, ctxModel] = effortContext
            effortContext = [ctxTurnId, ctxModel, effortBase]
            if (ctxTurnId && ctxModel !== null && effortContexts.has(ctxTurnId)) effortContexts.set(ctxTurnId, [ctxModel, effortBase])
          }
          continue
        }

        // #1616: Codex's Fast speed setting bills through OpenAI's priority
        // service tier, which the rollout records per THREAD SETTINGS change
        // (event_msg/thread_settings_applied), never per call. The setting
        // covers every turn after it in file order, so track the latest value;
        // a settings event with no `service_tier` (older builds never wrote
        // one) reads as the default tier. Deliberately NOT skipped during a
        // fork replay: the replayed parent events carry the setting the fork
        // inherited, so tracking them keeps the fork's first own turn on the
        // parent's tier.
        if (entry.type === 'event_msg' && entry.payload?.type === 'thread_settings_applied') {
          serviceTier = entry.payload.serviceTier ?? 'default'
          continue
        }

        // A helper's own first task can start within the copied history's
        // timestamp burst. Its id still names the turn its calls belong to;
        // an earlier copied task is overtaken by the next one.
        if (isForkReplay && entry.type === 'event_msg' && entry.payload?.type === 'task_started') {
          beginTaskTurn(entry.payload.turn_id)
          continue
        }

        if (isForkReplay && (
          entry.payload?.type === 'task_complete' ||
          entry.payload?.type === 'function_call' ||
          entry.payload?.type === 'function_call_output' ||
          entry.payload?.type === 'custom_tool_call' ||
          entry.payload?.type === 'custom_tool_call_output' ||
          entry.payload?.type === 'mcp_tool_call_end' ||
          (entry.payload?.type === 'item_completed' && !nativeEvent) ||
          entry.payload?.type === 'patch_apply_end'
        )) continue

        if (isForkReplay && entry.type === 'response_item' && entry.payload?.type === 'message') {
          if (oldPaginatedHelper && entry.payload.role === 'user') {
            const prompt = codexPromptText(normalizeContentBlocks(entry.payload.content)
              .filter(c => c.type === 'input_text')
              .map(c => c.text ?? '')
              .filter(Boolean)).slice(0, 500).trim()
            if (prompt) burstPrompt = prompt
          }
          continue
        }
        if (isForkReplay && entry.type === 'event_msg' && entry.payload?.type === 'token_count'
          && await isParentReplay(entry.payload.info ? codexReplayUsageIdentity(entry.payload.info) : undefined)) {
          const info = entry.payload.info
          if (info) {
            const total = info.total_token_usage
            const reportsCumulative = typeof total?.total_tokens === 'number'
              && Number.isFinite(total.total_tokens)
              && total.total_tokens >= 0
            if (reportsCumulative) prevInfoIdentity = JSON.stringify(info)
            if (total) {
              const cumulativeTotal = total.total_tokens ?? 0
              prevCumulativeTotal = reportsCumulative ? cumulativeTotal : null
              prevInput = total.input_tokens ?? prevInput
              prevCached = total.cached_input_tokens ?? prevCached
              prevCacheWrite = total.cache_write_input_tokens ?? prevCacheWrite
              prevOutput = total.output_tokens ?? prevOutput
              prevReasoning = total.reasoning_output_tokens ?? prevReasoning
            } else {
              prevCumulativeTotal = null
            }
          }
          // A replay's prompt and response text is historical context. Keep it
          // out of the fallback character estimate for the first real turn.
          pendingUserMessage = ''
          pendingEstChars = 0
          pendingOutputChars = 0
          continue
        }

        if (entry.type === 'event_msg' && entry.payload?.type === 'task_started') {
          // Emit the previous task. If it never reached task_complete its timing
          // fields simply stay unset, matching the un-buffered behaviour.
          flushTask()
          pingEstimates = []
          taskGeneratedTokens = 0
          taskToolIntervals = []
          const startedAt = entry.timestamp ? Date.parse(entry.timestamp) : NaN
          taskStartedAt = Number.isFinite(startedAt) ? startedAt : undefined
          taskActiveStartedAt = undefined
          openToolStarts.clear()
          stepCalls.clear()
          execSessions.clear()
          countedPatchIds.clear()
          scriptQueues = { Bash: { entries: [], head: 0 }, mcp: { entries: [], head: 0 } }
          openScriptEdits = []
          openDirectEdits = new Set()
          pathlessEdits = []
          directEditCallIds.clear()
          itemDedup.clear()
          endDedup.clear()
          beginTaskTurn(entry.payload.turn_id)
          // Everything decoded so far is now in `results` and the per-task
          // accumulators are empty: a clean restart point for an appended tail.
          resumeOffset = tracker.lastCompleteLineOffset
          resumeCallCount = results.length
          resumeState = {
            ...(sessionModel !== undefined ? { sessionModel } : {}),
            sessionId,
            threadId,
            ...(sessionCwd !== undefined ? { sessionCwd } : {}),
            forkedFromId,
            keyThread,
            keySessionId,
            ...(forkReplayState ? { forkReplayState: { ...forkReplayState } } : {}),
            prevCumulativeTotal,
            restartEpoch,
            prevInfoIdentity,
            hasTokenUsageRecord,
            serviceTier,
            ...(effortContext ? { effortContext: [...effortContext] as [string | null, string | null, string | null] } : {}),
            ...(effortContexts.size > 0 ? { effortContexts: Object.fromEntries([...effortContexts].map(([k, pair]) => [k, [...pair]])) } : {}),
            prevInput,
            prevCached,
            prevCacheWrite,
            prevOutput,
            prevReasoning,
            pendingTools: [...pendingTools],
            pendingToolSequence: [...pendingToolSequence],
            pendingToolSteps: pendingToolSteps.map(step => ({ ...step })),
            ...(pendingCompactions.length > 0 ? { pendingCompactions: [...pendingCompactions] } : {}),
            ...(pendingLimitHits.length > 0 ? { pendingLimitHits: pendingLimitHits.map(hit => ({ ...hit })) } : {}),
            ...(gitBranch !== undefined ? { gitBranch } : {}),
            ...(client !== undefined ? { client } : {}),
            ...(helperRun !== undefined ? { helperRun } : {}),
            ...(helperRole !== undefined ? { helperRole } : {}),
            pendingNativeToolEvents: pendingNativeToolEvents.map(event => ({ ...event })),
            nativeToolEventIdentities: [...nativeToolEventIdentities],
            ...(pendingWebSearches > 0 ? { pendingWebSearches } : {}),
            ...(historyStartOrdinal !== undefined ? { historyStartOrdinal, historyBoundaryReached, awaitSpawnPrompt } : {}),
            ...(spawnRecipient !== undefined ? { spawnRecipient } : {}),
            ...(oldPaginatedHelper ? { oldPaginatedHelper } : {}),
            ...(burstPrompt !== undefined ? { burstPrompt } : {}),
            ...(rolloutTitle !== undefined ? { rolloutTitle } : {}),
            ...(reviewerRollout ? { reviewerRollout } : {}),
            ...(historyFromStart ? { historyFromStart } : {}),
            ...(copiedItems > 0 ? { copiedItems } : {}),
            ...(copiedItems > 0 && copyUndecided ? { copyUndecided } : {}),
            ...(effortContext ? { effortBase } : {}),
            pendingSkills: [...pendingSkills],
            pendingUserMessage,
            pendingEstChars,
            pendingOutputChars,
            pendingLocAdded,
            pendingLocRemoved,
            pendingEditFailed,
            estCounter,
            turnCounter,
            currentTurnId,
            legacyTurnId,
            ...(taskTurnBase !== undefined ? { taskTurnBase } : {}),
            taskSubTurn,
            turnHasCall,
            turnPromptSeen,
            ...(taskStartedAt !== undefined ? { taskStartedAt } : {}),
            ...(taskActiveStartedAt !== undefined ? { taskActiveStartedAt } : {}),
          }
          continue
        }

        if (nativeEvent) {
          // Status transitions share an item identity. The first observed
          // record proves tool activity even when the rollout ends before its
          // completed status; mirrors from the item model are ignored by id.
          // A search copied with a parent's history was the parent's to pay.
          if (isForkReplay && nativeEvent.search) {
            const { search: _copied, ...unpriced } = nativeEvent
            attributeNativeToolEvent(unpriced)
          } else {
            attributeNativeToolEvent(nativeEvent)
          }
          continue
        }

        if (entry.type === 'response_item' && (entry.payload?.type === 'function_call' || entry.payload?.type === 'custom_tool_call')) {
          const rawName = entry.payload.name ?? ''
          const rawArgs = (entry.payload as Record<string, unknown>)['arguments']
          // The model generated this call, so a tool-only turn still has output
          // for the null-ping estimate.
          const rawInput = (entry.payload as Record<string, unknown>)['input']
          pendingOutputChars += rawName.length
            + (typeof rawArgs === 'string' ? rawArgs.length : rawArgs ? JSON.stringify(rawArgs).length : 0)
            + (typeof rawInput === 'string' ? rawInput.length : 0)
          const callId = entry.payload.call_id
          const started = entry.timestamp ? Date.parse(entry.timestamp) : NaN
          if (callId && Number.isFinite(started)) openToolStarts.set(callId, started)
          // An oversized line reaches here through the compact decoder, which
          // carries a custom tool's input separately so the ping estimate
          // above reads the same size it always did.
          const toolInput = typeof rawInput === 'string' ? rawInput : entry.payload.toolInput
          const startedAt = Number.isFinite(started) ? started : undefined
          const args = typeof rawArgs === 'string'
            ? (() => { try { return JSON.parse(rawArgs) as Record<string, unknown> } catch { return null } })()
            : typeof rawArgs === 'object' && rawArgs ? rawArgs as Record<string, unknown> : null
          // Input typed into a running command belongs to that command; its
          // output can say how the command ended.
          if (rawName === 'write_stdin') {
            const stdin = args?.['session_id']
            if (callId && (typeof stdin === 'number' || typeof stdin === 'string')) stepCalls.set(callId, { name: rawName, stdin: String(stdin) })
            continue
          }
          if (rawName === 'exec' && typeof toolInput === 'string') {
            const scriptSteps = attributeCodeModeScript(toolInput, startedAt)
            if (callId) stepCalls.set(callId, { name: rawName, scriptSteps, ...(startedAt !== undefined ? { started: startedAt } : {}) })
            attributeShellCommand(toolInput, false)
            continue
          }
          const mapped = codexToolName(rawName, entry.payload.namespace)
          const step = pushTool(mapped, startedAt !== undefined ? { at: startedAt } : {})
          if (callId) stepCalls.set(callId, { name: mapped, step, ...(startedAt !== undefined ? { started: startedAt } : {}) })
          if (mapped === 'Edit') openDirectEdits.add(step)
          const call: ToolCall = { tool: mapped }
          if (mapped.startsWith('mcp__')) { claimItem(mapped, false); claimEnd(mapped) }
          if (args) {
            const fp = args['file_path'] ?? args['path']
            if (typeof fp === 'string') call.file = fp.slice(0, FILE_PATH_CAP)
            const cmd = args['command'] ?? args['cmd']
            if (typeof cmd === 'string') call.command = cmd.slice(0, BASH_COMMAND_CAP)
            const folder = mapped === 'Bash' ? codexFolderPath(args['workdir']) : undefined
            if (folder && folder !== sessionCwd) call.cwd = folder
            attributeShellCommand(shellCommandText(cmd), false)
          }
          // A `custom_tool_call` has no `arguments`: the shell tool's payload is
          // the `input` program that calls `tools.exec_command({cmd: ...})`. The
          // MCP/skill matchers never saw it, so a CLI-wrapped MCP call or a
          // SKILL.md read made through Codex's custom-tool transport counted only
          // as Bash (#478). Restricted to the shell tool: `apply_patch` is a
          // custom tool too and its `input` is file content, where a documented
          // command would read as a real invocation. `call.command` is
          // deliberately NOT set from it either - that field feeds the retry
          // heuristic's read-shaped-command test, and a JS program is not a
          // shell command.
          if (mapped === 'Bash') {
            const input = (entry.payload as Record<string, unknown>)['input']
            if (typeof input === 'string') attributeShellCommand(input, false)
          }
          if (mapped === 'Edit' && !call.file) {
            const patch = typeof toolInput === 'string' ? toolInput
              : typeof args?.['input'] === 'string' ? args['input']
                : typeof args?.['patch'] === 'string' ? args['patch'] : ''
            const files = patchFilePaths(patch)
            if (files.length > 0) {
              if (callId) directEditCallIds.add(callId)
              for (const file of files) pendingToolSequence.push([{ tool: 'Edit', file }])
              continue
            }
            pathlessEdits.push({ step: call, sequence: pendingToolSequence, ...(callId ? { callId } : {}) })
          }
          pendingToolSequence.push([call])
          continue
        }

        if (entry.type === 'response_item' && (entry.payload?.type === 'function_call_output' || entry.payload?.type === 'custom_tool_call_output')) {
          const callId = entry.payload.call_id
          const ended = entry.timestamp ? Date.parse(entry.timestamp) : NaN
          const started = callId ? openToolStarts.get(callId) : undefined
          if (started !== undefined && Number.isFinite(ended) && ended > started) taskToolIntervals.push([started, ended])
          if (callId) openToolStarts.delete(callId)
          const tool = callId ? stepCalls.get(callId) : undefined
          if (tool) {
            const rawOutput = entry.payload.output
            const outcome = entry.payload.outcome ?? (typeof rawOutput === 'string' ? codexOutputOutcome(rawOutput) : undefined)
            recordOutput(tool, outcome ?? {}, Number.isFinite(ended) ? ended : undefined)
          }
          continue
        }

        // A task the user stopped: its last call was interrupted.
        if (entry.type === 'event_msg' && entry.payload?.type === 'turn_aborted') {
          if (isForkReplay) continue
          const last = pendingTaskCalls.at(-1)
          if (last) last.interrupted = true
          const abortedMs = durationValueMs(entry.payload.duration_ms)
          if (pendingTaskCalls[0] && typeof abortedMs === 'number' && abortedMs >= 0) pendingTaskCalls[0].taskMs = abortedMs
          continue
        }

        if (entry.type === 'event_msg' && entry.payload?.type === 'task_complete') {
          // #1088 BUG-8: task_complete's duration can arrive as {secs,nanos} or
          // a string too (mcp_tool_call_end already tolerates both, below, via
          // this same durationValueMs helper); read it the same permissive way
          // instead of only the plain-number `duration_ms` field.
          const durationMs = durationValueMs(entry.payload.duration_ms) ?? durationValueMs(entry.payload.duration)
          // The task's length and first-token time, on its first call.
          const firstCall = pendingTaskCalls[0]
          if (firstCall && typeof durationMs === 'number' && durationMs >= 0) firstCall.taskMs = durationMs
          const firstToken = entry.payload.time_to_first_token_ms
          if (firstCall && typeof firstToken === 'number' && Number.isFinite(firstToken) && firstToken >= 0) firstCall.firstTokenMs = firstToken
          // A task that ended on an error: its last call is where it stopped.
          const failure = codexErrorFailure((entry.payload as Record<string, unknown>)['error'])
          const lastCall = pendingTaskCalls.at(-1)
          if (failure && lastCall) lastCall.failure = failure
          if (typeof durationMs === 'number' && durationMs > 0 && taskGeneratedTokens > 0 && pendingTaskCalls.length > 0) {
            const completedAt = entry.timestamp ? Date.parse(entry.timestamp) : NaN
            // #1088 BUG-1: Codex fires task_started before it assembles the
            // request, so the gap up to the first request-context event is
            // CLI/harness startup, not model wait. The active window starts
            // there instead of at task_started; task completion (windowEnd,
            // inside mergeToolIntervals) is unchanged.
            const activeWindowStart = taskActiveStartedAt ?? taskStartedAt
            const startupGapMs = activeWindowStart !== undefined && taskStartedAt !== undefined
              ? activeWindowStart - taskStartedAt
              : 0
            const effectiveDurationMs = Math.max(0, durationMs - startupGapMs)
            // #1088 BUG-8: shared with codex-throughput.ts's live estimate
            // instead of a second inline copy of the same clip/merge/cap.
            const toolWaitMs = mergeToolIntervals(taskToolIntervals, effectiveDurationMs, activeWindowStart, Number.isFinite(completedAt) ? completedAt : undefined)
            const activeMs = effectiveDurationMs - toolWaitMs
            if (activeMs <= 0) continue
            for (const call of pendingTaskCalls) {
              // Reasoning is already inside output_tokens (#1075/#1078); the
              // throughput numerator must agree with the cost numerator or
              // Tok/s reads high for reasoning-heavy calls (#1079).
              const generated = billableOutputTokens('codex', call.outputTokens, call.reasoningTokens)
              if (generated <= 0) continue
              call.activeGeneratedTokens = generated
              call.activeDurationMs = activeMs * (generated / taskGeneratedTokens)
              call.toolWaitMs = toolWaitMs * (generated / taskGeneratedTokens)
            }
          }
          continue
        }

        if (entry.type === 'event_msg' && entry.payload?.type === 'patch_apply_end') {
          const patchStep = pushTool('Edit')
          const p = entry.payload as Record<string, unknown>
          const patchId = typeof p['call_id'] === 'string' ? p['call_id'] : undefined
          const counted = patchId !== undefined && countedPatchIds.has(patchId)
          if (patchId !== undefined) countedPatchIds.add(patchId)
          const changes = p['changes']
          const changesObj = typeof changes === 'object' && changes ? changes as Record<string, unknown> : {}
          const filePaths = Object.keys(changesObj)
          // A declined patch never ran. A failed one may have written files
          // before it stopped, so its lines still count.
          const applied = !counted && p['status'] !== 'declined'
          if (filePaths.length > 0) {
            for (const fp of filePaths) {
              pendingToolSequence.push([{ tool: 'Edit', file: fp }])
              const diff = (changesObj[fp] as Record<string, unknown> | undefined)?.['unified_diff']
              const loc = applied ? countUnifiedDiffLoc(diff) : { added: 0, removed: 0 }
              pendingLocAdded += loc.added
              pendingLocRemoved += loc.removed
              if (loc.added) patchStep.added = (patchStep.added ?? 0) + loc.added
              if (loc.removed) patchStep.removed = (patchStep.removed ?? 0) + loc.removed
            }
          } else {
            pendingToolSequence.push([{ tool: 'Edit' }])
          }
          // Only an explicit failure counts; a missing `success` is treated as ok.
          if (p['success'] === false) {
            if (!counted) pendingEditFailed++
            patchStep.cause = 'failure'
          }
          continue
        }

        // Recent Codex emits MCP calls as `event_msg`/`mcp_tool_call_end`
        // instead of a `function_call` response_item, so the call was never
        // attributed. Rebuild the canonical `mcp__<server>__<tool>` name the
        // classifier recognizes.
        if (entry.type === 'event_msg' && entry.payload?.type === 'mcp_tool_call_end') {
          const endedAt = entry.timestamp ? Date.parse(entry.timestamp) : NaN
          const durationMs = entry.payload.duration_ms ?? durationValueMs(entry.payload.duration)
          if (typeof durationMs === 'number' && durationMs > 0 && Number.isFinite(endedAt)) {
            taskToolIntervals.push([endedAt - durationMs, endedAt])
          }
          const inv = (entry.payload as Record<string, unknown>)['invocation'] as Record<string, unknown> | undefined
          const server = typeof inv?.['server'] === 'string' ? inv['server'] as string : ''
          const tool = typeof inv?.['tool'] === 'string' ? inv['tool'] as string : ''
          if (server && tool) {
            const name = `mcp__${server}__${tool}`
            if (!endIsRepeat(name)) {
              claimItem(name, false)
              pushTool(name, typeof durationMs === 'number' && durationMs >= 0 ? { ms: durationMs } : {})
              pendingToolSequence.push([{ tool: name }])
            }
          }
          continue
        }

        // Codex's item model records a finished shell command as
        // `event_msg`/`item_completed` carrying a `CommandExecution` item whose
        // `command` is the argv array (`["/bin/zsh","-lc","..."]`) - a shape the
        // `function_call`-only tool path never reached, so a CLI-wrapped MCP call
        // or a SKILL.md read made under it stayed invisible (#478). Attribution
        // only: the exec's own Bash count comes from its response item, exactly
        // as `exec_command_end` is left alone for the classic transport.
        if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed') {
          const item = (entry.payload as Record<string, unknown>)['item'] as Record<string, unknown> | undefined
          if (item && item['type'] === 'ContextCompaction') noteCompaction('item', entry.timestamp)
          if (item) recordStepItem(item, (entry.payload as Record<string, unknown>)['started_at_ms'], (entry.payload as Record<string, unknown>)['completed_at_ms'])
          if (item && item['type'] === 'CommandExecution') {
            attributeShellCommand(shellCommandText(item['command']), true)
          }
          // The item model repeats each MCP call; one with no call before it
          // still counts.
          if (item && item['type'] === 'McpToolCall') {
            const server = item['server']
            const tool = item['tool']
            if (typeof server === 'string' && server && typeof tool === 'string' && tool) {
              const name = `mcp__${server}__${tool}`
              if (claimItem(name, true)) {
                claimEnd(name)
                const step = pushTool(name)
                const cause = statusCause(item['status'])
                if (cause) step.cause = cause
                const ms = codexDurationMs(item['duration'])
                if (ms !== undefined) step.ms = ms
                pendingToolSequence.push([{ tool: name }])
              }
            }
          }
          if (item && item['type'] === 'FileChange' && pathlessEdits.length > 0) {
            const id = typeof item['id'] === 'string' ? item['id'] : undefined
            const changes = item['changes']
            const files = changes && typeof changes === 'object' && !Array.isArray(changes) ? Object.keys(changes) : []
            if (files.length > 0 && !(id && directEditCallIds.has(id))) {
              let at = id ? pathlessEdits.findIndex(edit => edit.callId === id) : -1
              if (at === -1) at = pathlessEdits.findIndex(edit => edit.script)
              if (at !== -1) {
                const { step, sequence } = pathlessEdits[at]!
                step.file = files[0]
                // One step per file, as a patch that names its files gets.
                const stepAt = sequence.findIndex(group => group.includes(step))
                if (stepAt !== -1 && files.length > 1) {
                  sequence.splice(stepAt + 1, 0, ...files.slice(1).map(file => [{ tool: 'Edit', file }]))
                }
                pathlessEdits.splice(at, 1)
              }
            }
          }
          continue
        }

        // The message that spawned the helper, right past its copy boundary,
        // is its first turn's prompt unless the turn already has one. One
        // addressed to the helper's own path is its task even then: a prompt
        // before it in the turn is history the helper opened with.
        const spawnMessage = entry.type === 'response_item' && entry.payload?.type === 'agent_message' && (awaitSpawnPrompt || (
          spawnRecipient !== undefined && typeof entry.payload.recipient === 'string'
          && (spawnRecipient ? entry.payload.recipient === spawnRecipient : entry.payload.recipient !== '/root')))
        if (spawnMessage) {
          const addressed = !!spawnRecipient
          awaitSpawnPrompt = false
          spawnRecipient = undefined
          const texts = normalizeContentBlocks(entry.payload?.content)
            .filter(c => c.type === 'input_text')
            .map(c => c.text ?? '')
            .filter(Boolean)
          const prompt = codexPromptText(texts).slice(0, 500).trim()
          if (prompt && !turnHasCall && (!turnPromptSeen || addressed)) {
            pendingUserMessage = prompt
            turnPromptSeen = true
          }
          continue
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'user') {
          const texts = normalizeContentBlocks(entry.payload.content)
            .filter(c => c.type === 'input_text')
            .map(c => c.text ?? '')
            .filter(Boolean)
          if (texts.length > 0) {
            const joined = texts.join(' ').slice(0, 500)
            pendingEstChars = joined.length
            legacyTurnId = `${sessionId}:t${++turnCounter}`
            if (taskTurnBase === undefined) {
              // No task id: every user-role text starts a turn and is its prompt.
              pendingUserMessage = joined
              preTaskMessage = { joined, prompt: codexPromptText(texts).slice(0, 500) }
              currentTurnId = legacyTurnId
            } else {
              const prompt = codexPromptText(texts).slice(0, 500)
              if (prompt && turnHasCall) {
                currentTurnId = `${taskTurnBase}:${++taskSubTurn}`
                turnHasCall = false
                pendingUserMessage = prompt
                turnPromptSeen = true
              } else if (prompt && !turnPromptSeen) {
                pendingUserMessage = prompt
                turnPromptSeen = true
              }
            }
          }
          continue
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'assistant') {
          const texts = normalizeContentBlocks(entry.payload.content)
            .filter(c => c.type === 'output_text' || c.type === 'text')
            .map(c => c.text ?? '')
          pendingOutputChars += texts.join('').length
          continue
        }

        if (entry.type === 'token_usage_record') {
          // Newer Codex builds write one response-level usage record before its
          // token_count twin. The record survives compaction and interrupted
          // turns, so it becomes the source for this rollout once seen.
          const usage: unknown = entry.payload?.usage
          if (!isValidCodexTokenUsage(usage)) continue
          const responseId = entry.payload?.response_id
          if (isForkReplay && await isParentReplay(typeof responseId === 'string' && responseId ? codexReplayResponseIdentity(responseId) : undefined)) continue
          hasTokenUsageRecord = true

          const dedupKey = typeof responseId === 'string' && responseId
            ? `codex:${keyThread}:response:${responseId}`
            : `codex:usage-record:${JSON.stringify([source.path, tracker.lastCompleteLineOffset])}`
          accountUsage(entry, usage, dedupKey)
          continue
        }

        // Codex 0.178+ writes every response of a reviewer (guardian) into the
        // parent's rollout with the reviewer's model and usage. A review that
        // keeps no rollout of its own leaves only this. It is the reviewer's
        // call, not the parent's: it takes none of the pending tools or prompt.
        if (entry.type === 'event_msg' && entry.payload?.type === 'raw_response_completed') {
          if (isForkReplay) continue
          const guardian = entry.payload.guardian
          const usage: unknown = entry.payload.token_usage
          const responseId = entry.payload.response_id
          const reviewModel = guardian && typeof guardian === 'object' ? guardian.model : undefined
          if (typeof reviewModel !== 'string' || !reviewModel || typeof responseId !== 'string' || !responseId) continue
          if (!isValidCodexTokenUsage(usage)) continue
          // The reviewer names this thread as its parent, so its own rollout
          // keys the response the same way; the alias covers one that did not.
          const dedupKey = `codex:${threadId}:response:${responseId}`
          if (claimed(dedupKey)) continue
          claim(dedupKey)
          const timestamp = entry.timestamp ?? ''
          const priced = priceCodexUsage(reviewModel, timestamp, usage, 'standard')
          pendingReviewCalls.push({
            provider: 'codex',
            model: reviewModel,
            ...priced,
            webSearchRequests: 0,
            tools: [],
            bashCommands: [],
            timestamp,
            speed: 'standard',
            deduplicationKey: dedupKey,
            turnId: currentTurnId,
            userMessage: '',
            sessionId,
            ...(sessionCwd ? { projectPath: sessionCwd, workingDirectory: sessionCwd } : {}),
            ...(gitBranch ? { gitBranch } : {}),
            ...(client ? { client } : {}),
            reviewer: true,
          })
          continue
        }

        if (entry.type === 'event_msg' && entry.payload?.type === 'token_count') {
          if (!isForkReplay) {
            const hits = codexLimitHits(entry.payload.rate_limits, entry.timestamp)
            // In a rollout without response records a token_count with usage is
            // the call itself: its hits go with that call.
            if (!hasTokenUsageRecord && entry.payload.info) addLimitHits(pendingLimitHits, hits)
            else noteLimitHits(hits)
          }
          // Newer rollouts pair each response record with a token_count event.
          // The response record is authoritative; all subsequent twins and
          // re-emissions stay out of usage, while pre-handover legacy events
          // remain counted.
          if (hasTokenUsageRecord) continue
          const info = entry.payload.info
          if (!info) {
            // Codex writes a null-info token_count (a rate-limit snapshot) at
            // turn start, before any output. That is not a request: leave the
            // prompt pending for the measured call that follows. A turn that
            // ends on such a ping with nothing after it priced nothing: no call.
            // After output, the ping estimates the turn until measured usage
            // for it arrives (pingEstimates).
            if (pendingOutputChars === 0) continue
            const estInput = estimateTokensFromChars(pendingEstChars)
            const estOutput = estimateTokensFromChars(pendingOutputChars)
            if (estInput === 0 && estOutput === 0) continue

            const model = sessionModel ?? 'gpt-5'
            const timestamp = entry.timestamp ?? ''
            const dedupKey = `codex:${keySessionId}:${timestamp}:est${estCounter++}`

            if (seenKeys.has(dedupKey)) { pendingTools = []; pendingToolSteps = []; pendingToolSequence = []; pendingNativeToolEvents = []; pendingWebSearches = 0; pendingSkills = []; pendingUserMessage = ''; pendingEstChars = 0; pendingOutputChars = 0; pendingLocAdded = 0; pendingLocRemoved = 0; pendingEditFailed = 0; continue }
            seenKeys.add(dedupKey)

            // An estimated prompt can cross a long-context threshold and tier
            // itself; measured corpora hold no estimated calls that cross. The
            // service tier applies to it exactly as to a measured turn (#1616).
            const speed = speedForServiceTier(serviceTier)
            const webSearchRequests = pricedSearches(pricingModelAt(model, timestamp), pendingWebSearches)
            const costUSD = calculateCost(pricingModelAt(model, timestamp), estInput, estOutput, 0, 0, webSearchRequests, speed, 0, 'codex')

            pendingTaskCalls.push({
              provider: 'codex',
              model,
              inputTokens: estInput,
              outputTokens: estOutput,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              webSearchRequests,
              costUSD,
              costIsEstimated: true,
              tools: pendingTools,
              bashCommands: [],
              timestamp,
              speed,
              deduplicationKey: dedupKey,
              turnId: currentTurnId,
              toolSequence: pendingToolSequence.length > 0 ? pendingToolSequence : undefined,
              ...(pendingSkills.length > 0 ? { skills: pendingSkills } : {}),
              userMessage: pendingUserMessage,
              sessionId,
              ...(sessionCwd ? { projectPath: sessionCwd, workingDirectory: sessionCwd } : {}),
              ...(pendingLocAdded ? { locAdded: pendingLocAdded } : {}),
              ...(pendingLocRemoved ? { locRemoved: pendingLocRemoved } : {}),
              ...(pendingEditFailed ? { editFailed: pendingEditFailed } : {}),
              ...((() => { const effort = effortForTurn(entry.payload?.turn_id, model); return effort ? { effort } : {} })()),
              ...rolloutFields(),
            })
            takePending(pendingTaskCalls.at(-1)!)
            pingEstimates.push(pendingTaskCalls.at(-1)!)
            estimateBasis.set(pendingTaskCalls.at(-1)!, { turn: legacyTurnId, chars: pendingEstChars })
            taskGeneratedTokens += estOutput
            turnHasCall = true
            awaitSpawnPrompt = false
            spawnRecipient = undefined

            pendingTools = []
            pendingToolSequence = []
            pendingNativeToolEvents = []
            pendingWebSearches = 0
            pendingSkills = []
            pendingUserMessage = ''
            pendingEstChars = 0
            pendingOutputChars = 0
            pendingLocAdded = 0
            pendingLocRemoved = 0
            pendingEditFailed = 0
            continue
          }

          const cumulativeTotal = info.total_token_usage?.total_tokens ?? 0
          // Missing/null/partial cumulative data is not a repeated zero total.
          const reportsCumulative = typeof info.total_token_usage?.total_tokens === 'number'
            && Number.isFinite(info.total_token_usage.total_tokens)
            && info.total_token_usage.total_tokens >= 0
          // #257 regression half: a byte-identical consecutive record is a
          // re-emission of the same token_count event, never a new request.
          // This collapse applies with or without cumulative totals: measured
          // on public Codex rollouts (codeset-ai/codeset-release-evals,
          // 53 sessions / 1313 token_count events), 603 events are
          // byte-identical repeats of their predecessor, all carrying the
          // same cumulative snapshot. What the missing-cumulative path must
          // preserve is records whose payload DIFFERS (distinct requests).
          const infoIdentity = JSON.stringify(info)
          if (infoIdentity === prevInfoIdentity) continue
          prevInfoIdentity = infoIdentity
          if (reportsCumulative && prevCumulativeTotal !== null && cumulativeTotal === prevCumulativeTotal) continue
          const prevTotal = prevCumulativeTotal
          prevCumulativeTotal = reportsCumulative ? cumulativeTotal : null

          // `last_token_usage` prices the event, not the advance of the total.
          // On real rollouts the two are equal on every advancing event, and
          // nothing in the writer shows a retried response folded into the
          // total without its own event.
          const last = info.last_token_usage
          let inputTokens = 0
          let cachedInputTokens = 0
          let cacheWriteTokens = 0
          let outputTokens = 0
          let reasoningTokens = 0

          if (last) {
            inputTokens = last.input_tokens ?? 0
            cachedInputTokens = last.cached_input_tokens ?? 0
            cacheWriteTokens = last.cache_write_input_tokens ?? 0
            outputTokens = last.output_tokens ?? 0
            reasoningTokens = last.reasoning_output_tokens ?? 0
          } else if (cumulativeTotal > 0) {
            const total = info.total_token_usage
            if (!total) continue
            // A total at most a tenth of the previous one (or, without a
            // previous total, every reported field at most a tenth) is a restart
            // (resume, compaction): every counter, reported or not, starts
            // again from zero. A smaller drop is a correction: a falling field
            // adds nothing. An omitted field is unchanged.
            const counters: Array<[number | undefined, number]> = [
              [total.input_tokens, prevInput], [total.cached_input_tokens, prevCached],
              [total.cache_write_input_tokens, prevCacheWrite], [total.output_tokens, prevOutput],
              [total.reasoning_output_tokens, prevReasoning],
            ]
            const present = counters.filter(([now]) => now !== undefined) as Array<[number, number]>
            const restart = prevTotal !== null
              ? cumulativeTotal * 10 <= prevTotal
              : present.length > 0 && present.every(([now, prev]) => now * 10 <= prev)
            if (restart) { restartEpoch++; prevInput = 0; prevCached = 0; prevCacheWrite = 0; prevOutput = 0; prevReasoning = 0 }
            const since = (now: number | undefined, prev: number) => now === undefined ? 0 : Math.max(0, now - prev)
            inputTokens = since(total.input_tokens, prevInput)
            cachedInputTokens = since(total.cached_input_tokens, prevCached)
            cacheWriteTokens = since(total.cache_write_input_tokens, prevCacheWrite)
            outputTokens = since(total.output_tokens, prevOutput)
            reasoningTokens = since(total.reasoning_output_tokens, prevReasoning)
          }

          // Always advance the prev counters to track the cumulative state.
          // Previously prev was only updated on the fallback branch, so a
          // session with mixed last_token_usage / no-last events would
          // compute the next fallback delta against a stale prev=0 baseline,
          // double-counting the entire cumulative window. The prev value
          // must mirror what cumulative reports regardless of whether this
          // event used `last` or fell back to deltas.
          const total = info.total_token_usage
          if (total) {
            prevInput = total.input_tokens ?? prevInput
            prevCached = total.cached_input_tokens ?? prevCached
            prevCacheWrite = total.cache_write_input_tokens ?? prevCacheWrite
            prevOutput = total.output_tokens ?? prevOutput
            prevReasoning = total.reasoning_output_tokens ?? prevReasoning
          }

          // Forked sessions copy the parent's entire token_count history
          // (re-timestamped), so replays must collide with the parent's events
          // and drop to avoid double-counting -- hence the parent namespace
          // (forkedFromId) and the deliberate omission of the per-session id.
          // But cumulativeTotal alone is too coarse a discriminator: a genuine
          // post-divergence fork event whose running total coincidentally equals
          // some parent total would also collide and be lost (undercount). So we
          // also key on the cumulative token breakdown, which a fork replays
          // verbatim from the parent -- a true replay collides exactly, while
          // genuinely different work at the same total stays distinct. We use the
          // CUMULATIVE figures (not the per-event deltas) on purpose: the deltas
          // are computed against a running `prev` that may start from a replay
          // baseline, so a delta-based key would spuriously diverge on a replay
          // and double-count it.
          // Without cumulative identity, equal usage can be distinct requests.
          // Use the physical record position: stable on cache resume/re-read,
          // but deliberately do not guess cross-file replay identity.
          // Invariant (#1088, restored): anything dropped below is a record
          // that survived both guards -- with cumulative identity it is a
          // strictly-advanced total, so no tokens are lost and no active-time
          // rescaling is needed; without it the record differs in payload
          // from its predecessor and is treated as a distinct request, which
          // deliberately weakens forkedFromId replay protection past the replay
          // burst (accepted trade-off: the alternative collapsed
          // distinct requests wholesale).
          // Two rollouts of one thread at identical cumulative totals are the
          // same calls replayed (resume), so sharing this key is intended. After
          // a counter restart the same totals are new calls: the epoch tells.
          // The prev counters hold the resolved totals (an omitted field reads
          // as unchanged), so omitted and explicit forms share one key.
          const dedupKey = reportsCumulative
            ? `codex:${keyThread}:${cumulativeTotal}:${prevInput}:${prevCached}:${prevOutput}:${prevReasoning}${restartEpoch ? `:r${restartEpoch}` : ''}`
            : `codex:record:${JSON.stringify([source.path, tracker.lastCompleteLineOffset])}`

          accountUsage(entry, {
            input_tokens: inputTokens,
            cached_input_tokens: cachedInputTokens,
            cache_write_input_tokens: cacheWriteTokens,
            output_tokens: outputTokens,
            reasoning_output_tokens: reasoningTokens,
          }, dedupKey)
        }
      }

      // If the stream yielded nothing the file was unreadable, oversized, or
      // empty. Skip cache write so a transient failure can't pin an empty
      // result set against a fingerprint that would otherwise be re-parsed. On a
      // resume the earlier calls are still valid output, so serve them - but
      // still leave the cache entry alone.
      if (!sawAnyLine) {
        if (resume) for (const call of results) yield call
        return
      }

      // Flush the final task, which has no following task_started to trigger it.
      flushTask()
      // The session title the rollout itself gives, on its first call; a
      // resumed decode keeps the one its earlier calls carry.
      if (rolloutTitle && results.length > 0 && !results.some(call => call.sessionTitle)) {
        const prompt = rolloutTitle.exec ? results.find(call => call.userMessage.trim())?.userMessage : undefined
        const title = rolloutTitle.label ?? (prompt ? codexPromptTitle(prompt) : undefined)
        if (title) results[0]!.sessionTitle = title
      }

      // Offsets into decompressed text cannot pass the cache's raw-byte append
      // check, and a compressed rollout is never appended to anyway.
      const resumeWrite = resumeState && !source.path.endsWith('.zst') ? { offset: resumeOffset, state: resumeState, callCount: resumeCallCount } : undefined
      if (capture) {
        capture.write = { project: source.project, fingerprint: fp, ...(resumeWrite ? { resume: resumeWrite } : {}) }
      } else {
        await writeCachedCodexResults(source.path, source.project, results, fp, resumeWrite)
      }

      for (const call of results) {
        yield call
      }
    },
  }
}

export type CodexFullParse = { calls: ParsedProviderCall[]; write?: CodexCacheWrite }

/// Decode one rollout end to end, exactly as the serial path does for a file
/// with no cache entry, without reading or writing the codex cache. `seenKeys`
/// is the dedup set the decode runs against — pass an empty one off-thread and
/// let the caller prove no earlier file claimed any of the keys before
/// installing the result.
export async function parseCodexFileFull(source: SessionSource, seenKeys: Set<string>): Promise<CodexFullParse> {
  const capture: { write?: CodexCacheWrite } = {}
  const calls: ParsedProviderCall[] = []
  for await (const call of createParser(source, seenKeys, capture).parse()) calls.push(call)
  return { calls, ...(capture.write ? { write: capture.write } : {}) }
}

function rootsFor(home: string): ProbeRoot[] {
  return [
    { path: join(home, 'sessions'), label: 'sessions' },
    { path: join(home, 'archived_sessions'), label: 'archived' },
  ]
}

function dropOverlappingNestSources(sources: SessionSource[], billedHome: string): SessionSource[] {
  const billedIds = listRolloutSessionIds(billedHome)
  return sources.filter(source => {
    const id = rolloutFileSessionId(source.path)
    return !(id && billedIds.has(id))
  })
}

export function createCodexProvider(
  codexDir?: string,
  opts?: { primaryDir?: string; launcherRoots?: string[] },
): Provider {
  const dir = getCodexDir(codexDir)
  const primaryDir = opts?.primaryDir ?? defaultBilledCodexHome()
  const launcherRoots = opts?.launcherRoots ?? defaultLauncherRoots()
  // Explicit nest factory whose path is a realpath alias of the billed home:
  // empty so a second factory cannot double-count the same tree. The no-arg
  // singleton must not take this branch — CODEX_HOME may be that alias.
  const duplicateHome =
    codexDir !== undefined &&
    sameCodexHome(dir, primaryDir) &&
    resolve(dir) !== resolve(primaryDir)
  const nestHome = isNestedLauncherCodexHome(dir, { primaryDir, launcherRoots })
  // Production `codex` singleton is createCodexProvider() with no args. When
  // the resolved dir is a launcher nest and ~/.codex is a distinct existing
  // tree, walk BOTH and drop nest sources whose session id is already billed.
  const scanBoth = nestHome && codexDir === undefined
  // Extra WSL homes' ~/.codex (#1059); empty off-win32 and when a caller
  // pinned an explicit dir. Separate Linux trees, so no nest double-count.
  // Resolved lazily: `codex` is built at import and WSL probing spawns wsl.exe.
  const wslCodexDirs = (): string[] =>
    codexDir ? [] : wslHomes().map(home => join(home, '.codex'))

  return {
    name: 'codex',
    displayName: 'Codex',

    modelDisplayName(model: string): string {
      for (const [key, name] of modelDisplayEntries) {
        if (model === key || model.startsWith(key + '-')) return name
      }
      return model
    },

    toolDisplayName(rawTool: string): string {
      return ownValue(toolNameMap, rawTool) ?? rawTool
    },

    // Trees discoverSessions actually walks. Honors CODEX_HOME; when the
    // production singleton scans nest + billed home, both appear here, plus
    // each WSL home's ~/.codex.
    async probeRoots(): Promise<ProbeRoot[]> {
      if (duplicateHome) return []
      const local = scanBoth ? [...rootsFor(primaryDir), ...rootsFor(dir)] : rootsFor(dir)
      return [...local, ...wslCodexDirs().flatMap(rootsFor)]
    },

    async discoverSessions(): Promise<SessionSource[]> {
      // Same physical tree via two factories is complete overlap, not a
      // distinct nest. isNestedLauncherCodexHome is false in that case.
      if (duplicateHome) return []
      forgetMissingCodexRollouts()
      const sources = await discoverSessionsInDir(dir)
      const wslSources = (
        await Promise.all(wslCodexDirs().map(d => discoverSessionsInDir(d)))
      ).flat()
      let local: SessionSource[]
      if (scanBoth) {
        const billed = await discoverSessionsInDir(primaryDir)
        local = [...billed, ...dropOverlappingNestSources(sources, primaryDir)]
      } else if (!nestHome) {
        local = sources
      } else {
        local = dropOverlappingNestSources(sources, primaryDir)
      }
      return [...local, ...wslSources]
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },

    async sessionView(session, stored) {
      return (await import('./codex-session-view.js')).codexSessionWhy(session, stored)
    },
  }
}

export const codex = createCodexProvider()
