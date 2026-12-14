import { readdir } from 'fs/promises'
import { homedir } from 'os'
import { basename, dirname, join } from 'path'

import { extractBashCommands } from '../bash-utils.js'
import { readSessionFile, readSessionFileSync, readSessionLines } from '../fs-utils.js'
import { calculateCost, getShortModelName, ownValue, recordedCostFallback } from '../models.js'
import type { ToolCall } from '../types.js'
import type { ParsedProviderCall, ProbeRoot, Provider, SessionParser, SessionSource } from './types.js'

// Freehand (microsoft/FreeHand, PyPI `freehand-ai`) keeps one directory per
// session:
//
//   <home>/sessions/<id>/session.json        cwd, project, created, title
//   <home>/sessions/<id>/.state/meta.json    running totals + the session UUID
//   <home>/sessions/<id>/log/journal.jsonl   one event per line, append-only
//
// The journal's `model_call` events carry the per-request usage, so they are
// the only token source read here. transcript.json is deliberately ignored:
// the model is allowed to edit it, so it is not a record of what was sent.

const PROVIDER_NAME = 'freehand'
const DISPLAY_NAME = 'Freehand'
const MIN_REASONABLE_TIMESTAMP_MS = 1_000_000_000_000

// Mirrors Freehand's runtime/auth.py home(): $FREEHAND_HOME, else ~/.freehand.
// An empty value is treated as unset, as Python's `or` does.
export function getFreehandHome(): string {
  return process.env['FREEHAND_HOME']?.trim() || join(homedir(), '.freehand')
}

const toolNameMap: Record<string, string> = {
  bash: 'Bash',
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

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(Math.min(value, Number.MAX_SAFE_INTEGER))
    : 0
}

// Freehand journals epoch seconds (float). Promote seconds to milliseconds and
// reject what stays implausible, the same guard cline-cli.ts and dsh.ts use.
function epochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const ms = value < MIN_REASONABLE_TIMESTAMP_MS ? value * 1000 : value
  return ms >= MIN_REASONABLE_TIMESTAMP_MS && !Number.isNaN(new Date(ms).getTime()) ? ms : undefined
}

function lastPathSegment(path: string | undefined): string | undefined {
  if (!path) return undefined
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1)
}

// The first user message of a session carries the environment and project
// instructions wrapped in <context>…</context>; the prompt itself follows it.
function promptText(text: string): string {
  const end = text.lastIndexOf('</context>')
  return end === -1 ? text.trim() : text.slice(end + '</context>'.length).trim()
}

