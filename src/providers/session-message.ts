import { billableOutputTokens, calculateCost, ownValue, recordedCostFallback, routeFromProviderField } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import { isBuiltInTool, isOpenCode2Path } from './opencode-tools.js'
import type { ParsedProviderCall } from './types.js'

// The message/part shape shared by OpenCode-style stores (OpenCode SQLite, the
// OpenCode file-based JSON layout, and Kilo Code). Token-bearing assistant
// messages carry either the normalized `tokens` object or a raw `usage` block.
export type MessageData = {
  role: string
  modelID?: string
  providerID?: string
  model?: string
  cost?: number
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  }
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
}

export type PartData = {
  type: string
  text?: string
  tool?: string
  /** Read from an OpenCode 2.x store, which has more built-in tools. */
  opencode2?: true
  state?: { input?: { command?: string; name?: string; subagent_type?: string }; metadata?: { toolCalls?: unknown } }
}

const toolNameMap: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  glob: 'Glob',
  grep: 'Grep',
  task: 'Agent',
  fetch: 'WebFetch',
  search: 'WebSearch',
  todo: 'TodoWrite',
  skill: 'Skill',
  patch: 'Patch',
  apply_patch: 'Patch',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
}

export function normalizeToolName(providerName: string, rawTool?: string, opencode2?: boolean): string {
  if (!rawTool) return ''
  if (rawTool.startsWith('mcp__')) return rawTool
  const builtIn = ownValue(toolNameMap, rawTool)
  if (builtIn) return builtIn
  if (isBuiltInTool(providerName, rawTool, opencode2)) return rawTool
  const serverSeparator = rawTool.indexOf('_')
  if (serverSeparator > 0 && serverSeparator < rawTool.length - 1) {
    const server = rawTool.slice(0, serverSeparator)
    const tool = rawTool.slice(serverSeparator + 1)
    return `mcp__${server}__${tool}`
  }
  return rawTool
}

// Code mode runs a script through one `execute` call and lists the calls the
// script made in that call's metadata. An MCP call is `server.tool`, each half
// limited to these characters, so `$codemode.search` and `a.b.c` are not one. A
// name without a dot is a built-in or a plugin's own tool.
const MCP_PATH = /^([\w-]+)\.([\w-]+)$/

function codeModeMcpTools(part: PartData): string[] {
  const calls = part.tool === 'execute' ? part.state?.metadata?.toolCalls : undefined
  if (!Array.isArray(calls)) return []
  return calls.flatMap((call: { tool?: unknown } | null) => {
    if (typeof call?.tool !== 'string' || (part.opencode2 && isOpenCode2Path(call.tool))) return []
    const path = MCP_PATH.exec(call.tool)
    return path ? [`mcp__${path[1]}__${path[2]}`] : []
  })
}

