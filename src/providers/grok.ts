import { readdir, stat } from 'fs/promises'
import type { Dirent } from 'fs'
import { basename, dirname, join } from 'path'
import { homedir } from 'os'

import { FS_SCAN_CONCURRENCY, mapWithConcurrency, readSessionFile, readSessionLines } from '../fs-utils.js'
import { calculateCost, getModelCosts, getShortModelName } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import type { CachedCall, CachedFile, CachedTurn } from '../session-cache.js'
import { isSqliteAvailable, isSqliteBusyError } from '../sqlite.js'
import type { CallFailure, ToolStep } from '../types.js'
import { hostCallDetails, hostMetaTitle, hostMetaWorkspace, readHostMeta, readHostSession, requestedEffort, type HostReply, type HostSession, type HostTurn } from './agent-host-session.js'
import { grokModelId, grokSessionDir, grokSummary, grokToolName, readGrokSessionDir, type GrokSessionDir } from './grok-session-dir.js'
import { NO_FOLDER, type ProbeRoot, type Provider, type SessionSource, type SessionParser, type ParsedProviderCall } from './types.js'

// Grok Build (xAI's coding CLI) stores one session per directory at
// <grok-home>/sessions/<url-encoded-cwd>/<uuid>/, where grok-home is $GROK_HOME
// or ~/.grok. Each session dir holds summary.json, signals.json, and the ACP
// log updates.jsonl.
//
// Newer Grok CLI versions append a `turn_completed` update with provider-recorded
// input/output/cache/reasoning usage. That record is authoritative: cached reads
// are part of input, and reasoning is a subset of output. Cache creation is
// treated as another input subset by analogy because the record exposes no
// separate fresh-input field; any per-record violation is clamped before pricing.
// Older sessions only carry
// `signals.json.contextTokensUsed` and the running `_meta.totalTokens` curve; for
// those we retain the old compaction-aware estimate and mark its cost estimated.
//
// <grok-home>/logs/unified.jsonl outlives the session dirs and logs every
// inference as `shell.turn.inference_done` (prompt_tokens includes
// cached_prompt_tokens, completion_tokens includes reasoning_tokens), so the
// long-context tier applies per request. It also names each tool run and each
// request that failed.
//
// A session dir whose turns recorded their usage (or that the log holds) is read
// as one session with everything it says: prompts, tools, files, the cost Grok
// recorded. The log then only splits each turn into its requests, and its own
// copy of them is dropped (recordedElsewhere). A turn's record counts what its
// helpers used; each helper has a dir of its own, so that part is taken off. A
// fork's dir repeats the turns it was forked from; those count in the original.
//
// A dir without any such record is only an estimate, and skipped while the log
// holds its session.
//
// Grok's background service keeps a record per session at
// <grok-home>/agent-host/sessions/<uuid>/usage.json: `session` totals plus one
// `turns[]` entry per completed turn with the provider-recorded token counts, the
// model that served the turn and its `modelCalls` count. A session that has one is
// read from it alone, one call per model call, so the call count is the provider's
// own and a long-context tier is chosen by the average prompt of a turn rather than
// by the session total. The three stores are alternatives, never summed. The file
// carries no tool or prompt text; those come from the chat's own database beside
// it, or from the session dir without one.

function defaultSessionsDir(): string {
  const home = process.env['GROK_HOME'] ?? join(homedir(), '.grok')
  return join(home, 'sessions')
}

function agentHostSessionsDir(sessionsDir: string): string {
  return join(dirname(sessionsDir), 'agent-host', 'sessions')
}

type GrokUsagePart = {
  model: string
  usage: GrokUsageValues
  modelCalls: number
  /// The cost the provider recorded, when it recorded all of it.
  costTicks?: number
  apiMs?: number
}

type GrokUsageTurn = {
  turnId: string
  /// The same in every record that repeats the turn. Its id alone may be a position.
  key: string
  timestamp: string
  /// One per model that served the turn; the first is the turn's own model.
  parts: GrokUsagePart[]
  incomplete: boolean
}

type GrokSummary = {
  info?: { id?: string; cwd?: string }
  created_at?: string
  updated_at?: string
  last_active_at?: string
  current_model_id?: string
  session_summary?: string
  generated_title?: string
}

type GrokSignals = {
  primaryModelId?: string
  modelsUsed?: string[]
  toolsUsed?: string[]
}

async function readJson<T>(path: string): Promise<T | null> {
  const content = await readSessionFile(path)
  if (content === null) return null
  try {
    return JSON.parse(content) as T
  } catch {
    return null
  }
}

function safeDecode(name: string): string {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

// updates.jsonl is one ACP JSON-RPC notification per line. Streamed chunks carry
// params._meta.{totalTokens, promptId}; completed turns carry snake_case
// params.update.{prompt_id, usage}.
type GrokUpdate = {
  params?: {
    _meta?: { totalTokens?: unknown; promptId?: unknown }
    update?: {
      sessionUpdate?: unknown
      prompt_id?: unknown
      usage?: unknown
      title?: unknown
      rawInput?: { command?: unknown; subagent_type?: unknown }
    }
  }
}

type GrokUsageValues = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  reasoningTokens: number
}

type GrokAuthoritativeUsage = GrokUsageValues & {
  modelUsage: Map<string, GrokUsageValues>
}

type GrokTokenTotals = {
  input: number
  cacheRead: number
  output: number
  cacheCreation: number
  reasoning: number
}

function emptyTokenTotals(): GrokTokenTotals {
  return { input: 0, cacheRead: 0, output: 0, cacheCreation: 0, reasoning: 0 }
}

const authoritativeTokenFields = [
  'inputTokens',
  'outputTokens',
  'cachedReadTokens',
  'cacheCreationTokens',
  'reasoningTokens',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// JSONL is third-party input. Keep the check local to this provider so bad
// usage fields become absent rather than leaking NaN, negative tokens, or a
// throwing arithmetic operation into the session aggregate.
function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  // Token counts this large are not meaningful in a session and can overflow
  // when summed or priced. Capping preserves the non-negative finite invariant.
  return Math.min(value, Number.MAX_SAFE_INTEGER)
}

function addTokenCounts(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right)
}

function readUsageNumber(usage: Record<string, unknown>, field: string): number | undefined {
  return finiteNonNegative(usage[field])
}

function readModelUsage(usage: Record<string, unknown>): Map<string, GrokUsageValues> {
  const modelUsage = usage['modelUsage']
  const result = new Map<string, GrokUsageValues>()
  if (!isRecord(modelUsage)) return result

  for (const [modelId, rawModelUsage] of Object.entries(modelUsage)) {
    if (!modelId || !isRecord(rawModelUsage)) continue
    const values = authoritativeTokenFields.map((field) => finiteNonNegative(rawModelUsage[field]))
    if (!values.some((value) => value !== undefined)) continue
    result.set(modelId, {
      inputTokens: values[0] ?? 0,
      outputTokens: values[1] ?? 0,
      cacheReadTokens: values[2] ?? 0,
      cacheCreationTokens: values[3] ?? 0,
      reasoningTokens: values[4] ?? 0,
    })
  }
  return result
}

function parseAuthoritativeUsage(raw: unknown): GrokAuthoritativeUsage | null {
  if (!isRecord(raw)) return null

  const values = authoritativeTokenFields.map((field) => readUsageNumber(raw, field))
  const modelUsage = readModelUsage(raw)
  return {
    inputTokens: values[0] ?? 0,
    outputTokens: values[1] ?? 0,
    cacheReadTokens: values[2] ?? 0,
    cacheCreationTokens: values[3] ?? 0,
    reasoningTokens: values[4] ?? 0,
    modelUsage,
  }
}

