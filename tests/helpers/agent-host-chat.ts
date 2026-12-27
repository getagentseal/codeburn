import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

function varint(value: number): Buffer {
  const out: number[] = []
  let rest = BigInt(value)
  do {
    const byte = Number(rest & 0x7fn)
    rest >>= 7n
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return Buffer.from(out)
}

export const int = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)])
export const bytes = (field: number, ...parts: Array<Buffer | string>) => {
  const data = Buffer.concat(parts.map(part => (typeof part === 'string' ? Buffer.from(part) : part)))
  return Buffer.concat([varint(field * 8 + 2), varint(data.length), data])
}

export type ChatStep =
  | { text: string; at?: number; endAt?: number }
  | { thinking: string; at?: number; endAt?: number }
  /// One `ToolCall`: its kind's field number, arguments and result, and its own id and times.
  | { tool: number; args?: Buffer; result?: Buffer; id?: string; at?: number; endAt?: number; full?: boolean }

export type ChatTurn = {
  requestId?: string
  runId?: string
  prompt?: string
  skills?: string[]
  at?: number
  /// 2 completed, 3 failed, 4 interrupted (`reason` 1: cancelled).
  status?: number
  reason?: number
  model?: string
  steps?: ChatStep[]
  /// The tool calls each model message wrote, when that differs from the steps, with their results.
  messages?: Array<Array<{ id: string; args: unknown; toolName?: string; result?: string }>>
  /// 3 plan; the app's own number for the mode.
  mode?: number
  /// How often the app ran the turn, and when it ended.
  attempts?: number
  endAt?: number
  summarized?: boolean
  /// The model message before which the app put a summary in place of the rest.
  cutBefore?: number
  /// The model of each message, when they differ.
  models?: string[]
  /// Dropped from the chat when it was edited: the turns before it are written again.
  dropped?: boolean
}

export type Chat = {
  id: string
  title?: string
  workspace?: string
  branch?: string
  createdAt?: number
  copiedAt?: number
  contextTokens?: number
  layout?: 'linear' | 'structure'
  requested?: { model: string; options?: Record<string, string> }
  parent?: string
  /// The tool call the parent started this chat with.
  parentCall?: string
  /// How the app splits `contextTokens`, and its limit.
  context?: { limit?: number; parts?: Array<{ id: string; label: string; tokens: number }>; tools?: Array<{ label: string; tokens: number }> }
  goal?: { objective: string; status: number; activeMs: number; continuations: number }
  turns: ChatTurn[]
}

