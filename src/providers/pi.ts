import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'path'
import { homedir } from 'os'

import { readSessionFile, readSessionLines } from '../fs-utils.js'
import { calculateCost, ownValue } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import { normalizeContentBlocks } from '../content-utils.js'
import type { CachedFile } from '../session-cache.js'
import type { SessionLineage } from '../types.js'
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
  parentSession?: string
  model?: string
  // `model_usage` entries (OMP side calls) and `usage` entries (Pi cache
  // warming) carry these at the top level.
  provider?: string
  purpose?: string
  kind?: string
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
//
// Pi (1.8.0+) logs cache warming as `usage` entries of kind `cache_warm`. The
// bare model id is kept, as on Pi's assistant messages, so both group under one
// model. Entries of any other kind are what extensions record with
// `pi.appendUsage()`, such as a subagent's spend. They are left out: extensions
// also save subagents as sessions of their own, which count already, and an
// entry does not say whether that session exists.
function modelUsageCall(entry: PiEntry, source: SessionSource, sessionId: string, lineIdx: number,
                        sessionTimestamp: string, seenKeys: Set<string>): ParsedProviderCall | null {
  const usage = entry.usage
  if (!usage) return null
  const isUsageEntry = entry.type === 'usage'
  const input = usage.input ?? 0
  const output = usage.output ?? 0
  const cacheRead = usage.cacheRead ?? 0
  const cacheWrite = usage.cacheWrite ?? 0
  // A Pi usage entry can be a pure cache write (warming a cold cache).
  if (input === 0 && output === 0 && cacheRead === 0 && (!isUsageEntry || cacheWrite === 0)) return null
  const bare = typeof entry.model === 'string' ? entry.model : ''
  // OMP writes routed ids such as `~typesafe/jev-latest` beside provider
  // `openrouter`. The provider prefix keeps them distinct and priceable.
  const model = isUsageEntry || !entry.provider || bare.startsWith(`${entry.provider}/`) ? bare : `${entry.provider}/${bare}`
  if (!model) return null
  const dedupKey = `${source.provider}:${source.path}:${entry.type}:${entry.id || entry.timestamp || String(lineIdx)}`
  if (seenKeys.has(dedupKey)) return null
  seenKeys.add(dedupKey)
  const reported = usage.cost?.total
  const isReported = typeof reported === 'number' && Number.isFinite(reported) && reported !== 0
  const costUSD = isReported ? reported : calculateCost(model, input, output, cacheWrite, cacheRead, 0)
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
    ...(isReported ? { costFromBilling: true } : {}),
    tools: [isUsageEntry
      ? `${source.provider}:${entry.kind}`
      : entry.purpose ? `omp:${entry.purpose}` : 'omp:side-call'],
    bashCommands: [],
    skills: [],
    timestamp,
    speed: 'standard',
    deduplicationKey: dedupKey,
    userMessage: '',
    sessionId,
  }
}

// A folder of session files. Pi and OMP keep one folder per working directory
// under their sessions folder; a Pi custom session folder (`flat`) holds the
// session files directly.
type SessionRoot = { dir: string; flat: boolean }

// Pi expands a leading `~` in these paths and otherwise uses them as given, so
// a relative path is taken from Pi's own working directory, which is unknown
// here. Only an absolute path (after `~`) is used.
function absolutePiPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const expanded = trimmed === '~' ? homedir() : /^~[\\/]/.test(trimmed) ? join(homedir(), trimmed.slice(2)) : trimmed
  return isAbsolute(expanded) ? resolve(expanded) : undefined
}

async function settingsSessionDir(agentDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(agentDir, 'settings.json'), 'utf8')
    const settings = JSON.parse(raw.replace(/^\uFEFF/, '')) as { sessionDir?: unknown } | null
    return absolutePiPath(settings?.sessionDir)
  } catch {
    return undefined
  }
}