function chooseAuthoritativeModel(modelIds: string[], existingModel: string): string {
  // modelUsage is the best attribution signal, but it may contain a newer
  // provider id that this checkout cannot price yet (for example
  // `grok-4.6-build`). Prefer an actual model id when it prices; otherwise keep
  // the existing summary/signals id when that one prices, avoiding a truthful
  // but $0 row. If neither prices, retain the actual model id for attribution.
  const pricedActualModel = modelIds.find((modelId) => getModelCosts(modelId) !== null)
  if (pricedActualModel) return pricedActualModel
  if (getModelCosts(existingModel) !== null) return existingModel
  return modelIds[0] ?? existingModel
}

// Single pass over updates.jsonl: retain the old per-turn totalTokens estimate,
// the deduplicated authoritative turn records, and the real tool calls.
function parseUpdates(updates: string): {
  usage: GrokTokenTotals
  modelIds: string[]
  authoritative: boolean
  hasUncompletedTurn: boolean
  tools: string[]
  bashCommands: string[]
  subagentTypes: string[]
} {
  const turns = new Map<string, { first: number; last: number }>()
  const completedUsages = new Map<string, GrokAuthoritativeUsage>()
  const tools: string[] = []
  const bashCommands: string[] = []
  const subagentTypes: string[] = []
  // Compaction-aware fresh input: a large drop in totalTokens means the context
  // was compacted and rebuilt, so we sum each segment's peak rather than the
  // single global peak (which would lose everything before the last compaction).
  let prevTotal = -1
  let segmentPeak = 0
  let inputFresh = 0
  let completedWithoutPromptId = 0

  for (const line of updates.split('\n')) {
    if (!line.trim()) continue
    let params: GrokUpdate['params']
    try {
      params = (JSON.parse(line) as GrokUpdate).params
    } catch {
      continue
    }
    if (!params) continue

    const total = finiteNonNegative(params._meta?.totalTokens)
    if (total !== undefined) {
      if (prevTotal >= 0 && total < prevTotal * 0.5) {
        inputFresh = addTokenCounts(inputFresh, segmentPeak) // close the segment a compaction just ended
        segmentPeak = 0
      }
      if (total > segmentPeak) segmentPeak = total
      prevTotal = total

      const promptId = typeof params._meta?.promptId === 'string' ? params._meta.promptId : undefined
      if (promptId) {
        const turn = turns.get(promptId)
        if (!turn) turns.set(promptId, { first: total, last: total })
        else turn.last = total
      }
    }

    const update = params.update
    if (update?.sessionUpdate === 'turn_completed') {
      const usage = parseAuthoritativeUsage(update.usage)
      if (usage) {
        const promptId = typeof update.prompt_id === 'string' && update.prompt_id.length > 0
          ? update.prompt_id
          : `turn_completed:${completedWithoutPromptId++}`
        // Re-emitted turn_completed notifications are cumulative updates for
        // the same turn. Last write wins so they cannot double count.
        completedUsages.set(promptId, usage)
      }
    }

    if (update?.sessionUpdate === 'tool_call' && typeof update.title === 'string') {
      tools.push(grokToolName(update.title))
      if (update.title === 'run_terminal_command' && typeof update.rawInput?.command === 'string') {
        bashCommands.push(...extractBashCommands(update.rawInput.command))
      }
      if (update.title === 'spawn_subagent' && typeof update.rawInput?.subagent_type === 'string') {
        subagentTypes.push(update.rawInput.subagent_type)
      }
    }
  }

  inputFresh = addTokenCounts(inputFresh, segmentPeak) // close the final segment
  let sumFirst = 0
  let output = 0
  for (const { first, last } of turns.values()) {
    sumFirst = addTokenCounts(sumFirst, first)
    output = addTokenCounts(output, Math.max(0, last - first))
  }
  // Fresh input (summed segment peaks) is billed once; the rest of the per-turn
  // re-sends are cache reads (Grok caches them, even though it reports nothing).
  const estimated = {
    input: inputFresh,
    cacheRead: Math.max(0, sumFirst - inputFresh),
    output,
  }

  const usageTotals = emptyTokenTotals()
  const modelIds: string[] = []
  const seenModelIds = new Set<string>()
  for (const usage of completedUsages.values()) {
    addUsageToTotals(usageTotals, usage)
    for (const modelId of usage.modelUsage.keys()) {
      if (seenModelIds.has(modelId)) continue
      seenModelIds.add(modelId)
      modelIds.push(modelId)
    }
  }

  // Decide from the final, prompt-deduplicated records. A positive modelUsage
  // entry is attribution metadata only; it is not a substitute for the
  // top-level accounting fields. This also prevents a superseded positive
  // record from suppressing the streaming fallback.
  const hasPositiveCompletedUsage = [...completedUsages.values()].some(hasPositiveTopLevelUsage)
  if (!hasPositiveCompletedUsage || !hasPositiveTotals(usageTotals)) {
    // Older Grok CLI versions have no completed usage record. Keep the
    // heuristic only here; blending it into a real record would reintroduce the
    // large over-count this parser is fixing. A record that only has modelUsage,
    // or whose final deduplicated values are empty, is treated the same way.
    return {
      usage: { input: estimated.input, cacheRead: estimated.cacheRead, output: estimated.output, cacheCreation: 0, reasoning: 0 },
      modelIds: [],
      authoritative: false,
      hasUncompletedTurn: false,
      tools,
      bashCommands,
      subagentTypes,
    }
  }

  const hasUncompletedTurn = [...turns.keys()].some(promptId => !completedUsages.has(promptId))

  // calculateCost follows the cache-exclusive input convention used by the
  // other real-usage providers. Each record is decomposed before its totals
  // are added, so an inconsistent record cannot consume another record's fresh
  // input budget.
  return {
    usage: usageTotals,
    modelIds,
    authoritative: true,
    hasUncompletedTurn,
    tools,
    bashCommands,
    subagentTypes,
  }
}

function hasPositiveTopLevelUsage(usage: GrokAuthoritativeUsage): boolean {
  return usage.inputTokens > 0
    || usage.outputTokens > 0
    || usage.cacheReadTokens > 0
    || usage.cacheCreationTokens > 0
    || usage.reasoningTokens > 0
}

function addUsageToTotals(totals: GrokTokenTotals, usage: GrokUsageValues): void {
  // `cacheCreationTokens` is treated as an input subset by analogy. Clamp the
  // exclusive portion per record before summing the session. Reasoning is
  // reported inside outputTokens by Grok, so clamp it to that same record's
  // output before the session totals are accumulated.
  const reasoningTokens = Math.min(usage.reasoningTokens, usage.outputTokens)
  totals.input = addTokenCounts(
    totals.input,
    Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheCreationTokens),
  )
  totals.cacheRead = addTokenCounts(totals.cacheRead, usage.cacheReadTokens)
  totals.output = addTokenCounts(totals.output, usage.outputTokens)
  totals.cacheCreation = addTokenCounts(totals.cacheCreation, usage.cacheCreationTokens)
  totals.reasoning = addTokenCounts(totals.reasoning, reasoningTokens)
}

function hasPositiveTotals(totals: GrokTokenTotals): boolean {
  return totals.input > 0
    || totals.cacheRead > 0
    || totals.output > 0
    || totals.cacheCreation > 0
    || totals.reasoning > 0
}

// `costUsdTicks`, per the CLI's own docs (17-sessions.md, "grok usage").
const TICKS_PER_USD = 1e10

// An absent cost means unreported, and a partial one is not the turn's cost.
function recordedTicks(record: Record<string, unknown>): number | undefined {
  if (record['costIsPartial'] === true || record['usageIsIncomplete'] === true) return undefined
  return finiteNonNegative(record['costUsdTicks']) || undefined
}

const usageFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'reasoningTokens'] as const

