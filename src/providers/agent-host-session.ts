import { existsSync, readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join } from 'path'

import { extractBashCommands, printedIds, resultCommitIds, runsGitCommit } from '../bash-utils.js'
import { ownValue } from '../models.js'
import { firstProtoField, parseProtoFields, protoFieldBytes, protoFieldPositiveInteger, protoFieldText, protoTextDecoder, type ProtoField } from '../protobuf.js'
import { blobToText, isSqliteBusyError, openDatabase, type SqliteDatabase } from '../sqlite.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type CallFailure, type SessionLineage, type ToolCall, type ToolStep, type ToolStepCause } from '../types.js'
import type { ParsedProviderCall } from './types.js'

// The agent host (the Grok Build desktop app's background process, which can also
// run the Grok CLI's sessions) keeps one folder per chat, `sessions/<id>/`, with `meta.json`
// and `session.sqlite`. The database is a content-addressed store: a root record
// names the chat's turns, a turn names its prompt and steps by hash, and each of
// those is a protobuf message in a row of its own. Field numbers below are the
// app's own (`agent.v1.*` in its bundle).

export const HOST_SESSION_DB = 'session.sqlite'

/// The keys of calls read from an agent host's store or record, which come with
/// the turns they belong to. A session of older records has none of them.
export const HOST_CALL_KEYS = ['cursor:host:', 'grok:usage:', 'grok:unified:', 'grok:session:', 'grok:turn:', 'grok:copy:']
export const isHostCall = (call: { deduplicationKey: string }) => HOST_CALL_KEYS.some(prefix => call.deduplicationKey.startsWith(prefix))

const BLOB_KEY = 'agentKv:blob:'
const HASH_BYTES = 32
const BLOB_CHUNK = 400
const NO_BYTES = new Uint8Array()

export type HostTool = {
  id?: string
  name: string
  step: ToolStep
  call?: ToolCall
  bash: string[]
  subagentType?: string
  added: number
  removed: number
  prLinks: string[]
  /// Edits: the change as the app recorded it.
  diff?: string
  /// A helper's call that returned before the helper was done.
  background?: true
}

/// One model reply and the tools it called. `ownStart`: `at` is the reply's own
/// recorded start, not a neighbour's time.
export type HostReply = {
  at?: number
  ownStart: boolean
  endAt?: number
  /// What the model wrote: its text and the arguments of its tool calls.
  writtenChars: number
  thinkingChars: number
  tools: HostTool[]
  model?: string
  /// Estimated size of what the model was sent: new to it, and read again from the call before.
  newTokens?: number
  rereadTokens?: number
  /// The first reply written from a summary of the chat instead of the chat itself.
  compacted?: true
}

export type HostTurn = {
  requestId?: string
  runId?: string
  /// Position in the chat, for a turn without a request id.
  index: number
  at?: number
  endAt?: number
  model?: string
  prompt: string
  promptChars: number
  /// The mode it ran in, unless the app's normal one.
  mode?: string
  /// How often the app ran it before it ended.
  attempts: number
  skills: string[]
  replies: HostReply[]
  canceled: boolean
  failure?: CallFailure
  /// It ended before it was done: stopped, cut off or failed.
  stopped: boolean
  /// Taken out of the chat again when an earlier message was edited.
  dropped?: true
}

export type HostSession = {
  id: string
  title?: string
  workspace?: string
  branch?: string
  createdAt?: number
  /// When the chat was copied in from the older store; its earlier turns are there.
  copiedAt?: number
  /// Size of the context at the last model call, in tokens.
  contextTokens: number
  /// How often the context was replaced by a summary.
  compactions: number
  context: HostContext
  goal?: HostGoal
  requested?: { model?: string; effort?: string }
  turns: HostTurn[]
}

/// The context at the last model call, as the app counts it. `parts` add up to
/// `used`; `tools` split its tool definitions. Both are empty in older chats.
export type HostContext = {
  used: number
  limit: number
  parts: Array<{ id: string; label: string; tokens: number }>
  tools: Array<{ label: string; tokens: number }>
}

export type HostGoal = { objective: string; status: 'active' | 'paused' | 'complete' | 'cleared' | 'unknown'; activeMs: number; continuations: number }

type Fields = readonly ProtoField[]

const message = (fields: Fields, number: number): Fields => parseProtoFields(protoFieldBytes(firstProtoField(fields, number)) ?? NO_BYTES)
const has = (fields: Fields, number: number) => firstProtoField(fields, number) !== undefined
const text = (fields: Fields, number: number) => protoFieldText(firstProtoField(fields, number))
const rawText = (fields: Fields, number: number) => protoTextDecoder.decode(protoFieldBytes(firstProtoField(fields, number)) ?? NO_BYTES)
const size = (fields: Fields, number: number) => protoFieldBytes(firstProtoField(fields, number))?.length ?? 0
const flag = (fields: Fields, number: number) => (firstProtoField(fields, number)?.value ?? 0n) !== 0n
const int32 = (fields: Fields, number: number) => {
  const value = firstProtoField(fields, number)?.value
  return value === undefined ? undefined : Number(BigInt.asIntN(32, value))
}
const MAX_DATE_MS = 8.64e15
export const dateMs = (value: unknown) => (typeof value === 'number' && value > 0 && value <= MAX_DATE_MS ? value : undefined)
const time = (fields: Fields, number: number) => dateMs(protoFieldPositiveInteger(firstProtoField(fields, number)))
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

