import type { Dirent } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'fs/promises'
import { basename, join, sep } from 'path'
import { homedir } from 'os'

import { readSessionFile, readSessionLines } from '../fs-utils.js'
import { calculateCost, ownValue } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import { normalizeContentBlocks } from '../content-utils.js'
import type { CachedParentDependency, FileFingerprint } from '../session-cache.js'
import type { ProbeRoot, Provider, SessionSource, SessionParser, ParsedProviderCall } from './types.js'

const toolNameMap: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  glob: 'Glob',
  grep: 'Grep',
  task: 'Agent',
  dispatch_agent: 'Agent',
  fetch: 'WebFetch',
  search: 'WebSearch',
  todo: 'TodoWrite',
  patch: 'Patch',
}

// Pi/OMP have no dedicated skill tool the way Claude Code does. A native skill
// load is emitted as an ordinary `read` tool call whose path points at the
// skill's `SKILL.md` (Pi resolves skills from many roots: ~/.pi/agent/skills,
// project .pi/skills, .agents/skills, package skills/, --skill <path>), or, in
// newer OMP builds, at a `skill://<name>` URI. Left untouched these inflate the
// Read tool count and leave the Skills dimension empty (issue #588). Return the
// skill name when a read is really a skill load, else null so it stays a Read.
function skillLoadName(name: string | undefined, args: Record<string, unknown> | undefined): string | null {
  if (name !== 'read') return null
  const raw = args?.['path'] ?? args?.['file_path']
  if (typeof raw !== 'string') return null
  const path = raw.trim()
  if (path.length === 0) return null

  if (path.startsWith('skill://')) {
    const rest = path.slice('skill://'.length).replace(/^\/+/, '')
    const first = rest.split(/[/?#]/)[0]?.trim() ?? ''
    return first.length > 0 ? first : null
  }

  // Match on the SKILL.md basename, not a directory prefix, because skill roots
  // live in many locations. Split on both separators so Windows paths work.
  const segments = path.split(/[\\/]/).filter(Boolean)
  if (segments[segments.length - 1] !== 'SKILL.md') return null
  const parent = segments[segments.length - 2]?.trim()
  return parent && parent.length > 0 ? parent : null
}

type PiEntry = {
  type: string
  id?: string
  timestamp?: string
  cwd?: string
  // Session header of a forked or branched session (Pi) or a clone (OMP).
  parentSession?: string
  model?: string
  // `model_usage` entries (OMP side calls) carry these at the top level.
  provider?: string
  purpose?: string
  stopReason?: string
  usage?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    cost?: { total?: number }
  }
  message?: {
    role?: string
    content?: Array<{ type?: string; text?: string; name?: string; arguments?: Record<string, unknown> }> | string
    model?: string
    responseId?: string
    attribution?: {
      timestamp?: number
    }
    usage?: {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      cost?: {
        total?: number
      }
    }
  }
}

// OMP logs side calls outside the assistant transcript as `model_usage`
// entries: find and judge decisions (Jev), cache warming, and similar. They
// never duplicate an assistant message, so each one counts as its own call.
// The tool column carries the purpose, such as `find`, so a report can split
// decision spend from chat spend.
function modelUsageCall(entry: PiEntry, source: SessionSource, sessionId: string, lineIdx: number,
                        sessionTimestamp: string, seenKeys: Set<string>): ParsedProviderCall | null {
  const usage = entry.usage
  if (!usage) return null
  const input = usage.input ?? 0
  const output = usage.output ?? 0
  const cacheRead = usage.cacheRead ?? 0
  const cacheWrite = usage.cacheWrite ?? 0
  if (input === 0 && output === 0 && cacheRead === 0) return null
  const bare = entry.model ?? ''
  // OMP writes routed ids such as `~typesafe/jev-latest` beside provider
  // `openrouter`. The provider prefix keeps them distinct and priceable.
  const model = !entry.provider || bare.startsWith(`${entry.provider}/`) ? bare : `${entry.provider}/${bare}`
  if (!model) return null
  const dedupKey = `${source.provider}:${source.path}:model_usage:${entry.id || entry.timestamp || String(lineIdx)}`
  if (seenKeys.has(dedupKey)) return null
  seenKeys.add(dedupKey)
  const reported = usage.cost?.total
  const costUSD = typeof reported === 'number' && Number.isFinite(reported) && reported !== 0
    ? reported
    : calculateCost(model, input, output, cacheWrite, cacheRead, 0)
  const timestamp = entry.timestamp || sessionTimestamp
  if (!timestamp) return null
  return {
    provider: source.provider,
    model,
    inputTokens: input,
    outputTokens: output,
    cacheCreationInputTokens: cacheWrite,
    cacheReadInputTokens: cacheRead,
    cachedInputTokens: cacheRead,
    reasoningTokens: 0,
    webSearchRequests: 0,
    costUSD,
    tools: [entry.purpose ? `omp:${entry.purpose}` : 'omp:side-call'],
    bashCommands: [],
    skills: [],
    timestamp,
    speed: 'standard',
    deduplicationKey: dedupKey,
    userMessage: '',
    sessionId,
  }
}

function getPiSessionsDir(override?: string): string {
  return override ?? join(homedir(), '.pi', 'agent', 'sessions')
}

function getOmpSessionsDir(override?: string): string {
  return override ?? join(homedir(), '.omp', 'agent', 'sessions')
}

// OMP can write a fixed-width title metadata line (`type: "title"`) before the
// `type: "session"` header (issue #845), and either provider may pad the
// header with blank lines. Scan a bounded number of leading lines rather than
// just the first one, and rather than the whole file (issue #846 read each
// transcript in full to reach line 0), so discovery stays cheap even when a
// file turns out to have no session record at all (a message-only file, or a
// pathological run of blank/junk lines).
const MAX_HEADER_LINES_SCANNED = 20

function looksAbsolutePath(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  return trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
}

async function readSessionEntry(filePath: string): Promise<PiEntry | null> {
  let linesScanned = 0
  for await (const line of readSessionLines(filePath)) {
    if (linesScanned >= MAX_HEADER_LINES_SCANNED) break
    linesScanned++
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const entry = JSON.parse(trimmed) as PiEntry
      if (entry.type === 'session') return entry
    } catch {
      continue
    }
  }
  return null
}