// A turn's top-level fields are what it used; `modelUsage` splits them by model
// (a helper may run on another one). The split is taken only when it adds up.
function usageParts(entry: Record<string, unknown>, usage: GrokUsageValues, model: string): GrokUsagePart[] {
  const part = (id: string, record: Record<string, unknown>, values: GrokUsageValues): GrokUsagePart => ({
    model: id,
    usage: values,
    // Tokens without a usable call count are one call.
    modelCalls: readModelCalls(record),
    costTicks: recordedTicks(record),
    apiMs: finiteNonNegative(record['apiDurationMs']) || undefined,
  })
  const whole = part(model, entry, usage)
  const split = Object.entries(isRecord(entry['modelUsage']) ? entry['modelUsage'] : {}).flatMap(([id, record]) => {
    const values = isRecord(record) ? parseAuthoritativeUsage(record) : null
    return values && hasPositiveTopLevelUsage(values) ? [part(id, record as Record<string, unknown>, values)] : []
  })
  if (split.length === 1) whole.apiMs ??= split[0]!.apiMs
  if (whole.costTicks === undefined) for (const p of split) p.costTicks = undefined
  const addsUp = usageFields.every(field => split.reduce((sum, p) => sum + p.usage[field], 0) === usage[field])
    && split.reduce((sum, p) => sum + (p.costTicks ?? 0), 0) === (whole.costTicks ?? 0)
  if (split.length < 2 || !addsUp) return [whole]
  return split.sort((a, b) => Number(b.model === model) - Number(a.model === model))
}

// usage.json: each `turns[]` entry carries the top-level fields of a
// `turn_completed` record plus `turnId`, `endedAt`, `primaryModelId` and
// `modelCalls`.
function parseUsageFile(raw: string | null): GrokUsageTurn[] | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['turns'])) return null

  const session = isRecord(parsed['session']) ? parsed['session'] : null
  const sessionModel = session?.['primaryModelId']
  const turns: GrokUsageTurn[] = []
  parsed['turns'].forEach((entry: unknown, index: number) => {
    if (!isRecord(entry)) return
    const usage = parseAuthoritativeUsage(entry)
    // A turn that cannot be placed in time cannot be reported by period.
    const timestamp = isoTimestamp(entry['endedAt'])
    if (!usage || !hasPositiveTopLevelUsage(usage) || !timestamp) return
    const recordedTurnId = entry['turnId']
    const recordedModel = entry['primaryModelId']
    // Turns are appended, so the position stands in for a missing id.
    const turnId = typeof recordedTurnId === 'string' && recordedTurnId ? recordedTurnId : `turn-${index + 1}`
    turns.push({
      turnId,
      key: `${turnId}@${Date.parse(timestamp)}`,
      timestamp,
      parts: usageParts(entry, usage, typeof recordedModel === 'string' && recordedModel
        ? recordedModel
        : typeof sessionModel === 'string' && sessionModel ? sessionModel : 'grok-build'),
      incomplete: entry['usageIsIncomplete'] === true,
    })
  })
  return turns
}

function isoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  const milliseconds = Date.parse(value)
  return Number.isNaN(milliseconds) ? '' : new Date(milliseconds).toISOString()
}

// Far above any real turn: a corrupt count must not become as many calls.
const MAX_MODEL_CALLS = 10_000

function readModelCalls(record: Record<string, unknown>): number {
  const calls = finiteNonNegative(record['modelCalls'])
  return calls === undefined || calls < 1 ? 1 : Math.min(Math.floor(calls), MAX_MODEL_CALLS)
}

// The per-call split of a turn is not recorded. An even split is close, since
// every call of a turn re-sends nearly the same context; the remainder goes to
// the last call so the parts sum back to the provider's total exactly.
function shareOf(total: number, parts: number, index: number): number {
  if (parts <= 1) return total
  const base = Math.floor(total / parts)
  return index === parts - 1 ? total - base * (parts - 1) : base
}

async function usageFileFor(agentHostDir: string, sessionId: string): Promise<string | null> {
  const path = join(agentHostDir, sessionId, 'usage.json')
  return (await stat(path).catch(() => null))?.isFile() ? path : null
}

async function discoverUsageSessions(agentHostDir: string): Promise<SessionSource[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(agentHostDir, { withFileTypes: true })
  } catch {
    return []
  }
  // A session with no model call never gets a usage record; the stat keeps it
  // out of the sources without reading anything.
  const sources = await mapWithConcurrency(entries, FS_SCAN_CONCURRENCY, async entry => {
    if (!entry.isDirectory()) return null
    const path = await usageFileFor(agentHostDir, entry.name)
    if (!path) return null
    const meta = readHostMeta(dirname(path))
    const workspace = hostMetaWorkspace(meta)
    return { createdAt: Number(meta?.createdAtMs) || 0, source: { path, project: workspace ? basename(workspace) : NO_FOLDER, provider: 'grok' } }
  })
  // Oldest first, so a turn a fork repeats counts in the session that made it.
  return sources.filter(found => found !== null).sort((a, b) => a.createdAt - b.createdAt).map(found => found.source)
}

export type CliUsage = { turn: string; model: string; tokens: number; from: number; to: number }

// A record gives a turn's end and its time in the model, not its start; this
// much more is left for its tools.
const TOOL_TIME_MS = 60 * 60_000

/// What each recorded turn of the CLI used of each model, and the time it ran in.
export async function cliUsage(sessionsDir = defaultSessionsDir()): Promise<CliUsage[]> {
  const sources = await discoverUsageSessions(agentHostSessionsDir(sessionsDir))
  const sessions = await mapWithConcurrency(sources, FS_SCAN_CONCURRENCY, async ({ path }) => {
    let previous = 0
    return (parseUsageFile(await readSessionFile(path)) ?? []).map(({ key, timestamp, parts }) => {
      const to = Date.parse(timestamp)
      const from = Math.max(previous, to - TOOL_TIME_MS - parts.reduce((sum, part) => sum + (part.apiMs ?? 0), 0))
      previous = to
      return { key, used: parts.map(({ model, usage }) => ({ turn: `${key}:${model}`, model, tokens: usage.inputTokens + usage.outputTokens, from, to })) }
    })
  })
  // By key: a fork's record repeats the turns it started from.
  return [...new Map(sessions.flat().map(turn => [turn.key, turn.used])).values()].flat()
}

// The chat as the CLI stored it beside its usage. A locked database is retried
// by the caller; one that cannot be read costs the details, never the usage.
function storedChat(dir: string): HostSession | null {
  if (!isSqliteAvailable()) return null
  try {
    return readHostSession(dir)
  } catch (err) {
    if (isSqliteBusyError(err)) throw err
    return null
  }
}

function chatTurnFor(chat: HostSession, turn: GrokUsageTurn): HostTurn | undefined {
  const ended = Date.parse(turn.timestamp)
  return chat.turns.find(t => t.requestId === turn.turnId || t.runId === turn.turnId)
    ?? chat.turns.filter(t => t.at !== undefined && t.at <= ended).at(-1)
}

type CallBase = Pick<ParsedProviderCall, 'provider' | 'webSearchRequests' | 'sessionId' | 'project' | 'projectPath' | 'workingDirectory' | 'gitBranch'>

