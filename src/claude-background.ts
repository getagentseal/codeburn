import { normalizeContentBlocks } from './content-utils.js'
import { calculateCost } from './models.js'
import type { CachedTurn } from './session-cache.js'
import type { ClassifiedTurn, JournalEntry, ParsedApiCall } from './types.js'

// Claude Code bills calls it never writes to a transcript (auto mode checks,
// web search and fetch helpers, prompt suggestions), but its `cost-state` rows
// hold a running total of every call by model, subagents included. What a total
// holds beyond the recorded calls is that hidden usage. Every rule here errs
// towards counting too little: a row that cannot be squared with the transcript
// adds nothing.

const BACKGROUND_KEY_PREFIX = 'claude-background:'

export function isBackgroundKey(key: string | undefined): boolean {
  return key?.startsWith(BACKGROUND_KEY_PREFIX) ?? false
}

/// What a saved total is compared with.
export type BilledCall = Pick<ParsedApiCall, 'model' | 'usage' | 'cacheCreationOneHourTokens' | 'timestamp' | 'deduplicationKey'>

const KINDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'webSearch'] as const
type Usage = Record<typeof KINDS[number], number>
type UsageByModel = Map<string, Usage>
export type SavedTotal = { startedAt: number; models: Array<[model: string, usage: Usage]> }