async function discoverSessionsInDir(sessionsDir: string, providerName: string): Promise<SessionSource[]> {
  const sources: SessionSource[] = []

  let projectDirs: string[]
  try {
    projectDirs = await readdir(sessionsDir)
  } catch {
    return sources
  }

  for (const dirName of projectDirs) {
    const dirPath = join(sessionsDir, dirName)
    const dirStat = await stat(dirPath).catch(() => null)
    if (!dirStat?.isDirectory()) continue

    let entries: Dirent[]
    try {
      entries = await readdir(dirPath, { withFileTypes: true })
    } catch {
      continue
    }

    const addSession = async (filePath: string, agentName?: string): Promise<void> => {
      const entry = await readSessionEntry(filePath)
      if (!entry) return
      // Prefer the session header cwd when present. Keep basename(project) for
      // display, but retain the absolute cwd on sourcePath so parse/grouping
      // never have to infer identity from the sole observed leaf name (#1260).
      const rawCwd = typeof entry.cwd === 'string' ? entry.cwd.trim() : ''
      const cwd = rawCwd || dirName
      const absCwd = looksAbsolutePath(cwd) ? cwd : undefined
      sources.push({
        path: filePath,
        project: basename(cwd) || cwd,
        provider: providerName,
        ...(absCwd ? { sourcePath: absCwd } : {}),
        ...(agentName ? {
          agentName,
          ...(typeof entry.timestamp === 'string' ? { agentStartedAt: entry.timestamp } : {}),
        } : {}),
      })
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        await addSession(join(dirPath, entry.name))
        continue
      }
      if (providerName !== 'omp' || !entry.isDirectory()) continue

      const agentDir = join(dirPath, entry.name)
      const agentEntries = await readdir(agentDir, { withFileTypes: true }).catch(() => [])
      for (const agentEntry of agentEntries) {
        if (!agentEntry.isFile() || !agentEntry.name.endsWith('.jsonl')) continue
        await addSession(join(agentDir, agentEntry.name), basename(agentEntry.name, '.jsonl'))
      }
    }
  }

  return sources
}

// OMP records a session-level model (`model_change` entry) plus an optional
// per-message `model`. The per-message value may be a bare model name without
// the provider prefix (e.g. "gpt-5.6-terra" vs "openai-codex/gpt-5.6-terra").
// Prefer the fully-qualified form when the two agree; fall back to whatever
// the message carries, then the session model, then a safe default.
function resolveMessageModel(messageModel: string, resolvedModel: string): string {
  if (messageModel.includes('/')) return messageModel
  if (resolvedModel && (!messageModel || resolvedModel === messageModel || resolvedModel.endsWith(`/${messageModel}`))) {
    return resolvedModel
  }
  return messageModel || resolvedModel || 'gpt-5'
}