// One call per model call of a completed turn. `addUsageToTotals` applies the
// same cache-exclusive input decomposition and per-record reasoning clamp as the
// session-dir path, so the two agree on what a record's fields mean.
function* recordedCalls(
  turn: GrokUsageTurn, base: CallBase, chat: HostSession | null, chatTurn: HostTurn | undefined, keyOf: (position: number) => string,
  first: { tools?: string[]; bashCommands?: string[]; subagentTypes?: string[]; userMessage?: string } = {},
): Generator<ParsedProviderCall> {
  let position = 0
  for (const [partIndex, { model, usage, modelCalls, costTicks, apiMs }] of turn.parts.entries()) {
    const totals = emptyTokenTotals()
    addUsageToTotals(totals, usage)
    const effort = chat ? requestedEffort(chat, model) : undefined

    for (let index = 0; index < modelCalls; index++) {
      const part = (total: number) => shareOf(total, modelCalls, index)
      const inputTokens = part(totals.input)
      const cacheReadInputTokens = part(totals.cacheRead)
      const cacheCreationInputTokens = part(totals.cacheCreation)
      // Reasoning is reported inside output; the repo contract wants the
      // two split (see the session-dir path). The full output is priced
      // once, which is what the downstream `output + reasoning` recompute
      // reproduces.
      const outputTokens = part(totals.output - totals.reasoning)
      const reasoningTokens = part(totals.reasoning)

      // The turn's own model wrote its replies, one per call; a reply past
      // the recorded count joins the last call.
      const lastCall = index === modelCalls - 1
      const replies = chatTurn && partIndex === 0 ? chatTurn.replies.slice(index, lastCall ? undefined : index + 1) : []
      const opening = position === 0 ? first : {}
      const prompt = partIndex === 0 && index === 0 ? chatTurn?.prompt : undefined

      yield {
        ...base,
        model,
        inputTokens,
        outputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        cachedInputTokens: cacheReadInputTokens,
        reasoningTokens,
        ...(costTicks !== undefined
          ? { costUSD: part(costTicks) / TICKS_PER_USD, costFromBilling: true }
          : { costUSD: calculateCost(model, inputTokens, outputTokens + reasoningTokens, cacheCreationInputTokens, cacheReadInputTokens, 0) }),
        // An incomplete record may leave out what helpers used.
        costIsEstimated: turn.incomplete,
        speed: 'standard',
        ...(effort ? { effort } : {}),
        ...(apiMs !== undefined ? { activeDurationMs: part(apiMs) } : {}),
        ...(chatTurn && partIndex === 0
          ? hostCallDetails(chatTurn, replies, { first: index === 0, last: lastCall })
          : { tools: opening.tools ?? [], bashCommands: opening.bashCommands ?? [], subagentTypes: opening.subagentTypes ?? [] }),
        timestamp: replies[0]?.at !== undefined ? new Date(replies[0].at).toISOString() : turn.timestamp,
        deduplicationKey: keyOf(position++),
        turnId: turn.turnId,
        userMessage: prompt ?? opening.userMessage ?? '',
      }
    }
  }
}

function createUsageParser(source: SessionSource, sessionsDir: string): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const turns = parseUsageFile(await readSessionFile(source.path))
      if (!turns) return
      const dir = dirname(source.path)
      const sessionId = basename(dir)
      const meta = readHostMeta(dir)
      const workspace = hostMetaWorkspace(meta)
      const chat = storedChat(dir)
      const older = chat ? null : await readSessionDirInfo(grokSessionDir(sessionsDir, sessionId))
      const told = new Set<HostTurn>()

      const base = {
        provider: source.provider,
        webSearchRequests: 0,
        sessionId,
        project: workspace ? basename(workspace) : source.project,
        projectPath: workspace,
        ...(workspace ? { workingDirectory: workspace } : {}),
        ...(chat?.branch ? { gitBranch: chat.branch } : {}),
      }

      for (const [index, turn] of turns.entries()) {
        const match = chat ? chatTurnFor(chat, turn) : undefined
        const chatTurn = match && !told.has(match) ? match : undefined
        if (chatTurn) told.add(chatTurn)
        // Served once: a fork or a resumed session repeats the turns it started from.
        // Without its prompts a session is named by its title, on its first call only.
        yield* recordedCalls(turn, base, chat, chatTurn, position => `grok:usage:${turn.key}:${position}`,
          index === 0 ? { ...older, userMessage: chat ? '' : hostMetaTitle(meta) ?? '' } : {})
      }

      // A turn that failed before the model answered used nothing and has no record.
      for (const turn of chat?.turns ?? []) {
        if (told.has(turn) || !turn.failure || turn.replies.length > 0 || turn.at === undefined) continue
        yield {
          ...base,
          ...NO_USAGE,
          ...hostCallDetails(turn, [], { first: true, last: true }),
          model: turn.model ?? chat?.requested?.model ?? 'grok-build',
          timestamp: new Date(turn.at).toISOString(),
          deduplicationKey: `grok:usage:${turn.requestId ?? `${sessionId}:${turn.index}`}${FAILED}`,
          turnId: turn.requestId ?? `turn:${turn.index}`,
          userMessage: turn.prompt,
        }
      }
    },
  }
}

const FAILED = ':failed'
// Keys of a request in the log, of the same request read with its session dir, of a
// turn of a session dir the log could not split, and of a turn a fork copied. The
// last two hold the time the turn covers.
const LOGGED = 'grok:unified:'
const IN_DIR = 'grok:session:'
const EVEN_SPLIT = 'grok:turn:'
const COPIED = 'grok:copy:'
const COVERS = /:(\d+)-(\d+):\d+$/

const NO_USAGE = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0,
  costUSD: 0, speed: 'standard' as const,
}

// Fields of a usage record that add up over what it covers.
const TOKEN_SUMS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'reasoningTokens']
const RECORD_SUMS = [...TOKEN_SUMS, 'modelCalls', 'costUsdTicks', 'apiDurationMs']

// A turn's record without what its helpers used. One that used more than the record
// holds was not counted in it.
function withoutHelpers(record: Record<string, unknown>, helpers: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
  const left = { ...record }
  for (const helper of helpers) {
    const rest = (field: string) => (finiteNonNegative(left[field]) ?? 0) - (finiteNonNegative(helper[field]) ?? 0)
    if (TOKEN_SUMS.some(field => rest(field) < 0)) continue
    for (const field of RECORD_SUMS) if (left[field] !== undefined) left[field] = rest(field)
    const models = isRecord(helper['modelUsage']) ? helper['modelUsage'] : {}
    if (isRecord(left['modelUsage'])) left['modelUsage'] = Object.fromEntries(Object.entries(left['modelUsage'])
      .map(([model, usage]) => [model, isRecord(usage) && isRecord(models[model]) ? withoutHelpers(usage, [models[model]]) : usage] as const)
      .filter(([, usage]) => isRecord(usage) && usedTokens(usage) > 0))
  }
  return left
}

const hasUsage = (record: Record<string, unknown>) => {
  const usage = parseAuthoritativeUsage(record)
  return usage !== null && hasPositiveTopLevelUsage(usage)
}

const usedTokens = (record: Record<string, unknown>) => ['inputTokens', 'outputTokens'].reduce((sum, field) => sum + (finiteNonNegative(record[field]) ?? 0), 0)

type HelperUse = { id: string; endAt: number; record: Record<string, unknown> }

// What a helper used, as it is counted in its own session: each turn it recorded,
// else its requests in the log.
function helperUses(id: string, sessionsDir: string, logged: ReadonlyMap<string, LoggedRequest[]>): HelperUse[] {
  const dir = grokSessionDir(sessionsDir, id)
  const helper = dir ? readGrokSessionDir(dir) : null
  const uses = (helper?.session.turns ?? []).flatMap((turn): HelperUse[] => {
    const record = helper!.records.get(turn) ?? helper!.rows.get(turn)
    if (!record || !hasUsage(record)) return []
    const costUsdTicks = recordedTicks(record) ?? recordedTicks(helper!.rows.get(turn) ?? {})
      ?? pricedTicks(record, turn.model ?? helper!.session.requested?.model ?? 'grok-build')
    return [{ id, endAt: turn.endAt ?? 0, record: { ...record, costUsdTicks } }]
  })
  if (uses.length > 0) return uses
  return (logged.get(id) ?? []).flatMap((request): HelperUse[] => {
    if (!request.usage) return []
    const { prompt, cached, completion, reasoning } = request.usage
    const record = { inputTokens: prompt, cachedReadTokens: cached, outputTokens: completion, reasoningTokens: reasoning, modelCalls: 1 }
    return [{ id, endAt: Date.parse(request.ts), record: { ...record, costUsdTicks: pricedTicks(record, request.model ?? 'grok-build') } }]
  })
}

