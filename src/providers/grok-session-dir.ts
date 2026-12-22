import { existsSync, readdirSync, readFileSync } from 'fs'
import { basename, dirname, join } from 'path'

import { ownValue } from '../models.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type SessionLineage, type ToolStep } from '../types.js'
import { dateMs, diffLines, shellDetails, type HostGoal, type HostMessage, type HostReply, type HostSession, type HostTool, type HostTurn, type WrittenCall } from './agent-host-session.js'
import { sharedToolName } from './cursor-tools.js'

// The Grok CLI's own session folder, <grok-home>/sessions/<url-encoded-cwd>/<uuid>/:
//   updates.jsonl       every prompt, reply and tool call as it happened, and each finished turn's usage
//   usage.json          the same usage per turn, also for a turn cut off before updates.jsonl got it
//   events.jsonl        how long each tool ran
//   chat_history.jsonl  the messages as the model was sent them
//   signals.json, summary.json   context size; title, folder, branch, model

export const toolNameMap: Record<string, string> = {
  bash: 'Bash',
  run_terminal_command: 'Bash',
  read_file: 'Read',
  read: 'Read',
  write_file: 'Write',
  write: 'Write',
  edit_file: 'Edit',
  edit: 'Edit',
  list_dir: 'Glob',
  glob: 'Glob',
  grep: 'Grep',
  search: 'WebSearch',
  web_search: 'WebSearch',
  fetch: 'WebFetch',
  web_fetch: 'WebFetch',
  task: 'Agent',
  search_replace: 'Edit',
  todo_write: 'TodoWrite',
  spawn_subagent: 'Agent',
}
export const grokToolName = (name: string) => ownValue(toolNameMap, name) ?? sharedToolName(name)

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const record = (value: unknown): Json => (isRecord(value) ? value : {})
const str = (value: unknown) => (typeof value === 'string' ? value : '')
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return ''
  }
}

function parse(text: string): Json {
  try {
    return record(JSON.parse(text))
  } catch {
    return {}
  }
}

const readJson = (path: string) => parse(readText(path))
const readLines = (path: string) => readText(path).split('\n').filter(line => line.trim()).map(parse)

/// The model as its users pick it; usage records name the route that served it (`grok-4.7-build`).
export const grokModelId = (id: string) => id.replace(/^(grok-\d.*)-build$/, '$1')

export type GrokSessionDir = {
  session: HostSession
  /// The usage each finished turn recorded, with that of the helpers it started and saw finish.
  records: Map<HostTurn, Json>
  /// The turn's row in usage.json, with that of every helper that finished since the row before.
  rows: Map<HostTurn, Json>
  /// Sessions this one started as its helpers, with the tool call that did.
  helpers: Map<string, string | undefined>
  /// The newest turn when each of them was started, of which a goal's planner has none; one can be started again.
  spawns: Array<{ id: string; turn?: HostTurn }>
  /// Turns up to then were copied from the session this one was forked from.
  forked?: { from: string; at: number }
  updatedAt?: number
  written: Map<string, WrittenCall>
  /// Each tool's result as the CLI recorded it.
  results: Map<string, string>
}

const contentText = (content: unknown) => (Array.isArray(content) ? content : [])
  .flatMap(part => str(record(record(part)['content'])['text']) || []).join('\n')

// The result as the model was given it, where the record has that.
function resultText(update: Json): string {
  const raw = record(update['rawOutput'])
  return str(raw['output_for_prompt']) || contentText(update['content']) || str(raw['text']) || str(record(raw['Result'])['output']) || str(record(raw['Content'])['content'])
}

// The lines an edit changed, without those its old and new text share at either end.
function editHunk({ oldText, newText, _meta }: Json): string {
  const [before, after] = [str(oldText), str(newText)].map(text => (text ? text.replace(/\n$/, '').split('\n') : [])) as [string[], string[]]
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  const removed = before.slice(head, before.length - tail)
  const added = after.slice(head, after.length - tail)
  if (removed.length + added.length === 0) return ''
  const meta = record(_meta)
  const detail = record(Array.isArray(meta['details']) ? meta['details'][0] : meta)
  const from = (line: unknown) => (num(line) ?? 1) + head
  return [`@@ -${from(detail['old_line'])},${removed.length} +${from(detail['new_line'])},${added.length} @@`, ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)].join('\n')
}

