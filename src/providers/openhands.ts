import { readdir } from 'fs/promises'
import { homedir } from 'os'
import { dirname, join } from 'path'

import { extractBashCommands } from '../bash-utils.js'
import { readSessionFile } from '../fs-utils.js'
import { calculateCost, getShortModelName, ownValue } from '../models.js'
import type { ToolCall } from '../types.js'
import type { ParsedProviderCall, ProbeRoot, Provider, SessionParser, SessionSource } from './types.js'

// OpenHands (agent SDK 1.x, used by the OpenHands CLI) persists a conversation as
//
//   <conversations>/<conversationId as hex>/base_state.json     state + usage ledger
//   <conversations>/<conversationId as hex>/events/event-<idx>-<uuid>.json
//
// Usage lives in `base_state.json` under `stats.usage_to_metrics.<usage_id>`:
// one `token_usages[]` entry per LLM response, and a `costs[]` list beside it.
// The event files tie a response to its tools through `llm_response_id`.

const PROVIDER_NAME = 'openhands'
const DISPLAY_NAME = 'OpenHands'
const BASE_STATE = 'base_state.json'
const EVENTS_DIR = 'events'
const MIN_REASONABLE_TIMESTAMP_MS = 1_000_000_000_000
// The SDK pads the index to five digits but does not cap its width.
const EVENT_NAME_RE = /^event-(\d{5,})-[0-9a-fA-F-]{8,}\.json$/

// Mirrors the CLI's own resolution chain (openhands_cli/locations.py):
//   conversations := OPENHANDS_CONVERSATIONS_DIR ?? <persistence>/conversations
//   persistence   := OPENHANDS_PERSISTENCE_DIR   ?? ~/.openhands
function persistenceDir(): string {
  return process.env['OPENHANDS_PERSISTENCE_DIR']?.trim() || join(homedir(), '.openhands')
}

export function getOpenHandsConversationsDir(): string {
  return process.env['OPENHANDS_CONVERSATIONS_DIR']?.trim() || join(persistenceDir(), 'conversations')
}

const toolNameMap: Record<string, string> = {
  terminal: 'Bash',
  file_editor: 'Edit',
  planning_file_editor: 'Edit',
  apply_patch: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  task_tracker: 'TodoWrite',
}

function mapToolName(rawTool: string): string {
  return ownValue(toolNameMap, rawTool) ?? rawTool
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function safeTokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(Math.min(value, Number.MAX_SAFE_INTEGER))
}

// A recorded cost counts only when it is present and non-negative. `0` is a
// real value (a free or fully cached call), so this checks presence, not truth.
function isReportedCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function projectName(workspace: string | undefined): string {
  if (!workspace) return DISPLAY_NAME
  const parts = workspace.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? DISPLAY_NAME
}

// `costs[].timestamp` is epoch seconds (Python `time.time()`). Promote seconds
// to milliseconds and reject what stays implausible.
function epochToIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const ms = value < MIN_REASONABLE_TIMESTAMP_MS ? value * 1000 : value
  const date = new Date(ms)
  if (Number.isNaN(date.getTime()) || date.getTime() < MIN_REASONABLE_TIMESTAMP_MS) return undefined
  return date.toISOString()
}

// Event timestamps are `datetime.now().isoformat()`: local wall time with no
// zone, which `Date` also reads as local time.
function eventTimeToIso(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  if (!text) return undefined
  const date = new Date(text)
  if (Number.isNaN(date.getTime()) || date.getTime() < MIN_REASONABLE_TIMESTAMP_MS) return undefined
  return date.toISOString()
}