// Tool kinds by their field number in the app's `ToolCall`, under CodeBurn's
// shared name where one exists, else the name the app gives its models. `denied`, `ok` and `timedOut` are the fields of
// the kind's result that mean that; field 1 is success, any other a failure.
type ToolKind = { name: string; ok?: number[]; denied?: number[]; timedOut?: number }
const TOOL_KINDS: Record<number, ToolKind> = {
  1: { name: 'Bash' },
  3: { name: 'Delete', denied: [4, 6] },
  4: { name: 'Glob' },
  5: { name: 'Grep' },
  8: { name: 'Read' },
  9: { name: 'TodoWrite' },
  10: { name: 'TodoRead' },
  12: { name: 'Edit', denied: [3, 4, 6] },
  13: { name: 'LS', denied: [3], timedOut: 4 },
  14: { name: 'ReadLints' },
  15: { name: 'MCP', denied: [3, 4] },
  16: { name: 'SemanticSearch' },
  17: { name: 'CreatePlan', ok: [3] },
  18: { name: 'WebSearch', denied: [3] },
  19: { name: 'Agent' },
  20: { name: 'ListMcpResources', denied: [3] },
  21: { name: 'ReadMcpResource', denied: [3] },
  22: { name: 'ApplyAgentDiff' },
  23: { name: 'AskQuestion', ok: [4], denied: [3] },
  24: { name: 'WebFetch' },
  25: { name: 'SwitchMode', denied: [3] },
  28: { name: 'GenerateImage' },
  29: { name: 'RecordScreen' },
  30: { name: 'ComputerUse' },
  31: { name: 'WriteShellStdin' },
  32: { name: 'Reflect' },
  33: { name: 'SetupVmEnvironment' },
  35: { name: 'StartGrindExecution' },
  36: { name: 'StartGrindPlanning' },
  37: { name: 'WebFetch', denied: [3] },
  38: { name: 'ReportBugfixResults' },
  39: { name: 'AiAttribution' },
  40: { name: 'ManagePullRequest', ok: [4, 5, 6], denied: [3] },
  41: { name: 'McpAuth', denied: [3] },
  42: { name: 'Await', ok: [2, 4] },
  43: { name: 'BlameByFilePath' },
  44: { name: 'GetMcpTools' },
  45: { name: 'ReportBug' },
  46: { name: 'SetActiveBranch' },
  48: { name: 'UpdateCurrentStep' },
  49: { name: 'SendFinalSummary' },
  51: { name: 'ReplaceEnv' },
  52: { name: 'EditPrLabels' },
  53: { name: 'RecordCiInvestigationFindings' },
  55: { name: 'SendMessage' },
  56: { name: 'FetchCloudAgentData' },
  58: { name: 'SendToUser' },
  68: { name: 'ConnectScm', ok: [4], denied: [3] },
  69: { name: 'SearchConversations' },
  70: { name: 'CreateGoal' },
  71: { name: 'UpdateGoal' },
  73: { name: 'GetAgentStatus' },
  74: { name: 'SendToAgent' },
  75: { name: 'ReadAgentTranscript' },
  76: { name: 'CreateAgent' },
  77: { name: 'StopAgent' },
  79: { name: 'WriteCanvas' },
  80: { name: 'ReadCanvas' },
  81: { name: 'GenerateVideo', ok: [1000] },
  82: { name: 'XSearch', denied: [3] },
  83: { name: 'GetPrCodeTour' },
  84: { name: 'UpdatePrCodeTour' },
  85: { name: 'ListTrackedTasks' },
  86: { name: 'CreateTrackedTasks' },
  87: { name: 'UpdateTrackedTasks' },
  88: { name: 'DeleteTrackedTasks' },
  89: { name: 'UpdateTrackedTaskStatuses' },
  90: { name: 'CreateProject' },
  91: { name: 'UpdateTrackedTaskTags' },
  93: { name: 'StopProjectUpdates' },
  94: { name: 'StartProjectUpdates' },
  95: { name: 'ManageAccess' },
  1000: { name: 'Execute', denied: [3] },
}
const MODES: Record<number, string> = { 2: 'ask', 3: 'plan', 4: 'debug', 5: 'triage', 7: 'multitask', 8: 'custom' }
const GOAL_STATUS: Record<number, HostGoal['status']> = { 1: 'active', 2: 'paused', 3: 'complete', 4: 'cleared' }

// A step too large to keep inline: its field 1 names the full step's record.
const TRUNCATED_TOOL = 34
const TOOL_CALL_OWN_FIELDS = new Set([54, 57, 59, 60])

const SUBAGENT_TYPES: Record<number, string> = {
  2: 'computer-use', 4: 'explore', 5: 'media-review', 6: 'bash', 7: 'browser-use', 8: 'shell',
  9: 'vm-setup-helper', 10: 'debug', 11: 'cursor-guide', 12: 'watch-video', 13: 'computer-use-v2',
}
const CUSTOM_SUBAGENT = 3

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g
const prUrls = (value: string) => [...new Set(value.match(PR_URL) ?? [])]