function pricedTicks(record: Record<string, unknown>, model: string): number {
  const totals = emptyTokenTotals()
  addUsageToTotals(totals, parseAuthoritativeUsage(record)!)
  return calculateCost(model, totals.input, totals.output, totals.cacheCreation, totals.cacheRead, 0) * TICKS_PER_USD
}

// Each reply with the request that wrote it: the one it began in, else the last before it.
function repliesOf(turn: HostTurn, requests: readonly LoggedRequest[]): HostReply[][] {
  const groups: HostReply[][] = requests.map(() => [])
  const starts = requests.map(request => Date.parse(request.ts) - (request.elapsedMs ?? 0))
  for (const reply of turn.replies) {
    const index = starts.filter(start => reply.at !== undefined && start <= reply.at).length - 1
    groups[Math.max(0, index)]!.push(reply)
  }
  return groups
}

const startOf = (request: LoggedRequest) => Date.parse(request.ts) - (request.elapsedMs ?? 0)

// The calls of a session dir whose turns recorded their usage, or whose session the
// log holds. The log splits a turn into its requests; without it, or with only some
// of them left there, the turn's record is split evenly.
async function* sessionDirCalls(source: SessionSource, dir: string, chat: GrokSessionDir, requests: readonly LoggedRequest[], log: ReadonlyMap<string, LoggedRequest[]>): AsyncGenerator<ParsedProviderCall> {
  const { session, records, rows, spawns, forked } = chat
  const base: CallBase = {
    provider: source.provider,
    webSearchRequests: 0,
    sessionId: session.id,
    project: source.project,
    projectPath: session.workspace,
    ...(session.workspace ? { workingDirectory: session.workspace } : {}),
    ...(session.branch ? { gitBranch: session.branch } : {}),
  }
  const uses = [...chat.helpers.keys()].flatMap(id => helperUses(id, dirname(dirname(dir)), log))
  const turnIdOf = (turn: HostTurn) => turn.requestId ?? `turn:${turn.index}`

  const logged = function* (turn: HostTurn | undefined, own: readonly LoggedRequest[], record?: Record<string, unknown>): Generator<ParsedProviderCall> {
    const models = own.map(request => request.model ?? turn?.model ?? session.requested?.model ?? 'grok-build')
    const usages = own.map((request, i) => requestUsage(request, models[i]!))
    const priced = usages.reduce((sum, usage) => sum + usage.costUSD, 0)
    const used = own.reduce((sum, request) => sum + loggedTokens(request), 0)
    // The recorded cost, and the price of what was used beyond the record.
    const ticks = record && recordedTicks(record)
    const cost = ticks !== undefined ? ticks / TICKS_PER_USD + priced * (used - usedTokens(record!)) / used : undefined
    const groups = turn ? repliesOf(turn, own) : []
    for (const [index, request] of own.entries()) {
      const effort = requestedEffort(session, models[index])
      const share = priced > 0 ? usages[index]!.costUSD / priced : loggedTokens(request) / used
      yield {
        ...base,
        model: models[index]!,
        ...usages[index]!,
        ...(cost !== undefined ? { costUSD: cost * share, costFromBilling: true } : {}),
        ...(effort ? { effort } : {}),
        tools: [], bashCommands: [],
        ...(turn ? hostCallDetails(turn, groups[index]!, { first: index === 0, last: index === own.length - 1 }) : {}),
        timestamp: new Date(startOf(request)).toISOString(),
        ...(request.elapsedMs ? { activeDurationMs: request.elapsedMs, generationMs: request.elapsedMs } : {}),
        ...(request.interrupted ? { interrupted: true } : {}),
        ...(request.failure ? { failure: request.failure } : {}),
        deduplicationKey: `${IN_DIR}${requestKey(request)}`,
        turnId: turn ? turnIdOf(turn) : request.turnId ?? request.ts,
        userMessage: index === 0 ? turn?.prompt ?? '' : '',
      }
    }
  }

  // The time each turn ran in; one whose start is missing began after the turn before it.
  let previousEnd = -Infinity
  const spans = session.turns.map((turn, index) => {
    const began = previousEnd
    previousEnd = turn.endAt ?? previousEnd
    return { turn, began, from: turn.at ?? began, to: turn.endAt ?? session.turns[index + 1]?.at ?? Infinity, own: [] as LoggedRequest[] }
  })
  // The log's prompt id is the last one it saw begin, which need not be the one that ran.
  // A request of no turn here stays with the log.
  for (const request of requests) {
    const start = startOf(request)
    const span = spans.find(({ turn, from, to }) => (turn.at ?? turn.endAt) !== undefined && start >= from && start <= to)
      ?? spans.find(({ turn }) => turn.requestId !== undefined && turn.requestId === request.turnId)
    span?.own.push(request)
  }

  for (const { turn, began, from, own } of spans) {
    const end = turn.endAt ?? Infinity
    const row = rows.get(turn)
    // A turn records the helpers it started that finished before it did; usage.json
    // those that finished since the turn before, whichever started them.
    const started = uses.filter(use => use.endAt <= end && spawns.filter(spawn => spawn.id === use.id && (spawn.turn?.at ?? 0) <= use.endAt).at(-1)?.turn === turn)
    const finished = uses.filter(use => use.endAt > began && use.endAt <= end)
    const whole = records.get(turn) ?? row
    const used = own.reduce((sum, request) => sum + loggedTokens(request), 0)
    let record = whole && (used === usedTokens(whole) ? whole : withoutHelpers(whole, (records.has(turn) ? started : finished).map(use => use.record)))
    // A record that lacks only a helper still running, or stopped, is whole without it.
    if (record && spawns.some(spawn => spawn.turn === turn && !started.some(use => use.id === spawn.id))) record = { ...record, usageIsIncomplete: false }
    // Such a turn's cost is only in usage.json.
    if (record && row && record['costUsdTicks'] === undefined) {
      const rest = withoutHelpers(row, finished.map(use => use.record))
      if (usedTokens(rest) === usedTokens(record)) record = { ...record, costUsdTicks: rest['costUsdTicks'] }
    }

    const copied = forked !== undefined && (turn.endAt ?? turn.at ?? 0) <= forked.at
    if (used > 0 && (!record || used >= usedTokens(record))) {
      yield* logged(turn, own, record)
      continue
    }
    const usage = record && parseAuthoritativeUsage(record)
    const ended = turn.endAt ?? turn.at ?? (own.length > 0 ? Date.parse(own.at(-1)!.ts) : chat.updatedAt)
    if (record && usage && hasPositiveTopLevelUsage(usage) && ended !== undefined) {
      const turnId = turnIdOf(turn)
      const model = chooseAuthoritativeModel([...usage.modelUsage.keys()].map(grokModelId), turn.model ?? session.requested?.model ?? 'grok-build')
      const parts = usageParts(record, usage, model).map(part => ({ ...part, model: grokModelId(part.model) }))
      const time = `${Math.max(0, Math.min(from, ...own.map(startOf)))}-${ended}`
      const prefix = copied ? `${COPIED}${session.id}:${forked.from}` : `${EVEN_SPLIT}${session.id}:${turn.index}`
      yield* recordedCalls({ turnId, key: turnId, timestamp: new Date(ended).toISOString(), parts, incomplete: record['usageIsIncomplete'] === true }, base, session, turn,
        position => `${prefix}:${time}:${position + 1}`)
      // The record's calls already carry the turn's prompt and tools.
      yield* logged(undefined, own.filter(request => request.failure))
      continue
    }
    if (copied) continue
    if (own.length > 0) yield* logged(turn, own)
    else if (turn.at !== undefined) {
      // Grok records no usage for a reply that was stopped, or has not finished.
      yield {
        ...base,
        ...NO_USAGE,
        ...hostCallDetails(turn, turn.replies, { first: true, last: true }),
        costIsEstimated: true,
        model: turn.model ?? session.requested?.model ?? 'grok-build',
        timestamp: new Date(turn.at).toISOString(),
        // It covers no time, so nothing the log says of the turn is taken for a copy.
        deduplicationKey: `${EVEN_SPLIT}${session.id}:${turn.index}:${turn.at}-${turn.at}:1`,
        turnId: turnIdOf(turn),
        userMessage: turn.prompt,
      }
    }
  }
}