// Forking or branching a session (Pi) or cloning one (OMP) writes a new file:
// a header naming the parent in `parentSession`, then the parent's entries
// copied with the same ids and timestamps (#1986). The dedup key carries the
// file path, so without this the copied history counted again in every fork.
// An entry the parent holds with the same id and timestamp is inherited; the
// timestamp matters because ids are only unique within one session. Reading
// the parent here keeps a fork's calls the same whatever order files are
// parsed in. A parent that cannot be found or read yields nothing, so the fork
// keeps counting its copied history rather than losing it.
function copyKey(entry: PiEntry): string {
  return `${entry.id}\n${entry.timestamp ?? ''}`
}

// Pi always names the parent by absolute path. OMP does so only for a branch
// at an entry; `fork`, `forkFrom` (`--fork`, `/fork pane`, transfers, `/tan`
// clones) and a move to a sibling file write the parent's session id. OMP
// names session files `<time>_<id>.jsonl` inside a project folder of the
// sessions root, and a `/tan` clone nests one level below its parent, so the
// parent is the file of that name in any project folder.
async function indexSessionIds(sessionsDir: string): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  for (const dirName of await readdir(sessionsDir).catch(() => [] as string[])) {
    for (const name of await readdir(join(sessionsDir, dirName)).catch(() => [] as string[])) {
      const at = name.lastIndexOf('_')
      if (at < 0 || !name.endsWith('.jsonl')) continue
      const id = name.slice(at + 1, -'.jsonl'.length)
      if (!index.has(id)) index.set(id, join(sessionsDir, dirName, name))
    }
  }
  return index
}

// The parent path comes from inside a file, so it is read only when it is a
// regular `.jsonl` file (not a symlink, FIFO or device) whose real path lies
// inside this provider's sessions root. Neither Pi nor OMP writes a parent
// under the other's root.
async function validParentPath(candidate: string, sessionsDir: string): Promise<string | null> {
  if (!candidate.endsWith('.jsonl')) return null
  const st = await lstat(candidate).catch(() => null)
  if (!st?.isFile()) return null
  const [real, root] = await Promise.all([realpath(candidate).catch(() => null), realpath(sessionsDir).catch(() => null)])
  return real && root && real.startsWith(root + sep) ? real : null
}

type ParentInfo = { headerId: string | undefined; keys: Set<string>; fingerprint: FileFingerprint }
type RunState = { idIndexes: Map<string, Promise<Map<string, string>>>; parents: Map<string, Promise<ParentInfo | null>> }

// Keyed on the run's dedup set: the parse loop hands every source of one run
// the same set and makes a new one for each run, so the id index and parent
// key sets are built once per run and never outlive it in a long-lived process.
const runStates = new WeakMap<Set<string>, RunState>()

function runState(seenKeys: Set<string>): RunState {
  let state = runStates.get(seenKeys)
  if (!state) {
    state = { idIndexes: new Map(), parents: new Map() }
    runStates.set(seenKeys, state)
  }
  return state
}

async function readParentInfo(parentPath: string): Promise<ParentInfo | null> {
  const [content, st] = await Promise.all([readSessionFile(parentPath), stat(parentPath).catch(() => null)])
  if (content === null || st === null) return null
  const info: ParentInfo = {
    headerId: undefined,
    keys: new Set(),
    fingerprint: { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, sizeBytes: st.size },
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as PiEntry
      if (entry.type === 'session') {
        info.headerId ??= entry.id
        continue
      }
      if (typeof entry.id === 'string' && entry.id) info.keys.add(copyKey(entry))
    } catch {
      continue
    }
  }
  return info
}

type ParentResolution = {
  keys: Set<string>
  dependency: CachedParentDependency | undefined
}

async function readParentEntryKeys(parentSession: string | undefined, forkPath: string,
                                   sessionsDir: string, seenKeys: Set<string>): Promise<ParentResolution> {
  const none = new Set<string>()
  const parent = typeof parentSession === 'string' ? parentSession.trim() : ''
  if (!parent) return { keys: none, dependency: undefined }
  const state = runState(seenKeys)
  const byId = !looksAbsolutePath(parent)
  let candidate: string | undefined = parent
  if (byId) {
    let index = state.idIndexes.get(sessionsDir)
    if (!index) {
      index = indexSessionIds(sessionsDir)
      state.idIndexes.set(sessionsDir, index)
    }
    candidate = (await index).get(parent)
  }
  const missing: ParentResolution = { keys: none, dependency: { parentSession: parent, sessionsDir } }
  if (!candidate) return missing
  const parentPath = await validParentPath(candidate, sessionsDir)
  if (!parentPath || parentPath === await realpath(forkPath).catch(() => forkPath)) return missing
  let info = state.parents.get(parentPath)
  if (!info) {
    info = readParentInfo(parentPath)
    state.parents.set(parentPath, info)
  }
  const parentInfo = await info
  if (!parentInfo || (byId && parentInfo.headerId !== parent)) return missing
  return {
    keys: parentInfo.keys,
    dependency: { path: parentPath, fingerprint: parentInfo.fingerprint },
  }
}