/// What a shell command says beyond its own text: the commits and pull requests its output names.
export function shellDetails(command: string, cwd: string | undefined, stdout: string): Pick<HostTool, 'call' | 'bash' | 'prLinks'> {
  const commits = resultCommitIds({ stdout })
  const printed = runsGitCommit(command) ? printedIds({ stdout }) : []
  return {
    ...(command ? { call: { tool: 'Bash', command, ...(cwd ? { cwd } : {}), ...(commits.length ? { commits } : {}), ...(printed.length ? { printed } : {}) } } : {}),
    bash: extractBashCommands(command),
    prLinks: /\bgh\s+pr\s+create\b/.test(command) ? prUrls(stdout) : [],
  }
}

function shellTool(args: Fields, result: Fields): Omit<HostTool, 'name'> {
  const command = rawText(args, 1).slice(0, BASH_COMMAND_CAP)
  const outcome = has(result, 1) ? message(result, 1) : message(result, 2)
  const cwd = (text(args, 2) ?? text(outcome, 2))?.slice(0, FILE_PATH_CAP)
  const stdout = rawText(outcome, 5) || rawText(outcome, has(result, 1) ? 10 : 9)
  const exitCode = int32(outcome, 3) ?? 0
  const failed = has(result, 2)
  const cause: ToolStepCause | undefined = has(result, 3) ? 'timed out'
    : has(result, 4) || has(result, 7) ? 'denied'
      : has(result, 5) ? 'failure'
        : failed && flag(outcome, 11) ? 'canceled'
          : exitCode !== 0 ? 'non-zero exit'
            : failed ? 'failure' : undefined
  return {
    step: { ...(stdout ? { chars: stdout.length } : {}), ...(cause ? { cause, ...(cause === 'non-zero exit' ? { exitCode } : {}) } : {}) },
    ...shellDetails(command, cwd, stdout),
    added: 0,
    removed: 0,
  }
}

export function diffLines(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

function subagentType(args: Fields): string | undefined {
  const type = message(args, 3)
  const custom = text(message(type, CUSTOM_SUBAGENT), 1)
  if (custom) return custom
  const known = type.find(field => ownValue(SUBAGENT_TYPES, String(field.number)))
  return known && SUBAGENT_TYPES[known.number]
}

/// Decodes one `ToolCall` message, or null when it names no tool.
export function decodeHostTool(bytes: Uint8Array): HostTool | null {
  const fields = parseProtoFields(bytes)
  const field = fields.find(f => f.bytes && !TOOL_CALL_OWN_FIELDS.has(f.number))
  if (!field?.bytes) return null
  const id = rawText(fields, 57)
  const started = time(fields, 59)
  const completed = time(fields, 60)
  const times: ToolStep = {
    ...(started !== undefined ? { at: started } : {}),
    ...(started !== undefined && completed !== undefined && completed >= started ? { ms: completed - started } : {}),
  }
  const body = parseProtoFields(field.bytes)
  const args = message(body, 1)
  const result = message(body, 2)
  const kind = ownValue(TOOL_KINDS as Record<string, ToolKind>, String(field.number))
  const name = kind?.name ?? `Tool ${field.number}`
  if (name === 'Bash') {
    const shell = shellTool(args, result)
    return { ...(id ? { id } : {}), name, ...shell, step: { ...times, ...shell.step } }
  }

  const outcome = kind && result.find(f => f.bytes && f.number !== 1 && !kind.ok?.includes(f.number))
  const isMcpError = name === 'MCP' && flag(message(result, 1), 2)
  const cause: ToolStepCause | undefined = isMcpError ? 'failure'
    : !outcome || has(result, 1) ? undefined
      : kind.denied?.includes(outcome.number) ? 'denied' : outcome.number === kind.timedOut ? 'timed out' : 'failure'
  const success = message(result, 1)
  const tool: HostTool = { ...(id ? { id } : {}), name, step: { ...times, ...(cause ? { cause } : {}) }, bash: [], added: 0, removed: 0, prLinks: [] }

  if (name === 'MCP') {
    const server = text(args, 9) ?? text(args, 4)
    const mcpTool = text(args, 5) ?? text(args, 1)
    if (server && mcpTool) tool.name = `mcp__${server}__${mcpTool}`
  } else if (name === 'Read' || name === 'Edit' || name === 'Delete') {
    const file = text(args, 1)?.slice(0, FILE_PATH_CAP)
    if (file) tool.call = { tool: name, file }
    if (name === 'Read' && size(success, 1)) tool.step.chars = size(success, 1)
    if (name === 'Edit') {
      const counted = has(success, 3) || has(success, 4)
        ? { added: int32(success, 3) ?? 0, removed: int32(success, 4) ?? 0 }
        : diffLines(rawText(success, 5))
      tool.added = Math.max(0, counted.added)
      tool.removed = Math.max(0, counted.removed)
      const diff = rawText(success, 5)
      if (diff) tool.diff = diff
    }
  } else if (name === 'Agent') {
    tool.subagentType = subagentType(args)
    if (flag(success, 3)) tool.background = true
  } else if (name === 'ManagePullRequest') {
    tool.prLinks = prUrls(text(success, 1) ?? '')
  }
  return tool
}

function readBlobs(db: SqliteDatabase, ids: string[]): Map<string, Uint8Array> {
  const found = new Map<string, Uint8Array>()
  for (let i = 0; i < ids.length; i += BLOB_CHUNK) {
    const chunk = ids.slice(i, i + BLOB_CHUNK)
    const rows = db.query<{ key: string; value: Uint8Array | string | null }>(
      `SELECT key, value FROM cursorDiskKV WHERE key IN (${chunk.map(() => '?').join(',')})`,
      chunk.map(id => BLOB_KEY + id),
    )
    for (const row of rows) {
      if (row.value !== null) found.set(row.key.slice(BLOB_KEY.length), typeof row.value === 'string' ? Buffer.from(row.value) : row.value)
    }
  }
  return found
}

const blob = (db: SqliteDatabase, id: string | undefined) => (id ? readBlobs(db, [id]).get(id) : undefined)

// The root is either the chat's state message itself or, in the linear layout,
// a length-prefixed JSON header that places its lists in rows, then that message.
type Root = {
  state: Fields
  /// The rows of the chat's current turns. Those before are left from before an edited message.
  turnRows?: [number, number]
  lastTurn?: string
  /// The first row of the messages the model is sent now.
  bodyStart: number
  /// A summary stands for the messages before those.
  summarized: boolean
}

function readRoot(bytes: Uint8Array): Root {
  const length = bytes.length >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) : 0
  if (length > 0 && 4 + length <= bytes.length && bytes[4] === 0x7b) {
    try {
      const header = JSON.parse(protoTextDecoder.decode(bytes.subarray(4, 4 + length))) as { turns?: unknown; lastTurn?: unknown; body?: unknown; summarySlot?: unknown }
      const [start, end] = Array.isArray(header.turns) ? header.turns as unknown[] : []
      const bodyStart = Array.isArray(header.body) ? header.body[0] as unknown : undefined
      return {
        state: parseProtoFields(bytes.subarray(4 + length)),
        ...(typeof start === 'number' && typeof end === 'number' ? { turnRows: [start, end] as [number, number] } : {}),
        ...(typeof header.lastTurn === 'string' ? { lastTurn: header.lastTurn } : {}),
        bodyStart: typeof bodyStart === 'number' ? bodyStart : 0,
        summarized: Array.isArray(header.summarySlot) && header.summarySlot.length > 0,
      }
    } catch {
      return { state: [], bodyStart: 0, summarized: false }
    }
  }
  return { state: parseProtoFields(bytes), bodyStart: 0, summarized: false }
}

