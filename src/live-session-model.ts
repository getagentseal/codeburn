// Live activity is reduced identically from fresh transcripts and SQLite.
export const LIVE_WINDOW_SECONDS = 600

export type LiveSession = {
  id: string
  /// Provider catalog id, matching the dock ring the session runs under.
  provider: string
  /// For Claude sessions, the config directory (or Claude Desktop bucket) the
  /// transcript belongs to. Absent on non-Claude providers.
  claudeConfigSourceId?: string
  project: string
  /// Git branch of the last turn, the second half of the row's title. Null when
  /// the transcript never named one (non-Claude tools, or a non-repo cwd).
  branch: string | null
  /// Short display name of the model that answered last.
  model: string | null
  /// Tokens the next turn would resend, and the window they are measured against.
  /// Both null when the tail held no assistant usage, so the app omits the ring.
  contextTokens: number | null
  contextWindow: number | null
  startedAt: string
  lastActivityAt: string
  /// Seconds since this session last wrote, at the moment the payload was
  /// built. A session can be live but waiting on the user, which reads very
  /// differently from one that is generating.
  idleSeconds: number
}

export type LiveSessionsBlock = {
  windowSeconds: number
  sessions: LiveSession[]
}

export type LiveSessionInput = {
  id: string
  provider: string
  claudeConfigSourceId?: string
  project: string
  branch: string | null
  model: string | null
  contextTokens: number | null
  contextWindow: number | null
  startedMs: number
  lastActivityMs: number
  /// Last-activity time of each sub-agent run belonging to this session.
  subagentActivityMs: number[]
}

/// Pure core: liveness and parent/sub-agent folding, newest first.
export function buildLiveSessions(
  inputs: LiveSessionInput[],
  nowMs: number,
  windowSeconds: number = LIVE_WINDOW_SECONDS,
): LiveSessionsBlock {
  const windowMs = windowSeconds * 1000
  const isLive = (ms: number) => ms > 0 && nowMs - ms <= windowMs
  // A session working through a sub-agent leaves its own transcript untouched
  // for as long as that agent runs, so its sub-agents count as its activity.
  const activityOf = (input: LiveSessionInput) => Math.max(input.lastActivityMs, ...input.subagentActivityMs)
  const sessions = inputs
    .filter(input => isLive(activityOf(input)))
    .map(input => ({
      id: input.id,
      provider: input.provider,
      ...(input.claudeConfigSourceId ? { claudeConfigSourceId: input.claudeConfigSourceId } : {}),
      project: input.project,
      branch: input.branch,
      model: input.model,
      contextTokens: input.contextTokens,
      contextWindow: input.contextWindow,
      startedAt: new Date(input.startedMs).toISOString(),
      lastActivityAt: new Date(activityOf(input)).toISOString(),
      idleSeconds: Math.max(0, Math.round((nowMs - activityOf(input)) / 1000)),
    }))
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
  return { windowSeconds, sessions }
}