async function readJson(path: string): Promise<unknown> {
  const raw = await readSessionFile(path)
  if (raw === null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function workingDir(state: Record<string, unknown>): string | undefined {
  const workspace = state['workspace']
  return isRecord(workspace) ? nonEmptyString(workspace['working_dir']) : undefined
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text') continue
    const text = nonEmptyString(block['text'])
    if (text) return text
  }
  return ''
}

type ResponseActivity = {
  timestamp?: string
  tools: string[]
  bashCommands: string[]
  turnTools: ToolCall[]
}

type EventSummary = {
  byResponse: Map<string, ResponseActivity>
  userMessage: string
  firstTimestamp?: string
}

function toolCallFrom(event: Record<string, unknown>, activity: ResponseActivity): void {
  const rawName = nonEmptyString(event['tool_name'])
  // `finish` ends the run; it is not work the agent did with a tool.
  if (!rawName || rawName === 'finish') return
  const action = isRecord(event['action']) ? event['action'] : {}
  let mapped = mapToolName(rawName)
  // The file editor's `view` command only reads.
  if (mapped === 'Edit' && action['command'] === 'view') mapped = 'Read'

  const toolCall: ToolCall = { tool: mapped }
  const file = nonEmptyString(action['path'])
  if (file) toolCall.file = file
  if (mapped === 'Bash') {
    const command = nonEmptyString(action['command'])
    if (command) {
      toolCall.command = command
      activity.bashCommands.push(...extractBashCommands(command))
    }
  }
  activity.tools.push(mapped)
  activity.turnTools.push(toolCall)
}

async function readEvents(conversationDir: string): Promise<EventSummary> {
  const summary: EventSummary = { byResponse: new Map(), userMessage: '' }
  const eventsDir = join(conversationDir, EVENTS_DIR)
  const names = await readdir(eventsDir).catch(() => [] as string[])
  const ordered = names
    .map(name => ({ name, index: Number(EVENT_NAME_RE.exec(name)?.[1] ?? NaN) }))
    .filter(entry => Number.isFinite(entry.index))
    .sort((a, b) => a.index - b.index || a.name.localeCompare(b.name))

  for (const { name } of ordered) {
    const event = await readJson(join(eventsDir, name))
    if (!isRecord(event)) continue
    const timestamp = eventTimeToIso(event['timestamp'])
    summary.firstTimestamp ??= timestamp

    if (!summary.userMessage && event['kind'] === 'MessageEvent' && event['source'] === 'user') {
      const message = isRecord(event['llm_message']) ? event['llm_message'] : {}
      summary.userMessage = firstText(message['content'])
    }

    const responseId = nonEmptyString(event['llm_response_id'])
    if (!responseId) continue
    let activity = summary.byResponse.get(responseId)
    if (!activity) {
      activity = { timestamp, tools: [], bashCommands: [], turnTools: [] }
      summary.byResponse.set(responseId, activity)
    }
    if (event['kind'] === 'ActionEvent') toolCallFrom(event, activity)
  }
  return summary
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const state = await readJson(source.path)
      if (!isRecord(state)) return
      const stats = isRecord(state['stats']) ? state['stats'] : {}
      const ledgers = isRecord(stats['usage_to_metrics']) ? stats['usage_to_metrics'] : {}
      const usageIds = Object.keys(ledgers).sort()
      if (usageIds.length === 0) return

      const conversationDir = dirname(source.path)
      const sessionId = nonEmptyString(state['id']) ?? conversationDir.split(/[\\/]/).at(-1) ?? 'unknown'
      const workspace = workingDir(state)
      const events = await readEvents(conversationDir)
      const fallbackTimestamp = events.firstTimestamp ?? new Date(0).toISOString()

      for (const usageId of usageIds) {
        const ledger = ownValue(ledgers, usageId)
        if (!isRecord(ledger)) continue
        const usages = Array.isArray(ledger['token_usages']) ? ledger['token_usages'] as unknown[] : []
        const costs = Array.isArray(ledger['costs']) ? ledger['costs'] as unknown[] : []
        // `costs[]` carries no response id, and the SDK skips an entry when it
        // has no price for a response. Only equal lengths prove the two lists
        // line up; otherwise every call is priced from its tokens.
        const costsAligned = costs.length === usages.length
        const ledgerModel = nonEmptyString(ledger['model_name'])

        for (const [index, usage] of usages.entries()) {
          if (!isRecord(usage)) continue
          const promptTokens = safeTokenCount(usage['prompt_tokens'])
          const completionTokens = safeTokenCount(usage['completion_tokens'])
          const cacheReadTokens = safeTokenCount(usage['cache_read_tokens'])
          const cacheWriteTokens = safeTokenCount(usage['cache_write_tokens'])
          if (promptTokens === 0 && completionTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) continue

          // `prompt_tokens` is the whole prompt, cache reads and writes included.
          const inputTokens = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)
          // `completion_tokens` includes the reasoning share; split it out so
          // output + reasoning stays equal to what the API reported.
          const reasoningTokens = Math.min(safeTokenCount(usage['reasoning_tokens']), completionTokens)
          const outputTokens = completionTokens - reasoningTokens

          // A session's ledger can also be mirrored into the LLM's own one, so
          // the response id, not the ledger, identifies a call.
          const responseId = nonEmptyString(usage['response_id'])
          const callId = responseId ?? `${usageId}:${index}`
          const deduplicationKey = `${PROVIDER_NAME}:${sessionId}:${callId}`
          if (seenKeys.has(deduplicationKey)) continue
          seenKeys.add(deduplicationKey)

          const cost = costsAligned && isRecord(costs[index]) ? costs[index] : undefined
          const reportedCost = cost && isReportedCost(cost['cost']) ? cost['cost'] : undefined
          const model = nonEmptyString(usage['model'])
            ?? (cost ? nonEmptyString(cost['model']) : undefined)
            ?? ledgerModel
            ?? 'unknown'
          const activity = responseId ? events.byResponse.get(responseId) : undefined

          yield {
            provider: PROVIDER_NAME,
            model,
            inputTokens,
            outputTokens,
            cacheCreationInputTokens: cacheWriteTokens,
            cacheReadInputTokens: cacheReadTokens,
            cachedInputTokens: 0,
            reasoningTokens,
            webSearchRequests: 0,
            costUSD: reportedCost
              ?? calculateCost(model, inputTokens, completionTokens, cacheWriteTokens, cacheReadTokens, 0),
            costIsEstimated: reportedCost === undefined,
            // Keep the SDK's recorded cost through the session cache; a call
            // without one stays re-priceable from its tokens.
            ...(reportedCost !== undefined ? { costFromBilling: true } : {}),
            tools: activity?.tools ?? [],
            bashCommands: activity?.bashCommands ?? [],
            timestamp: (cost ? epochToIso(cost['timestamp']) : undefined) ?? activity?.timestamp ?? fallbackTimestamp,
            speed: 'standard',
            deduplicationKey,
            turnId: `${sessionId}:${callId}`,
            toolSequence: activity && activity.turnTools.length > 0 ? [activity.turnTools] : undefined,
            userMessage: events.userMessage,
            sessionId,
            project: source.project,
            projectPath: workspace,
            workingDirectory: workspace,
          }
        }
      }
    },
  }
}

export function createOpenHandsProvider(overrideDir?: string): Provider {
  const conversationsDir = (): string => overrideDir ?? getOpenHandsConversationsDir()

  return {
    name: PROVIDER_NAME,
    displayName: DISPLAY_NAME,

    modelDisplayName(model: string): string {
      return getShortModelName(model)
    },

    toolDisplayName(rawTool: string): string {
      return mapToolName(rawTool)
    },

    async probeRoots(): Promise<ProbeRoot[]> {
      return [{ path: conversationsDir(), label: 'OpenHands conversations' }]
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const dir = conversationsDir()
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      const sources: SessionSource[] = []

      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue
        // base_state.json is rewritten as the conversation advances, so it is
        // both the usage record and the file whose change marks new activity.
        const statePath = join(dir, entry.name, BASE_STATE)
        const state = await readJson(statePath)
        if (!isRecord(state)) continue
        sources.push({
          path: statePath,
          project: projectName(workingDir(state)),
          provider: PROVIDER_NAME,
        })
      }

      return sources
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },
  }
}

export const openhands = createOpenHandsProvider()
