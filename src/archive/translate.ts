import { readFileSync, statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import { EDIT_TOOLS } from '../classifier.js'
import { identityLogPath, identityResolver, UNATTRIBUTED, type IdentityLog } from '../claude-identity.js'
import { getDesktopSessionsDirs } from '../providers/claude.js'
import { billableOutputTokens } from '../models.js'
import { apiCallToCachedCall, cachedCallToApiCall, compactEntry, parseAdvisorCalls, parseApiCall } from '../parser.js'
import type { ApiUsageIteration, AssistantMessageContent, JournalEntry, ParsedApiCall } from '../types.js'
import type { Call, Tool, IndexedLine } from './schema.js'
import type { ArchiveTranslator, ReplaceCalls } from './adapter.js'
import { readTools } from './filter.js'
import { billingOf } from './origin.js'

type TranslatedLine = Omit<IndexedLine, 'sessionId' | 'turn' | 'anchor'> & {
  sessionId: string | null
  messageId?: string | null
  estimate?: JournalEntry
  entrypoint?: string | null
  serviceTier?: string | null
}

export const TRANSLATOR_VERSION = 5

const surfaces: Record<string, string> = {
  cli: 'claude-code-cli', 'claude-desktop': 'claude-code-desktop', 'local-agent': 'claude-desktop-agent',
  'sdk-ts': 'sdk', 'sdk-cli': 'sdk', 'sdk-py': 'sdk',
}

export function claudeSurface(entrypoint: string | null | undefined, desktopAgent: boolean): string {
  if (desktopAgent) return 'claude-desktop-agent'
  return (entrypoint && Object.hasOwn(surfaces, entrypoint) && surfaces[entrypoint]) || 'unknown'
}

let identities: { key: string; resolve?: ReturnType<typeof identityResolver> } | undefined

function accountResolver() {
  const path = identityLogPath()
  let key = '-'
  try {
    const stat = statSync(path)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch {}
  if (identities?.key !== key) {
    let log: IdentityLog | undefined
    try { log = JSON.parse(readFileSync(path, 'utf8')) } catch {}
    identities = { key, resolve: log?.version === 1 && Array.isArray(log.entries) ? identityResolver({ ...log, labels: log.labels ?? {} }) : undefined }
  }
  return identities.resolve
}

function configDirOf(path: string): string | undefined {
  const at = path.lastIndexOf(`${sep}projects${sep}`)
  return at > 0 ? path.slice(0, at) : undefined
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length ? value : null
}

function usageRow(call: ParsedApiCall, raw: ApiUsageIteration, hasId: boolean): Call {
  const priced = cachedCallToApiCall(apiCallToCachedCall(call))
  const tokens = priced.usage
  return {
    event_id: hasId ? call.deduplicationKey : null,
    model: priced.model,
    cost: priced.costUSD,
    input_tokens: raw.input_tokens == null ? null : tokens.inputTokens,
    output_tokens: raw.output_tokens == null ? null
      : billableOutputTokens(call.provider, tokens.outputTokens, tokens.reasoningTokens),
    cache_read_tokens: raw.cache_read_input_tokens == null ? null : tokens.cacheReadInputTokens,
    cache_write_tokens: raw.cache_creation_input_tokens == null && !raw.cache_creation
      ? null : tokens.cacheCreationInputTokens,
  }
}

function isPrompt(entry: JournalEntry): boolean {
  if (entry.type === 'attachment') {
    const attachment = compactEntry(entry).attachment as { prompt?: string } | undefined
    const prompt = attachment?.prompt?.trim()
    return !!entry.timestamp && !!prompt && !/^(?:<ide_|<system-reminder|\/[a-z][\w:.-]*(?:\s|$))/.test(prompt)
  }
  if (entry.type !== 'user') return false
  const content = entry.message?.content
  if (typeof content === 'string') return !!content.trim()
  return Array.isArray(content) && content.some(b => b?.type === 'text' && !!text(b.text)?.trim())
}

// V8 serializes repeated object references once per worker result.
const emptyLine = Object.freeze({ sessionId: null, timestamp: null })

export function translateLine(raw: unknown): TranslatedLine {
  const entry = (raw ?? {}) as JournalEntry
  const line: TranslatedLine = { sessionId: text(entry.sessionId), timestamp: text(entry.timestamp) }
  const cwd = text(entry.cwd)?.trim()
  if (cwd) line.cwd = cwd
  const uuid = text(entry.uuid)
  if (isPrompt(entry)) line.promptId = uuid

  if (entry.type === 'assistant') {
    const message = entry.message as AssistantMessageContent | undefined
    if (message?.model && typeof message.model === 'string' && message.usage) {
      const compact = compactEntry(entry)
      const main = parseApiCall(compact)
      const id = text(message.id)
      line.messageId = id
      line.entrypoint = text(entry.entrypoint)
      line.serviceTier = text((message.usage as { service_tier?: unknown }).service_tier)
      line.calls = main ? [usageRow(main, message.usage, !!id)] : []
      const { usage, estimatedOutputChars } = compact.message as AssistantMessageContent
      if (main && id && estimatedOutputChars !== undefined) {
        line.estimate = { type: 'assistant', timestamp: compact.timestamp,
          message: { id, model: message.model, usage, estimatedOutputChars } } as JournalEntry
      }
      if (Array.isArray(message.usage.iterations)) {
        const iterations = message.usage.iterations.filter(it => it?.type === 'advisor_message')
        for (const [index, call] of parseAdvisorCalls(compact).entries()) {
          const iteration = iterations[index]
          if (iteration) line.calls.push(usageRow(call, iteration, !!id))
        }
      }
    }
  }

  const content = entry.message?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'tool_use') {
        const input = block.input as Record<string, unknown> | undefined
        const tool = {
          event_id: text(block.id),
          name: text(block.name),
          path: text(input?.file_path) ?? text(input?.path) ?? text(input?.filePath) ?? text(input?.notebook_path),
        }
        line.tools ??= []
        line.tools.push(tool)
      } else if (block?.type === 'tool_result' && block.is_error === true) {
        line.errors ??= []
        line.errors.push({ event_id: text(block.tool_use_id), kind: 'tool_result' })
      }
    }
  }
  if (entry.type === 'error' || entry.isApiErrorMessage || entry.error || entry.subtype === 'api_error') {
    line.errors ??= []
    line.errors.push({ event_id: uuid, kind: text(entry.subtype) ?? entry.type ?? 'error' })
  }
  if (line.sessionId === null && line.timestamp === null && Object.keys(line).length === 2) return emptyLine
  return line
}