// `/clear` restarts the total and logs its own line within milliseconds.
const CLEAR_SLACK_MS = 5_000

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, webSearch: 0 })
// `claude-opus-5-5[1m]` in a saved total is `claude-opus-5-5` in the transcript.
const modelId = (model: string) => model.replace(/\[.*$/, '')

function add(to: UsageByModel, model: string, usage: Usage): void {
  const sum = to.get(modelId(model)) ?? zero()
  for (const kind of KINDS) sum[kind] += usage[kind]
  to.set(modelId(model), sum)
}

function addCall(to: UsageByModel, call: BilledCall): void {
  add(to, call.model, {
    input: call.usage.inputTokens,
    output: call.usage.outputTokens,
    cacheRead: call.usage.cacheReadInputTokens,
    cacheWrite: call.usage.cacheCreationInputTokens,
    cacheWrite1h: call.cacheCreationOneHourTokens ?? 0,
    webSearch: call.usage.webSearchRequests,
  })
}

export function readSavedTotal(entry: JournalEntry): SavedTotal | undefined {
  const models = entry['modelUsage']
  if (entry.type !== 'cost-state' || !models || typeof models !== 'object') return undefined
  const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0
  const usageOf = (raw: unknown): Usage => {
    const count = (field: string) => number((raw as Record<string, unknown> | null)?.[field])
    return {
      input: count('inputTokens'),
      output: count('outputTokens'),
      cacheRead: count('cacheReadInputTokens'),
      cacheWrite: count('cacheCreationInputTokens'),
      cacheWrite1h: count('cacheCreationEphemeral1hInputTokens'),
      webSearch: count('webSearchRequests'),
    }
  }
  return {
    startedAt: number(entry['startTime']),
    models: Object.entries(models).map(([model, raw]) => [model, usageOf(raw)]),
  }
}

/// A fork or an old-style resume carries the other session's running total, and
/// the subagents behind it are filed under that session. A session opened by
/// `/clear` runs in the earlier one's process, so its total must start afresh.
export function holdsOtherSession(entries: JournalEntry[], sessionId: string): boolean {
  const cleared = entries.find(entry => entry.type === 'user'
    && normalizeContentBlocks(entry.message?.content).some(block => 'text' in block && typeof block.text === 'string' && block.text.startsWith('<command-name>/clear<')))
  const clearedAt = Date.parse(cleared?.timestamp ?? '')
  return entries.some(entry => (entry.sessionId !== undefined && entry.sessionId !== sessionId)
    || (entry.derivedFrom ?? []).some(id => id !== sessionId)
    || (entry.savedTotal !== undefined && clearedAt - entry.savedTotal.startedAt > CLEAR_SLACK_MS))
}

// A total below the transcript started late (a resume resets it), and one that
// lacks a transcript's model names models differently. Neither gives a usable
// difference. Output is left out: a subagent's can be CodeBurn's own estimate.
function covers(total: UsageByModel, recorded: UsageByModel): boolean {
  for (const [model, usage] of recorded) {
    if (KINDS.every(kind => usage[kind] === 0)) continue
    const saved = total.get(model)
    if (!saved || saved.input < usage.input || saved.cacheRead < usage.cacheRead
      || saved.cacheWrite < usage.cacheWrite || saved.webSearch < usage.webSearch) return false
  }
  return true
}

function hiddenCall(key: string, model: string, usage: Usage, after: ParsedApiCall): ParsedApiCall {
  const oneHour = Math.min(usage.cacheWrite1h, usage.cacheWrite)
  return {
    provider: 'claude',
    model,
    usage: {
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheCreationInputTokens: usage.cacheWrite,
      cacheReadInputTokens: usage.cacheRead,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: usage.webSearch,
    },
    // Many requests summed, so no per-request price tier.
    costUSD: calculateCost(model, usage.input, usage.output, usage.cacheWrite, usage.cacheRead, usage.webSearch, 'standard', oneHour, 'claude', false, 0),
    tools: [],
    mcpTools: [],
    skills: [],
    subagentTypes: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard',
    timestamp: after.timestamp,
    bashCommands: [],
    deduplicationKey: key,
    cacheCreationOneHourTokens: oneHour || undefined,
    supplementaryAccounting: true,
    ...(after.cwd ? { cwd: after.cwd } : {}),
  }
}

/// The calls of a parsed transcript that a saved total is compared with.
export function billedCallsOf(turns: CachedTurn[]): BilledCall[] {
  return turns.flatMap(turn => turn.calls)
    .filter(call => !isBackgroundKey(call.deduplicationKey))
    .map(({ model, timestamp, deduplicationKey, usage }) => ({ model, timestamp, deduplicationKey, usage, cacheCreationOneHourTokens: usage.cacheCreationOneHourTokens }))
}

/// The hidden usage each `cost-state` entry reveals, one call per model, keyed by
/// that entry; `callsAt` holds each entry's recorded calls. A later total adds only what earlier ones had not shown. The rows
/// carry no time, so a call takes the time of the last reply before its row.
export function backgroundCalls(
  sessionId: string,
  entries: JournalEntry[],
  callsAt: ParsedApiCall[][],
  subagentCalls: BilledCall[],
): Map<JournalEntry, ParsedApiCall[]> {
  const out = new Map<JournalEntry, ParsedApiCall[]>()
  const own: UsageByModel = new Map()
  const shown: UsageByModel = new Map()
  // Subagent files can repeat each other's messages, which are billed once.
  const seen = new Set(callsAt.flat().map(call => call.deduplicationKey))
  const subagents = subagentCalls.filter(call => !seen.has(call.deduplicationKey) && seen.add(call.deduplicationKey))
  let last: ParsedApiCall | undefined
  let latest = ''
  let rows = 0

  for (const [i, entry] of entries.entries()) {
    if (entry.timestamp && entry.timestamp > latest) latest = entry.timestamp
    for (const call of callsAt[i]!) {
      addCall(own, call)
      last = call
    }
    if (!entry.savedTotal || !last) continue

    const total: UsageByModel = new Map()
    for (const [model, usage] of entry.savedTotal.models) add(total, model, usage)
    const recorded: UsageByModel = new Map()
    for (const [model, usage] of own) add(recorded, model, usage)
    // The row was written before the next entry, so a subagent call up to then
    // may be in the total.
    const next = entries.slice(i + 1).find(e => e.timestamp)?.timestamp
    const until = next && next < latest ? latest : next
    for (const call of subagents) if (!until || call.timestamp <= until) addCall(recorded, call)
    if (!covers(total, recorded)) continue

    const calls: ParsedApiCall[] = []
    for (const [model, saved] of total) {
      const known = recorded.get(model) ?? zero()
      const before = shown.get(model) ?? zero()
      const fresh = zero()
      for (const kind of KINDS) {
        fresh[kind] = Math.max(0, saved[kind] - known[kind] - before[kind])
        before[kind] += fresh[kind]
      }
      shown.set(model, before)
      if (KINDS.every(kind => fresh[kind] === 0)) continue
      calls.push(hiddenCall(`${BACKGROUND_KEY_PREFIX}${sessionId}:${rows}:${model}`, model, fresh, last))
    }
    if (calls.length === 0) continue
    out.set(entry, calls)
    rows++
  }
  return out
}

/// Hidden calls are stored inside the turn they follow, but no prompt asked for
/// them, so reports get them as a turn of their own.
export function splitBackgroundTurn(turn: ClassifiedTurn): ClassifiedTurn[] {
  const hidden = turn.assistantCalls.filter(call => isBackgroundKey(call.deduplicationKey))
  if (hidden.length === 0) return [turn]
  const asked = turn.assistantCalls.filter(call => !isBackgroundKey(call.deduplicationKey))
  const background: ClassifiedTurn = {
    userMessage: '',
    assistantCalls: hidden,
    timestamp: hidden[0]!.timestamp,
    sessionId: turn.sessionId,
    ...(turn.gitBranch ? { gitBranch: turn.gitBranch } : {}),
    ...(turn.prRefs ? { prRefs: turn.prRefs } : {}),
    category: 'background',
    retries: 0,
    hasEdits: false,
  }
  return asked.length > 0 ? [{ ...turn, assistantCalls: asked }, background] : [background]
}