// Pi keeps its config in PI_CODING_AGENT_DIR (default ~/.pi/agent) and its
// sessions in `<agentDir>/sessions/<cwd folder>/`. PI_CODING_AGENT_SESSION_DIR,
// or else the `sessionDir` setting in `<agentDir>/settings.json`, moves new
// sessions to a custom folder, written there directly (#1987). Sessions saved
// before the move stay in the agent sessions folder, so both are read.
// `--session-dir` exists only on Pi's command line, and a project's
// `.pi/settings.json` depends on the working directory, so neither is read.
// The default agent folder is read even when PI_CODING_AGENT_DIR names another:
// the variable may be set for one profile only, and OMP honours it too, so
// setting it must not hide the sessions already there.
async function piSessionRoots(): Promise<SessionRoot[]> {
  const agentDirs = [join(homedir(), '.pi', 'agent')]
  const envAgentDir = absolutePiPath(process.env['PI_CODING_AGENT_DIR'])
  if (envAgentDir && envAgentDir !== agentDirs[0]) agentDirs.push(envAgentDir)
  const envSessionDir = process.env['PI_CODING_AGENT_SESSION_DIR']
  // Pi lets the variable win over the setting, even when it is relative.
  const customDirs = envSessionDir ? [absolutePiPath(envSessionDir)] : await Promise.all(agentDirs.map(settingsSessionDir))
  return [
    ...agentDirs.map(dir => ({ dir: join(dir, 'sessions'), flat: false })),
    ...[...new Set(customDirs)].flatMap(dir => dir ? [{ dir, flat: true }] : []),
  ]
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
// Covers @gotgenes/pi-subagents (depth 2), tintinweb/pi-subagents (depth 1),
// nicobailon/pi-subagents (depth 3), and nested sub-subagents up to depth 6.
const MAX_PI_SUBAGENT_DEPTH = 6
const PI_TIMESTAMP_SESSION_RE = /^\d{4}-\d{2}-\d{2}T[\d:-]+(?:\.\d+)?(?:Z|[+-]\d{2}[:-]?\d{2})?_(.+)$/

function looksAbsolutePath(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  return trimmed.startsWith('/') || trimmed.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(trimmed)
}

function parentSessionIdFromPathString(rawPath: string): string | undefined {
  if (rawPath.endsWith('/') || rawPath.endsWith('\\')) return undefined
  const segments = rawPath.split(/[\\/]/).filter(Boolean)
  const fileName = segments[segments.length - 1]
  if (!fileName) return undefined
  const stem = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length) : fileName
  if (!stem || stem === '.' || stem === '..') return undefined
  const match = PI_TIMESTAMP_SESSION_RE.exec(stem)
  if (match) return match[1]?.trim() || undefined
  // Fail closed on generic transcript filenames (e.g. nicobailon's session.jsonl).
  if (stem.toLowerCase() === 'session') return undefined
  return stem.trim() || undefined
}

async function resolvePiParentSessionId(parentSession: string, childPath: string, ownSessionId: string): Promise<string | undefined> {
  const raw = parentSession.trim()
  if (!raw) return undefined
  const isPath = raw.includes('/') || raw.includes('\\') || raw.endsWith('.jsonl')
  let resolved: string | undefined
  if (!isPath) {
    resolved = raw
  } else {
    const expanded = /^~[\\/]/.test(raw) ? join(homedir(), raw.slice(2)) : raw
    // Never probe UNC/WSL paths on disk (stalls Windows MUP/SMB and violates src/wsl.ts).
    if (expanded.endsWith('.jsonl') && !/^(\\\\|\/\/)/.test(expanded)) {
      const candidatePath = isAbsolute(expanded) ? expanded : looksAbsolutePath(expanded) ? undefined : resolve(dirname(childPath), expanded)
      const parentEntry = candidatePath ? await readSessionEntry(candidatePath).catch(() => null) : null
      if (typeof parentEntry?.id === 'string' && parentEntry.id.trim()) resolved = parentEntry.id.trim()
    }
    if (!resolved) resolved = parentSessionIdFromPathString(expanded)
  }
  const bounded = resolved?.slice(0, 256)
  return !bounded || bounded === ownSessionId ? undefined : bounded
}

