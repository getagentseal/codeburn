import type { BillingMode } from '../models.js'
import type { CachedFile } from '../session-cache.js'
import type { SessionWhy } from '../session-why.js'
import type { CallFailure, DateRange, LimitHit, SessionSummary, ToolCall, ToolStep } from '../types.js'

/// The project of a session whose tool recorded no folder for it.
export const NO_FOLDER = 'No folder'

export type SessionSource = {
  path: string
  project: string
  provider: string
  sourceId?: string
  sourceLabel?: string
  sourcePath?: string
  sourceKind?: 'claude-config' | 'claude-desktop' | 'claude-desktop-ledger'
  // OMP stores each crewmate transcript under its parent-session directory.
  // These fields retain that per-agent identity through the shared cache path.
  agentName?: string
  agentStartedAt?: string
  // Pi subagent extensions write nested JSONL transcripts whose session header
  // carries `parentSession` (an id or file path). Set only on nested subagent
  // files so top-level user forks remain standalone sessions.
  parentSession?: string
  // This file IS the durable record of its provider's usage — copilot's
  // session-store.db, whose crash-only rows have no rollup to fall back to —
  // rather than a journal the provider could re-emit. Two effects:
  //   * it is parsed AFTER every other source of its provider in a pass, and
  //     one served from cache that moves mid-pass marks the pass incomplete,
  //     so a rollup is never reconciled against rows that had not landed;
  //   * it is exempt from the 90-day age-out while still discovered. Since
  //     #992 that exemption is redundant (only ORPHANS age out) — kept as the
  //     explicit statement of intent, not as the thing enforcing it.
  retainWhilePresent?: boolean
  // Overrides the provider's durableSources for how a re-parse lands in the
  // cache: true merges into the cached calls (Grok Bot's sliding mirror keeps
  // requests that slid out), false replaces them (Quick Desktop's sessions.db
  // estimates are superseded once metrics land). Orphan handling still
  // follows the provider.
  durable?: boolean
  // Providers that pack many logical sessions into one physical file can pin
  // each session's cache identity to a row-level version. The file's mtime
  // then cannot invalidate every session when any one of them is written, and
  // the date floor judges this session by its own clock instead of the file's.
  sourceVersion?: number
}

// Thrown by a parser whose source is temporarily unreadable (a network fetch
// that failed transiently). The parse loop treats it like a busy SQLite
// store: the source's cached rows keep serving and the next refresh retries.
export class RetryableSourceError extends Error {}

export type SessionParser = {
  parse(): AsyncGenerator<ParsedProviderCall>
  // True after parse() when the source holds usage this parse left for a later
  // one, so the source is read again even while its file is unchanged.
  incomplete?: () => boolean
}