const listRow = (list: string, row: number) => `agentHost:${list}:${String(row).padStart(12, '0')}`

function turnIds(db: SqliteDatabase, root: Root): string[] {
  if (!root.turnRows) return root.state.filter(f => f.number === 8 && f.bytes?.length === HASH_BYTES).map(f => hex(f.bytes!))
  const rows = db.query<{ value: Uint8Array | string | null }>(
    'SELECT value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key',
    root.turnRows.map(row => listRow('turns', row)),
  )
  return [
    ...rows.flatMap(row => (row.value instanceof Uint8Array && row.value.length >= HASH_BYTES ? [hex(row.value.subarray(0, HASH_BYTES))] : [])),
    ...(root.lastTurn ? [root.lastTurn] : []),
  ]
}

/// One message the model wrote, and the size of what it was sent for it.
type ModelCall = { message: number; model?: string; newTokens: number; rereadTokens: number; compacted?: true }

type PromptNotes = {
  /// What the model wrote for each request, in order.
  calls: Map<string, ModelCall[]>
  compactions: number
  /// The model message each tool call was written in, and the size of its arguments.
  toolCalls: Map<string, { message: number; chars: number }>
}

const nested = (fields: Fields, number: number): Fields[] => fields.filter(f => f.number === number && f.bytes).map(f => parseProtoFields(f.bytes!))
const count = (fields: Fields, number: number) => protoFieldPositiveInteger(firstProtoField(fields, number))

function readContext(state: Fields): HostContext {
  const context = message(state, 5)
  return {
    used: count(context, 1),
    limit: count(context, 2),
    parts: nested(message(context, 3), 3).map(part => ({ id: text(part, 1) ?? '', label: text(part, 2) ?? text(part, 1) ?? '', tokens: count(part, 3) })),
    tools: nested(message(context, 4), 2).filter(node => text(node, 3) === 'tool_definition').map(node => ({ label: text(node, 4) ?? '', tokens: count(node, 6) })),
  }
}

function readGoal(state: Fields): HostGoal | undefined {
  const goal = message(state, 32)
  const objective = text(goal, 3)
  return objective ? { objective, status: ownValue(GOAL_STATUS, String(count(goal, 4))) ?? 'unknown', activeMs: count(goal, 6), continuations: count(goal, 8) } : undefined
}