const FILE_TOOLS = ['Read', 'Edit', 'Write']
const FILE_ARGS = ['target_file', 'file_path', 'path']
const OUTCOMES: Array<[RegExp, ToolStep['cause']]> = [[/den|reject|block/, 'denied'], [/cancel|abort|interrupt/, 'canceled'], [/time/, 'timed out']]

type Call = { tool: HostTool; args: Json; startedAt?: number; endedAt?: number; failed: boolean; exitCode?: number; text: string }

function finishTool(call: Call, ran: Json | undefined): void {
  const { tool, args, text } = call
  const ms = num(ran?.['duration_ms'])
  const endedAt = Date.parse(str(ran?.['ts'])) || call.endedAt
  const at = ms !== undefined && endedAt !== undefined ? endedAt - ms : call.startedAt
  const outcome = str(ran?.['outcome'])
  const exitCode = call.exitCode ?? 0
  const failed = call.failed || (outcome !== '' && outcome !== 'success')
  const cause = !failed && exitCode === 0 ? undefined
    : OUTCOMES.find(([pattern]) => pattern.test(outcome))?.[1] ?? (exitCode !== 0 ? 'non-zero exit' : 'failure')
  tool.step = {
    ...(at !== undefined ? { at } : {}),
    ...(at !== undefined && endedAt !== undefined && endedAt >= at ? { ms: endedAt - at } : {}),
    ...(text ? { chars: text.length } : {}),
    ...(cause ? { cause, ...(cause === 'non-zero exit' ? { exitCode } : {}) } : {}),
  }
  if (tool.name === 'Bash') Object.assign(tool, shellDetails(str(args['command']).slice(0, BASH_COMMAND_CAP), undefined, text))
  else if (FILE_TOOLS.includes(tool.name)) {
    const file = FILE_ARGS.map(name => str(args[name])).find(Boolean)?.slice(0, FILE_PATH_CAP)
    if (file) tool.call = { tool: tool.name, file }
  }
  if (cause || !tool.diff) return
  Object.assign(tool, diffLines(tool.diff))
}

const GOAL_STATUS: Record<string, HostGoal['status']> = { active: 'active', paused: 'paused', complete: 'complete', completed: 'complete', cleared: 'cleared' }

// Reminders and goal instructions are the CLI's own words, not what someone typed.
const typed = (text: string) => (/^\s*<system-reminder>/.test(text) ? '' : text)