function bashCommand(args: unknown): string | undefined {
  if (typeof args !== 'string') return undefined
  try {
    const parsed = JSON.parse(args) as unknown
    return isRecord(parsed) ? nonEmptyString(parsed['command']) : undefined
  } catch {
    return undefined
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  const raw = await readSessionFile(path)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

type PendingCall = {
  call: Omit<ParsedProviderCall, 'tools' | 'bashCommands' | 'toolSequence'>
  tools: ToolCall[]
  bashCommands: string[]
}

function finish(pending: PendingCall): ParsedProviderCall {
  return {
    ...pending.call,
    tools: pending.tools.map(t => t.tool),
    bashCommands: pending.bashCommands,
    toolSequence: pending.tools.length > 0 ? [pending.tools] : undefined,
  }
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      // source.path is <session>/log/journal.jsonl.
      const sessionDir = dirname(dirname(source.path))
      const sessionId = basename(sessionDir)
      const info = await readJson(join(sessionDir, 'session.json'))
      if (!info) return
      const meta = await readJson(join(sessionDir, '.state', 'meta.json'))

      // A fork (/fork, `--resume ID --fork`) copies the journal and meta.json
      // into a new directory, so the copied calls keep their UUID and
      // timestamp there. Keying on that pair counts them once, in whichever
      // copy is read first; `request` restarts with every process and is not
      // unique.
      const lineage = nonEmptyString(meta?.['session_id']) ?? sessionId
      const workingDirectory = nonEmptyString(info['cwd'])
      const projectPath = nonEmptyString(info['project']) ?? workingDirectory
      const created = nonEmptyString(info['created'])
      const createdMs = created ? new Date(created).getTime() : Number.NaN
      const fallbackTimestamp = new Date(Number.isNaN(createdMs) ? 0 : createdMs).toISOString()

      let userMessage = ''
      let prompt = 0
      let pending: PendingCall | undefined

      for await (const line of readSessionLines(source.path)) {
        let event: unknown
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(event)) continue
        const kind = event['kind']

        if (kind === 'user') {
          const text = nonEmptyString(event['text'])
          if (text) userMessage = promptText(text)
          prompt++
          continue
        }

        if (kind === 'tool_call') {
          const rawName = nonEmptyString(event['tool'])
          if (!pending || !rawName) continue
          const tool: ToolCall = { tool: mapToolName(rawName) }
          if (rawName === 'bash') {
            const command = bashCommand(event['args'])
            if (command) {
              tool.command = command
              pending.bashCommands.push(...extractBashCommands(command))
            }
          }
          pending.tools.push(tool)
          continue
        }

        if (kind !== 'model_call') continue
        if (pending) yield finish(pending)
        pending = undefined

        const ms = epochMs(event['ts'])
        const deduplicationKey = `${PROVIDER_NAME}:${lineage}:${ms ?? event['ts']}`
        if (seenKeys.has(deduplicationKey)) continue

        // input_tokens is the whole prompt, cache reads and writes included.
        // output_tokens already holds reasoning (Responses and Chat report it
        // that way, Anthropic reports none), so reasoning is detail only; see
        // REASONING_INCLUDED_IN_OUTPUT in models.ts.
        const cacheRead = tokenCount(event['cached_tokens'])
        const cacheWrite = tokenCount(event['cache_write_tokens'])
        const input = Math.max(0, tokenCount(event['input_tokens']) - cacheRead - cacheWrite)
        const output = tokenCount(event['output_tokens'])
        const reasoning = tokenCount(event['reasoning_tokens'])
        if (input + output + cacheRead + cacheWrite === 0) continue
        seenKeys.add(deduplicationKey)

        const model = nonEmptyString(event['model']) ?? nonEmptyString(event['request_model']) ?? 'unknown'
        // Freehand prices calls from its own table at API rates, or records
        // the gateway's figure; neither is a bill. Price the tokens here so
        // pricing updates and discounts apply, and keep Freehand's figure only
        // for a model CodeBurn cannot price.
        const costUSD = calculateCost(model, input, output, cacheWrite, cacheRead, 0)
        const recorded = typeof event['cost_usd'] === 'number' ? event['cost_usd'] : undefined
        const fallbackCostUSD = recordedCostFallback(model, costUSD, recorded)

        pending = {
          call: {
            provider: PROVIDER_NAME,
            model,
            inputTokens: input,
            outputTokens: output,
            cacheCreationInputTokens: cacheWrite,
            cacheReadInputTokens: cacheRead,
            cachedInputTokens: 0,
            reasoningTokens: reasoning,
            webSearchRequests: 0,
            costUSD: fallbackCostUSD ?? costUSD,
            ...(fallbackCostUSD ? { fallbackCostUSD } : {}),
            timestamp: ms !== undefined ? new Date(ms).toISOString() : fallbackTimestamp,
            speed: 'standard',
            deduplicationKey,
            turnId: `${sessionId}:${prompt}`,
            userMessage,
            sessionId,
            project: source.project,
            projectPath,
            workingDirectory,
          },
          tools: [],
          bashCommands: [],
        }
      }

      if (pending) yield finish(pending)
    },
  }
}

export function createFreehandProvider(overrideHome?: string): Provider {
  const sessionsDir = (): string => join(overrideHome ?? getFreehandHome(), 'sessions')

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
      return [{ path: sessionsDir(), label: 'Freehand sessions' }]
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const dir = sessionsDir()
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      const sources: SessionSource[] = []

      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue
        const info = await readJson(join(dir, entry.name, 'session.json'))
        if (!info) continue
        const projectPath = nonEmptyString(info['project']) ?? nonEmptyString(info['cwd'])
        // The journal is the file that grows as the session works, so it is
        // the source path the cache fingerprints.
        sources.push({
          path: join(dir, entry.name, 'log', 'journal.jsonl'),
          project: lastPathSegment(projectPath) ?? DISPLAY_NAME,
          provider: PROVIDER_NAME,
        })
      }

      return sources
    },

    sessionTitle(sourcePath: string): string | undefined {
      const raw = readSessionFileSync(join(dirname(dirname(sourcePath)), 'session.json'))
      if (raw === null) return undefined
      try {
        const info = JSON.parse(raw) as unknown
        return isRecord(info) ? nonEmptyString(info['title']) : undefined
      } catch {
        return undefined
      }
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },
  }
}

export const freehand = createFreehandProvider()