function createParser(source: SessionSource, seenKeys: Set<string>, unifiedLogPath: string): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const dir = dirname(source.path)
      const summary = await readJson<GrokSummary>(join(dir, 'summary.json'))
      if (!summary) return
      const logged = await loggedRequests(unifiedLogPath)
      const requests = logged.get(summary.info?.id ?? basename(dir)) ?? logged.get(basename(dir)) ?? []
      const chat = readGrokSessionDir(dir)
      // Records that do not say when they were made can only be added up.
      const recorded = [...chat?.records ?? [], ...chat?.rows ?? []].filter(([, record]) => hasUsage(record))
      if (chat && (requests.length > 0 || (recorded.length > 0 && recorded.every(([turn]) => (turn.endAt ?? turn.at) !== undefined)))) {
        yield* sessionDirCalls(source, dir, chat, requests, logged)
        return
      }
      if (requests.length > 0) return
      const updates = await readSessionFile(source.path)
      if (updates === null) return

      const signals = await readJson<GrokSignals>(join(dir, 'signals.json'))
      const existingModel =
        summary.current_model_id ?? signals?.primaryModelId ?? signals?.modelsUsed?.[0] ?? 'grok-build'
      const parsed = parseUpdates(updates)
      if (!hasPositiveTotals(parsed.usage)) return

      const timestamp = summary.updated_at ?? summary.last_active_at ?? summary.created_at ?? ''
      const sessionId = summary.info?.id ?? basename(dir)

      // Multi-model attribution is deliberately out of scope: modelUsage may
      // help choose a priced attribution id, but top-level totals remain the
      // accounting source and one session uses one model's rate.
      const model = parsed.authoritative ? chooseAuthoritativeModel(parsed.modelIds, existingModel) : existingModel

      const baseDedupKey = `${source.provider}:${dir}:${timestamp}:${sessionId}`
      if (seenKeys.has(baseDedupKey)) return
      seenKeys.add(baseDedupKey)

      // `addUsageToTotals` clamps reasoning per authoritative record before
      // summing, so the aggregate preserves this identity as well.
      const reasoningTokens = parsed.usage.reasoning
      yield {
        provider: source.provider,
        model,
        inputTokens: parsed.usage.input,
        // Grok reports reasoning INSIDE outputTokens, but the repo contract is
        // the opposite: ParsedProviderCall.reasoningTokens is exclusive of
        // outputTokens. Downstream consumers reconstitute the billable total
        // through billableOutputTokens() (models.ts): it adds reasoning back on
        // top for grok and every other provider, except the
        // REASONING_INCLUDED_IN_OUTPUT set (claude, codex) whose reasoning is
        // already inside output_tokens and must not be added again.
        // tests/providers/kiro.test.ts states the exclusive contract outright.
        // So split it here rather than special-casing grok in every downstream
        // site: subtracting reasoning makes `output + reasoning` reconstruct
        // exactly the number Grok reported.
        outputTokens: parsed.usage.output - reasoningTokens,
        cacheCreationInputTokens: parsed.usage.cacheCreation,
        cacheReadInputTokens: parsed.usage.cacheRead,
        cachedInputTokens: parsed.usage.cacheRead,
        reasoningTokens,
        webSearchRequests: 0,
        // Authoritative token counts are measured even though CodeBurn applies
        // its own pricing table; only the legacy context-curve path is an
        // estimate. The full provider output is priced once here, which is
        // what the downstream `output + reasoning` recompute reproduces.
        costUSD: calculateCost(
          model,
          parsed.usage.input,
          parsed.usage.output,
          parsed.usage.cacheCreation,
          parsed.usage.cacheRead,
          0,
        ),
        costIsEstimated: !parsed.authoritative || parsed.hasUncompletedTurn,
        tools: parsed.tools,
        bashCommands: parsed.bashCommands,
        subagentTypes: parsed.subagentTypes,
        timestamp,
        speed: 'standard',
        deduplicationKey: baseDedupKey,
        userMessage: summary.session_summary ?? summary.generated_title ?? '',
        sessionId,
        project: source.project,
        projectPath: summary.info?.cwd,
      }
    },
  }
}

type UnifiedLogLine = {
  msg?: unknown
  sid?: unknown
  pid?: unknown
  ts?: unknown
  ctx?: Record<string, unknown>
}

function inferenceUsage(record: UnifiedLogLine): { sid: string; ts: string; prompt: number; cached: number; completion: number; reasoning: number } | null {
  const { sid, ts, ctx } = record
  if (record.msg !== 'shell.turn.inference_done' || typeof sid !== 'string' || !sid || typeof ts !== 'string' || Number.isNaN(Date.parse(ts)) || !isRecord(ctx)) return null
  const prompt = finiteNonNegative(ctx['prompt_tokens'])
  const completion = finiteNonNegative(ctx['completion_tokens'])
  if (prompt === undefined || completion === undefined || (prompt === 0 && completion === 0)) return null
  return {
    sid,
    ts,
    prompt,
    cached: Math.min(finiteNonNegative(ctx['cached_prompt_tokens']) ?? 0, prompt),
    completion,
    reasoning: Math.min(finiteNonNegative(ctx['reasoning_tokens']) ?? 0, completion),
  }
}

type LoggedRequest = {
  sid: string
  ts: string
  /// Its number in the turn, from 1.
  loop: number
  turnId?: string
  model?: string
  cwd?: string
  elapsedMs?: number
  usage?: { prompt: number; cached: number; completion: number; reasoning: number }
  /// Only on a request without usage.
  failure?: CallFailure
  interrupted?: boolean
  tools: Array<{ name: string; step: ToolStep }>
}

let readLog: { key: string; requests: Promise<Map<string, LoggedRequest[]>> } | undefined