// The messages sent to the model, in order: the only place that names the model
// that answered, shows where a summary replaced the context, and tells two
// replies apart when the second has no text. Every call sends the whole context
// again, and only its last size is stored, so the size at each call is that one
// scaled by the messages that came before it.
function readPromptNotes(db: SqliteDatabase, root: Root, context: HostContext): PromptNotes {
  const notes: PromptNotes = { calls: new Map(), compactions: 0, toolCalls: new Map() }
  const rows = db.query<{ id: string; bytes: number; role: string | null; request_id: string | null; summary: number | null; content: Uint8Array | string | null }>(`
    SELECT b.key AS id, length(CAST(b.value AS BLOB)) AS bytes,
      json_extract(b.value, '$.role') AS role,
      json_extract(b.value, '$.providerOptions.cursor.requestId') AS request_id,
      json_extract(b.value, '$.providerOptions.cursor.isSummary') AS summary,
      CASE json_extract(b.value, '$.role') WHEN 'assistant' THEN CAST(json_extract(b.value, '$.content') AS BLOB) END AS content
    FROM cursorDiskKV p CROSS JOIN cursorDiskKV b ON b.key = '${BLOB_KEY}' || lower(hex(p.value))
    WHERE p.key >= 'agentHost:prompt:' AND p.key < 'agentHost:prompt;' AND json_valid(b.value, 10)
    ORDER BY p.key`)
  const inBody = rows.slice(root.bodyStart).reduce((sum, row) => sum + row.bytes, 0)
  // Without the split, all of the context counts as conversation.
  const conversation = Math.min(context.used, context.parts.find(part => part.id === 'conversation')?.tokens ?? context.used)
  const fixed = context.used - conversation
  const largest = Math.max(context.used, context.limit)
  // An edited message starts the rows over, with those it keeps written again.
  const earlier = new Set(rows.slice(0, root.bodyStart).map(row => row.id))
  let current: string | undefined
  let summarized = false
  let before = 0
  let last: { size: number; model?: string } = { size: 0 }
  let again = false
  rows.forEach((row, index) => {
    const startsOver = index > 0 && index === root.bodyStart
    again = (startsOver || again) && earlier.has(row.id)
    if (startsOver || row.summary) {
      before = 0
      last = { ...last, size: Math.min(last.size, fixed) }
    }
    const size = Math.min(largest, Math.round(fixed + (inBody > 0 ? conversation * before / inBody : 0)))
    before += row.bytes
    if (row.summary || (startsOver && root.summarized)) {
      if (!summarized) notes.compactions++
      summarized = true
    }
    if (row.summary) return
    if (row.role === 'user') {
      if (!row.request_id) return
      current = row.request_id
    }
    if (row.role !== 'assistant') return
    let parts: unknown
    try {
      parts = JSON.parse(blobToText(row.content))
    } catch {
      return
    }
    if (!Array.isArray(parts)) return
    const written = parts as Array<{ toolCallId?: unknown; args?: unknown; providerOptions?: { cursor?: { modelName?: unknown } } } | null>
    const named = written.map(part => part?.providerOptions?.cursor?.modelName).find(name => typeof name === 'string' && name) as string | undefined
    // Another model has read none of it yet.
    const rereadTokens = named && last.model && named !== last.model ? 0 : Math.min(last.size, size)
    last = { size, model: named ?? last.model }
    if (again) return
    if (current) {
      const calls = notes.calls.get(current) ?? []
      notes.calls.set(current, calls)
      calls.push({ message: index, ...(named ? { model: named } : {}), newTokens: size - rereadTokens, rereadTokens, ...(summarized ? { compacted: true as const } : {}) })
      summarized = false
    }
    for (const part of written) {
      if (typeof part?.toolCallId === 'string') notes.toolCalls.set(part.toolCallId, { message: index, chars: JSON.stringify(part.args ?? '').length })
    }
  })
  return notes
}

function selectedSkills(prompt: Fields): string[] {
  const context = message(prompt, 3)
  const names = [
    ...context.filter(f => f.number === 12 && f.bytes).map(f => text(parseProtoFields(f.bytes!), 1)),
    ...context.filter(f => f.number === 26 && f.bytes).map(f => {
      const path = text(parseProtoFields(f.bytes!), 1)
      return path && (basename(path).toLowerCase() === 'skill.md' ? basename(dirname(path)) : basename(path))
    }),
  ]
  return [...new Set(names.filter((name): name is string => !!name))]
}

function readReplies(db: SqliteDatabase, stepIds: string[], start: number | undefined, calls: readonly ModelCall[], notes: PromptNotes): HostReply[] {
  const blobs = readBlobs(db, stepIds)
  const writtenAs = new Map<HostReply, number>()
  const replies: HostReply[] = []
  // A reply without its own time starts where the work before it ended.
  let last = start
  let reply: HostReply | undefined
  // The model message the open reply's tool calls were written in.
  let writtenIn: number | undefined
  const open = (at: number | undefined): HostReply => {
    reply = { at: at ?? last, ownStart: at !== undefined, writtenChars: 0, thinkingChars: 0, tools: [] }
    writtenIn = undefined
    replies.push(reply)
    return reply
  }
  for (const id of stepIds) {
    const step = parseProtoFields(blobs.get(id) ?? NO_BYTES)
    const [said, thought] = [message(step, 1), message(step, 3)]
    if (has(step, 1) || has(step, 3)) {
      const [at, endAt] = has(step, 1) ? [time(said, 2), time(said, 3)] : [time(thought, 3), time(thought, 4)]
      // Text or thinking after a tool call is the model's next reply.
      const target = !reply || reply.tools.length > 0 ? open(at) : reply
      target.writtenChars += rawText(said, 1).length
      target.thinkingChars += rawText(thought, 1).length
      if (endAt !== undefined) {
        target.endAt = Math.max(target.endAt ?? 0, endAt)
        last = Math.max(last ?? 0, endAt)
      }
      continue
    }
    let bytes = protoFieldBytes(firstProtoField(step, 2))
    const full = bytes && protoFieldBytes(firstProtoField(message(parseProtoFields(bytes), TRUNCATED_TOOL), 1))
    if (full) bytes = protoFieldBytes(firstProtoField(parseProtoFields(blob(db, hex(full)) ?? NO_BYTES), 2)) ?? bytes
    const tool = bytes && decodeHostTool(bytes)
    if (!tool) continue
    const written = tool.id === undefined ? undefined : notes.toolCalls.get(tool.id)
    const target = !reply || (written && writtenIn !== undefined && written.message !== writtenIn) ? open(undefined) : reply
    if (written) {
      writtenIn = written.message
      if (!writtenAs.has(target)) writtenAs.set(target, written.message)
    }
    target.tools.push(tool)
    target.writtenChars += written?.chars ?? 0
    if (tool.step.at !== undefined) last = Math.max(last ?? 0, tool.step.at + (tool.step.ms ?? 0))
  }
  // Replies and messages come in the same order; a message that left no step
  // counts with the next reply.
  let next = 0
  for (const each of replies) {
    const own = Math.max(next, calls.findIndex(call => call.message === writtenAs.get(each)))
    for (; next <= own && next < calls.length; next++) {
      const call = calls[next]!
      each.model = call.model ?? each.model
      each.newTokens = (each.newTokens ?? 0) + call.newTokens
      each.rereadTokens = (each.rereadTokens ?? 0) + call.rereadTokens
      if (call.compacted) each.compacted = true
    }
  }
  return replies
}