/// Reads one session folder. Null when it holds no turns.
export function readGrokSessionDir(dir: string): GrokSessionDir | null {
  const updates = readLines(join(dir, 'updates.jsonl'))
  if (updates.length === 0) return null
  const ran = new Map(readLines(join(dir, 'events.jsonl')).filter(event => event['type'] === 'tool_completed').map(event => [str(event['tool_call_id']), event]))
  const summary = readJson(join(dir, 'summary.json'))
  const turns: HostTurn[] = []
  const records = new Map<HostTurn, Json>()
  const helpers: GrokSessionDir['helpers'] = new Map()
  const spawns: GrokSessionDir['spawns'] = []
  const calls = new Map<string, Call>()
  let goal: HostGoal | undefined
  let mode: string | undefined
  const promptIndexOf = new Map<HostTurn, unknown>()
  let compactions = 0
  let compacted = false
  let reply: { stream: unknown; turn: HostTurn; reply: HostReply } | undefined

  const newTurn = (at: number | undefined, model: string): HostTurn => {
    const turn: HostTurn = {
      index: turns.length, ...(at !== undefined ? { at } : {}), ...(model ? { model } : {}), prompt: '', promptChars: 0,
      ...(mode ? { mode } : {}), attempts: 1, skills: [], replies: [], canceled: false, stopped: false,
    }
    turns.push(turn)
    return turn
  }
  // The turn an update belongs to: the one that carries its prompt id, else the
  // newest. The end of a turn is never the end of one that has ended.
  const turnOf = (promptId: string, at?: number, ends = false): HostTurn => {
    const open = turns.at(-1)
    if (!promptId && open && !(ends && open.endAt !== undefined)) return open
    const known = promptId ? turns.filter(turn => turn.requestId === promptId).at(-1) : undefined
    if (known) return known
    const turn = open && open.requestId === undefined && open.endAt === undefined ? open : newTurn(at, '')
    if (promptId) turn.requestId = promptId
    return turn
  }

  for (const line of updates) {
    const params = record(line['params'])
    const update = record(params['update'])
    const meta = record(params['_meta'])
    const at = dateMs(meta['agentTimestampMs'])
    const kind = update['sessionUpdate']
    const promptId = str(meta['promptId'])

    if (kind === 'user_message_chunk') {
      const own = record(update['_meta'])
      const text = str(record(update['content'])['text'])
      const open = turns.at(-1)
      const same = open && open.replies.length === 0 && open.endAt === undefined && own['promptIndex'] === promptIndexOf.get(open)
      const turn = same ? open : newTurn(at, str(own['modelId']))
      promptIndexOf.set(turn, own['promptIndex'])
      turn.promptChars += text.length
      turn.prompt += typed(text)
    } else if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'tool_call') {
      const turn = turnOf(promptId, dateMs(meta['turnStartMs']) ?? at)
      const stream = meta['streamStartMs']
      if (reply?.turn !== turn || reply.stream !== stream) {
        const started = dateMs(stream)
        reply = { stream, turn, reply: { at: started ?? at, ownStart: started !== undefined, writtenChars: 0, thinkingChars: 0, tools: [], ...(compacted ? { compacted: true as const } : {}) } }
        compacted = false
        turn.replies.push(reply.reply)
      }
      const id = str(update['toolCallId'])
      if (kind !== 'tool_call' || calls.has(id)) continue
      const args = record(update['rawInput'])
      const title = str(update['title'])
      // A connected server's tool, `server__tool`.
      const connected = title === 'use_tool' ? str(args['tool_name']) : title
      const name = connected.includes('__') ? `mcp__${connected.replace(/^mcp__/, '')}` : grokToolName(title)
      const type = str(args['subagent_type'])
      const tool: HostTool = {
        ...(id ? { id } : {}), name, step: {}, bash: [], added: 0, removed: 0, prLinks: [],
        ...(name === 'Agent' && type ? { subagentType: type } : {}),
        ...(name === 'Agent' && args['background'] === true ? { background: true as const } : {}),
      }
      reply.reply.tools.push(tool)
      calls.set(id || `${calls.size}`, { tool, args, ...(at !== undefined ? { startedAt: at } : {}), failed: false, text: '' })
    } else if (kind === 'tool_call_update') {
      const call = calls.get(str(update['toolCallId']))
      if (!call) continue
      const diff = (Array.isArray(update['content']) ? update['content'] : []).map(record).filter(part => part['type'] === 'diff').map(editHunk).filter(Boolean).join('\n')
      if (diff) call.tool.diff = diff
      const status = update['status']
      if (status !== 'completed' && status !== 'failed') continue
      call.endedAt = at
      call.failed = status === 'failed'
      call.text = resultText(update)
      const exitCode = record(update['rawOutput'])['exit_code']
      if (typeof exitCode === 'number') call.exitCode = exitCode
    } else if (kind === 'subagent_spawned') {
      const child = str(update['child_session_id'])
      const linked = new Set(helpers.values())
      const spawn = [...calls].filter(([id, call]) => call.tool.name === 'Agent' && !linked.has(id) && str(call.args['description']) === str(update['description'])).at(-1)
      if (child && child !== basename(dir)) {
        helpers.set(child, spawn?.[0])
        spawns.push({ id: child, turn: turns.at(-1) })
      }
    } else if (kind === 'turn_completed') {
      const turn = turnOf(str(update['prompt_id']), undefined, true)
      if (at !== undefined) turn.endAt = at
      turn.canceled = update['stop_reason'] === 'cancelled'
      turn.stopped = update['stop_reason'] !== 'end_turn'
      // A turn reported again replaces what it said before.
      if (isRecord(update['usage'])) records.set(turn, update['usage'])
    } else if (kind === 'current_mode_update') {
      const id = str(update['currentModeId'])
      mode = id && id !== 'default' ? id : undefined
    } else if (kind === 'rewind_marker') {
      const target = num(update['target_prompt_index'])
      for (const [turn, index] of promptIndexOf) if (target !== undefined && Number(index) >= target) turn.dropped = true
    } else if (kind === 'auto_compact_completed') {
      compacted = true
      compactions++
    } else if (kind === 'goal_updated') {
      goal = {
        objective: str(update['objective']), status: ownValue(GOAL_STATUS, str(update['status'])) ?? 'unknown',
        activeMs: num(update['elapsed_ms']) ?? 0, continuations: num(update['total_worker_rounds']) ?? 0,
      }
    }
  }
  if (turns.length === 0) return null
  for (const [id, call] of calls) finishTool(call, ran.get(id))
  const rows = usageRows(readJson(join(dir, 'usage.json')), turns, records)

  const signals = readJson(join(dir, 'signals.json'))
  const used = num(signals['contextTokensUsed']) ?? 0
  const model = str(summary['current_model_id'])
  const effort = str(summary['reasoning_effort'])
  const forkedAt = Date.parse(str(summary['forked_at']))
  const updatedAt = Date.parse(str(summary['updated_at']))
  return {
    session: {
      id: basename(dir),
      ...grokSummary(dir),
      ...(str(summary['head_branch']) ? { branch: str(summary['head_branch']) } : {}),
      contextTokens: used,
      compactions,
      context: { used, limit: num(signals['contextWindowTokens']) ?? 0, parts: [], tools: [] },
      ...(goal ? { goal } : {}),
      ...(model ? { requested: { model, ...(effort ? { effort } : {}) } } : {}),
      turns,
    },
    records,
    rows,
    helpers,
    spawns,
    ...(str(summary['parent_session_id']) && !Number.isNaN(forkedAt) ? { forked: { from: str(summary['parent_session_id']), at: forkedAt } } : {}),
    ...(Number.isNaN(updatedAt) ? {} : { updatedAt }),
    written: new Map([...calls].map(([id, { tool, args }]) => [id, { tool: tool.name, args: viewArgs(tool.name, args) }])),
    results: new Map([...calls].map(([id, call]) => [id, call.text])),
  }
}

