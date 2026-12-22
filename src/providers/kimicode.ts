import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { extractBashCommands } from '../bash-utils.js'
import { calculateCost, ownValue, pricingModelAt } from '../models.js'
import { FS_SCAN_CONCURRENCY, mapWithConcurrency } from '../fs-utils.js'
import type { ParsedProviderCall, ProbeRoot, Provider, SessionParser, SessionSource } from './types.js'
import type { ToolCall } from '../types.js'

type JsonObject = Record<string, unknown>

type SessionState = {
  createdAt?: string
  /// Epoch-ms `createdAt`, which is how the CLI store writes it (the string
  /// form above belongs to other hosts).
  createdAtMs?: number
  cwd?: string
  updatedAt?: string
  workDir?: string
  /// Map of agent name -> descriptor. Carries the `parentAgentId` field
  /// the provider records for every subagent: `null` for the `main` agent
  /// (so it has no parent of its own), the parent agent name otherwise.
  /// `state.json` keeps this map for every session; the wire parser uses
  /// it only for CB-1 lineage attribution.
  agents?: Record<string, { parentAgentId?: string | null }>
}

type RequestContext = {
  model: string
  modelAlias: string
  turnId: string
  timestamp: string
}

const toolNameMap: Record<string, string> = {
  Bash: 'Bash',
  Shell: 'Bash',
  bash: 'Bash',
  shell: 'Bash',
  Read: 'Read',
  ReadFile: 'Read',
  read_file: 'Read',
  Write: 'Write',
  WriteFile: 'Write',
  write_file: 'Write',
  Edit: 'Edit',
  EditFile: 'Edit',
  edit_file: 'Edit',
  Grep: 'Grep',
  grep: 'Grep',
  Glob: 'Glob',
  glob: 'Glob',
  Agent: 'Agent',
  Task: 'Agent',
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function nonNegativeNumber(value: unknown): number {
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0
}

function timestampIso(value: unknown): string {
  if (typeof value === 'string') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? '' : date.toISOString()
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const milliseconds = value > 1_000_000_000_000 ? value : value * 1000
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

export function kimicodeHomes(override?: string): string[] {
  const explicit = override || process.env['KIMI_CODE_HOME']
  if (explicit) return [resolve(explicit)]
  // Default stores. Beyond the CLI's own ~/.kimi-code, embedded runtimes keep
  // the same wire layout under their own home (Kimi desktop app, Kimi Code
  // IDE); each home is scanned so embedded-agent usage is not invisible.
  const home = homedir()
  const homes = [
    join(home, '.kimi-code'),
    join(home, 'Library', 'Application Support', 'kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home'),
  ]
  return [...new Set(homes.map(h => resolve(h)))]
}

async function directoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return []
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function readState(sessionDir: string): Promise<SessionState> {
  try {
    const state = asObject(JSON.parse(await readFile(join(sessionDir, 'state.json'), 'utf8')))
    if (!state) return {}
    const agents = asObject(state['agents'])
    let agentsMap: SessionState['agents']
    if (agents) {
      agentsMap = {}
      for (const [name, descriptor] of Object.entries(agents)) {
        const desc = asObject(descriptor)
        if (!desc) continue
        const parent = desc['parentAgentId']
        agentsMap[name] = { parentAgentId: parent === null || typeof parent === 'string' ? parent : undefined }
      }
    }
    return {
      createdAt: stringValue(state['createdAt']) || undefined,
      createdAtMs: nonNegativeNumber(state['createdAt']) || undefined,
      cwd: stringValue(state['cwd']) || undefined,
      updatedAt: stringValue(state['updatedAt']) || undefined,
      workDir: stringValue(state['workDir']) || undefined,
      ...(agentsMap ? { agents: agentsMap } : {}),
    }
  } catch {
    return {}
  }
}

export function projectFromWorkDir(workDir: string, workDirKey: string): string {
  if (workDir) return basename(workDir.replace(/[\\/]+$/, '')) || workDir
  const match = /^wd_(.+)_[a-f0-9]{12}$/i.exec(workDirKey)
  return match?.[1] || workDirKey.replace(/^wd_/, '') || 'kimicode'
}

// Walked one level at a time with each level fanned out, rather than as nested
// serial loops: the tree is thousands of tiny state.json reads and wire.jsonl
// stats, and issuing them one at a time left the corpus scan waiting on the
// kernel. The final sort makes the result order independent of completion order.
async function discoverSources(root: string): Promise<SessionSource[]> {
  const sessionsDir = join(root, 'sessions')

  const workDirs = (await directoryEntries(sessionsDir))
    .filter(e => e.isDirectory() && /^w[dm]_/.test(e.name))
    .map(e => ({ key: e.name, path: join(sessionsDir, e.name) }))

  // Session dir naming differs by host product: the CLI uses session_*,
  // embedded runtimes (desktop app, IDE) use conv-*/ctitle-*. Any directory is
  // accepted; the agents/*/wire.jsonl probe below gates real sessions.
  const sessionDirs = (await mapWithConcurrency(workDirs, FS_SCAN_CONCURRENCY, async wd =>
    (await directoryEntries(wd.path))
      .filter(e => e.isDirectory())
      .map(e => ({ workDirKey: wd.key, sessionDir: join(wd.path, e.name) })),
  )).flat()

  const agents = (await mapWithConcurrency(sessionDirs, FS_SCAN_CONCURRENCY, async sd => {
    const state = await readState(sd.sessionDir)
    const workDir = state.workDir ?? state.cwd
    const project = projectFromWorkDir(workDir ?? '', sd.workDirKey)
    const agentsDir = join(sd.sessionDir, 'agents')
    return (await directoryEntries(agentsDir))
      .filter(e => e.isDirectory())
      .map(e => ({ agentName: e.name, wirePath: join(agentsDir, e.name, 'wire.jsonl'), project, workDir }))
  })).flat()

  const present = await mapWithConcurrency(agents, FS_SCAN_CONCURRENCY, a => isFile(a.wirePath))

  const sources: SessionSource[] = []
  for (const [i, a] of agents.entries()) {
    if (!present[i]) continue
    sources.push({
      path: a.wirePath,
      project: a.project,
      provider: 'kimicode',
      sourceId: a.agentName,
      sourceLabel: a.agentName,
      sourcePath: a.workDir,
    })
  }
  return sources.sort((a, b) => a.path.localeCompare(b.path))
}

function sessionDirForWire(path: string): string {
  return dirname(dirname(dirname(path)))
}

function sessionIdForWire(path: string): string {
  return basename(sessionDirForWire(path)).replace(/^session_/, '')
}

function agentIdForWire(path: string): string {
  return basename(dirname(path))
}

/// Provider-recorded parent/child lineage for a single Kimi Code source.
/// The provider writes `state.json` `agents[<name>].parentAgentId` for every
/// agent in the session - `null` (or absent) for `main`, an agent name
/// otherwise. A non-`main` agent whose `parentAgentId === 'main'` is a
/// child of the session's own root. A `main` agent is a root when at
/// least one non-`main` entry exists alongside it. Returns `undefined`
/// when `state.json` is missing or carries no `agents` map, so the
/// install path can omit the field without a default.
export async function kimicodeLineageForSource(path: string, agentId: string): Promise<import('../types.js').SessionLineage | undefined> {
  const state = await readState(sessionDirForWire(path))
  const agents = state.agents
  if (!agents) return undefined
  if (agentId !== 'main') {
    const self = agents[agentId]
    if (!self) return undefined
    // The parent is `main` (the canonical session root). Provider-recorded.
    if (self.parentAgentId !== 'main') return undefined
    return { parentSessionId: 'main', role: 'child', evidence: 'provider-recorded' }
  }
  // `main` is a root only when another agent sits alongside it. A
  // standalone main session has no children to be the parent of.
  const hasChild = Object.entries(agents).some(([name, desc]) => name !== 'main' && desc.parentAgentId === 'main')
  if (!hasChild) return undefined
  return { role: 'root', evidence: 'provider-recorded' }
}

function turnIdFromStep(value: unknown): string {
  const turnStep = stringValue(value)
  if (!turnStep) return ''
  return turnStep.split('.', 1)[0] ?? ''
}

// Kimi Code's own alias namespace. `profile.bind.modelAlias` and
// `llm.request.modelAlias` spell a model as `kimi-code/<model-id>`, and the
// usage record repeats that spelling. An `llm.request` names the id behind an
// alias; the current CLI writes one for only some sessions, so without one the
// leaf of that namespace is the id itself (`k3`, `k3.1-pro`,
// `kimi-for-coding`). An alias outside the namespace stays unresolved: it may
// be a name the user chose.
function kimiCodeAliasModel(alias: string): string {
  const prefix = 'kimi-code/'
  return alias.startsWith(prefix) ? alias.slice(prefix.length) : ''
}

function inputText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map(part => {
      const record = asObject(part)
      return record?.['type'] === 'text' ? stringValue(record['text']) : ''
    })
    .filter(Boolean)
    .join('\n')
}

function toolDetails(value: unknown): { name: string; bashCommands: string[]; step: ToolCall } | null {
  const event = asObject(value)
  if (!event || stringValue(event['type']) !== 'tool.call') return null
  const rawName = stringValue(event['name'])
  if (!rawName) return null
  const name = ownValue(toolNameMap, rawName) ?? rawName

  let args = asObject(event['args'])
  if (!args && typeof event['args'] === 'string') {
    try {
      args = asObject(JSON.parse(event['args']))
    } catch {
      args = null
    }
  }
  const command = stringValue(args?.['command'])
  const path = stringValue(args?.['path'])
  const step: ToolCall = { tool: name }
  if (path) step.file = path
  if (command) step.command = command
  return {
    name,
    bashCommands: name === 'Bash' && command ? extractBashCommands(command) : [],
    step,
  }
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      let contents: string
      try {
        contents = await readFile(source.path, 'utf8')
      } catch {
        return
      }

      const sessionDir = sessionDirForWire(source.path)
      const sessionId = sessionIdForWire(source.path)
      const agentId = source.sourceId || agentIdForWire(source.path)
      const state = await readState(sessionDir)
      const fallbackTimestamp = timestampIso(state.updatedAt) || timestampIso(state.createdAt)
      const projectPath = state.workDir || state.cwd || source.sourcePath
      const aliasModels = new Map<string, string>()
      const prompts = new Map<string, string>()
      let currentPrompt = ''
      let currentRequest: RequestContext | null = null
      let pendingTools: string[] = []
      let pendingBashCommands: string[] = []
      let pendingToolSequence: ToolCall[][] = []
      let usageOrdinal = 0

      const lines = contents.split(/\r?\n/)
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex]!.trim()
        if (!line) continue

        let record: JsonObject | null
        try {
          record = asObject(JSON.parse(line))
        } catch {
          continue
        }
        if (!record) continue

        const type = stringValue(record['type'])
        if (type === 'turn.prompt') {
          pendingTools = []
          pendingBashCommands = []
          pendingToolSequence = []
          currentPrompt = inputText(record['input'])
          continue
        }

        if (type === 'llm.request') {
          const model = stringValue(record['model'])
          const modelAlias = stringValue(record['modelAlias'])
          const turnId = turnIdFromStep(record['turnStep'])
          if (model && modelAlias) aliasModels.set(modelAlias, model)
          if (turnId && currentPrompt) prompts.set(turnId, currentPrompt)
          currentRequest = {
            model,
            modelAlias,
            turnId,
            timestamp: timestampIso(record['time']),
          }
          continue
        }

        if (type === 'context.append_loop_event') {
          const tool = toolDetails(record['event'])
          if (tool) {
            pendingTools.push(tool.name)
            pendingBashCommands.push(...tool.bashCommands)
            pendingToolSequence.push([tool.step])
          }
          continue
        }

        if (type !== 'usage.record') continue
        const usage = asObject(record['usage'])
        if (!usage) continue

        const usageAlias = stringValue(record['model'])
        const realModel = aliasModels.get(usageAlias)
          ?? (kimiCodeAliasModel(usageAlias) || currentRequest?.model || 'kimicode-unknown')
        const turnId = currentRequest?.turnId || ''
        const inputTokens = nonNegativeNumber(usage['inputOther'])
        const outputTokens = nonNegativeNumber(usage['output'])
        const cacheReadInputTokens = nonNegativeNumber(usage['inputCacheRead'])
        const cacheCreationInputTokens = nonNegativeNumber(usage['inputCacheCreation'])
        const timestamp = timestampIso(record['time']) || currentRequest?.timestamp || fallbackTimestamp
        if (!timestamp) {
          pendingTools = []
          pendingBashCommands = []
          pendingToolSequence = []
          continue
        }

        const deduplicationKey = `kimicode:${sessionId}:${agentId}:${lineIndex + 1}:${usageOrdinal}`
        usageOrdinal++
        if (seenKeys.has(deduplicationKey)) {
          pendingTools = []
          pendingBashCommands = []
          pendingToolSequence = []
          continue
        }
        seenKeys.add(deduplicationKey)

        yield {
          provider: 'kimicode',
          model: realModel,
          inputTokens,
          outputTokens,
          cacheCreationInputTokens,
          cacheReadInputTokens,
          cachedInputTokens: cacheReadInputTokens,
          reasoningTokens: 0,
          webSearchRequests: 0,
          costUSD: calculateCost(
            pricingModelAt(realModel, timestamp),
            inputTokens,
            outputTokens,
            cacheCreationInputTokens,
            cacheReadInputTokens,
            0,
          ),
          costIsEstimated: true,
          tools: pendingTools,
          bashCommands: pendingBashCommands,
          toolSequence: pendingToolSequence.length > 0 ? pendingToolSequence : undefined,
          timestamp,
          speed: 'standard',
          deduplicationKey,
          turnId: turnId || undefined,
          userMessage: prompts.get(turnId) ?? currentPrompt,
          sessionId,
          project: source.project,
          projectPath,
        }

        pendingTools = []
        pendingBashCommands = []
        pendingToolSequence = []
      }
    },
  }
}

export function createKimicodeProvider(homeOverride?: string): Provider {
  return {
    name: 'kimicode',
    displayName: 'Kimi Code',

    modelDisplayName(model: string): string {
      return model
    },

    toolDisplayName(rawTool: string): string {
      return ownValue(toolNameMap, rawTool) ?? rawTool
    },

    async probeRoots(): Promise<ProbeRoot[]> {
      return kimicodeHomes(homeOverride).map(path => ({ path, label: 'Kimi Code home' }))
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const all: SessionSource[] = []
      for (const home of kimicodeHomes(homeOverride)) {
        all.push(...await discoverSources(home))
      }
      return all.sort((a, b) => a.path.localeCompare(b.path))
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },
  }
}

export const kimicode = createKimicodeProvider()