export function sanitize(dir: string): string {
  return dir.replace(/^\//, '').replace(/\//g, '-')
}

export function parseTimestamp(raw: number): string {
  const ms = raw < 1e12 ? raw * 1000 : raw
  return new Date(ms).toISOString()
}

// Same token fields, in the same order of precedence, as buildAssistantCall.
export function recordsUsage(data: MessageData): boolean {
  const t = data.tokens, u = data.usage
  return Boolean(data.cost || (t?.input ?? u?.input_tokens) || (t?.output ?? u?.output_tokens) || t?.reasoning
    || (t?.cache?.read ?? u?.cache_read_input_tokens) || (t?.cache?.write ?? u?.cache_creation_input_tokens))
}

// Beside a dedup key, whether the copy counted under it recorded usage, so a
// later source holding the same message knows if the session totals are still
// needed. Undefined when the key came from somewhere that did not say.
export function markSeenUsage(seenKeys: Set<string>, dedupKey: string, usage: boolean): void {
  seenKeys.add(`${dedupKey}\0usage:${usage ? 1 : 0}`)
}

export function seenUsage(seenKeys: ReadonlySet<string>, dedupKey: string): boolean | undefined {
  if (seenKeys.has(`${dedupKey}\0usage:1`)) return true
  if (seenKeys.has(`${dedupKey}\0usage:0`)) return false
  return undefined
}

// Build a ParsedProviderCall from one assistant message and its parts. Returns
// null when the message has no tokens, no cost, and no substantive parts (an
// empty or errored turn worth skipping). Shared by the SQLite and file-based
// OpenCode parsers so both attribute tokens, tools, and cost identically.
export function buildAssistantCall(opts: {
  providerName: string
  dedupKey: string
  sessionId: string
  data: MessageData
  parts: PartData[]
  timeCreatedMs: number
  userMessage: string
}): ParsedProviderCall | null {
  const { data, parts } = opts

  const tokens = {
    input: data.tokens?.input ?? data.usage?.input_tokens ?? 0,
    output: data.tokens?.output ?? data.usage?.output_tokens ?? 0,
    reasoning: data.tokens?.reasoning ?? 0,
    cacheRead: data.tokens?.cache?.read ?? data.usage?.cache_read_input_tokens ?? 0,
    cacheWrite: data.tokens?.cache?.write ?? data.usage?.cache_creation_input_tokens ?? 0,
  }

  const toolParts = parts.filter((p) => (p.type === 'tool' || p.type === 'tool-call' || p.type === 'tool_call') && p.tool)
  const hasTextOutput = parts.some((p) => p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0)
  const hasToolOrTextParts = hasTextOutput || toolParts.length > 0
  const hasAnySubstantiveParts = parts.some((p) =>
    p.type === 'text' || p.type === 'tool' || p.type === 'tool-call' || p.type === 'tool_call' ||
    p.type === 'tool-result' || p.type === 'tool_result' || p.type === 'reasoning' || p.type === 'file'
  )
  const hasActivity = hasToolOrTextParts || hasAnySubstantiveParts

  const allZero =
    tokens.input === 0 &&
    tokens.output === 0 &&
    tokens.reasoning === 0 &&
    tokens.cacheRead === 0 &&
    tokens.cacheWrite === 0
  if (allZero && (data.cost ?? 0) === 0 && !hasActivity) return null

  const tools = toolParts
    .flatMap((p) => [normalizeToolName(opts.providerName, p.tool, p.opencode2), ...codeModeMcpTools(p)])

  const bashCommands = toolParts
    .filter((p) => p.tool === 'bash' && typeof p.state?.input?.command === 'string')
    .flatMap((p) => extractBashCommands(p.state!.input!.command!))

  // The skill/subagent name lives in the tool-call input, not the tool name, so
  // the Skills & Agents breakdown needs these extracted alongside the tool list.
  const skills = toolParts
    .filter((p) => p.tool === 'skill' && typeof p.state?.input?.name === 'string')
    .map((p) => p.state!.input!.name!)
    .filter(Boolean)

  const subagentTypes = toolParts
    .filter((p) => p.tool === 'task' && typeof p.state?.input?.subagent_type === 'string')
    .map((p) => p.state!.input!.subagent_type!)
    .filter(Boolean)

  const model = data.modelID ?? data.model ?? 'unknown'
  const route = routeFromProviderField(data.providerID)?.id
  let costUSD = calculateCost(
    model,
    tokens.input,
    // Same single source of truth the cache-rehydration path uses, so a fresh
    // parse and a cached read can never disagree about whether this provider's
    // reasoning tokens already sit inside its output count. (#1075, #1334)
    billableOutputTokens(opts.providerName, tokens.output, tokens.reasoning),
    tokens.cacheWrite,
    tokens.cacheRead,
    0,
  )

  const fallbackCostUSD = recordedCostFallback(model, costUSD, data.cost, opts.providerName)
  if (fallbackCostUSD) costUSD = fallbackCostUSD

  return {
    provider: opts.providerName,
    model,
    ...(route ? { route } : {}),
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheCreationInputTokens: tokens.cacheWrite,
    cacheReadInputTokens: tokens.cacheRead,
    cachedInputTokens: tokens.cacheRead,
    reasoningTokens: tokens.reasoning,
    webSearchRequests: 0,
    costUSD,
    ...(fallbackCostUSD ? { fallbackCostUSD } : {}),
    // A call with output but no usage recorded has unknown tokens, not zero.
    ...(allZero && costUSD === 0 ? { costIsEstimated: true } : {}),
    tools,
    bashCommands,
    skills,
    subagentTypes,
    timestamp: parseTimestamp(opts.timeCreatedMs),
    speed: 'standard',
    deduplicationKey: opts.dedupKey,
    userMessage: opts.userMessage,
    sessionId: opts.sessionId,
  }
}