async function readLoggedRequests(path: string): Promise<Map<string, LoggedRequest[]>> {
  const models = new Map<string, string>()
  const pidModels = new Map<unknown, string>()
  const cwds = new Map<string, string>()
  const prompts = new Map<string, string>()
  const served = new Map<string, LoggedRequest>()
  const requests = new Map<string, LoggedRequest[]>()
  const seen = new Set<string>()

  for await (const line of readSessionLines(path)) {
    let record: UnifiedLogLine
    try {
      record = JSON.parse(line) as UnifiedLogLine
    } catch {
      continue
    }
    if (!isRecord(record)) continue
    const sid = record.sid
    const ctx = record.ctx
    if (!isRecord(ctx)) continue
    // A process announces its model before a session that predates the log
    // file's first line can name one.
    if (record.msg === 'model catalog: notifying clients' && typeof ctx['current_model_id'] === 'string') {
      pidModels.set(record.pid, ctx['current_model_id'])
      continue
    }
    if (typeof sid !== 'string' || !sid) continue

    if (record.msg === 'model changed' && typeof ctx['model'] === 'string') {
      models.set(sid, ctx['model'])
      continue
    }
    if (record.msg === 'session created' && typeof ctx['cwd'] === 'string') {
      cwds.set(sid, ctx['cwd'])
      continue
    }
    if (record.msg === 'shell.handle_prompt.start' && typeof ctx['prompt_id'] === 'string') {
      prompts.set(sid, ctx['prompt_id'])
      continue
    }
    const last = served.get(sid)
    const at = typeof record.ts === 'string' ? Date.parse(record.ts) : NaN
    const turnId = prompts.get(sid)
    if (last && record.msg === 'shell.tool.exec_done' && typeof ctx['tool_name'] === 'string') {
      const ms = finiteNonNegative(ctx['elapsed_ms'])
      last.tools.push({
        name: grokToolName(ctx['tool_name']),
        step: {
          ...(ms !== undefined && !Number.isNaN(at) ? { at: at - ms, ms } : {}),
          ...(ctx['success'] === false ? { cause: 'failure' } : {}),
        },
      })
      continue
    }
    let request: LoggedRequest
    if (last && record.msg === 'shell.turn.inference_failed' && !Number.isNaN(at)) {
      if (ctx['message'] === 'request cancelled') {
        last.interrupted = true
        continue
      }
      request = { sid, ts: String(record.ts), loop: 0, tools: [], model: models.get(sid) ?? last.model, failure: requestFailure(ctx['status_code']) }
    } else {
      const usage = inferenceUsage(record)
      if (!usage) continue
      request = {
        sid, ts: usage.ts, loop: Number(ctx['loop_index'] ?? 1), tools: [], usage,
        model: models.get(sid) ?? pidModels.get(record.pid), elapsedMs: finiteNonNegative(ctx['model_elapsed_ms']) || undefined,
      }
    }
    const key = `${sid}:${request.ts}:${request.failure ? FAILED : request.loop}`
    if (seen.has(key)) continue
    seen.add(key)
    request.turnId = turnId
    request.cwd = cwds.get(sid)
    if (request.usage) served.set(sid, request)
    const own = requests.get(sid)
    if (own) own.push(request)
    else requests.set(sid, [request])
  }
  return requests
}

// Every session dir asks; read the log once per version of it.
async function loggedRequests(path: string): Promise<Map<string, LoggedRequest[]>> {
  const st = await stat(path).catch(() => null)
  if (!st) return new Map()
  const key = `${path}:${st.size}:${st.mtimeMs}`
  if (readLog?.key !== key) readLog = { key, requests: readLoggedRequests(path) }
  return readLog.requests
}

const loggedTokens = ({ usage }: LoggedRequest) => (usage ? usage.prompt + usage.completion : 0)

/// The end of a logged request's key, the same wherever the request is read from.
const requestKey = ({ sid, ts, loop, failure }: LoggedRequest) => `${sid}:${ts}${failure ? FAILED : `:${loop}`}`

// What a logged request used, priced at its tokens.
function requestUsage(request: LoggedRequest, model: string) {
  if (!request.usage) return NO_USAGE
  const { prompt, cached, completion, reasoning } = request.usage
  return {
    inputTokens: prompt - cached,
    outputTokens: completion - reasoning,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: cached,
    cachedInputTokens: cached,
    reasoningTokens: reasoning,
    costUSD: calculateCost(model, prompt - cached, completion, 0, cached, 0),
    speed: 'standard' as const,
  }
}

// What a session dir says of a session whose requests are only in the log.
async function readSessionDirInfo(dir: string | undefined) {
  const summary = dir ? await readJson<GrokSummary>(join(dir, 'summary.json')) : null
  const updates = dir ? await readSessionFile(join(dir, 'updates.jsonl')) : null
  const parsed = updates === null ? null : parseUpdates(updates)
  return {
    model: summary?.current_model_id,
    cwd: summary?.info?.cwd,
    userMessage: summary?.session_summary ?? summary?.generated_title ?? '',
    tools: parsed?.tools ?? [],
    bashCommands: parsed?.bashCommands ?? [],
    subagentTypes: parsed?.subagentTypes ?? [],
  }
}

function createUnifiedLogParser(source: SessionSource, sessionsDir: string): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const sessionDirs = new Map((await discoverSessions(sessionsDir)).map(s => [basename(dirname(s.path)), dirname(s.path)]))
      for (const [sid, requests] of await loggedRequests(source.path)) {
        const info = await readSessionDirInfo(sessionDirs.get(sid))
        const logged = requests.reduce((sum, request) => sum + request.tools.length, 0)
        // The session dir lists a session's tools without their calls; it is
        // kept only when the log has lost some of them.
        const lost = logged < info.tools.length || logged === 0
        for (const [index, request] of requests.entries()) {
          const model = request.model ?? info.model ?? 'grok-build'
          const cwd = request.cwd ?? info.cwd
          const tools = lost ? [] : request.tools
          const errors = tools.filter(tool => tool.step.cause)
          const editFailed = errors.filter(tool => tool.name === 'Edit').length
          yield {
            provider: source.provider,
            model,
            ...requestUsage(request, model),
            webSearchRequests: 0,
            ...(request.usage ? { costIsEstimated: request.model === undefined && info.model === undefined } : {}),
            tools: tools.map(tool => tool.name),
            bashCommands: [],
            subagentTypes: [],
            ...(lost && index === 0 ? { tools: info.tools } : {}),
            ...(index === 0 ? { bashCommands: info.bashCommands, subagentTypes: info.subagentTypes } : {}),
            ...(tools.length ? { toolSteps: tools.map(tool => tool.step) } : {}),
            ...(errors.length ? { toolErrors: errors.length } : {}),
            ...(editFailed ? { editFailed } : {}),
            timestamp: request.failure ? new Date(request.ts).toISOString() : request.ts,
            deduplicationKey: `${LOGGED}${requestKey(request)}`,
            ...(request.turnId ? { turnId: request.turnId } : {}),
            ...(request.elapsedMs ? { activeDurationMs: request.elapsedMs } : {}),
            ...(request.interrupted ? { interrupted: true } : {}),
            ...(request.failure ? { failure: request.failure } : {}),
            userMessage: index === 0 ? info.userMessage : '',
            sessionId: sid,
            project: cwd ? basename(cwd) : source.project,
            projectPath: cwd,
            ...(cwd ? { workingDirectory: cwd } : {}),
          }
        }
      }
    },
  }
}

function requestFailure(status: unknown): CallFailure {
  if (status === 402 || status === 429) return 'quota'
  return status === 503 ? 'unavailable' : 'API error'
}

// A session dir is read with the log's requests; an agent host's usage record
// outranks both. recordedElsewhere drops the copies that leaves.
async function discoverSessions(sessionsDir: string): Promise<SessionSource[]> {
  const sources: SessionSource[] = []

  let cwdDirs: string[]
  try {
    cwdDirs = await readdir(sessionsDir)
  } catch {
    return sources
  }

  // Fanned out per level (the tree is one summary.json read per session); the
  // per-level results are re-concatenated in readdir order so the emitted
  // source order matches the serial walk exactly.
  const cwds = (await mapWithConcurrency(cwdDirs, FS_SCAN_CONCURRENCY, async cwdName => {
    const cwdPath = join(sessionsDir, cwdName)
    const cwdStat = await stat(cwdPath).catch(() => null)
    if (!cwdStat?.isDirectory()) return []
    const sessionDirs = await readdir(cwdPath).catch(() => null)
    if (!sessionDirs) return []
    return sessionDirs.map(sessionName => ({ cwdName, sessionPath: join(cwdPath, sessionName) }))
  })).flat()

  const sessions = await mapWithConcurrency(cwds, FS_SCAN_CONCURRENCY, async ({ cwdName, sessionPath }) => {
    const sessionStat = await stat(sessionPath).catch(() => null)
    if (!sessionStat?.isDirectory()) return null
    const summary = await readJson<GrokSummary>(join(sessionPath, 'summary.json'))
    if (!summary) return null
    const cwd = typeof summary.info?.cwd === 'string' ? summary.info.cwd : safeDecode(cwdName)
    return { path: join(sessionPath, 'updates.jsonl'), project: basename(cwd), provider: 'grok' } as SessionSource
  })

  for (const source of sessions) if (source) sources.push(source)

  return sources
}