export async function piLineageForSource(source: SessionSource): Promise<SessionLineage | undefined> {
  if (!source.parentSession) return undefined
  const ownEntry = await readSessionEntry(source.path).catch(() => null)
  const ownSessionId = (typeof ownEntry?.id === 'string' && ownEntry.id.trim()) || basename(source.path, '.jsonl')
  const parentSessionId = await resolvePiParentSessionId(source.parentSession, source.path, ownSessionId)
  if (!parentSessionId) return undefined
  return { parentSessionId, role: 'child', evidence: 'provider-recorded' }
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

async function sessionSource(filePath: string, dirName: string, providerName: string,
                             agentName?: string, nestedSubagent = false): Promise<SessionSource | null> {
  const entry = await readSessionEntry(filePath)
  if (!entry) return null
  const parentSession = typeof entry.parentSession === 'string' ? entry.parentSession.trim() : ''
  if (nestedSubagent && !parentSession) return null
  // Prefer the session header cwd when present. Keep basename(project) for
  // display, but retain the absolute cwd on sourcePath so parse/grouping
  // never have to infer identity from the sole observed leaf name (#1260).
  const rawCwd = typeof entry.cwd === 'string' ? entry.cwd.trim() : ''
  const cwd = rawCwd || dirName
  const absCwd = looksAbsolutePath(cwd) ? cwd : undefined
  return {
    path: filePath,
    project: basename(cwd) || cwd,
    provider: providerName,
    ...(absCwd ? { sourcePath: absCwd } : {}),
    ...(nestedSubagent ? { parentSession } : {}),
    ...(agentName ? {
      agentName,
      ...(typeof entry.timestamp === 'string' ? { agentStartedAt: entry.timestamp } : {}),
    } : {}),
  }
}

async function collectPiSubagentSources(dir: string, projectDirName: string, depth: number, sources: SessionSource[]): Promise<void> {
  if (depth > MAX_PI_SUBAGENT_DEPTH) return
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const source = await sessionSource(fullPath, projectDirName, 'pi', undefined, true)
      if (source) sources.push(source)
    } else if (entry.isDirectory()) {
      // Dirent.isDirectory() is false for symlinks, preventing symlink-cycle traversal.
      await collectPiSubagentSources(fullPath, projectDirName, depth + 1, sources)
    }
  }
}