function createParser(source: SessionSource, seenKeys: Set<string>, sessionsDir: string): SessionParser {
  let recordedParentDependency: CachedParentDependency | undefined
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      recordedParentDependency = undefined
      const content = await readSessionFile(source.path)
      if (content === null) return
      // Last-resort timestamp so a call whose entry/user/session timestamps are
      // all missing lands inside the session's window instead of being dropped.
      const fileStat = await stat(source.path).catch(() => null)
      const fileMtime = fileStat?.mtime.toISOString() ?? ''
      const lines = content.split('\n').filter(l => l.trim())
      let sessionId = basename(source.path, '.jsonl')
      let resolvedModel = ''
      let pendingUserMessage = ''
      let sessionTimestamp = ''
      let pendingUserTimestamp = ''
      // Absolute session cwd from the header (or discovery sourcePath). Must
      // survive into projectPath/workingDirectory so cross-provider merge can
      // key by real path instead of basename-only (#1260).
      let sessionCwd = typeof source.sourcePath === 'string' && looksAbsolutePath(source.sourcePath)
        ? source.sourcePath.trim()
        : ''
      // Entries this file copied from its parent session, if any.
      let inheritedKeys = new Set<string>()

      for (const [lineIdx, line] of lines.entries()) {
        let entry: PiEntry
        try {
          entry = JSON.parse(line) as PiEntry
        } catch {
          continue
        }

        if (entry.type === 'session') {
          sessionId = entry.id ?? sessionId
          if (typeof entry.timestamp === 'string' && entry.timestamp) sessionTimestamp = entry.timestamp
          if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
            const headerCwd = entry.cwd.trim()
            if (looksAbsolutePath(headerCwd)) sessionCwd = headerCwd
          }
          const parentResult = await readParentEntryKeys(entry.parentSession, source.path, sessionsDir, seenKeys)
          inheritedKeys = parentResult.keys
          recordedParentDependency = parentResult.dependency
          continue
        }
        if (typeof entry.id === 'string' && inheritedKeys.has(copyKey(entry))
            && (entry.type === 'model_usage' || (entry.type === 'message' && entry.message?.role === 'assistant'))) {
          continue
        }
        if (entry.type === 'model_change') {
          if (typeof entry.model === 'string' && entry.model) resolvedModel = entry.model
          continue
        }

        if (entry.type === 'model_usage') {
          const call = modelUsageCall(entry, source, sessionId, lineIdx, sessionTimestamp, seenKeys)
          if (call) yield call
          continue
        }

        if (entry.type !== 'message') continue

        const msg = entry.message
        if (!msg) continue

        if (msg.role === 'user') {
          const attributedTimestamp = msg.attribution?.timestamp
          if (typeof entry.timestamp === 'string' && entry.timestamp) {
            pendingUserTimestamp = entry.timestamp
          } else if (typeof attributedTimestamp === 'number' && Number.isFinite(attributedTimestamp)) {
            pendingUserTimestamp = new Date(attributedTimestamp).toISOString()
          }
          const texts = normalizeContentBlocks(msg.content)
            .filter(c => c.type === 'text')
            .map(c => c.text ?? '')
            .filter(Boolean)
          if (texts.length > 0) pendingUserMessage = texts.join(' ')
          continue
        }

        if (msg.role !== 'assistant' || !msg.usage) continue

        // Coerce undefined/null token fields to 0. Pi/OMP session files
        // sometimes omit individual usage fields; pass only numeric values to
        // the pricing fallback so it cannot contaminate aggregates with NaN.
        const input = msg.usage.input ?? 0
        const output = msg.usage.output ?? 0
        const cacheRead = msg.usage.cacheRead ?? 0
        const cacheWrite = msg.usage.cacheWrite ?? 0
        if (input === 0 && output === 0) continue

        const messageModel = msg.model ?? ''
        const model = resolveMessageModel(messageModel, resolvedModel)
        const responseId = msg.responseId ?? ''
        const dedupKey = `${source.provider}:${source.path}:${responseId || entry.id || entry.timestamp || String(lineIdx)}`

        if (seenKeys.has(dedupKey)) continue
        seenKeys.add(dedupKey)

        const toolCalls = normalizeContentBlocks(msg.content).filter(c => c.type === 'toolCall' && c.name)

        // A SKILL.md-loading read is surfaced as the `Skill` tool (not `Read`)
        // and its name is recorded in `skills`. This mirrors how the Claude
        // parser represents a skill invocation, so the shared classifier tags
        // the turn `general` and the "Skills & Agents" breakdown picks it up,
        // instead of over-counting a Read and leaving Skills empty (#588).
        // Every other call stays a normal tool.
        const tools: string[] = []
        const skills: string[] = []
        for (const c of toolCalls) {
          const skill = skillLoadName(c.name, c.arguments)
          if (skill !== null) {
            skills.push(skill)
            tools.push('Skill')
            continue
          }
          tools.push(ownValue(toolNameMap, c.name!) ?? c.name!)
        }

        const bashCommands = toolCalls
          .filter(c => c.name === 'bash')
          .flatMap(c => {
            const cmd = c.arguments?.['command']
            return typeof cmd === 'string' ? extractBashCommands(cmd) : []
          })

        const reportedCost = msg.usage.cost?.total
        // A zero reported cost acts as absent: OMP writes cost.total = 0 for
        // xai-oauth calls, so the alias table and price overrides never apply.
        // A genuinely free call would recompute to a small nonzero number;
        // that is the trade-off we accept for fixing the OAuth zero.
        // Per-message USD, never a running session total (verified against
        // real Pi transcripts: cost.total equals this message's own
        // input+output+cacheRead+cacheWrite and does not increase monotonically).
        const isReported = typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost !== 0
        const costUSD = isReported
          ? reportedCost
          : calculateCost(messageModel || resolvedModel || model, input, output, cacheWrite, cacheRead, 0)
        const timestamp = entry.timestamp || pendingUserTimestamp || sessionTimestamp || fileMtime
        if (!timestamp) continue
        yield {
          provider: source.provider,
          model,
          inputTokens: input,
          outputTokens: output,
          cacheCreationInputTokens: cacheWrite,
          cacheReadInputTokens: cacheRead,
          cachedInputTokens: cacheRead,
          reasoningTokens: 0,
          webSearchRequests: 0,
          costUSD,
          ...(isReported ? { costFromBilling: true } : {}),
          tools,
          bashCommands,
          skills,
          timestamp,
          speed: 'standard',
          deduplicationKey: dedupKey,
          userMessage: pendingUserMessage,
          sessionId,
          project: source.project,
          ...(sessionCwd ? {
            projectPath: sessionCwd,
            workingDirectory: sessionCwd,
          } : {}),
        }

        pendingUserMessage = ''
      }
    },
    parentDependency: () => recordedParentDependency,
  }
}