// Each turn's row in usage.json. A row no recorded turn ended with is the usage of
// one that updates.jsonl never saw end. The two files stamp an end a few
// milliseconds apart.
const SAME_END_MS = 5_000
function usageRows(usage: Json, turns: readonly HostTurn[], records: ReadonlyMap<HostTurn, Json>): Map<HostTurn, Json> {
  const rows = new Map<HostTurn, Json>()
  const left = new Map((Array.isArray(usage['turns']) ? usage['turns'] : []).map(record)
    .flatMap((row): Array<[Json, number]> => (Number.isNaN(Date.parse(str(row['endedAt']))) ? [] : [[row, Date.parse(str(row['endedAt']))]])))
  for (const turn of records.keys()) {
    const apart = (endedAt: number) => Math.abs(endedAt - (turn.endAt ?? NaN))
    const [row] = [...left].filter(([, endedAt]) => apart(endedAt) < SAME_END_MS).sort((a, b) => apart(a[1]) - apart(b[1]))[0] ?? []
    if (!row) continue
    rows.set(turn, row)
    left.delete(row)
  }
  for (const [row, endedAt] of left) {
    const turn = turns.filter(t => !records.has(t) && t.at !== undefined && t.at <= endedAt).at(-1)
    if (!turn) continue
    rows.set(turn, row)
    turn.endAt ??= endedAt
  }
  return rows
}

// A file under the name the session view reads it by.
function viewArgs(tool: string, args: Json): Json {
  const path = FILE_TOOLS.includes(tool) ? FILE_ARGS.map(name => str(args[name])).find(Boolean) : undefined
  return path ? { ...args, path } : args
}