async function discoverSessionsInDir(
  sessionsDir: string,
  providerName: string,
  flat = false,
  scannedDirs?: Set<string>,
  scannedTreeDirs?: Set<string>,
): Promise<SessionSource[]> {
  const sources: SessionSource[] = []

  if (flat) {
    const realRoot = await realpath(sessionsDir).catch(() => resolve(sessionsDir))
    if (scannedDirs?.has(realRoot)) return sources
    const files = await readdir(sessionsDir, { withFileTypes: true }).catch(() => [] as Dirent[])
    const homeReal = await realpath(homedir()).catch(() => resolve(homedir()))
    const canRecurse = providerName === 'pi' && realRoot !== homeReal && dirname(realRoot) !== realRoot
    for (const file of files) {
      const fullPath = join(sessionsDir, file.name)
      if (file.isFile() && file.name.endsWith('.jsonl')) {
        const source = await sessionSource(fullPath, basename(sessionsDir), providerName)
        if (source) sources.push(source)
      } else if (canRecurse && file.isDirectory()) {
        const childReal = await realpath(fullPath).catch(() => resolve(fullPath))
        if (scannedDirs?.has(childReal) || scannedTreeDirs?.has(childReal)) continue
        await collectPiSubagentSources(fullPath, basename(sessionsDir), 1, sources)
      }
    }
    scannedDirs?.add(realRoot)
    return sources
  }

  let projectDirs: string[]
  try {
    projectDirs = await readdir(sessionsDir)
  } catch {
    return sources
  }
  scannedTreeDirs?.add(await realpath(sessionsDir).catch(() => resolve(sessionsDir)))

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
    scannedDirs?.add(await realpath(dirPath).catch(() => resolve(dirPath)))

    const addSession = async (filePath: string, agentName?: string): Promise<void> => {
      const source = await sessionSource(filePath, dirName, providerName, agentName)
      if (source) sources.push(source)
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        await addSession(join(dirPath, entry.name))
        continue
      }
      if (!entry.isDirectory()) continue
      if (providerName === 'pi') {
        await collectPiSubagentSources(join(dirPath, entry.name), dirName, 1, sources)
        continue
      }
      if (providerName !== 'omp') continue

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

// The start time of a session copied from another one, whose header names it in
// `parentSession`. Undefined for a session that copied nothing.
async function forkStartTime(filePath: string): Promise<string | undefined> {
  const header = await readSessionEntry(filePath)
  return header?.parentSession ? String(header.timestamp ?? '') : undefined
}

// Forking or branching a session (Pi) or cloning one (OMP) writes a new file
// that starts with the parent's entries, copied with the same ids and
// timestamps (#1986). Every file keeps all its calls in the cache, and the
// copies are dropped here, when a report is built, so the result follows the
// files that still exist (#2016). A call counts in the session that started
// first: one that copied nothing, then the forks by start time. File names
// cannot give that order, since a user can name a session or a clone. The
// timestamp matters because ids are only unique within one session.
function copiedCallKeys(files: ReadonlyArray<[string, CachedFile]>): Set<string> {
  const seen = new Set<string>()
  const copies = new Set<string>()
  const inStartOrder = files
    .map(([path, file]) => ({ path, file, order: `${file.copyOrigin ?? ''}\n${path}` }))
    .sort((a, b) => a.order < b.order ? -1 : 1)
  for (const { path, file } of inStartOrder) {
    for (const call of file.turns.flatMap(turn => turn.calls)) {
      const key = call.deduplicationKey
      const entry = `${key.slice(key.indexOf(path) + path.length)}\n${call.timestamp}`
      if (file.copyOrigin !== undefined && seen.has(entry)) copies.add(key)
      seen.add(entry)
    }
  }
  return copies
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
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

      for (const [lineIdx, line] of lines.entries()) {
        let entry: PiEntry
        try {
          entry = JSON.parse(line) as PiEntry
        } catch {
          continue
        }

        if (entry.type === 'session') {
          if (typeof entry.id === 'string' && entry.id.trim()) sessionId = entry.id.trim()
          if (typeof entry.timestamp === 'string' && entry.timestamp) sessionTimestamp = entry.timestamp
          if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
            const headerCwd = entry.cwd.trim()
            if (looksAbsolutePath(headerCwd)) sessionCwd = headerCwd
          }
          continue
        }
        if (entry.type === 'model_change') {
          if (typeof entry.model === 'string' && entry.model) resolvedModel = entry.model
          continue
        }

        if (entry.type === 'model_usage' || (entry.type === 'usage' && entry.kind === 'cache_warm')) {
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
  }
}

export function createPiProvider(sessionsDir?: string): Provider {
  // Read on each call, not at module load, so the environment of the run applies.
  const sessionRoots = (): Promise<SessionRoot[]> =>
    sessionsDir ? Promise.resolve([{ dir: sessionsDir, flat: false }]) : piSessionRoots()

  return {
    name: 'pi',

    async probeRoots(): Promise<ProbeRoot[]> {
      return (await sessionRoots()).map(root => ({ path: root.dir, label: root.flat ? 'custom sessions' : 'sessions' }))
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
      const sources: SessionSource[] = []
      // The folders can overlap, also through a symlink or a different letter
      // case; list each file once.
      const seenPaths = new Set<string>()
      const scannedDirs = new Set<string>()
      const scannedTreeDirs = new Set<string>()
      // OMP honours the same variables, so they can name its own folder, which
      // the OMP provider already reads.
      const ompDir = await realpath(getOmpSessionsDir()).catch(() => getOmpSessionsDir()) + sep
      for (const root of await sessionRoots()) {
        for (const source of await discoverSessionsInDir(root.dir, 'pi', root.flat, scannedDirs, scannedTreeDirs)) {
          const key = await realpath(source.path).catch(() => resolve(source.path))
          if (seenPaths.has(key) || key.startsWith(ompDir)) continue
          seenPaths.add(key)
          sources.push(source)
        }
      }
      return sources
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },

    copyOrigin: forkStartTime,
    copiedCallKeys,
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
      return createParser(source, seenKeys)
    },

    copyOrigin: forkStartTime,
    copiedCallKeys,
  }
}

export const omp = createOmpProvider()