export function createPiProvider(sessionsDir?: string): Provider {
  const dir = getPiSessionsDir(sessionsDir)

  return {
    name: 'pi',

    async probeRoots(): Promise<ProbeRoot[]> {
      return [{ path: dir, label: 'sessions' }]
    },
    displayName: 'Pi',

    // No local display table (#1530): every entry one used to carry exists in
    // the global SHORT_NAMES with the same label, and a local list that lags
    // behind it re-creates the #1530 inconsistency (a bare `gpt-5` key
    // swallowing `gpt-5-mini` into "GPT-5"). Echoing the raw id lets the
    // report layer's fallbackRawModelDisplayName resolve every id with the
    // one global getShortModelName all providers share.
    modelDisplayName(model: string): string {
      return model
    },

    toolDisplayName(rawTool: string): string {
      return ownValue(toolNameMap, rawTool) ?? rawTool
    },

    async discoverSessions(): Promise<SessionSource[]> {
      return discoverSessionsInDir(dir, 'pi')
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys, dir)
    },
  }
}

export const pi = createPiProvider()

export function createOmpProvider(sessionsDir?: string): Provider {
  const dir = getOmpSessionsDir(sessionsDir)

  return {
    name: 'omp',

    async probeRoots(): Promise<ProbeRoot[]> {
      return [{ path: dir, label: 'sessions' }]
    },
    displayName: 'OMP',

    modelDisplayName(model: string): string {
      return model
    },

    toolDisplayName(rawTool: string): string {
      return ownValue(toolNameMap, rawTool) ?? rawTool
    },

    async discoverSessions(): Promise<SessionSource[]> {
      return discoverSessionsInDir(dir, 'omp')
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys, dir)
    },
  }
}

export const omp = createOmpProvider()