// The messages of a chat_history, in the form an agent host stores them.
function hostMessages(rows: readonly Json[], live: boolean): HostMessage[] {
  return rows.flatMap((row): HostMessage[] => {
    const content = row['content']
    const text = Array.isArray(content) ? str(record(content[0])['text']) : str(content)
    // The first of them holds the workspace, which a summary keeps.
    const summary = row['synthetic_reason'] === 'compaction_meta' && !text.startsWith('<')
    if (row['type'] === 'tool_result') return [{ role: 'tool', content: [{ type: 'tool-result', result: content }], live, summary }]
    if (row['type'] === 'reasoning') {
      return [{ role: 'reasoning', content: (Array.isArray(row['summary']) ? row['summary'] : []).map(part => ({ type: 'reasoning', text: record(part)['text'] })), live, summary }]
    }
    if (typeof row['type'] !== 'string') return []
    const calls = (Array.isArray(row['tool_calls']) ? row['tool_calls'] : []).map(record)
      .map(call => ({ type: 'tool-call', toolName: grokToolName(str(call['name'])), args: parse(str(call['arguments'])) }))
    return [{ role: row['type'], content: calls.length > 0 ? [{ type: 'text', text }, ...calls] : content, live, summary }]
  })
}

/// Every message of a session, in order. A summary rewrites chat_history.jsonl; the
/// messages it took out are in the request that asked for it.
export function readGrokMessages(dir: string): HostMessage[] {
  const live = readLines(join(dir, 'chat_history.jsonl'))
  const seen = new Set(live.map(row => JSON.stringify(row)))
  const requests = join(dir, 'compaction_requests')
  const earlier = listDir(requests).map(name => readJson(join(requests, name)))
    .sort((a, b) => (str(a['created_at']) < str(b['created_at']) ? -1 : 1))
    .flatMap(request => (Array.isArray(request['chat_history']) ? request['chat_history'].map(record) : []))
    .filter(row => {
      const key = JSON.stringify(row)
      return !seen.has(key) && !!seen.add(key)
    })
  return [...hostMessages(earlier, false), ...hostMessages(live, true)]
}

/// The results as the model was given them; those a summary took out are gone from here.
export function readGrokResults(dir: string): Map<string, string> {
  return new Map(readLines(join(dir, 'chat_history.jsonl'))
    .filter(message => message['type'] === 'tool_result' && typeof message['content'] === 'string')
    .map(message => [str(message['tool_call_id']), str(message['content'])]))
}

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/// The updates of each helper a session started; what the session itself used depends on them.
export function grokHelperUpdates(dir: string): string[] {
  return listDir(join(dir, 'subagents')).map(id => join(grokSessionDir(dirname(dirname(dir)), id) ?? join(dirname(dir), id), 'updates.jsonl'))
}

/// The folder of a session in `<grok-home>/sessions`.
export function grokSessionDir(sessionsDir: string, sessionId: string): string | undefined {
  return listDir(sessionsDir).map(cwd => join(sessionsDir, cwd, sessionId)).find(existsSync)
}

export function grokSummary(dir: string): { title?: string; workspace?: string } {
  const summary = readJson(join(dir, 'summary.json'))
  const title = str(summary['generated_title']) || str(summary['session_summary'])
  const workspace = str(record(summary['info'])['cwd'])
  return { ...(title ? { title } : {}), ...(workspace ? { workspace } : {}) }
}

/// The session that started this one as its helper. Only the parent's folder says so.
export function grokSessionLineage(dir: string): SessionLineage | undefined {
  if (readJson(join(dir, 'summary.json'))['session_kind'] !== 'subagent') return undefined
  const id = basename(dir)
  const project = dirname(dir)
  const sessionsDir = dirname(project)
  const projects = [project, ...listDir(sessionsDir).map(cwd => join(sessionsDir, cwd)).filter(path => path !== project)]
  for (const path of projects) {
    const parentSessionId = listDir(path).find(session => session !== id && existsSync(join(path, session, 'subagents', id)))
    if (parentSessionId) return { parentSessionId, role: 'child', evidence: 'provider-recorded' }
  }
  return undefined
}