export type ParsedProviderCall = {
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  cachedInputTokens: number
  reasoningTokens: number
  webSearchRequests: number
  costUSD: number
  costIsEstimated?: boolean
  // True when `costUSD` came from the provider's OWN billing record (charged
  // dollars, or metered credits at a published rate) instead of being priced
  // from this call's tokens. Such a cost is preserved through the session
  // cache (parser.ts providerCallToCachedCall); a call without it stores no
  // cost and is re-priced from its cached tokens on every read, so a pricing
  // update still reaches it. Orthogonal to `costIsEstimated`: a credit rate is
  // an estimate of dollars, but it is still billing-derived.
  costFromBilling?: boolean
  // Which record a billing-derived cost came from (Warp's cost ladder rung),
  // so a cost that moved to another record is not read as growth.
  costRung?: string
  // Warp: an exchange still running. It takes its share of the conversation
  // total but is never cached or reported until it finishes.
  inProgress?: boolean
  // A cost the tool recorded for this call, used only while CodeBurn prices
  // the call's tokens at $0 (an id the catalog does not know). Kept on the
  // cached call so the fallback survives the cache, while a later catalog row
  // or price override for the id still wins.
  fallbackCostUSD?: number
  tools: string[]
  bashCommands: string[]
  // Subagent types spawned in this call (e.g. 'general-purpose'). Feeds the
  // Skills & Agents breakdown; optional since most providers don't expose it.
  subagentTypes?: string[]
  // Skill names invoked in this call (e.g. 'commit'). Feeds the Skills & Agents
  // breakdown; optional since most providers don't expose it.
  skills?: string[]
  timestamp: string
  speed: 'standard' | 'fast' | 'flex' | 'ultrafast'
  deduplicationKey: string
  // Lines added/removed by this call's edits, counted from the provider's diff
  // records (Codex: `patch_apply_end.changes[*].unified_diff`). Numbers only;
  // omitted when zero. `editFailed` counts patches with `success === false`.
  // Rich-session-capture (capture-only; no report yet).
  locAdded?: number
  locRemoved?: number
  editFailed?: number
  // Copilot session-store rows only: the store's `initiator` column, when the
  // schema has it AND the CLI populated it. Only 'compaction' changes
  // accounting - that row is the CLI summarizing its own context, so it has no
  // assistant.message to pair with and its usage belongs to the compaction
  // that reset the rollup. Absent on older stores and on many rows of newer
  // ones, so nothing may depend on it being there.
  initiator?: string
  // Copilot shutdown rollups only: the stamp of the last SUCCESSFUL in-session
  // compaction before this leg. A compaction resets the CLI's rollup counters,
  // so the leg describes only the requests after it; serve-time reconciliation
  // starts the leg's store-row subtraction interval here instead of at the
  // previous leg. Omitted when the leg contains no compaction.
  compactedAt?: string
  // Copilot CLI: the stamp of every successful compaction the journal records,
  // on the session's first journal call only. Codex: each compaction's stamp,
  // on the call after it (else the last call of its task).
  compactions?: string[]
  // Copilot CLI: when the prompt this call takes was sent (its user.message
  // stamp), on the prompt's first call only.
  promptAt?: string
  // Copilot CLI journal events only: the API call the event belongs to (one
  // call can stream several events) and the user prompt that led to it
  // (`interactionId`, told apart from a later prompt reusing it by that
  // prompt's stamp). Serve time groups events into calls and calls into turns.
  apiCallId?: string
  interactionKey?: string
  // Copilot CLI and Codex helper calls: an opaque id of the helper run that
  // made the call.
  helperRun?: string
  // Copilot CLI: the session.usage_record this call's usage comes from, named
  // alike in every session that holds a copy of it.
  usageRecord?: string
  // Copilot CLI: a shutdown rollup of a run without usage records, in a session
  // that had them before.
  olderRun?: true
  // Codex: on a task's first call, how long the task ran and how long its
  // first token took, as recorded.
  taskMs?: number
  firstTokenMs?: number
  // Codex: rate-limit records that said a limit was reached, on the call
  // they followed (stored, never priced).
  limitHits?: LimitHit[]
  // Codex: the client that wrote the rollout (its `originator`).
  client?: string
  // Codex: the title the rollout gives its own session (a guardian or helper
  // label, or a cut of an exec run's first prompt), on its first call. It
  // becomes the session's title and is never stored on a cached call.
  sessionTitle?: string
  // Codex fork or helper rollouts: the number of parent lines copied in, never their text.
  copiedItems?: number
  // Codex: a reviewer's (guardian's) response, in its own rollout or its parent's.
  reviewer?: boolean
  // Copilot session-store billing metadata. total_nano_aiu is the request's
  // charged AI-credit amount in nano-AIU (1e9 nano-AIU = 1 credit = $0.01);
  // plan math sums finite nanoAiu. request_multiplier stays capture-only
  // (billing-grade cost rewrite is upstream #890).
  nanoAiu?: number
  requestMultiplier?: number
  turnId?: string
  toolSequence?: ToolCall[][]
  // A tool call of this call failed (count) or was interrupted, as recorded by
  // the provider; yield reads them as it reads Claude's tool results.
  toolErrors?: number
  interrupted?: boolean
  // The git branch the provider recorded for the session, handed to the turn.
  gitBranch?: string
  userMessage: string
  sessionId: string
  project?: string
  projectPath?: string
  // GitHub PR URLs observed in this call's transcript (Hermes and similar).
  prLinks?: string[]
  // Hermes observation-time deltas persist this flag (and reconstruct it at
  // serve time from a `:obs:` key). Copilot still assigns it only at serve time.
  supplementaryAccounting?: boolean
  // How many requests this one call stands for. Set only by a provider whose
  // API publishes daily aggregates rather than per-request records (Vercel AI
  // Gateway's `request_count`); absent everywhere else, which means 1. Cost and
  // tokens stay whole on the call — this moves request counters only.
  requestCount?: number
  // Billing route the provider recorded for this call, as a route id from
  // `src/models.ts` ROUTES (`bedrock`). Set only from a provider's own
  // endpoint column (Hermes `billing_provider`); when absent, the model id's
  // shape decides at aggregation. Undefined means "direct door or unknown",
  // never "not routed".
  route?: string
  // Who billed this call, when the provider recorded the fact: `subscription`
  // for usage a plan already covers (Hermes' `included` cost basis),
  // `metered` for a recorded invoice amount (an `actual` amount, an explicit
  // $0 included). Absent means the provider stated no fact — the effective
  // route's own default decides, and a direct call stays unknown. Never
  // inferred from an estimate.
  billing?: BillingMode
  // Exact provider-recorded cwd, kept separately because projectPath may later
  // canonicalize a linked worktree to its main repository.
  workingDirectory?: string
  // Reasoning effort the provider recorded for this call, validated against
  // the provider's own level vocabulary at parse time. Display metadata
  // only: never inferred from current config or token counts, and absent
  // means "not recorded", never a default. Omitted when unrecorded.
  effort?: string
  activeDurationMs?: number
  activeGeneratedTokens?: number
  toolWaitMs?: number
  // Antigravity: see ParsedApiCall.toolSteps / generationMs.
  toolSteps?: ToolStep[]
  failure?: CallFailure
  projectFromSteps?: true
  generationMs?: number
}