const RUN_FAILED = 3
const RUN_INTERRUPTED = 4
const RUN_CANCELLED = 1

function readTurn(db: SqliteDatabase, turn: Fields, index: number, notes: PromptNotes): HostTurn | null {
  if (turn.length === 0) return null
  const promptId = protoFieldBytes(firstProtoField(turn, 1))
  const prompt = parseProtoFields((promptId && blob(db, hex(promptId))) ?? NO_BYTES)
  const longPrompt = protoFieldBytes(firstProtoField(prompt, 18))
  const typed = rawText(prompt, 1) || (longPrompt ? protoTextDecoder.decode(blob(db, hex(longPrompt)) ?? NO_BYTES) : '')
  const run = message(turn, 17)
  const status = int32(run, 2)
  const requestId = text(turn, 3)
  const started = time(prompt, 25) ?? time(run, 3)
  const calls = (requestId && notes.calls.get(requestId)) || []
  const replies = readReplies(db, turn.filter(f => f.number === 2 && f.bytes?.length === HASH_BYTES).map(f => hex(f.bytes!)), started, calls, notes)
  const model = calls.find(call => call.model)?.model ?? text(turn, 7)
  const mode = ownValue(MODES, String(count(prompt, 4)))
  return {
    ...(requestId ? { requestId } : {}),
    ...(text(run, 1) ? { runId: text(run, 1) } : {}),
    index,
    at: started ?? replies[0]?.at ?? replies[0]?.tools[0]?.step.at,
    endAt: time(run, 4),
    ...(model ? { model } : {}),
    // The app writes some prompts itself (a background task finishing); no one typed those.
    prompt: flag(prompt, 5) ? '' : typed,
    promptChars: typed.length,
    ...(mode ? { mode } : {}),
    attempts: count(run, 5),
    skills: selectedSkills(prompt),
    replies,
    canceled: status === RUN_INTERRUPTED && int32(run, 6) === RUN_CANCELLED,
    stopped: status === RUN_INTERRUPTED || status === RUN_FAILED,
    ...(status === RUN_FAILED ? { failure: 'API error' as const } : {}),
  }
}

// Editing a sent message drops the turns from there on out of the chat, though
// the model had answered them. Their records stay, one for each step added.
function droppedTurns(db: SqliteDatabase, kept: readonly HostTurn[], notes: PromptNotes): HostTurn[] {
  const known = new Set(kept.map(turn => turn.requestId))
  return [...notes.calls.keys()].filter(id => !known.has(id)).flatMap((id, i) => {
    const rows = db.query<{ value: Uint8Array | string }>(
      `SELECT value FROM cursorDiskKV WHERE key >= '${BLOB_KEY}' AND key < 'agentKv:blob;' AND instr(CAST(value AS BLOB), CAST(? AS BLOB)) ORDER BY length(value) DESC`, [id])
    const turn = rows.map(row => (row.value instanceof Uint8Array ? message(parseProtoFields(row.value), 1) : [])).find(fields => text(fields, 3) === id)
    return (turn && readTurn(db, turn, kept.length + i, notes)) ?? []
  })
}

// Where the desktop app's agent host keeps its data: today's folder and the two
// names it had before the rename. A second backend or host gets a folder inside.
export function desktopHostRoots(home = homedir()): string[] {
  return [join(home, '.grok', 'agent-host-daemon'), join(home, '.cursor-agents'), join(home, '.molten-glass')]
}

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/// Every chat folder under these roots that holds a session database.
export function hostSessionDirs(roots: readonly string[]): string[] {
  const stores = roots.flatMap(root => [root, ...['backends', 'hosts'].flatMap(group => listDir(join(root, group)).map(name => join(root, group, name)))])
  return stores.flatMap(store => listDir(join(store, 'sessions')).map(id => join(store, 'sessions', id)))
    .filter(dir => existsSync(join(dir, HOST_SESSION_DB)))
}