export function isEdit(tool: Tool): boolean {
  return tool.name !== null && (EDIT_TOOLS.has(tool.name) || tool.name === 'MultiEdit')
}

type SessionState = { turn: number; anchor: string | null }
type SavedState = {
  sessionId: string | null
  cwd: string | null
  sessions: [string, SessionState][]
  reads: [string, string][]
  estimates?: [string, number][]
}

export class ClaudeTranslator implements ArchiveTranslator {
  readonly reads: Map<string, string>
  private readonly sessions: Map<string, SessionState>
  private readonly estimates: Map<string, number>
  private sessionId: string | null
  private cwd: string | null
  private readonly desktopAgent: boolean
  private readonly configDir: string | undefined
  private readonly account: ReturnType<typeof identityResolver> | undefined

  constructor(private readonly path: string, state?: string | null) {
    const full = resolve(path)
    this.desktopAgent = getDesktopSessionsDirs().some(dir => full.startsWith(resolve(dir) + sep))
    this.configDir = this.desktopAgent ? undefined : configDirOf(path)
    this.account = accountResolver()
    const saved: SavedState | undefined = state ? JSON.parse(state) : undefined
    this.reads = new Map(saved?.reads)
    this.sessions = new Map(saved?.sessions)
    this.estimates = new Map(saved?.estimates)
    this.sessionId = saved?.sessionId ?? null
    this.cwd = saved?.cwd ?? null
  }

  serialize() {
    return JSON.stringify({
      sessionId: this.sessionId, cwd: this.cwd, sessions: [...this.sessions], reads: [...this.reads],
      ...(this.estimates.size ? { estimates: [...this.estimates] } : {}),
    } satisfies SavedState)
  }

  *translate(lines: TranslatedLine[], replace: ReplaceCalls): Iterable<IndexedLine> {
    if (!lines.length) return
    this.sessionId ??= lines.find(line => line.sessionId)?.sessionId ?? basename(this.path, '.jsonl')
    for (const { estimate, entrypoint, serviceTier, ...line } of lines) {
      this.sessionId = line.sessionId ?? this.sessionId
      this.cwd = line.cwd ?? this.cwd
      let session = this.sessions.get(this.sessionId)
      if (!session) {
        session = { turn: 0, anchor: null }
        this.sessions.set(this.sessionId, session)
      }
      if (line.promptId !== undefined) {
        session.turn++
        session.anchor = line.timestamp
      }
      for (const tool of line.tools ?? []) {
        // Copied results can refer to an already completed read.
        if (tool.event_id && tool.name && tool.path && readTools.has(tool.name)) this.reads.set(tool.event_id, tool.path)
      }
      let timestamp = line.timestamp
      if (line.calls?.length) {
        // The entire stream, including advisor calls, belongs to its first message date.
        if (line.messageId) timestamp = replace(line.messageId) ?? timestamp
        session.anchor ??= timestamp
        if (estimate && line.messageId) {
          // A placeholder message is priced on the output estimated over every row of its ID, as of its first row.
          const message = estimate.message as AssistantMessageContent
          const earlier = this.estimates.get(line.messageId) ?? 0
          const chars = earlier + message.estimatedOutputChars!
          this.estimates.set(line.messageId, chars)
          if (earlier || timestamp !== estimate.timestamp) {
            const call = parseApiCall({ ...estimate, timestamp: timestamp ?? undefined, message: { ...message, estimatedOutputChars: chars } })!
            line.calls[0] = usageRow(call, message.usage!, true)
          }
        }
        const surface = claudeSurface(entrypoint, this.desktopAgent)
        const hash = timestamp && this.account?.(this.configDir, timestamp).hash
        const account = hash && hash !== UNATTRIBUTED ? hash : null
        line.calls = line.calls.map(call => ({
          ...call, surface, entrypoint: entrypoint ?? null, service_tier: serviceTier ?? null, ...billingOf(call), account,
        }))
      }
      yield {
        ...line, sessionId: this.sessionId, turn: session.turn, anchor: session.anchor,
        timestamp, cwd: this.cwd, groupId: line.messageId, edits: line.tools?.filter(isEdit),
      }
    }
  }
}
