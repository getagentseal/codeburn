import { createReadStream } from 'fs'
import { readdir, stat } from 'fs/promises'
import { dirname, join } from 'path'
import { createInterface } from 'readline'
import { codex } from './providers/codex.js'
import { sanitizeModelForDisplay } from './models.js'
import { inferSessionProvider } from './session-output.js'
import { isSqliteAvailable, openDatabase } from './sqlite.js'
import type { ProjectSummary, SessionSummary } from './types.js'

type ThreadName = { title: string; updatedAt: number }
// This optional display index must never turn a report into an unbounded read.
const MAX_INDEX_BYTES = 64 * 1024 * 1024

async function codexHomes(): Promise<string[]> {
  return [...new Set((await codex.probeRoots!()).map(root => dirname(root.path)))]
}

/** The resident server also caches rendered output. Stat the optional indexes
 * per request so creation, replacement, removal and renames bypass that memo. */
export async function codexSessionIndexFingerprint(): Promise<string | null> {
  try {
    const parts: unknown[] = []
    for (const home of await codexHomes()) {
      // The state database takes renames in its write-ahead log first.
      let state: string | undefined
      try { state = await stateDatabasePath(home) } catch { state = undefined }
      const paths = [join(home, 'session_index.jsonl'), ...(state ? [state, `${state}-wal`] : [])]
      for (const path of paths) {
        try {
          const info = await stat(path)
          parts.push([path, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode])
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
          parts.push([path, 'missing'])
        }
      }
    }
    return JSON.stringify(parts)
  } catch {
    return null
  }
}

/** Read append-only name records, without changing the usage caches or index. */
export async function readCodexSessionNames(homes: string[]): Promise<Map<string, string>> {
  const names = new Map<string, ThreadName>()
  for (const home of new Set(homes)) {
    const path = join(home, 'session_index.jsonl')
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size > MAX_INDEX_BYTES) continue
      const stream = createReadStream(path, { encoding: 'utf8', end: MAX_INDEX_BYTES - 1 })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          if (!line.trim()) continue
          let entry: unknown
          try { entry = JSON.parse(line) } catch { continue }
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
          const { id, thread_name: name, updated_at: updatedAt } = entry as Record<string, unknown>
          if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim()) continue
          const title = sanitizeModelForDisplay(name.trim())
          const timestamp = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN
          const time = Number.isFinite(timestamp) ? timestamp : -Infinity
          const previous = names.get(id)
          // Timestamped records win over older snapshots; equal/missing dates
          // use append order. Blank or malformed records never erase a name.
          if (!previous || time >= previous.updatedAt) names.set(id, { title, updatedAt: time })
        }
      } finally {
        lines.close()
        stream.destroy()
      }
    } catch {
      // Missing, unreadable or concurrently replaced indexes are optional.
    }
  }
  return new Map([...names].map(([id, value]) => [id, value.title]))
}

/// What Codex's state database says about a thread: the name the user gave
/// it, a label for a helper run, or that it was an exec run.
export type CodexThreadLabel = { name?: string; label?: string; exec?: boolean }

const PROMPT_TITLE_CHARS = 80

/// The highest-numbered state database in a Codex home.
async function stateDatabasePath(home: string): Promise<string | undefined> {
  let best: { version: number; name: string } | undefined
  for (const name of await readdir(home)) {
    const version = /^state_(\d+)\.sqlite$/.exec(name)?.[1]
    if (version !== undefined && (!best || Number(version) > best.version)) best = { version: Number(version), name }
  }
  return best ? join(home, best.name) : undefined
}

/// A helper run's label from the thread's source: its nickname and role.
function helperLabel(source: unknown): string | undefined {
  if (typeof source !== 'string' || !source.startsWith('{')) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { return undefined }
  const spawn = (parsed as { subagent?: { thread_spawn?: Record<string, unknown> } })?.subagent?.thread_spawn
  if (!spawn || typeof spawn !== 'object') return undefined
  const nickname = typeof spawn['agent_nickname'] === 'string' ? spawn['agent_nickname'].trim() : ''
  const role = typeof spawn['agent_role'] === 'string' ? spawn['agent_role'].trim() : ''
  if (nickname && role) return `${nickname} (${role})`
  return nickname || role || undefined
}

/** Read thread names, helper labels and exec runs from each home's state
 * database: only the id, name and source columns, in one short read-only
 * query. A missing, locked or unexpected database reads as empty. */
export async function readCodexThreadLabels(homes: string[]): Promise<Map<string, CodexThreadLabel>> {
  const labels = new Map<string, CodexThreadLabel>()
  if (!isSqliteAvailable()) return labels
  for (const home of new Set(homes)) {
    try {
      const path = await stateDatabasePath(home)
      if (!path) continue
      const db = openDatabase(path, { copy: false })
      let rows: Array<{ id: unknown; name: unknown; source: unknown }>
      try {
        rows = db.query('SELECT id, name, source FROM threads')
      } finally {
        db.close()
      }
      for (const { id, name, source } of rows) {
        if (typeof id !== 'string' || !id) continue
        const label: CodexThreadLabel = {}
        if (typeof name === 'string' && name.trim()) label.name = sanitizeModelForDisplay(name.trim())
        const helper = helperLabel(source)
        if (helper) label.label = sanitizeModelForDisplay(helper)
        if (source === 'exec') label.exec = true
        if (label.name || label.label || label.exec) labels.set(id, label)
      }
    } catch {
      // The database is optional; the session index still applies.
    }
  }
  return labels
}

/// A short title from an exec run's first prompt, kept as local as the
/// prompt itself.
function promptTitle(session: SessionSummary): string | undefined {
  const prompt = session.turns.find(turn => turn.userMessage.trim())?.userMessage
  if (!prompt) return undefined
  const flat = prompt.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > PROMPT_TITLE_CHARS ? `${flat.slice(0, PROMPT_TITLE_CHARS - 1).trimEnd()}…` : flat
}

/** Overlay at the public report boundary, including memory/disk cache hits.
 * Copies preserve the transcript fallback if a later read loses the index. */
export async function applyCodexSessionNames(projects: ProjectSummary[]): Promise<ProjectSummary[]> {
  if (!projects.some(p => p.sessions.some(s => inferSessionProvider(s) === 'codex'))) return projects
  let homes: string[]
  try {
    homes = await codexHomes()
  } catch {
    return projects
  }
  const [names, labels] = await Promise.all([readCodexSessionNames(homes), readCodexThreadLabels(homes)])
  if (names.size === 0 && labels.size === 0) return projects
  // A name the user gave wins; then the session index, a helper's label, and
  // for an exec run a cut of its first prompt.
  const titleOf = (id: string, session: SessionSummary): string | undefined => {
    const label = labels.get(id)
    return label?.name ?? names.get(id) ?? label?.label ?? (label?.exec ? promptTitle(session) : undefined)
  }
  return projects.map(project => ({
    ...project,
    sessions: project.sessions.map(session => {
      // Modern rollouts store payload.id, while CodeBurn's existing identity
      // falls back to the rollout filename. Join by its UUID without changing
      // that identity (or invalidating/rekeying any accounting caches).
      const threadId = session.sessionId.match(/^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1]
      const title = inferSessionProvider(session) === 'codex'
        ? titleOf(session.sessionId, session) ?? (threadId ? titleOf(threadId, session) : undefined)
        : undefined
      return title === undefined ? session : { ...session, title }
    }),
  }))
}