const coveredTime = (key: string) => COVERS.exec(key)?.slice(1).map(Number) as [number, number] | undefined
const startedAt = (call: CachedCall) => Date.parse(call.timestamp) - (call.deduplicationKey.startsWith(LOGGED) ? call.activeDurationMs ?? 0 : 0)

// The log's copies of what a session dir was read with: the same request, or one
// made during a turn whose record was split evenly.
function loggedInSessionDir(files: ReadonlyArray<[string, CachedFile]>): string[] {
  const twins = new Set<string>()
  const covered = new Map<string, Array<[number, number]>>()
  for (const [path, file] of files) {
    if (basename(path) !== 'updates.jsonl') continue
    for (const { sessionId, calls } of file.turns) {
      for (const { deduplicationKey: key } of calls) if (key.startsWith(IN_DIR)) twins.add(`${LOGGED}${key.slice(IN_DIR.length)}`)
      const time = calls[0]?.deduplicationKey.startsWith(EVEN_SPLIT) && coveredTime(calls[0].deduplicationKey)
      if (time) covered.set(sessionId, [...covered.get(sessionId) ?? [], time])
    }
  }
  if (twins.size === 0 && covered.size === 0) return []
  return files.filter(([path]) => basename(path) === 'unified.jsonl').flatMap(([, file]) => file.turns.flatMap(({ sessionId, calls }) => calls
    .filter(call => twins.has(call.deduplicationKey)
      || covered.get(sessionId)?.some(([from, to]) => from < to && startedAt(call) >= from && startedAt(call) <= to))
    .map(call => call.deduplicationKey)))
}

// A fork's copies of turns another session still holds: the one it was forked from,
// or one with the same prompt at the same time. Of two copies the older session's counts.
function copiedByFork(files: ReadonlyArray<[string, CachedFile]>): string[] {
  const turns = files.flatMap(([, file]) => file.turns)
  const isCopy = (turn: CachedTurn) => turn.calls[0]?.deduplicationKey.startsWith(COPIED) === true
  return turns.filter(isCopy).filter(copy => {
    const key = copy.calls[0]!.deduplicationKey
    const [from, to] = coveredTime(key)!
    const forkedFrom = key.slice(COPIED.length).split(':')[1]
    return turns.some(turn => turn.sessionId !== copy.sessionId
      && (turn.sessionId === forkedFrom || (copy.userMessage !== '' && turn.userMessage === copy.userMessage))
      && (!isCopy(turn) || turn.sessionId < copy.sessionId)
      && turn.calls.some(call => startedAt(call) >= from && startedAt(call) <= to))
  }).flatMap(copy => copy.calls.map(call => call.deduplicationKey))
}

// A session can be in all three stores. Its usage record stands for the turns it
// holds; those a resumed session ran before the record began are only in the log
// or the session dir. Settled from what is cached, since a record can appear
// without the log changing.
function recordedElsewhere(files: ReadonlyArray<[string, CachedFile]>): Set<string> {
  const recordBegan = new Map<string, number>()
  for (const [path, file] of files) {
    if (basename(path) !== 'usage.json') continue
    const recorded = file.turns.flatMap(turn => turn.calls).filter(call => !call.deduplicationKey.endsWith(FAILED))
    if (recorded.length === 0) continue
    // The call's number ends its key, after the turn's.
    const turnKey = recorded[0]!.deduplicationKey.replace(/\d+$/, '')
    const calls = recorded.filter(call => call.deduplicationKey.startsWith(turnKey))
    const [first, last] = calls.reduce(([min, max], call) => [Math.min(min, Date.parse(call.timestamp)), Math.max(max, Date.parse(call.timestamp))], [Infinity, -Infinity])
    const modelMs = calls.reduce((sum, call) => sum + (call.activeDurationMs ?? 0), 0)
    // Calls all at one time carry the turn's end, and it began its time in the model
    // before that. Without either, the turn cannot be told from an earlier one.
    recordBegan.set(file.turns[0]!.sessionId, first < last ? first : modelMs > 0 ? last - modelMs : -Infinity)
  }
  const copies = new Set([...loggedInSessionDir(files), ...copiedByFork(files)])
  if (recordBegan.size === 0) return copies
  for (const [path, file] of files) {
    if (basename(path) === 'usage.json') continue
    const prompts = new Map<string, { loop: number; keys: string[]; last: number }>()
    const settle = (sid: string) => {
      const prompt = prompts.get(sid)
      if (prompt && !(prompt.last < recordBegan.get(sid)!)) for (const key of prompt.keys) copies.add(key)
    }
    for (const turn of file.turns) {
      if (!recordBegan.has(turn.sessionId)) continue
      for (const call of turn.calls) {
        const at = coveredTime(call.deduplicationKey)?.[1] ?? startedAt(call) + (call.activeDurationMs ?? 0)
        if (call.deduplicationKey.endsWith(FAILED)) {
          if (at >= recordBegan.get(turn.sessionId)!) copies.add(call.deduplicationKey)
          continue
        }
        // The log numbers a prompt's requests from 1, and the number ends the key.
        const loop = Number(call.deduplicationKey.split(':').at(-1))
        const prompt = prompts.get(turn.sessionId)
        if (prompt && !(loop <= prompt.loop)) {
          prompt.keys.push(call.deduplicationKey)
          prompt.last = at
          if (!Number.isNaN(loop)) prompt.loop = loop
        } else {
          settle(turn.sessionId)
          prompts.set(turn.sessionId, { loop, keys: [call.deduplicationKey], last: at })
        }
      }
    }
    for (const sid of prompts.keys()) settle(sid)
  }
  return copies
}

export function createGrokProvider(sessionsDir?: string): Provider {
  const dir = sessionsDir ?? defaultSessionsDir()
  const unifiedLogPath = join(dirname(dir), 'logs', 'unified.jsonl')
  const agentHostDir = agentHostSessionsDir(dir)
  const isUsageSource = (path: string) => dirname(dirname(path)) === agentHostDir

  return {
    name: 'grok',
    displayName: 'Grok Build',

    async probeRoots(): Promise<ProbeRoot[]> {
      return [
        { path: dir, label: 'sessions' },
        { path: unifiedLogPath, label: 'unified log' },
        { path: agentHostDir, label: 'agent-host usage' },
      ]
    },

    modelDisplayName(model: string): string {
      if (model.startsWith('grok-build')) return 'Grok Build'
      return getShortModelName(model)
    },

    toolDisplayName(rawTool: string): string {
      return grokToolName(rawTool)
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const sources = await discoverSessions(dir)
      if (await stat(unifiedLogPath).catch(() => null)) {
        sources.push({ path: unifiedLogPath, project: NO_FOLDER, provider: 'grok' })
      }
      sources.push(...await discoverUsageSessions(agentHostDir))
      return sources
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      if (source.path === unifiedLogPath) return createUnifiedLogParser(source, dir)
      if (isUsageSource(source.path)) return createUsageParser(source, dir)
      return createParser(source, seenKeys, unifiedLogPath)
    },

    sessionTitle(sourcePath: string): string | undefined {
      if (sourcePath === unifiedLogPath) return undefined
      return isUsageSource(sourcePath) ? hostMetaTitle(readHostMeta(dirname(sourcePath))) : grokSummary(dirname(sourcePath)).title
    },

    copiedCallKeys: recordedElsewhere,

    async sessionView(session, stored) {
      const { agentHostSessionWhy, readGrokChat, readHostChat } = await import('./agent-host-session-why.js')
      return agentHostSessionWhy(session, stored, id => readHostChat(join(agentHostDir, id)) ?? readGrokChat(grokSessionDir(dir, id)))
    },
  }
}

export const grok = createGrokProvider()
