import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'fs/promises'
import { homedir } from 'os'
import { join, resolve } from 'path'

import { MAX_SESSION_FILE_BYTES } from '../fs-utils.js'
import { calculateCost, getShortModelName, pricingModelAt, routeFromProviderField, tierPromptTokensOf } from '../models.js'
import type { CachedTurn } from '../session-cache.js'
import { wslHomes } from '../wsl.js'
import { RetryableSourceError, type ParsedProviderCall, type ProbeRoot, type Provider, type SessionParser, type SessionSource } from './types.js'

// QwenPaw (`agentscope-ai/QwenPaw`, formerly CoPaw) persists LLM token usage to
// `<WORKING_DIR>/<TOKEN_USAGE_FILE>` (default `~/.qwenpaw/token_usage.json`,
// falling back to `~/.copaw/token_usage.json` for upgraded CoPaw installs).
//
// Each entry is a daily bucket keyed by local YYYY-MM-DD and either a current
// unit-separator triple (`<agent_id>\x1f<provider_id>\x1f<model_name>`) or a
// legacy colon key (`<provider_id>:<model_name>`). No cost or per-call
// timestamp is stored, so each bucket becomes one token-priced call weighted
// by `call_count` via `requestCount`.

const PROVIDER_NAME = 'qwenpaw'
const DISPLAY_NAME = 'QwenPaw'
const DEFAULT_USAGE_FILE = 'token_usage.json'
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MIN_REASONABLE_TIMESTAMP_MS = 1_000_000_000_000
const MIN_YEAR = 2001
const MAX_YEAR = 2100

// Built-in QwenPaw providers (`provider_catalog.py`) that instantiate
// `AnthropicChatModel` (`agentscope.model._anthropic*`), where AgentScope
// reports `prompt_tokens` excluding cache read/write tokens.
const BUILTIN_ANTHROPIC_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'anthropic',
  'minimax',
  'minimax-cn',
])

// Built-in and managed local inference runners (`is_local=True` in QwenPaw:
// `PROVIDER_OLLAMA`, `PROVIDER_LMSTUDIO`, and managed/legacy `qwenpaw-local` /
// `copaw-local`). Qualifying bare local model ids under the QwenPaw-only
// `qwenpaw-local/` prefix keeps them priced at $0 as expected-free local
// models (without falsely matching paid cloud rows or affecting other
// providers' `ollama/*` / `lmstudio/*` semantics). Explicit Ollama Cloud
// `:cloud` tags keep their raw id so `models.ts` prices them per existing rules.
const LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'ollama',
  'lmstudio',
  'qwenpaw-local',
  'copaw-local',
])

const QWENPAW_LOCAL_PREFIX = 'qwenpaw-local/'