type HostMeta = { sessionId?: unknown; title?: unknown; workspacePaths?: unknown; createdAtMs?: unknown; latestRootBlobIdHex?: unknown }

export function readHostMeta(sessionDir: string): HostMeta | null {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(sessionDir, 'meta.json'), 'utf-8'))
    return typeof meta === 'object' && meta !== null ? meta : null
  } catch {
    return null
  }
}

export const hostMetaTitle = (meta: HostMeta | null) => (typeof meta?.title === 'string' && meta.title ? meta.title : undefined)
export const hostMetaWorkspace = (meta: HostMeta | null) => {
  const first = Array.isArray(meta?.workspacePaths) ? meta.workspacePaths[0] : undefined
  return typeof first === 'string' && first ? first : undefined
}

function itemJson(db: SqliteDatabase, key: string): Record<string, unknown> | undefined {
  try {
    const value = db.query<{ value: Uint8Array | string | null }>('SELECT CAST(value AS BLOB) AS value FROM ItemTable WHERE key = ?', [key])[0]?.value
    const parsed: unknown = JSON.parse(blobToText(value))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch (err) {
    if (isSqliteBusyError(err)) throw err
    return undefined
  }
}

// `data.sqlite` beside `sessions/` holds what the host records about its chats:
// the model and options last asked for, and the chat that started a subagent's.
function withHostRecords<T>(sessionDir: string, read: (db: SqliteDatabase) => T): T | undefined {
  const path = join(dirname(dirname(sessionDir)), 'data.sqlite')
  if (!existsSync(path)) return undefined
  let db: SqliteDatabase | undefined
  try {
    db = openDatabase(path)
    return read(db)
  } catch (err) {
    if (isSqliteBusyError(err)) throw err
    return undefined
  } finally {
    db?.close()
  }
}

function requestedModel(sessionDir: string): HostSession['requested'] {
  const value = withHostRecords(sessionDir, db => db.query<{ value: Uint8Array | string | null }>(
    'SELECT value FROM cursorDiskKV WHERE key = ?', [`agentHostDaemon:requestedModel:${basename(sessionDir)}`])[0]?.value)
  if (!(value instanceof Uint8Array)) return undefined
  const fields = parseProtoFields(value)
  const options = new Map(fields.filter(f => f.number === 3 && f.bytes).map(f => {
    const option = parseProtoFields(f.bytes!)
    return [text(option, 1) ?? '', text(option, 2) ?? ''] as const
  }))
  const model = text(fields, 1)
  const effort = options.get('reasoning_effort') ?? options.get('effort') ?? options.get('reasoning')
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

/// The chat that started this one as its helper, and the tool call it did so with.
export function hostParent(sessionDir: string): { parentSessionId?: unknown; parentToolCallId?: unknown } | undefined {
  const parent = withHostRecords(sessionDir, db => itemJson(db, `agentHostDaemon:execConfig:${basename(sessionDir)}`))?.['parent']
  return typeof parent === 'object' && parent !== null ? parent : undefined
}

export function hostSessionLineage(sessionDir: string): SessionLineage | undefined {
  const parent = hostParent(sessionDir)?.parentSessionId
  return typeof parent === 'string' && parent && parent !== basename(sessionDir)
    ? { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' }
    : undefined
}

function withChat<T>(sessionDir: string, read: (db: SqliteDatabase, root: Root, meta: HostMeta) => T): T | null {
  const meta = readHostMeta(sessionDir)
  const rootId = typeof meta?.latestRootBlobIdHex === 'string' ? meta.latestRootBlobIdHex : undefined
  const path = join(sessionDir, HOST_SESSION_DB)
  if (!meta || !rootId || !existsSync(path)) return null
  const db = openDatabase(path)
  try {
    const bytes = blob(db, rootId)
    return bytes ? read(db, readRoot(bytes), meta) : null
  } finally {
    db.close()
  }
}

/// One message as the model was sent it. `live`: it is still in the context.
export type HostMessage = { role: string; content: unknown; live: boolean; summary: boolean }

/// Every message of a chat, in order: those a summary or an edited message took
/// out of the context as well, but once when the rows after it write it again.
export function readHostMessages(sessionDir: string): HostMessage[] {
  return withChat(sessionDir, (db, root) => {
    const rows = db.query<{ id: string; value: Uint8Array | string | null }>(`
      SELECT b.key AS id, CAST(b.value AS BLOB) AS value FROM cursorDiskKV p CROSS JOIN cursorDiskKV b ON b.key = '${BLOB_KEY}' || lower(hex(p.value))
      WHERE p.key >= 'agentHost:prompt:' AND p.key < 'agentHost:prompt;' ORDER BY p.key`)
    const seen = new Set(rows.slice(root.bodyStart).map(row => row.id))
    return rows.flatMap((row, index): HostMessage[] => {
      const live = index >= root.bodyStart
      if (!live && seen.has(row.id)) return []
      if (!live) seen.add(row.id)
      try {
        const { role, content, providerOptions } = JSON.parse(blobToText(row.value)) as { role?: unknown; content?: unknown; providerOptions?: { cursor?: { isSummary?: unknown } } }
        return typeof role === 'string' ? [{ role, content, live, summary: providerOptions?.cursor?.isSummary === true }] : []
      } catch {
        return []
      }
    })
  }) ?? []
}

/// A tool call as the model wrote it.
export type WrittenCall = { tool: string; args: Record<string, unknown> }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/// A call to a tool the app offers by name carries that tool's own arguments inside.
export function writtenCall(part: { toolName?: unknown; args?: unknown }): WrittenCall {
  const args = isRecord(part.args) ? part.args : {}
  const { toolName, arguments: inner } = args
  return part.toolName === 'CallDynamicTool' && typeof toolName === 'string'
    ? { tool: toolName, args: isRecord(inner) ? inner : {} }
    : { tool: typeof part.toolName === 'string' ? part.toolName : '', args }
}

/// Reads one chat. Null when its folder or database holds none CodeBurn can read;
/// a locked database throws, so the caller retries instead of caching nothing.
export function readHostSession(sessionDir: string): HostSession | null {
  return withChat(sessionDir, (db, root, meta) => {
    const context = readContext(root.state)
    const goal = readGoal(root.state)
    const notes = readPromptNotes(db, root, context)
    const turns = turnIds(db, root).flatMap((id, index) => readTurn(db, message(parseProtoFields(blob(db, id) ?? NO_BYTES), 1), index, notes) ?? [])
    for (const dropped of droppedTurns(db, turns, notes)) {
      const after = turns.findIndex(turn => turn.at !== undefined && dropped.at !== undefined && turn.at > dropped.at)
      turns.splice(after < 0 ? turns.length : after, 0, { ...dropped, dropped: true })
    }
    const copiedAt = dateMs(itemJson(db, 'agentHost:legacyMigration')?.['migratedAtMs'])
    const createdAt = dateMs(meta.createdAtMs)
    const branch = text(root.state, 19) ?? text(message(root.state, 21), 2)
    const title = hostMetaTitle(meta)
    const workspace = hostMetaWorkspace(meta)
    const requested = requestedModel(sessionDir)
    return {
      id: basename(sessionDir),
      ...(title ? { title } : {}),
      ...(workspace ? { workspace } : {}),
      ...(branch ? { branch } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(copiedAt !== undefined ? { copiedAt } : {}),
      contextTokens: context.used,
      compactions: notes.compactions,
      context,
      ...(goal ? { goal } : {}),
      ...(requested ? { requested } : {}),
      turns,
    }
  })
}

/// The effort last asked for in the chat, for a call to the model it was asked of.
/// The chat keeps no option per turn, so fast mode, which changes the price, is
/// only taken from a model id that names it.
export function requestedEffort(session: HostSession, model: string | undefined): string | undefined {
  const asked = session.requested
  const answered = model?.replace(/^cursor-(?=grok-)/, '')
  return asked?.model && answered && (answered === asked.model || answered.startsWith(`${asked.model}-`)) ? asked.effort : undefined
}

type HostDetails = Pick<ParsedProviderCall, 'tools' | 'bashCommands' | 'subagentTypes' | 'skills' | 'toolSequence' | 'toolSteps' | 'toolErrors' | 'editFailed'
  | 'locAdded' | 'locRemoved' | 'prLinks' | 'generationMs' | 'compactions' | 'interrupted' | 'failure'>

/// What a call records besides its tokens: `replies` of one turn, of which the
/// first and last carry what belongs to the turn as a whole.
export function hostCallDetails(turn: HostTurn, replies: readonly HostReply[], position: { first: boolean; last: boolean }): HostDetails {
  const tools = replies.flatMap(reply => reply.tools)
  const calls = tools.flatMap(tool => tool.call ?? [])
  const added = tools.reduce((sum, tool) => sum + tool.added, 0)
  const removed = tools.reduce((sum, tool) => sum + tool.removed, 0)
  const errors = tools.filter(tool => tool.step.cause).length
  const editFailed = tools.filter(tool => tool.name === 'Edit' && tool.step.cause).length
  const prLinks = [...new Set(tools.flatMap(tool => tool.prLinks))]
  const compactions = replies.flatMap(reply => (reply.compacted ? reply.at ?? turn.at ?? [] : [])).map(at => new Date(at).toISOString())
  const reply = replies.length === 1 ? replies[0]! : undefined
  // The reply is written before its tools run, so the first of them ends it when nothing else does.
  const finished = reply?.endAt ?? reply?.tools[0]?.step.at
  const generationMs = reply?.ownStart && finished !== undefined && finished >= reply.at! ? finished - reply.at! : undefined
  return {
    tools: tools.map(tool => tool.name),
    bashCommands: tools.flatMap(tool => tool.bash),
    subagentTypes: tools.flatMap(tool => tool.subagentType ?? []),
    ...(position.first && turn.skills.length ? { skills: turn.skills } : {}),
    ...(calls.length ? { toolSequence: calls.map(call => [call]) } : {}),
    ...(tools.length ? { toolSteps: tools.map(tool => tool.step) } : {}),
    ...(errors ? { toolErrors: errors } : {}),
    ...(editFailed ? { editFailed } : {}),
    ...(added ? { locAdded: added } : {}),
    ...(removed ? { locRemoved: removed } : {}),
    ...(prLinks.length ? { prLinks } : {}),
    ...(generationMs !== undefined ? { generationMs } : {}),
    ...(compactions.length ? { compactions } : {}),
    ...(position.last && turn.canceled ? { interrupted: true } : {}),
    ...(position.last && turn.failure ? { failure: turn.failure } : {}),
  }
}