/// Writes one chat as the agent host stores it, under `<root>/sessions/<id>/`.
export function writeAgentHostChat(root: string, chat: Chat): string {
  const dir = join(root, 'sessions', chat.id)
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'session.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB); DELETE FROM cursorDiskKV; DELETE FROM ItemTable')
  const put = db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)')
  const store = (data: Buffer): Buffer => {
    const hash = createHash('sha256').update(data).digest()
    put.run(`agentKv:blob:${hash.toString('hex')}`, data)
    return hash
  }
  let prompts = 0
  let bodyStart = 0
  let cut = false
  const write = (hash: Buffer) => put.run(`agentHost:prompt:${String(prompts++).padStart(12, '0')}`, hash)
  let said: Buffer[] = []
  const say = (message: unknown) => {
    const hash = store(Buffer.from(JSON.stringify(message)))
    said.push(hash)
    write(hash)
  }

  const turnRows: Buffer[] = []
  let firstTurn = 0
  let kept: Buffer[] = []
  for (const turn of chat.turns) {
    const saidBefore = [...said]
    const steps = (turn.steps ?? []).map(step => {
      if ('text' in step) return store(bytes(1, bytes(1, step.text), ...(step.at ? [int(2, step.at)] : []), ...(step.endAt ? [int(3, step.endAt)] : [])))
      if ('thinking' in step) return store(bytes(3, bytes(1, step.thinking), ...(step.at ? [int(3, step.at)] : []), ...(step.endAt ? [int(4, step.endAt)] : [])))
      const call = Buffer.concat([
        bytes(step.tool, bytes(1, step.args ?? ''), ...(step.result ? [bytes(2, step.result)] : [])),
        ...(step.id ? [bytes(57, step.id)] : []), ...(step.at ? [int(59, step.at)] : []), ...(step.endAt ? [int(60, step.endAt)] : []),
      ])
      return store(step.full ? bytes(2, bytes(34, bytes(1, store(bytes(2, call))))) : bytes(2, call))
    })
    const prompt = store(Buffer.concat([
      bytes(1, turn.prompt ?? 'do it'),
      ...(turn.skills ? [bytes(3, ...turn.skills.map(name => bytes(12, bytes(1, name))))] : []),
      ...(turn.mode ? [int(4, turn.mode)] : []),
      ...(turn.at ? [int(25, turn.at)] : []),
    ]))
    if (turn.summarized) say({ role: 'user', content: 'summary', providerOptions: { cursor: { isSummary: true } } })
    say({ role: 'user', content: [{ type: 'text', text: turn.prompt ?? 'do it' }], providerOptions: { cursor: { requestId: turn.requestId } } })
    for (const [i, calls] of (turn.messages ?? [[]]).entries()) {
      const cursor = { cursor: { modelName: turn.models?.[i] ?? turn.model } }
      if (turn.cutBefore === i) [bodyStart, cut] = [prompts, true]
      say({ role: 'assistant', content: [{ type: 'text', text: '', providerOptions: cursor }, ...calls.map(call => ({ type: 'tool-call', toolCallId: call.id, toolName: call.toolName, args: call.args, providerOptions: cursor }))] })
      const results = calls.filter(call => call.result !== undefined)
      if (results.length) say({ role: 'tool', content: results.map(call => ({ type: 'tool-result', toolCallId: call.id, toolName: call.toolName, result: call.result })) })
    }
    const hash = store(bytes(1,
      bytes(1, prompt), ...steps.map(hash => bytes(2, hash)),
      ...(turn.requestId ? [bytes(3, turn.requestId)] : []),
      ...(turn.status ? [bytes(17, ...(turn.runId ? [bytes(1, turn.runId)] : []), int(2, turn.status), ...(turn.endAt ? [int(4, turn.endAt)] : []), ...(turn.attempts ? [int(5, turn.attempts)] : []), ...(turn.reason ? [int(6, turn.reason)] : []))] : []),
    ))
    if (turn.dropped) {
      said = saidBefore
      bodyStart = prompts
      said.forEach(write)
      firstTurn = turnRows.length
      turnRows.push(...kept)
    } else {
      kept = [...kept, hash]
      turnRows.push(hash)
    }
  }

  const { limit, parts, tools } = chat.context ?? {}
  const state = [
    bytes(5,
      int(1, chat.contextTokens ?? 0), ...(limit ? [int(2, limit)] : []),
      ...(parts ? [bytes(3, ...parts.map(part => bytes(3, bytes(1, part.id), bytes(2, part.label), int(3, part.tokens))))] : []),
      ...(tools ? [bytes(4, ...tools.map(tool => bytes(2, bytes(3, 'tool_definition'), bytes(4, tool.label), int(6, tool.tokens))))] : [])),
    ...(chat.branch ? [bytes(19, chat.branch)] : []),
    ...(chat.goal ? [bytes(32, bytes(3, chat.goal.objective), int(4, chat.goal.status), int(6, chat.goal.activeMs), int(8, chat.goal.continuations))] : []),
  ]
  let root32: Buffer
  if (chat.layout === 'structure') {
    root32 = store(Buffer.concat([...state, ...kept.map(hash => bytes(8, hash))]))
  } else {
    turnRows.slice(0, -1).forEach((hash, i) => put.run(`agentHost:turns:${String(i).padStart(12, '0')}`, hash))
    const header = Buffer.from(JSON.stringify({
      turns: [firstTurn, Math.max(0, turnRows.length - 1)], lastTurn: turnRows.at(-1)?.toString('hex'),
      body: [bodyStart, prompts], summarySlot: cut ? ['summary'] : [],
    }))
    const length = Buffer.alloc(4)
    length.writeUInt32LE(header.length)
    root32 = store(Buffer.concat([length, header, ...state]))
  }
  if (chat.copiedAt) db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('agentHost:legacyMigration', JSON.stringify({ migratedAtMs: chat.copiedAt }))
  db.close()

  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    sessionId: chat.id,
    ...(chat.title ? { title: chat.title } : {}),
    ...(chat.createdAt ? { createdAtMs: chat.createdAt } : {}),
    ...(chat.workspace ? { workspacePaths: [chat.workspace] } : {}),
    latestRootBlobIdHex: root32.toString('hex'),
  }))

  if (chat.requested || chat.parent) {
    const records = new DatabaseSync(join(root, 'data.sqlite'))
    records.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)')
    if (chat.requested) {
      records.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(`agentHostDaemon:requestedModel:${chat.id}`, Buffer.concat([
        bytes(1, chat.requested.model), ...Object.entries(chat.requested.options ?? {}).map(([id, value]) => bytes(3, bytes(1, id), bytes(2, value))),
      ]))
    }
    if (chat.parent) records.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run(`agentHostDaemon:execConfig:${chat.id}`, JSON.stringify({ parent: { parentSessionId: chat.parent, ...(chat.parentCall ? { parentToolCallId: chat.parentCall } : {}) } }))
    records.close()
  }
  return dir
}

export const chatDatabase = (root: string, id: string) => join(root, 'sessions', id, 'session.sqlite')