function normalizeQwenPawModel(providerId: string, model: string): string {
  const normalizedProvider = providerId.trim().toLowerCase()
  if (!LOCAL_PROVIDER_IDS.has(normalizedProvider)) return model
  if (normalizedProvider === 'ollama' && /:cloud$/i.test(model)) return model
  const lower = model.toLowerCase()
  if (lower.startsWith(QWENPAW_LOCAL_PREFIX)) return model
  if (normalizedProvider === 'qwenpaw-local' || normalizedProvider === 'copaw-local') {
    const leaf = lower.startsWith('copaw-local/') ? model.slice('copaw-local/'.length) : model
    return `${QWENPAW_LOCAL_PREFIX}${leaf}`
  }
  const runnerPrefix = `${normalizedProvider}/`
  const qualified = lower.startsWith(runnerPrefix) ? model : `${runnerPrefix}${model}`
  return `${QWENPAW_LOCAL_PREFIX}${qualified}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function safeTokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(Math.min(value, Number.MAX_SAFE_INTEGER))
}

function expandHome(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
}

function getTokenUsageFileName(): string {
  const raw = process.env['QWENPAW_TOKEN_USAGE_FILE']?.trim()
  return raw ? expandHome(raw) : DEFAULT_USAGE_FILE
}

function getWorkingDirCandidates(overrideDir?: string): string[] {
  const trimmedOverride = overrideDir?.trim()
  if (trimmedOverride) return [resolve(expandHome(trimmedOverride))]

  // Tauri Desktop (`console/src-tauri/src/backend/runtime.rs`) honors
  // COPAW_WORKING_DIR as a legacy fallback when QWENPAW_WORKING_DIR is unset.
  const explicit = process.env['QWENPAW_WORKING_DIR']?.trim()
    || process.env['COPAW_WORKING_DIR']?.trim()
  if (explicit) return [resolve(expandHome(explicit))]

  const home = homedir()
  const candidates = [
    join(home, '.qwenpaw'),
    join(home, '.copaw'),
  ]
  for (const wslHome of wslHomes()) {
    candidates.push(join(wslHome, '.qwenpaw'), join(wslHome, '.copaw'))
  }

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of candidates) {
    if (seen.has(dir)) continue
    seen.add(dir)
    unique.push(dir)
  }
  return unique
}

export function resolveQwenPawUsagePaths(overrideDir?: string): string[] {
  const fileName = getTokenUsageFileName()
  const seen = new Set<string>()
  const paths: string[] = []

  for (const dir of getWorkingDirCandidates(overrideDir)) {
    // Use resolve() rather than join() so an absolute QWENPAW_TOKEN_USAGE_FILE
    // replaces the working dir identically to Python's `WORKING_DIR / TOKEN_USAGE_FILE`.
    const filePath = resolve(dir, fileName)
    if (seen.has(filePath)) continue
    seen.add(filePath)
    paths.push(filePath)
  }

  return paths
}

// QwenPaw buckets dates using Python's local `date.today().isoformat()`.
// Emit local noon so converting back to a local day key stays on YYYY-MM-DD
// across every timezone (including UTC+13/+14 and DST transitions).
export function localNoonIsoForDateKey(dateKey: string): string | null {
  const match = DATE_KEY_RE.exec(dateKey)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return null
  }
  const date = new Date(year, month - 1, day, 12, 0, 0, 0)
  if (
    Number.isNaN(date.getTime())
    || date.getTime() < MIN_REASONABLE_TIMESTAMP_MS
    || date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) {
    return null
  }
  return date.toISOString()
}

function dateKeyFromSessionId(sessionId: string): string | null {
  const prefix = sessionId.slice(0, 10)
  return DATE_KEY_RE.test(prefix) ? prefix : null
}

// A cached QwenPaw turn carries an ISO timestamp computed at local noon for
// the timezone active when it was parsed. If the local timezone later changes
// (e.g. UTC -> Pacific/Kiritimati, UTC+14), the cached instant can cross local
// midnight onto an adjacent day. Detecting the mismatch lets the cache refresh
// cleanly without touching the file on disk.
export function qwenPawCachedTurnsNeedReparse(turns: readonly CachedTurn[]): boolean {
  for (const turn of turns) {
    const dateKey = dateKeyFromSessionId(turn.sessionId)
    if (!dateKey) continue
    const expected = localNoonIsoForDateKey(dateKey)
    if (!expected) continue
    if (turn.timestamp !== expected) return true
    if (turn.calls.some(call => call.timestamp !== expected)) return true
  }
  return false
}

// Read-only serve twin of qwenPawCachedTurnsNeedReparse: when a read-only pass
// serves cached turns without re-parsing, re-anchor each turn and its calls to
// local noon for its ledger date in the current timezone.
export function reanchorQwenPawTurns(turns: readonly CachedTurn[]): CachedTurn[] {
  if (!qwenPawCachedTurnsNeedReparse(turns)) return turns as CachedTurn[]
  return turns.map(turn => {
    const dateKey = dateKeyFromSessionId(turn.sessionId)
    const expected = dateKey ? localNoonIsoForDateKey(dateKey) : null
    if (!expected) return turn
    if (turn.timestamp === expected && turn.calls.every(c => c.timestamp === expected)) return turn
    return {
      ...turn,
      timestamp: expected,
      calls: turn.calls.map(c => (c.timestamp === expected ? c : { ...c, timestamp: expected })),
    }
  })
}

type ParsedBucketKey = {
  isUnitSep: boolean
  agentId: string
  providerId: string
  modelName: string
}

function parseBucketKey(rawKey: string): ParsedBucketKey {
  if (rawKey.includes('\x1f')) {
    const parts = rawKey.split('\x1f')
    if (parts.length >= 3) {
      return {
        isUnitSep: true,
        agentId: parts[0]!.trim(),
        providerId: parts[1]!.trim(),
        modelName: parts.slice(2).join('\x1f').trim(),
      }
    }
    return {
      isUnitSep: true,
      agentId: '',
      providerId: (parts[0] ?? '').trim(),
      modelName: (parts[1] ?? '').trim(),
    }
  }

  const colonIdx = rawKey.indexOf(':')
  if (colonIdx >= 0) {
    return {
      isUnitSep: false,
      agentId: '',
      providerId: rawKey.slice(0, colonIdx).trim(),
      modelName: rawKey.slice(colonIdx + 1).trim(),
    }
  }

  return {
    isUnitSep: false,
    agentId: '',
    providerId: '',
    modelName: rawKey.trim(),
  }
}

// QwenPaw stores raw provider `input_tokens` into `prompt_tokens` without
// normalizing Anthropic vs OpenAI cache accounting, while recording the
// normalized denominator in `cache_eligible_input_tokens`:
//   - Anthropic (`_anthropic*`): prompt_tokens is uncached-only, so
//     cache_eligible_input_tokens = prompt_tokens + cache_read + cache_write > prompt_tokens.
//   - OpenAI/DeepSeek/DashScope/Gemini/etc.: prompt_tokens includes cached
//     tokens, so when every call observed cache (`cache_observed_calls >= call_count`)
//     and `cache_eligible_input_tokens <= prompt_tokens`, prompt_tokens is
//     mathematically cache-inclusive even if a custom OpenAI-compatible adapter
//     includes "anthropic" in its provider_id (e.g. `anthropic-proxy`).
//   - For partial observation (`cache_observed_calls < call_count`) or legacy/
//     synthetic rows missing `cache_eligible_input_tokens`, fall back to
//     QwenPaw's exact built-in AnthropicChatModel slugs (`anthropic`,
//     `minimax`, `minimax-cn`).
function uncachedInputTokens(
  promptTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  cacheEligibleTokens: number,
  cacheObservedCalls: number,
  callCount: number,
  providerId: string,
): number {
  if (cacheReadTokens === 0 && cacheWriteTokens === 0) return promptTokens
  if (cacheEligibleTokens > promptTokens) return promptTokens
  if (cacheEligibleTokens > 0 && callCount > 0 && cacheObservedCalls >= callCount) {
    return Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)
  }
  if (BUILTIN_ANTHROPIC_PROVIDER_IDS.has(providerId.trim().toLowerCase())) return promptTokens
  return Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)
}

function projectForAgent(agentId: string): string {
  return agentId && agentId !== 'default' ? `${DISPLAY_NAME} (${agentId})` : DISPLAY_NAME
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      let raw: string
      try {
        const info = await stat(source.path)
        if (info.size > MAX_SESSION_FILE_BYTES) return
        raw = await readFile(source.path, 'utf-8')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return
        // Surface EACCES / EPERM / EBUSY as a retryable source error so
        // parseAllSessions degrades cleanly without persisting an empty cache
        // entry for this (mtime, size) fingerprint until permissions recover.
        throw new RetryableSourceError(
          `Cannot read QwenPaw token usage ledger ${source.path}: ${code ?? 'read failed'}`,
          { cause: err },
        )
      }
      if (!raw.trim()) return

      let doc: unknown
      try {
        doc = JSON.parse(raw) as unknown
      } catch {
        return
      }
      if (!isRecord(doc)) return

      // Namespace dedup keys by canonical physical file so two independent
      // ledgers (e.g. ~/.qwenpaw + ~/.copaw, or Windows + WSL) never hide each
      // other's rows on overlapping (date, agent, provider, model) buckets,
      // while symlinks to the same file are deduplicated in discoverSessions().
      const canonicalPath = await realpath(source.path).catch(() => resolve(source.path))
      const sourceTag = createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12)

      const dateKeys = Object.keys(doc).sort()
      for (const dateKey of dateKeys) {
        const timestamp = localNoonIsoForDateKey(dateKey)
        if (!timestamp) continue

        const dayBucket = doc[dateKey]
        if (!isRecord(dayBucket)) continue

        const bucketKeys = Object.keys(dayBucket).sort()
        for (const rawKey of bucketKeys) {
          const entry = dayBucket[rawKey]
          if (!isRecord(entry)) continue

          const parsedKey = parseBucketKey(rawKey)
          const providerId = nonEmptyString(entry['provider_id']) ?? parsedKey.providerId
          const rawModel = nonEmptyString(entry['model_name']) ?? parsedKey.modelName
          if (!rawModel) continue
          const model = normalizeQwenPawModel(providerId, rawModel)

          const hasAgentField = Object.hasOwn(entry, 'agent_id')
          const rawAgentId = typeof entry['agent_id'] === 'string' ? entry['agent_id'].trim() : ''
          const agentId = rawAgentId || parsedKey.agentId

          const promptTokens = safeTokenCount(entry['prompt_tokens'])
          const completionTokens = safeTokenCount(entry['completion_tokens'])
          const cacheReadTokens = safeTokenCount(entry['cache_read_tokens'])
          const cacheWriteTokens = safeTokenCount(entry['cache_write_tokens'])
          const cacheEligibleTokens = safeTokenCount(entry['cache_eligible_input_tokens'])
          const cacheObservedCalls = safeTokenCount(entry['cache_observed_calls'])
          const callCount = safeTokenCount(entry['call_count'])

          const hasTokens = promptTokens > 0 || completionTokens > 0
            || cacheReadTokens > 0 || cacheWriteTokens > 0
          if (!hasTokens) continue

          const sessionId = agentId ? `${dateKey}:${agentId}` : dateKey
          const rowFormat = parsedKey.isUnitSep || hasAgentField ? 'v2' : 'legacy'
          const deduplicationKey = `${PROVIDER_NAME}:${sourceTag}:${sessionId}:${rowFormat}:${providerId}:${model}`
          if (seenKeys.has(deduplicationKey)) continue
          seenKeys.add(deduplicationKey)

          const inputTokens = uncachedInputTokens(
            promptTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cacheEligibleTokens,
            cacheObservedCalls,
            callCount,
            providerId,
          )
          // Price daily aggregates at the average per-request prompt size so
          // summing many normal calls does not trip per-request long-context
          // pricing tiers (matches cachedCallToApiCall in src/parser.ts and
          // src/audit-report.ts).
          const tierPromptTokens = tierPromptTokensOf(inputTokens, cacheWriteTokens, cacheReadTokens, 0, callCount)
          const costUSD = calculateCost(
            pricingModelAt(model, timestamp),
            inputTokens,
            completionTokens,
            cacheWriteTokens,
            cacheReadTokens,
            0,
            'standard',
            0,
            PROVIDER_NAME,
            false,
            tierPromptTokens,
          )
          const route = routeFromProviderField(providerId)?.id

          yield {
            provider: PROVIDER_NAME,
            model,
            ...(callCount > 1 ? { requestCount: callCount } : {}),
            inputTokens,
            outputTokens: completionTokens,
            cacheCreationInputTokens: cacheWriteTokens,
            cacheReadInputTokens: cacheReadTokens,
            cachedInputTokens: cacheReadTokens,
            reasoningTokens: 0,
            webSearchRequests: 0,
            costUSD,
            costIsEstimated: true,
            ...(route ? { route } : {}),
            tools: [],
            bashCommands: [],
            timestamp,
            speed: 'standard',
            deduplicationKey,
            userMessage: '',
            sessionId,
            project: projectForAgent(agentId),
          }
        }
      }
    },
  }
}

export function createQwenPawProvider(overrideDir?: string): Provider {
  return {
    name: PROVIDER_NAME,
    displayName: DISPLAY_NAME,

    modelDisplayName(model: string): string {
      return getShortModelName(model, PROVIDER_NAME)
    },

    toolDisplayName(rawTool: string): string {
      return rawTool
    },

    async probeRoots(): Promise<ProbeRoot[]> {
      return resolveQwenPawUsagePaths(overrideDir).map(path => ({
        path,
        label: 'token usage',
      }))
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const sources: SessionSource[] = []
      const seenPhysical = new Set<string>()
      for (const filePath of resolveQwenPawUsagePaths(overrideDir)) {
        let info: Awaited<ReturnType<typeof stat>> | null = null
        try {
          info = await stat(filePath)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          // Only skip genuinely absent paths. Keep EACCES/EPERM/EBUSY (e.g. an
          // unreadable parent directory) as a candidate so parser.ts sees the
          // denied stat and defers retries instead of silently omitting usage.
          if (code === 'ENOENT' || code === 'ENOTDIR') continue
        }
        if (info && !info.isFile()) continue
        const physical = info ? await realpath(filePath).catch(() => filePath) : filePath
        if (seenPhysical.has(physical)) continue
        seenPhysical.add(physical)
        sources.push({
          path: filePath,
          project: DISPLAY_NAME,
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

export const qwenpaw = createQwenPawProvider()