// A directory or database file that a provider's discoverSessions() scans.
// Reported by `codeburn doctor` so an empty or wrong result is self-diagnosable:
// the path is resolved exactly as discovery resolves it (honoring env overrides
// and configured dirs), and the doctor checks existence separately.
export type ProbeRoot = {
  path: string
  label: string
}

export type Provider = {
  name: string
  displayName: string
  // Data comes from a live API fetch (no on-disk file). Such sources can't be
  // fingerprinted or incrementally cached, so the parser re-fetches every run.
  network?: boolean
  // Source data is managed by an external process that may prune old records
  // (e.g. VS Code's OTel agent-traces.db). Cached entries are never evicted on
  // ordinary refreshes, and orphaned entries (paths no longer discovered) are
  // kept and included in query-time aggregation so the monthly total never
  // drops. All entries are subject to the 90-day age-out unless their source
  // declares retainWhilePresent (see SessionSource).
  durableSources?: boolean
  modelDisplayName(model: string): string
  toolDisplayName(rawTool: string): string
  // Report once per excluded session, independently of deduplicated warnings.
  // The callback belongs to this scan, avoiding stale/shared diagnostic counts.
  discoverSessions(onSkippedVersion?: (version: number) => void): Promise<SessionSource[]>
  createSessionParser(source: SessionSource, seenKeys: Set<string>, dateRange?: DateRange): SessionParser
  // The exact directories/dbs discoverSessions() scans, resolved the same way.
  // Optional: providers that implement it let `codeburn doctor` show and
  // existence-check the probed paths even when zero sessions are found (so
  // "tool not installed" vs "wrong override" is distinguishable). Providers
  // without it fall back to the paths of whatever sessions were discovered.
  probeRoots?(): Promise<ProbeRoot[]>
  // Optional: what a source records about the files it was copied from. Kept
  // as is on its cache entry (CachedFile.copyOrigin) for copiedCallKeys.
  copyOrigin?(sourcePath: string): unknown
  // Optional: the session's title as the provider recorded it outside the
  // source (CachedFile.title).
  sessionTitle?(sourcePath: string): string | undefined
  // Optional: the keys of cached calls that copy a call another of these files
  // holds. The serve step drops them before counting.
  copiedCallKeys?(files: ReadonlyArray<[string, CachedFile]>): Set<string>
  // Optional: the session view (`sessions --id <id> --why`) of one stored
  // session, built from stored data; one whose own files hold more may add it.
  // `stored` is every stored session of this provider. Null when what is stored
  // cannot be laid out.
  sessionView?(session: SessionSummary, stored: SessionSummary[]): Promise<SessionWhy | null>
}
