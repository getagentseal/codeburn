// Types mirrored verbatim from the codeburn CLI (`src/*`). The renderer is a
// pure view over CLI JSON, so these shapes must match the emitters exactly.
// Do not invent fields — copy from the cited source files.

// ————— Period + IPC error contract —————

export type Period = 'today' | 'week' | '30days' | 'month' | 'all' | 'lifetime'

// Dashboard usage scope: this device only ('local') or the aggregate across
// every paired device ('combined'). Mirrors the macOS menubar's Scope setting.
export type Scope = 'local' | 'combined'

export type DateRange = { from: string; to: string }

export type CliErrorKind = 'not-found' | 'nonzero' | 'bad-json' | 'timeout' | 'too-large' | 'bad-args' | 'superseded'

/** Structured failure surfaced across the IPC boundary as plain data. */
export interface CliError {
  kind: CliErrorKind
  message: string
  /** Set by the main process when the failure happened while the cold cache
   *  hydration was still running. Such a failure is a "not ready yet", not a
   *  broken install, so the UI keeps its splash/progress state. Optional so an
   *  older preload simply never sets it. */
  cold?: true
  /** For `not-found` only: the resolution stage enum from the main process. */
  stage?: string
}

export type AliasRow = { from: string; to: string }
export type ActionResult = { ok: boolean; stdout: string; stderr: string; code: number | null }
/** `savedPath` is where the CLI actually wrote, which is not the chosen folder:
 *  CSV nests a dated subfolder, JSON appends the extension. */
export type ExportResult = ActionResult & { savedPath?: string }

export type QuotaWindow = {
  label: string
  /** The label without its figures, set only where the label carries some. */
  name?: string
  percent: number
  resetsAt: string | null
  /** How long the limit counts before it starts again, where the service says. */
  windowSeconds?: number
}

export type QuotaProvider = {
  provider: 'claude' | 'codex' | 'gemini' | 'copilot' | 'antigravity' | 'kimi' | 'zcode' | 'grokbot'
  /** `keychainUnchecked` is darwin-only and distinct from `disconnected`: no
   *  credential file was found and the keychain has NOT been looked at yet
   *  (a keychain read raises a one-time macOS dialog, so only a user-initiated
   *  forced refresh does one). It means "we do not know", not "logged out". */
  connection: 'connected' | 'disconnected' | 'keychainUnchecked' | 'accessDenied' | 'loading' | 'stale' | 'transientFailure' | 'terminalFailure'
  primary: QuotaWindow | null
  details: QuotaWindow[]
  planLabel: string | null
  footerLines: string[]
  /** True when the provider is in a 429 backoff window (upstream rate limit). */
  rateLimited?: boolean
  /** Set when the error is an auth expiry a (re)connect can fix (a 401/403 or an
   *  expired token), or when a stuck "waiting" is capped to an actionable state,
   *  so the card shows the Connect affordance. */
  connectable?: boolean
  /** When the service gave these numbers, which outlive a reading that fails. */
  readAt?: number
  /** A part of the answer did not arrive, so it is not in the limit history. */
  partial?: true
}

export type ProviderName = QuotaProvider['provider']

/** What the desktop app keeps of the limits (app/electron/quota/limit-history.ts): a limit stood at
 *  `usedFraction` on every reading from `at` to `until`. */
export type LimitReading = { at: number; until: number; usedFraction: number; resetsAt: number | null; plan?: string }
export type LimitCourse = { provider: string; /** Tells the accounts of a tool apart. */ account: number; window: string; readings: LimitReading[] }

// ————— src/menubar-json.ts —————

export type DailyModelBreakdown = {
  name: string
  cost: number
  savingsUSD: number
  calls: number
  inputTokens: number
  outputTokens: number
  // Raw provider/model ids that collapsed into this display name. Present
  // only when more than one folded in; absent for an older CLI (#1239).
  rawModels?: string[]
}

export type DailyHistoryEntry = {
  date: string
  cost: number
  savingsUSD: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  topModels: DailyModelBreakdown[]
}

export type LocalModelSavings = {
  totalUSD: number
  calls: number
  byModel: Array<{
    name: string
    calls: number
    actualUSD: number
    savingsUSD: number
    baselineModel: string
    inputTokens: number
    outputTokens: number
  }>
  byProvider: Array<{ name: string; calls: number; savingsUSD: number }>
}

export type DeviceSummary = {
  cachedAt?: number
  id: string
  name: string
  local: boolean
  error?: string
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  totalTokens: number
  // Without those that helpers ran. An older tool doesn't say.
  listedSessions?: number
  // The part of `cost` that is an estimate. Absent when nothing is, and from an older command line tool.
  estimatedCostUSD?: number
}

// The daily chart of all computers. Its rows are the computers; the other splits are known only of this one.
export type JointChart = Pick<OverviewBlock, 'bucket' | 'buckets' | 'firstDay' | 'unplaced' | 'estimated'> & {
  total: OverviewAmount
  split: OverviewSplit
  // Every day anything was used on, oldest first, whatever the period.
  daily: Array<Pick<DailyHistoryEntry, 'date' | 'cost' | 'calls'>>
}

export type CombinedUsage = {
  perDevice: DeviceSummary[]
  // Only beside an `overview`, and with more than one computer. An older command line tool doesn't send them.
  daily?: DailyHistoryEntry[]
  chart?: JointChart
  recap?: MenubarPayload['recap']
  combined: {
    cost: number
    calls: number
    sessions: number
    inputTokens: number
    outputTokens: number
    cacheCreateTokens: number
    cacheReadTokens: number
    totalTokens: number
    deviceCount: number
    reachableCount: number
  }
}

export type ClaudeConfigOption = {
  id: string
  label: string
  path: string
}

export type ClaudeConfigSelector = {
  selectedId: string | null
  options: ClaudeConfigOption[]
  /** The sessions, compare and optimize reports can be limited to one as well. An older tool can't. */
  reports?: true
}

export type HydrationState = {
  complete: boolean
  indexedFiles: number
  totalFiles: number
}

/** The optimize scan's figures. Carried by a full menubar payload, and — since
 *  the poll runs with --no-optimize — cached on disk between daily recomputes. */
export type OptimizeBlock = {
  findingCount: number
  savingsUSD: number
  topFindings: Array<{
    /** What the finding is, in every language the same. Older command line tools don't send it. */
    id?: string
    title: string
    impact: 'high' | 'medium' | 'low'
    savingsUSD: number
    explanation?: string
  }>
}

/** A cached optimize scan: the figures plus WHEN and FOR WHICH query scope they
 *  were computed, so a stored number is never shown as live or under another
 *  period/provider/filter. */
export type OptimizeSnapshot = {
  scope: string
  computedAt: string
  appVersion: string
  optimize: OptimizeBlock
}

export type CursorSyncStatus = {
  enabled: boolean
  state: 'ok' | 'syncing-never' | 'error' | 'off' | 'no-login'
  lastSuccessAt: string | null
  errorCode?: 'login' | 'network' | 'export' | 'locked'
  error?: string
}

/** What `status --overview` adds, as src/overview-block.ts builds it. */
export type OverviewAmount = { cost: number; tokens?: number }
export type OverviewRow = OverviewAmount & {
  // Null is the part nobody recorded.
  name: string | null
  // What a filter needs: the tool's id, the project's path, the raw kind of work.
  key?: string
  // Branches only: the project the branch is in, and the folders its sessions ran in, which a filter needs.
  project?: string
  folders?: string[]
  before?: OverviewAmount
  // Only when the period is held against its own first half.
  recent?: OverviewAmount
  // The part of `cost` that is an estimate, as far as its sessions still exist.
  estimated?: number
  // Used for the first time ever in the days that are compared. Never set for a branch: nobody keeps those.
  isNew?: true
}
// [bucket, index in `rows` or -1 for all others, cost, tokens]
export type OverviewCell = [number, number, number, number]
export type OverviewSplit = {
  rows: OverviewRow[]
  // Names beyond the listed rows, summed.
  others?: OverviewAmount & { count: number; before?: OverviewAmount; recent?: OverviewAmount }
  cells: OverviewCell[]
}
export type OverviewTotals = {
  from: string
  to: string
  // The hour and minute the last day was read to, when it is held against a day that is still running.
  until?: string
  cost: number
  tokens: number
  calls: number
  sessions?: number
  // Those that still exist as the sessions list shows them, a helper as part of the one that started it. An older tool doesn't say.
  listedSessions?: number
  // The sessions that are still there hold every call of every day, so both counts are exact.
  everySession?: true
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  editTurns: number
  oneShotTurns: number
}
// [id, tool, project (-1 when unknown), model (-1 when unknown), start in minutes since 1970, cost, prompts, 1 when the cost is estimated, folder, title of the costliest ones]
export type OverviewSession = [string, number, number, number, number, number, number, 0 | 1, number, string?]
export type OverviewBlock = {
  sharedHours?: Array<{cost:number;tokens:number}>
  bucket: 'hour' | 'day' | 'week'
  // First day of each bucket, or the hour of the day (0 to 23).
  buckets: Array<string | number>
  // First day CodeBurn knows anything about.
  firstDay: string | null
  total: OverviewTotals
  before: OverviewTotals | null
  // Set for long periods: their last three months are held against the three before.
  recent?: OverviewTotals
  // In no bucket: an hour is known only while the session file exists.
  unplaced?: OverviewAmount
  // [bucket, the part of its cost that is an estimate]. Absent when nothing is, and from an older command line tool.
  estimated?: Array<[number, number]>
  splits: { model: OverviewSplit; project: OverviewSplit; tool: OverviewSplit; work: OverviewSplit; branch: OverviewSplit }
  // [month, tool, cost, estimated part of it]. Only with weeks, which can belong to two months.
  months?: Array<[string, string, number, number]>
  models: Array<{ name: string; prompts: number; promptCost: number; editTurns: number; oneShotTurns: number; work: { name: string; share: number } | null }>
  // Model to project to kind of work. An index of -1 is all others.
  flow: { models: string[]; projects: string[]; work: string[]; cells: Array<[number, number, number, number]>; missing: number }
  // Cost by hour of the day: one row for each day in `days`, or, without it, for each weekday from Monday.
  hours: { from: string; to: string; days?: string[]; cells: Array<[number, number, number, estimated?: number]>; missing: number }
  // Costliest first. `half` is how many of them make up half of the cost. `helpers` are sessions other
  // sessions started: part of their row here, but sessions of their own in `total`.
  // `folders` are the projects as the session list knows them. One of `projects` can join several.
  sessions: {
    count: number; cost: number; half: number; helpers: number; tools: string[]; projects: string[]; models: string[]; folders: string[]; list: OverviewSession[]
    // Only for a single day, in the order of `list`, and never from a command line tool that predates it. `at` is when
    // a session and its helpers were at work: starts and ends in minutes since 1970, without silence of more than a
    // quarter of an hour, and empty for a tool that only knows its days. `call` is what one call of its model paid for
    // reading the conversation at the start of the day and what it pays now.
    course?: Array<{ at: number[]; call?: [number, number] }>
  }
  breakdown?: BreakdownBlock
}

export type BreakdownPartBy = 'project' | 'folder' | 'branch' | 'model' | 'work'
/** What the sessions that still exist say about one name. The values are costs, or tokens for a name that cost
 *  nothing, or uses. */
export type BreakdownDetail = {
  sessions: number
  calls: number
  /** What those sessions account for. */
  known: number
  /** [bucket, value] */
  over: Array<[number, number]>
  /** [index in `names` or -1, value], and how many others there are with their sum. */
  in: Partial<Record<BreakdownPartBy, { top: Array<[number, number]>; more?: [number, number] }>>
  /** [index in `sessions`, value] */
  top: Array<[number, number]>
}
export type BreakdownRow = OverviewSplit['rows'][number] & BreakdownDetail
/** `cost` is that of the prompts a skill was used in, or of the work of a helper's own sessions. */
export type BreakdownUseRow = BreakdownDetail & { name: string; uses: number; cost?: number }
/** [id, tool, project as the session list knows it, project and model by index in `names` or -1, start in minutes
 *  since 1970, cost, name, account where another one has a session of the same id] */
export type BreakdownSession = [string, string, string, number, number, number, number, string?, string?]
export type BreakdownModel = {
  tool: string; toolName: string; name: string; calls: number
  input: number; output: number; cacheWrite: number; cacheRead: number
  cost: number; estimated: number; saved: number
  /** It cost nothing because nobody knows its price. */
  unpriced?: true
  /** Part of `output`. Missing when it can't be told apart. */
  thinking?: number
  /** New input, added to the cache, read from it, output, web searches, at the model's rates. Missing without a price. */
  parts?: [number, number, number, number, number]
}
export type BreakdownWork = { tool: string; name: string; work: string; key: string; calls: number; tokens: number; cost: number; estimated: number }
export type BreakdownBlock = {
  names: string[]
  sessions: BreakdownSession[]
  splits: Partial<Record<BreakdownPartBy | 'account' | 'tool', { rows: BreakdownRow[]; others?: OverviewAmount & { count: number } }>>
  uses: Record<'command' | 'skill' | 'server' | 'helper', { rows: BreakdownUseRow[]; others?: { count: number; uses: number } }>
  models: BreakdownModel[]
  work: BreakdownWork[]
}

// A session written to in the last `windowSeconds`. It can be waiting for its person.
export type LiveSession = {
  id: string
  provider: string
  claudeConfigSourceId?: string
  project: string
  branch: string | null
  model: string | null
  // Both null when the session file doesn't say.
  contextTokens: number | null
  contextWindow: number | null
  startedAt: string
  lastActivityAt: string
  idleSeconds: number
}

export type MenubarPayload = {
  generated: string
  /** Only when asked for, and never from a command line tool that predates it. */
  overview?: OverviewBlock
  /** What is being worked on right now, whatever the filters say. `tools` are the ones whose files show it. */
  liveSessions?: { windowSeconds: number; tools?: string[]; sessions: LiveSession[] }
  /** Consecutive active days across every provider, independent of the selected
   *  period and provider filter. Omitted by CLIs that predate the field. */
  streak?: number
  /** The recap there is to show: of this year, or of the last 30 days (`null`). */
  recap?: { year: number | null }
  /** Cost and calls for the headline windows this payload's live scan covered,
   *  all from the one aggregation that produced it. A window that is absent was
   *  not scanned, so the client falls back to that period's own payload.
   *  Omitted entirely on scoped or filtered requests. */
  periodTotals?: Partial<Record<'today' | 'week' | '30days' | 'month' | 'all' | 'lifetime', { cost: number; calls: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>>
  // Optional: older CLIs omit it. Present and true only on a stale read-only
  // serve; absent otherwise. Absence must always be read as "assume fresh."
  stale?: boolean
  // Optional: only the resident serve child emits it, and only it may answer
  // partially (it polls, so it converges). `complete: false` means the totals
  // cover the files indexed so far and a later poll returns more. Absence — an
  // older CLI, or any one-shot spawn including the spawn fallback — must be
  // read as complete.
  hydration?: HydrationState
  /** Cursor's usage sync from cursor.com (src/cursor-sync.ts). Absent on older
   *  CLIs and whenever Cursor is not on this machine. */
  cursorSync?: CursorSyncStatus
  current: {
    label: string
    cost: number
    calls: number
    sessions: number
    /** The rows of the sessions list: a helper is part of the session that started it. An older tool doesn't say. */
    listedSessions?: number
    sessionCountBasis?: 'identity' | 'partial'
    oneShotRate: number | null
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    cacheHitPercent: number
    codexCredits: number
    topActivities: Array<{
      name: string
      cost: number
      savingsUSD: number
      turns: number
      oneShotRate: number | null
      // Raw TaskCategory key (additive, optional): `name` is the display label,
      // this round-trips as the drill-through filter value.
      rawCategory?: string
    }>
    topModels: Array<{
      name: string
      cost: number
      savingsUSD: number
      savingsBaselineModel: string
      calls: number
      // Per-model token counts (src/menubar-json.ts buildTopModels): billable
      // output, cache read = reused input, cache write separate. Optional:
      // older CLIs omit them, and a row whose contributing legacy data lacked
      // counts omits them even on a new CLI. Absent means unknown — render a
      // dash, never zero, and never substitute a period-wide figure.
      inputTokens?: number
      outputTokens?: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
      // Portion of `cost` priced from estimates; optional on older CLIs.
      estimatedCostUSD?: number
    }>
    unpricedModels?: Array<{ model: string; calls: number; tokens: number }>
    localModelSavings: LocalModelSavings
    providers: Record<string, number>
    // Optional: older CLIs omit it. `id` is the internal provider name (round-trips
    // as --provider), `label` the display name. `hasUsage` distinguishes active $0
    // providers from detected-but-idle providers when present.
    providerDetails?: Array<{ id: string; label: string; cost: number; calls?: number; hasUsage?: boolean; excludedFromTotal?: boolean; sessions?: number; sessionCountBasis?: 'identity' | 'partial'; estimatedCostUSD?: number }>
    topProjects: Array<{
      id?: string
      name: string
      cost: number
      savingsUSD: number
      sessions: number
      avgCostPerSession?: number
      sessionCountBasis?: 'identity' | 'partial'
      /** Clones and worktrees folded into this repository row, when several;
       *  the costliest 50 of `checkoutCount`. */
      checkouts?: Array<{ id: string; cost: number; matchedByFolderName?: boolean }>
      checkoutCount?: number
      /** The one row for every temp-root folder outside a known repository. */
      temporary?: boolean
      sessionDetails: Array<{
        cost: number
        savingsUSD: number
        calls: number
        inputTokens: number
        outputTokens: number
        date: string
        models: Array<{ name: string; cost: number; savingsUSD: number }>
        // Drill-through identity (additive, optional): see topSessions.
        sessionId?: string
        provider?: string
      }>
    }>
    modelEfficiency: Array<{
      name: string
      costPerEdit: number | null
      oneShotRate: number | null
    }>
    topSessions: Array<{
      project: string
      cost: number
      savingsUSD: number
      calls: number
      date: string
      // Drill-through identity (additive, optional): provider + session id
      // open the exact session even when another provider reuses id or title.
      sessionId?: string
      provider?: string
      // Raw session project (the sessions-list row key); `project` stays the
      // friendly display name.
      projectKey?: string
    }>
    // Workflow-intelligence rollups (src/menubar-json.ts buildWorkflow /
    // buildTopReworkedFiles). Optional: older CLIs omit them, so the Overview
    // workflow card renders only when they are present with real signal.
    workflow?: {
      corrections: number
      correctionRate: number | null
      medianTimeToFirstEditMs: number | null
      /** From the prompt that led to the first edit. Absent without one, and from older CLIs. */
      medianPromptToFirstEditMs?: number
    }
    // Files most reworked by edit-family calls, basename-only, ranked by
    // distinct sessions then edits (src/menubar-json.ts buildTopReworkedFiles).
    topReworkedFiles?: Array<{ path: string; sessions: number; edits: number }>
    // Share (0-1) of cost-bearing calls that resolved a price. Below 1 means some
    // usage priced against no table entry; null when not computable.
    pricingCoverage?: number | null
    retryTax: {
      totalUSD: number
      retries: number
      editTurns: number
      byModel: Array<{
        name: string
        taxUSD: number
        retries: number
        retriesPerEdit: number | null
        editTurns?: number
        retriedTurns?: number
      }>
      // The same total by kind of work. Older CLIs omit it.
      byWork?: Array<{ category: string; name: string; editTurns: number; retriedTurns: number; retries: number; taxUSD: number }>
    }
    routingWaste: {
      totalSavingsUSD: number
      baselineModel: string
      baselineCostPerEdit: number
      byModel: Array<{
        name: string
        costPerEdit: number
        editTurns: number
        actualUSD: number
        counterfactualUSD: number
        savingsUSD: number
      }>
    }
    tools: Array<{ name: string; calls: number }>
    skills: Array<{ name: string; turns: number; cost: number }>
    subagents: Array<{ name: string; calls: number; cost: number }>
    mcpServers: Array<{ name: string; calls: number }>
    // Spend by referenced pull request (every PR, cost-descending), attributed at turn
    // granularity. Optional: older CLIs omit it, and it is absent when no PR links
    // were observed. Rows carry attributed cost/calls and ARE summable;
    // `attributedCost + unattributedCost === distinctCost`. `approx` marks a row
    // fed by the legacy whole-session even split (transcript expired). `models` is
    // the short model names that processed the PR (cost-desc); `categories` is the
    // per-task-category attributed cost (cost-desc), omitted for legacy rows.
    // `attributedCost`/`unattributedCost` are optional so a payload from an older
    // CLI (by-reference rows, not summable) still type-checks and can be detected.
    pullRequests?: {
      rows: Array<{
        url: string
        label: string
        // As the command that opened it says. Absent when no session here did.
        title?: string
        cost: number
        savingsUSD: number
        sessions: number
        calls: number
        firstStarted: string
        lastEnded: string
        approx?: boolean
        models?: string[]
        categories?: Array<{ name: string; cost: number }>
        // Local PR signals (src/sessions-report.ts PrRow); older CLIs omit them.
        runs?: number
        linkEvidence?: 'explicit' | 'pr-link-only' | null
        openedAt?: string | null
        followUpRounds?: number | null
        followUpPushes?: number
        oneShot?: boolean | null
        reviewRuns?: Array<{ kind: 'agent' | 'you'; label: string; model: string | null; costUSD: number; at: string; evidence: 'reads-pr' | 'gh-pr-review' }>
        reviewCostUSD?: number
        mergedAt?: string | null
        timeToMergeMs?: number | null
        costSplit?: { buildUSD: number; reviewUSD: number; fixesUSD: number }
        carriedUSD?: number
        // `sessionId`, `provider` and `project` find the run's row in the session list. `name` is that session's.
        runList?: Array<{ kind: 'session' | 'subagent'; description: string | null; model: string | null; costUSD: number; at: string; link: 'named' | 'pushed-head' | 'gh-pr' | 'opened' | 'carried'; sessionId?: string; provider?: string; project?: string; name?: string; estimated?: true }>
        state?: 'open' | 'draft' | 'merged' | 'closed' | null
        followUpAt?: string[]
        closedAt?: string
        lastMergeAt?: string
      }>
      distinctCost: number
      distinctSessions: number
      // Count of subagent (sidechain) runs folded into the PR-linked parent
      // sessions. Optional (absent when none folded, or from an older producer).
      subagentSessions?: number
      attributedCost?: number
      unattributedCost?: number
    }
    // Claude spend per account (src/claude-identity.ts). Present only when the
    // period holds two or more identities.
    identities?: Array<{ hash: string; label: string; cost: number; calls: number; sessions: number }>
  }
  optimize: OptimizeBlock
  history: {
    daily: DailyHistoryEntry[]
    // Granular per-bucket timeline. Present only on the punchcard's dedicated
    // fetch (every other payload passes --no-timeline).
    timeline?: { bucketMinutes: number; points: Array<{ timestamp: string; cost: number }> }
  }
  // Active display currency. Payload costs are raw USD; the renderer multiplies by
  // `rate` and prefixes `symbol` at display time. Optional: older CLIs omit it.
  currency?: { code: string; symbol: string; rate: number }
  combined?: CombinedUsage
  claudeConfigs?: ClaudeConfigSelector
  // The CLI's anonymised, fully bucketed daily aggregate (src/telemetry-snapshot.ts).
  // Sent verbatim as the `usage_snapshot` telemetry event, so the desktop app and
  // the Windows tray report identical shapes. Opaque here: the renderer never reads
  // inside it. Absent on CLIs that predate the field, which is when the renderer's
  // own fallback builder takes over.
  telemetrySnapshot?: Record<string, unknown> | null
}

// ————— src/types.ts + src/models-report.ts —————

export type TaskCategory =
  | 'coding'
  | 'debugging'
  | 'feature'
  | 'refactoring'
  | 'testing'
  | 'exploration'
  | 'planning'
  | 'delegation'
  | 'git'
  | 'build/deploy'
  | 'conversation'
  | 'brainstorming'
  | 'general'
  | 'background'

export type ModelReportRow = {
  provider: string
  providerDisplayName: string
  model: string
  modelDisplayName: string
  // Raw provider/model ids folded into this row (e.g. two routes of the same
  // model). Length 1 when nothing merged.
  rawModels: string[]
  category: TaskCategory | null
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  totalTokens: number
  costUSD: number
  // Portion of costUSD priced from estimates, and the CLI's marker decision
  // (src/format.ts isEstimatedCost). Optional: older CLIs omit both.
  estimatedCostUSD?: number
  isEstimated?: boolean
  savingsUSD: number
  savingsBaselineModel: string
  calls: number
  credits: number | null
  topCategory?: TaskCategory
  topCategoryCost?: number
  topCategoryShare?: number
}

// ————— src/yield.ts —————

export type YieldCategory = 'productive' | 'reverted' | 'abandoned' | 'ambiguous' | 'untracked'

export type YieldBucketJson = {
  costUSD: number
  sessions: number
  costPercent: number
  sessionPercent: number
}

export type UntrackedReason = 'unreadable' | 'no-folder' | 'commit-not-found' | 'commit-unreachable' | 'not-committed' | 'folder-gone' | 'outside-git' | 'no-edits'

export type YieldEvidence = 'recorded' | 'confirmed' | 'commit-call' | 'edited-files' | 'time-window' | 'family'

// `none`: the verdict rests on no credited commit.
export type YieldByEvidence = Record<YieldEvidence | 'none', YieldBucketJson>

// The optional fields are absent from CLIs released before each existed.
export type SessionYieldJson = {
  sessionId: string
  project: string
  category: YieldCategory
  commitCount: number
  costUSD: number
  basis?: 'own' | 'family'
  reason?: UntrackedReason
  state?: 'unmerged' | 'no-commit'
  evidence?: YieldEvidence
}

/** What the last check of a view found, kept from an earlier run of the app. */
export type SavedYield = { at: string; report: YieldJsonReport }

// ————— src/lines.ts (lines --format json) —————

type LineCount = { commits: number; added: number }
export type LinesLeftOut = 'others' | 'no-session' | 'mixed' | 'no-lines' | 'dropped' | 'no-main' | 'partial-clone' | 'gone' | 'unreadable' | 'unclear' | 'time'
/** `present`: how many of the month's lines main still had on each of the report's `points`. */
export type LinesMonth = LineCount & { month: string; present: number[] }
export type LinesReport = {
  period: { start: string; end: string }
  /** The end of each month, then the day of the check. */
  points: string[]
  months: LinesMonth[]
  added: number
  present: number
  commits: number
  repositories: number
  byEvidence: Record<YieldEvidence, LineCount>
  notOnMain: LineCount
  leftOut: { lines: number; commits: Record<LinesLeftOut, number>; sessions: number }
}
export type SavedLines = { at: string; report: LinesReport }

/** What the Results page needs of everything ever used: the pull requests under the saved project filter, and
 *  `months` for every project, because a plan is paid for all of them. Both can be null: without any pull request,
 *  and from an older command line tool. */
export type ResultsJson = {
  pullRequests: MenubarPayload['current']['pullRequests'] | null
  used: boolean
  firstDay: string | null
  months: NonNullable<OverviewBlock['months']> | null
  hydration?: HydrationState
  stale?: boolean
}

export type YieldJsonReport = {
  period: {
    label: string
    start: string
    end: string
  }
  summary: {
    productive: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: YieldByEvidence }
    reverted: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: YieldByEvidence }
    // The split is absent from CLIs released before it existed.
    abandoned: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: YieldByEvidence; unmerged?: YieldBucketJson; noCommit?: YieldBucketJson }
    // Absent from CLIs released before the category existed.
    ambiguous?: YieldBucketJson
    untracked?: YieldBucketJson & { reasons?: Record<UntrackedReason, YieldBucketJson> }
    total: { costUSD: number; sessions: number }
    productiveToRevertedCostRatio: number | null
  }
  details: SessionYieldJson[]
}

// ————— src/config.ts + src/plan-usage.ts + src/main.ts (status --format json) —————

export type PlanId =
  | 'claude-pro'
  | 'claude-max'
  | 'claude-max-5x'
  | 'cursor-pro'
  | 'supergrok'
  | 'supergrok-heavy'
  | 'google-ai-pro'
  | 'google-ai-ultra-5x'
  | 'google-ai-ultra-20x'
  | 'custom'
  | 'none'
export type PlanProvider = 'claude' | 'codex' | 'cursor' | 'grok' | 'antigravity' | 'all'
export type PlanStatus = 'under' | 'near' | 'over'

/** Serialized plan summary from `attachPlanSummaries` (src/main.ts:90). */
export type JsonPlanSummary = {
  id: PlanId
  provider: PlanProvider
  budget: number
  spent: number
  percentUsed: number
  status: PlanStatus
  projectedMonthEnd: number
  daysUntilReset: number
  periodStart: string
  periodEnd: string
}

/** `codeburn status --format json` payload (src/main.ts:751), with plan summaries attached. */
export type StatusJson = {
  currency: string
  today: { cost: number; savings: number; calls: number }
  /** `tools`: what each tool's work cost at API prices, in the shown currency, and how much of that is an
   *  estimate. One marked `excludedFromTotal` is not in `cost`. Absent from older command line tools. */
  month: { cost: number; savings: number; calls: number; tools?: Record<string, { cost: number; calls: number; estimated?: number; excludedFromTotal?: true }> }
  localModelSavings?: { today: number; month: number; callsToday: number; callsMonth: number }
  plan?: JsonPlanSummary
  plans?: Partial<Record<PlanProvider, JsonPlanSummary>>
}

// ————— T1a: src/spend-flow.ts (defined by the shared contract) —————

export type SpendFlowNode = { id: string; label: string; cost: number }
export type SpendFlowLink = { model: string; project: string; cost: number }
export type SpendFlow = {
  period: { label: string; start: string; end: string }
  models: SpendFlowNode[]
  projects: SpendFlowNode[]
  links: SpendFlowLink[]
}

// ————— src/branch-spend.ts — Spend "By branch" lens (shared contract) —————

export type BranchTokenSplit = {
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** One session's contribution inside a single (project, branch) row; cost is
 *  the branch-sliced portion. `workingDirectory` is the provider-recorded
 *  historical cwd (the worktree path itself when the session ran in one). */
export type BranchSpendSessionRow = {
  sessionId: string
  title?: string
  provider: string
  workingDirectory?: string
  isSidechain?: boolean
  cost: number
  calls: number
  tokens: BranchTokenSplit
  models: string[]
  firstActive: string | null
  lastActive: string | null
}

export type BranchWorktreeRow = { path: string; sessions: number; cost: number }

export type BranchSpendRow = {
  projectId: string
  projectLabel: string
  /** `null` = Unknown: spend before the session's first observed branch. */
  branch: string | null
  cost: number
  calls: number
  sessions: number
  tokens: BranchTokenSplit
  firstActive: string | null
  lastActive: string | null
  worktrees: BranchWorktreeRow[]
  sessionRows: BranchSpendSessionRow[]
}

export type BranchSpendCoverage = {
  branchKnownCost: number
  branchUnknownCost: number
  noBranchDataCost: number
  noBranchDataSessions: number
  noBranchDataProviders: string[]
  /** Identity-based; never the sum of row session counts (rows overlap). */
  distinctSessions: number
}

export type BranchSpendProjectReport = {
  id: string
  label: string
  /** Normalized `origin` remote; shared by every clone and worktree of a repo. */
  originKey?: string | null
  totalCost: number
  branches: BranchSpendRow[]
  coverage: BranchSpendCoverage
}

export type BranchSpendReport = {
  period: { label: string; start: string; end: string }
  projects: BranchSpendProjectReport[]
  totals: BranchSpendCoverage
}

// ————— src/optimize.ts —————

export type WasteAction =
  | { type: 'paste'; label: string; text: string; destination?: 'claude-md' | 'session-opener' | 'prompt' | 'shell-config' | 'manual' }
  | { type: 'command'; label: string; text: string }
  | { type: 'file-content'; label: string; path: string; content: string }

export type FindingClass = 'fix' | 'nudge' | 'keep'

export type OptimizeJsonReport = {
  period: { label: string; start: string | null; end: string | null }
  summary: {
    healthScore: number
    healthGrade: 'A' | 'B' | 'C' | 'D' | 'F'
    findingCount: number
    periodCostUSD: number
    sessions: number
    calls: number
    potentialSavingsTokens: number
    potentialSavingsCostUSD: number
    potentialSavingsPercent: number | null
    costRateUSD: number
    measuredSavingsUSD: number
    byClass: Record<FindingClass, { tokensSaved: number; savingsUSD: number; count: number }>
  }
  findings: Array<{
    id: string
    title: string
    explanation: string
    severity: 'high' | 'medium' | 'low'
    trend: 'active' | 'improving' | null
    tokensSaved: number
    estimatedSavingsUSD: number
    class: FindingClass
    basis: 'measured' | 'estimated'
    fix: WasteAction
    /** The sessions it was made in, the biggest share first, at most 20 of `sessionCount`. Older CLIs omit both. */
    sessions?: Array<{ project: string; sessionId: string; savingsUSD: number }>
    sessionCount?: number
  }>
  /** Files changed again most, relative to their project. Older CLIs don't say which project. */
  topReworkedFiles?: Array<{ path: string; sessions: number; edits: number; project?: string }>
  /** Still-applied fixes, re-measured on every run. Absent on older CLIs. */
  appliedFixes?: Array<{
    id: string
    kind: string
    findingId: string | null
    appliedAt: string
    verdict: 'worked' | 'partial' | 'no-effect' | 'pending'
    estimatedTokens: number
    realizedTokens: number
    undoCommand: string
    /** Everything it changed lies in a temporary folder. Older CLIs don't say so. */
    temporary?: true
  }>
}

// ————— T1b: src/sharing/* (defined by the shared contract) —————

export type PendingPairing = { id: string; name: string; code: string }
export type ShareStatus = {
  sharing: boolean
  name: string
  port: number
  always: boolean
  peers: number
  pending: PendingPairing[]
}

/** Public identity subset served by /api/identity (src/web-dashboard.ts:229). */
export type Identity = {
  name: string
  fingerprint: string
}

export type ScannedDevice = {
  name: string
  host: string
  port: number
  fingerprint: string
  code: string
  paired: boolean
}
export type DeviceScanResult = { found: ScannedDevice[] }

// ————— src/act/report.ts buildActReportJson —————

export type ActReportJson = {
  totals?: {
    realizedCostUSD: number
    measuredActions: number
  }
  actions?: Array<{
    id: string
    date: string
    kind: string
    description: string
    status: 'measured' | 'reverted' | 'not-measurable' | 'pending'
    confidence: 'normal' | 'low' | null
    /** What was compared, or why nothing could be. */
    note?: string
  }>
}

// ————— src/sessions-report.ts —————
export type SessionRow = {
  synced?: { id:string; name:string; key:string; text:boolean; actions?:import('../../../src/sharing/sync-types').Action[] }
  sessionId: string
  // Captured human title (src/sessions-report.ts). Empty string when the
  // transcript produced none; optional so older CLIs that predate the field
  // render unchanged (the row falls back to the project as its primary label).
  title?: string
  // First prompt somebody typed, only without a title. Older CLIs omit it.
  opening?: string
  // Git branches its turns ran on. Older CLIs omit them.
  branches?: string[]
  // The project as the Overview names it. Older CLIs omit it.
  place?: { key: string; name: string }
  // The account it ran under, only where another account has a session of the same id.
  account?: string
  project: string
  provider: string
  models: string[]
  cost: number
  // Portion of `cost` priced from estimates, and the CLI's marker decision.
  // Optional: older CLIs omit both.
  estimatedCost?: number
  isEstimated?: boolean
  savingsUSD: number
  calls: number
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitPercent?: number | null
  startedAt: string
  endedAt: string
  durationMs: number
  // Subagent sessions folded into this parent row; their spend is already in
  // the row's totals. Absent when none (and from older CLIs).
  subagents?: SessionRow[]
  retained?: { since: string }
  // The Claude account active when the session started; only when the period
  // holds two or more.
  identity?: { hash: string; label: string }
  /** `--why` can lay this session out, for a provider that also has sessions it cannot. */
  hasView?: boolean
}

// ————— src/session-contributions.ts (drill-through, `sessions --contributions`) —————

/** One attributed slice of a session's in-range spend. Segments PARTITION the
 *  session (every call lands in exactly one), so summing a single dimension
 *  over all segments reconciles that dimension's aggregate exactly. `prs` is
 *  the turn's ACTIVE PR set carried forward like the by-PR attribution: []
 *  means unattributed, and a multi-PR set is listed whole (attributing to one
 *  PR of the set is a 1/len share of the segment, never the full amount). */
export type ContributionSegment = {
  day: string
  category: string | null
  branch: string | null
  /** Short model name -> attributed cost (same key family as modelBreakdown).
   *  Sums to `cost`; the unattributable remainder rides under ''. */
  models: Record<string, number>
  /** Per-model request/token counts; absent in old cached reports. */
  modelUsage?: Record<string, { calls: number; inputTokens: number; outputTokens: number }>
  prs: string[]
  /** True when the PR set is the legacy whole-session even split (transcript
   *  expired before per-turn capture); absent otherwise. */
  approx?: true
  cost: number
  calls: number
  savingsUSD: number
  inputTokens: number
  outputTokens: number
}

/** Additive fields on SessionRow, present only in the contributions report. */
export type SessionDrillFields = {
  contributions?: { segments: ContributionSegment[] }
  /** Canonical project identity (the same id topProjects[].id carries), so a
   *  project chip matches rows exactly even when raw paths are prefix-similar. */
  projectId?: string
  /** Provider-recorded parent of a subagent transcript (integration point for
   *  work-unit grouping). Absent for ordinary sessions. */
  parentSessionId?: string
  agentId?: string
  isSidechain?: boolean
}

export type SessionDrillRow = SessionRow & SessionDrillFields

// ————— src/session-why.ts (`sessions --id <id> --why --format json`) —————
// Read on demand for one session; transcript text is never cached or synced.

export type WhyParts = { input: number; output: number; cacheRead: number; cacheWrite: number; webSearch: number }
export type WhyTokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type WhyAlt = { model: string; cost: number }
export type WhyError = { exitCode: number | null; cause: string | null; location: string | null; secondary: string[] }
export type WhyHelper = { id: string; description: string; agentType: string; models: string[]; calls: number; cost: number; nested: boolean; loose: boolean }
export type WhyAgent = WhyHelper & {
  parentId: string | null; model: string; background: boolean; state: 'running' | 'done' | 'stopped'; task: string
  delegatedAt: string | null; firstCallAt: string | null; lastCallAt: string | null; handedBackAt: string | null; handedBackIn: number | null
  taskTokensEst: number; reportTokensEst: number; handBackCost: number; cacheSaving: number
  requests: number; toolCalls: number; parts: WhyParts; tokens: WhyTokens; steps: WhyStep[]; truncatedSteps?: number
  /** Lines of its parent it began with, which are counted there. */
  copiedItems?: number
}
export type WhyDetail = { command?: string; description?: string; output?: string; path?: string; diff?: string; lines?: number; input?: string; helper?: WhyHelper }
export type WhyStep =
  | {
    kind: 'model'; start: number; end: number; model: string; cost: number; basis?: 'recorded' | 'calculated' | 'estimated' | 'included' | 'unpriced'; parts: WhyParts; tokens: WhyTokens; startedBy: 'prompt' | 'tool' | 'message'
    cachedPct?: number | null; toolCalls?: number; answer?: boolean
    failure?: 'quota' | 'unavailable' | 'API error'
  }
  | {
    kind: 'tool'; start: number; end: number; name: string; label: string; isError: boolean; error?: WhyError; helperCost?: number; detail: WhyDetail | null
    parent?: number; parallel?: { index: number; of: number }; resultChars?: number
  }
export type WhyTurn = {
  i: number
  ts: string
  prompt: { text: string; kind: 'text' | 'pasted' | 'system' }
  cost: number
  parts: WhyParts
  tokens: WhyTokens
  calls: number
  models: string[]
  helperCost: number
  helpers: WhyAgent[]
  wallMs: number
  steps: WhyStep[]
  compactions?: string[]
  /** The mode the prompt ran in (Grok Build), unless the normal one. */
  mode?: string
  /** How often the prompt was run (Grok Build), when more than once. */
  attempts?: number
  truncatedSteps?: number
}
type WhyBase = { id: string; turn?: number; step?: number; usd: number | null; share: number | null }
export type WhyFinding = WhyBase & (
  | { kind: 'helpers'; direct: number; nested: number; loose: number; models: string[]; descriptions: string[]; parts: WhyParts; tokens: WhyTokens; calls: number; minCalls: number; maxCalls: number; alt: WhyAlt | null }
  | { kind: 'hotspot'; calls: number; toolCalls: number; models: string[]; median: number; parts: WhyParts; tokens: WhyTokens; alt: WhyAlt | null }
  | { kind: 'coordination'; calls: number; toolCalls: number; model: string; parts: WhyParts; alt: WhyAlt | null }
  | { kind: 'reread'; calls: number; avgTokens: number }
  | { kind: 'failed'; tool: string; label: string; description: string; error: WhyError; userStopped: boolean; afterCalls: number | null }
  | { kind: 'carry'; estimate: true; source: 'tool' | 'paste'; tool: string; label: string; chars: number; tokens: number; calls: number; asInput?: true; writeUsd: number; readUsd: number }
  | { kind: 'prefix'; estimate: true; tokens: number; cached: number; uncached: number; writeUsd: number; readUsd: number; laterCalls: number; readCalls: number }
  | { kind: 'idle'; timeMs: number; endedBy: 'prompt' | 'tool' | 'message' | 'helper' }
  | { kind: 'slowCall'; timeMs: number; model: string; outputTokens: number }
)
export type WhyRules = {
  hotspotTopShare: number; hotspotMedianX: number; hotspotMinShare: number; helperShare: number
  coordinationMinCalls: number; coordinationToolShare: number; rereadShare: number; rereadMinCalls: number
  carryTokens: number; prefixTokens: number; idleMs: number; slowCallMs: number
}
export type SessionWhy = {
  sessionId: string
  parentId?: string
  /** The session this one was split off from, and how many of its lines it began with. */
  forkedFrom?: string
  copiedItems?: number
  title: string
  project: string
  startedAt: string
  endedAt: string
  cost: number
  /** The part of `cost` billed by Claude Code but left out of the transcript. */
  backgroundCost?: number
  calls: number
  parts: WhyParts
  tokens: WhyTokens
  models: Array<{ model: string; cost: number }>
  helperCost: number
  helperCount: number
  median: number
  turns: WhyTurn[]
  findings: WhyFinding[]
  rules: WhyRules
  detailsOmitted: boolean
  prWork?: WhyPrWork
  /** What fills the context at the last call (Grok Build), as the tool counts it. */
  context?: { used: number; window: number | null; parts: Array<{ id: string; label: string; tokens: number }> }
  /** The goal set in the chat (Grok Build). */
  goal?: { objective: string; status: string; activeMs: number; continuations: number }
}
export type WhyPrWork = {
  opened: Array<{ url: string; at: string; head: string | null; followUpRounds: number | null; followUpPushes: number }>
  reviewRuns: Array<{ helperId: string; description: string; models: string[]; cost: number; pr: number | null }>
  reviewCost: number
}

// ————— src/compare-stats.ts —————
export type ModelStats = {
  model: string
  /** As other reports write it. An older tool sends only the id. */
  name?: string
  calls: number
  cost: number
  outputTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTurns: number
  editTurns: number
  oneShotTurns: number
  retries: number
  selfCorrections: number
  editCost: number
  firstSeen: string
  lastSeen: string
}
export type ComparisonRow = {
  section: string
  label: string
  valueA: number | null
  valueB: number | null
  formatFn: 'cost' | 'number' | 'percent' | 'decimal'
  winner: 'a' | 'b' | 'tie' | 'none'
}
export type CategoryComparison = {
  category: string
  turnsA: number
  editTurnsA: number
  oneShotRateA: number | null
  turnsB: number
  editTurnsB: number
  oneShotRateB: number | null
  winner: 'a' | 'b' | 'tie' | 'none'
}
export type WorkingStyleRow = {
  label: string
  valueA: number | null
  valueB: number | null
  formatFn: ComparisonRow['formatFn']
}
/** What the priced prompts of one model cost. Half of them cost less than `typical`, a quarter less than `low`. */
export type PromptCosts = {
  prompts: number
  sessions: number
  cost: number
  /** The part of the cost that is an estimate. */
  estimated: number
  low: number | null
  typical: number | null
  high: number | null
  /** Prompts nobody knows a price for, in none of the numbers above. */
  unpriced: number
}
export type PromptSession = { sessionId: string; provider: string; project: string; place: string; name?: string; startedAt: string; prompts: number; cost: number; estimated: number }
/** Mirrors src/compare-prompts.ts. */
export type ComparePrompts = {
  kinds: Array<{ category: string; name: string; a: PromptCosts; b: PromptCosts }>
  /** The newest 600 of `count`. */
  sessions: Record<'a' | 'b', { count: number; list: PromptSession[] }>
  /** What helpers cost whose prompt nobody recorded, in none of the numbers above. */
  unplaced: number
}
export type CompareJsonReport = {
  period: { label: string; provider: string }
  modelA: ModelStats
  modelB: ModelStats
  metrics: ComparisonRow[]
  categories: CategoryComparison[]
  workingStyle: WorkingStyleRow[]
  /** Missing from an older tool. */
  prompts?: ComparePrompts
}

// ————— src/compare-cohorts.ts (compare --format cohort-json) —————
// Mirrors the core contracts 1:1. The renderer never imports the Node engine,
// so these hand copies ARE the IPC types; tests on both sides pin the same
// percentile convention ([1,2,4,8] → median 3, P90 6.8).

/** One observation = one edit turn whose behavioral calls carry exactly one
 *  model. `costUSD` is that model's own recorded cost in the turn (never
 *  another model's, never the session total). */
export type CohortObservation = {
  sessionId: string
  provider: string
  project: string
  /** The session a helper worked for. An older tool doesn't say. */
  listed?: { project: string; sessionId: string }
  timestamp: string
  category: string
  model: string
  costUSD: number
  /** False when costUSD is 0 on a model the pricing rules do not declare free
   *  — a pricing gap, never displayed as a real $0 observation. */
  costKnown: boolean
  retries: number
  oneShot: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** input + cache-read tokens: an explicit PROXY for context size, never a
   *  measured context window. */
  contextProxyTokens: number
  /** False when the turn's calls report no tokens at all; volume bands must
   *  exclude and count these, never read them as small. */
  tokensReported: boolean
}

export type CohortVolumeStats = {
  outputMedian: number | null
  outputP90: number | null
  inputMedian: number | null
  inputP90: number | null
  contextProxyMedian: number | null
  contextProxyP90: number | null
  missingMeasureCount: number
}

export type CohortStats = {
  model: string
  label: string
  /** Declared population the rates below divide by (selection filters, plus a
   *  volume band when one is active). */
  observationCount: number
  distinctSessionCount: number
  retryCount: number
  retryRate: number | null
  oneShotCount: number
  oneShotRate: number | null
  costKnownCount: number
  unknownCostCount: number
  costMedian: number | null
  costP90: number | null
  costMean: number | null
  costHistogram: { edges: number[]; counts: number[] }
  volume: CohortVolumeStats
}

export type CohortModelReport = {
  model: string
  label: string
  stats: CohortStats
  /** The declared population itself: every statistic is reproducible from it. */
  observations: CohortObservation[]
  exclusions: {
    multiModelTurnCount: number
    combinedMultiModelCostUSD: number
    noBehavioralModelTurns: number
  }
}

export type CohortComparisonReport = {
  kind: 'cohort-comparison'
  period: { label: string; provider: string }
  selection: { projects: string[]; category: string | null; from: string | null; to: string | null }
  conventions: {
    percentile: string
    contextProxy: string
    attribution: string
  }
  modelA: CohortModelReport
  modelB: CohortModelReport
}

export type CohortFacets = {
  kind: 'cohort-facets'
  models: ModelStats[]
  projects: Array<{ id: string; project: string; projectPath: string; sessions: number; costUSD: number }>
  categories: Array<{ id: string; label: string }>
}
// ---- Compare periods (period-diff; B minus A, A is the reference) ----
// Mirrors the JSON emitted by `codeburn compare-periods --format json`
// (src/period-diff.ts). Raw (unrounded) numbers; the UI formats.

export type PeriodRangeInfo = { from: string; to: string; days: number }

export type PeriodContribution = {
  key: string
  costA: number
  costB: number
  diff: number
  /** diff / |costA| x 100; null when costA is 0 (the row is `new`). */
  pct: number | null
  status: 'new' | 'gone' | 'up' | 'down' | 'flat'
  callsA: number
  callsB: number
  /** The part of each cost that is an estimate, where there is one. */
  estimatedA?: number
  estimatedB?: number
  /** What to call it where the key is no name: a tool, a branch, a kind of work. */
  name?: string
  /** Branches only: the project the branch is in. */
  project?: string
}

export type PeriodTotalsRow = {
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  savingsUSD: number
  estimatedCostUSD: number
}

export type PeriodTotalsDiff = {
  A: PeriodTotalsRow
  B: PeriodTotalsRow
  diff: PeriodTotalsRow
  pct: Record<keyof PeriodTotalsRow, number | null>
}

export type NormalizedMetric = { a: number | null; b: number | null; diff: number | null; pct: number | null }

export type AggregateDayRow = { date: string; historyCost: number; detailCost: number; aggregateOnly: number }

export type PeriodDayCost = { date: string; cost: number }

export type PeriodHistoryBasis = {
  historyCost: { A: number; B: number }
  detailCost: { A: number; B: number }
  days: { A: AggregateDayRow[]; B: AggregateDayRow[] }
  aggregateOnly: { A: number; B: number }
  basis: string
}

export type PeriodDiffReport = {
  schema: 1
  provider: string
  rangeA: PeriodRangeInfo
  rangeB: PeriodRangeInfo
  overlapDays: number
  durationDeltaDays: number
  totals: PeriodTotalsDiff
  /** The rows of the sessions list in each period. An older tool doesn't say. */
  listedSessions?: { A: number; B: number }
  projects: PeriodContribution[]
  models: PeriodContribution[]
  /** From the single calls; the row with an empty key is what no call says. An older tool sends none of them. */
  tools?: PeriodContribution[]
  branches?: PeriodContribution[]
  work?: PeriodContribution[]
  normalized: {
    perDay: NormalizedMetric
    per100Calls: NormalizedMetric
    denominators: { perDay: string; per100Calls: string }
  }
  /** Cost per local day for each side, zero-filled over every day in the range. */
  daily: { A: PeriodDayCost[]; B: PeriodDayCost[] }
  coverage: {
    unpricedModelsA: Array<{ model: string; calls: number }>
    unpricedModelsB: Array<{ model: string; calls: number }>
    pricingCoverageA: number | null
    pricingCoverageB: number | null
  }
  history?: PeriodHistoryBasis
  /** First day CodeBurn knows anything about. */
  firstDay?: string
}

export type PeriodDimension = 'project' | 'model' | 'tool' | 'branch' | 'work'

export type PeriodSessionDiff = {
  dimension: PeriodDimension
  key: string
  provider: string
  rangeA: PeriodRangeInfo
  rangeB: PeriodRangeInfo
  sessions: Array<{
    identity: string
    provider: string
    sessionId: string
    project: string
    title?: string
    /** Its title or first prompt without secrets, the folder it ran in and when it began. An older tool sends none of them. */
    name?: string
    place?: string
    startedAt?: string
    costA: number
    costB: number
    diff: number
    callsA: number
    callsB: number
    estimatedA?: number
    estimatedB?: number
  }>
  /** The same with what helpers did in the row of the session that started them. An older tool doesn't send it. */
  listed?: PeriodSessionDiff['sessions']
}

// ————— src/models.ts + src/audit-report.ts (audit --format json) —————

/** Per-token rates used for pricing (src/models.ts ModelCosts). */
export type ModelCosts = {
  inputCostPerToken: number
  outputCostPerToken: number
  cacheWriteCostPerToken: number
  cacheReadCostPerToken: number
  webSearchCostPerRequest: number
  fastMultiplier: number
  /** The vendor's long-context tier, applied once prompt tokens reach the
   *  threshold. Optional: absent on models without a published tier. */
  longContextTier?: {
    thresholdTokens: number
    inputCostPerToken: number
    outputCostPerToken: number
    cacheWriteCostPerToken?: number
    cacheReadCostPerToken?: number
  }
}

/** One (provider, model) audit bucket (src/audit-report.ts AuditRow): raw
 * provider token fields vs the normalized totals codeburn prices. */
export type AuditRow = {
  provider: string
  providerDisplayName: string
  model: string
  modelDisplayName: string
  calls: number
  raw: {
    inputTokens: number
    outputTokens: number
    reasoningTokens: number
    cacheCreationInputTokens: number
    cacheReadInputTokens: number
    cachedInputTokens: number
    webSearchRequests: number
  }
  displayed: {
    inputTokens: number
    outputTokens: number
    cacheWriteTokens: number
    cacheReadTokens: number
  }
  rates: ModelCosts | null
  cost: {
    input: number
    output: number
    cacheWrite: number
    cacheRead: number
    webSearch: number
    recomputedTotalUSD: number
  }
  attributedCostUSD: number
}

// ————— src/main.ts (price-override --list --format json) —————

/** Rates are USD per 1,000,000 tokens; cache rates are optional. */
export type PriceOverrideRow = {
  model: string
  inputPerM: number
  outputPerM: number
  cacheReadPerM?: number
  cacheCreationPerM?: number
}
export type PriceOverrideList = { overrides: PriceOverrideRow[]; configPath: string }
/** A partial set of the four price-override rates, USD per 1M tokens. */
export type PriceRates = { input?: number; output?: number; cacheRead?: number; cacheCreation?: number }

// ————— IPC surface (preload contextBridge → window.codeburn) —————

/** Anonymous-telemetry consent state (app/electron/telemetry.ts). Null when
 * telemetry is unavailable in the main process. */
export type TelemetryStatus = {
  installId: string
  country: string | null
  enabled: boolean
  defaultEnabled: boolean
  onboarded: boolean
  /** Set by the setters only: false when the decision holds in memory but could
   *  not be written to disk, so the menu bar app still inherits the old one. */
  persisted?: boolean
}

/** How far back the tool has read, newest days first (src/held-history.ts). It
 *  keeps what it read in memory and answers from there. */
export type HistoryState = {
  /** Everything since then is read, in milliseconds. Null until the newest part is. */
  from: number | null
  /** Another number whenever what is held has changed. */
  version: number
  /** What is being read from the session files, and how many bytes of it are done. Null while it only looks for what is new. */
  reading: { from: number; done: number; total: number } | null
  /** Nothing was saved from an earlier start, so this is the long first reading. */
  isFirstTime: boolean
  /** The last reading failed: a question about days that are missing gets the reason, it does not wait for them. */
  hasFailed?: true
}

/** Cold-start scan progress streamed from the CLI warmup (src/parser.ts).
 * `cold` (on the `providers` event) is true only for a genuine full hydration;
 * a warm launch's incremental re-parse emits the same events without it. */
export type ScanProgressEvent =
  | { kind: 'providers'; providers: string[]; cold?: boolean }
  | { kind: 'provider'; provider: string; state: 'start' | 'done' | 'skipped'; files?: number }
  | { kind: 'tick'; provider: string; done: number; total: number; bytes?: number }
  /** Proof of life during a silent parse phase; carries nothing else. */
  | { kind: 'keepalive' }
  | { kind: 'done' }

/** A message for everyone, by language (app/electron/news.ts). */
type NewsWords = { en: string; [language: string]: string }
export type News = { id: string; title: NewsWords; text?: NewsWords; button: NewsWords; url: string; image?: string }

/** Update-availability status from the main process (app/electron/updates.ts). */
export type UpdateStatus = {
  currentVersion: string
  latestVersion: string | null
  updateAvailable: boolean
  tag: string | null
  /** A Microsoft Store install, which the Store updates; nothing is checked or offered. */
  storeManaged?: boolean
  /** One-click update state; absent where the banner links to a download instead. */
  install?: 'available' | 'downloading' | 'ready'
  /** The restart into a downloaded update did not happen; the banner offers a retry. */
  installFailed?: boolean
}

export type CompanionComponent = 'cli' | 'menubar'

/** One component's latest step from the CLI's `codeburn update --json` engine. */
export type CompanionStep = {
  state: 'start' | 'progress' | 'done' | 'skipped' | 'error'
  code?: string
  from?: string
  to?: string
  message?: string
  /** The manual fallback the engine names on an error. */
  command?: string
}

/** The menubar app and global CLI against the desktop's version (app/electron/companion-update.ts). */
export type CompanionUpdateStatus = {
  state: 'idle' | 'available' | 'running' | 'done' | 'error'
  version: string
  behind: CompanionComponent[]
  steps: Partial<Record<CompanionComponent, CompanionStep>>
}

/** The tray app and the Capacity Dock the Windows desktop app bundles (app/electron/menubar.ts).
 *  `supported` is false everywhere else, and on a Windows build with nothing staged. */
export type CompanionStatus = {
  supported: boolean
  menuBar: boolean
  sidebar: boolean
  /** The Store route, where launch at login is the package's own startup task. */
  store: boolean
  /** True when this run installed a tray app that Windows can only finish putting in place at
   *  the next restart. Nothing is started until then, so the corner says so rather than
   *  showing two switches on with nothing running. */
  restartRequired?: boolean
  // Mirrors MacMenubarStatus so the Plugins card renders one companion card per platform. All
  // reflect on-disk truth, never intent. Optional so a preload predating them still parses.
  canInstall?: boolean
  installed?: boolean
  running?: boolean
  version?: string | null
  outdated?: boolean
}

/** The discrete companion actions' return shape (install/quit/uninstall): the outcome plus the
 *  status that followed. Mirrors MacMenubarInstall. */
export type CompanionActionResult = { ok: boolean; error: string | null; status: CompanionStatus }

/** The macOS menubar app (mac/) as the Plugins page sees it (app/electron/mac-menubar.ts). */
export type MacMenubarStatus = {
  supported: boolean
  /** False in a Mac App Store build, which may not download an executable. */
  canInstall: boolean
  installed: boolean
  path: string | null
  version: string | null
  running: boolean
  dock: boolean
  /** True for a menubar too old to be driven from here; the card offers Update instead. */
  outdated: boolean
}

export type MacMenubarInstall = {
  ok: boolean
  error: string | null
  status: MacMenubarStatus
  /** Older bundles the CLI found and left in place. Absent on the actions that never install. */
  leftovers?: string[]
}

/** The tray app's own settings, from the two files it reads them from
 *  (windows-settings.json, windows-dock.json) plus the HKCU Run value. */
export type TrayPrefs = {
  app: {
    metric: string
    menubarPeriod: string
    accent: string
    trayBadge: boolean
    usageRefreshSeconds: number
    quotaCadenceSeconds: number
    terminal: string
  }
  dock: {
    enabled: boolean
    preferred: string | null
    scale: number
    theme: string
    gaugeShape: string
    providers: string[]
    manualSelection: boolean
  }
  launchAtLogin: boolean
  /** True where launch at login belongs to Windows rather than to this app: the Store
   *  package declares it as its own startup task, so the pane points at Settings > Apps >
   *  Startup instead of showing a switch (app/electron/menubar.ts). */
  launchAtLoginManaged: boolean
}

export type ProjectFilter = { project: string[]; exclude: string[] }

export type ProjectRow = { name: string; path: string; cost: number; sessions: number; listedSessions?: number; sessionCountBasis?: 'identity' | 'partial'; checkouts?: Array<{ path: string; cost: number; matchedByFolderName?: boolean }>; checkoutCount?: number; temporary?: boolean }

export type ProjectsReport = { projects: ProjectRow[]; overview?: { cost: number; estimatedCost?: number } }

export type IdeCommand = { section?: string; period?: string; refresh?: boolean }

export interface CodeburnBridge {
  /** Set by the VS Code extension's webview bridge; absent in the desktop app. */
  readonly host?: 'vscode'
  /** The extension's own version, set beside `host`. */
  readonly hostVersion?: string
  /** The IDE's project scope: the open workspace's projects, or every project.
   *  `label` names the workspace; null when no folder is open. */
  readonly ideScope?: { workspace: boolean; label: string | null }
  /** Switch the IDE scope. The host reloads the view under the new scope. */
  setIdeScope?(workspace: boolean): Promise<void>
  /** Open the editor's own settings for CodeBurn. */
  openIdeSettings?(): Promise<void>
  /** Editor commands aimed at an open dashboard: go to a section/period, or refresh. */
  onIdeCommand?(cb: (command: IdeCommand) => void): () => void
  /** The Electron app's own UI language tag (app.getLocale()), for the 'system'
   *  locale choice. Absent on preloads that predate desktop localization. */
  readonly appLocale?: string
  /** The persisted shared config `language` (null/absent = follow the system). */
  getLanguage?(): Promise<string | null>
  /** Persist the config `language` (null clears it) and propagate to the menu bar. */
  setLanguage?(language: string | null): Promise<void>
  /** Gives the title bar and the menus of the window the colours of the page. */
  setTheme?(theme: 'light' | 'dark' | 'system'): Promise<void>
  /** The config `cursorSync` switch (absent = on). */
  getCursorSync?(): Promise<boolean>
  setCursorSync?(enabled: boolean): Promise<void>
  /** Subscribe to cold-start scan progress; returns an unsubscribe fn. */
  onProgress(cb: (event: ScanProgressEvent) => void): () => void
  /** How far back the tool has read by now. Null when it is too old to say, or has everything to itself. */
  getHistory?(): Promise<HistoryState | null>
  /** Read the cached update-availability status (launch + 24h background check). */
  getUpdateStatus(): Promise<UpdateStatus>
  /** Subscribe to pushed update-availability status; returns an unsubscribe fn. */
  onUpdateStatus(cb: (status: UpdateStatus) => void): () => void
  /** Start the one-click download; absent on bridges without auto-update. */
  downloadUpdate?(): Promise<UpdateStatus>
  /** Quit and install a downloaded update. */
  installUpdate?(): Promise<void>
  /** The menubar app and global CLI update; absent on bridges without companions. */
  getCompanionUpdate?(): Promise<CompanionUpdateStatus | null>
  onCompanionUpdate?(cb: (status: CompanionUpdateStatus) => void): () => void
  updateCompanions?(): Promise<boolean>
  getQuota(force?: boolean, disabled?: ProviderName[]): Promise<QuotaProvider[]>
  /** Keep a history of the plan limits while the app is open, leaving out the tools turned off.
   *  Absent where no history is kept. */
  watchLimits?(disabled: ProviderName[]): Promise<void>
  /** What was kept of the limits. Null, or absent on an older preload, where no history is kept. */
  getLimitHistory?(): Promise<LimitCourse[] | null>
  // `background` (prefetch only) requests background CLI-spawn priority; optional
  // so an older preload that ignores it degrades to interactive priority.
  // `scope` selects local-device usage ('local', default) or paired-device
  // aggregate ('combined'); optional so an older preload degrades to local.
  getOverview(period: Period, provider: string, range?: DateRange, configSource?: string | null, background?: boolean, scope?: string, pullRequests?: boolean, block?: boolean): Promise<MenubarPayload>
  getTimeline(period: Period, provider: string, range?: DateRange): Promise<MenubarPayload>
  getPlans(period: Period, background?: boolean): Promise<StatusJson>
  getActReport(): Promise<ActReportJson>
  readonly platform: string
  /** Node process.arch of the host ('arm64', 'x64', ...). Absent on preloads
   *  that predate the direct-download update link. */
  readonly arch?: string
  getModels(period: Period, provider: string, byTask: boolean, range?: DateRange, background?: boolean): Promise<ModelReportRow[]>
  getSessions(period: Period, provider: string, range?: DateRange, background?: boolean, configSource?: string | null): Promise<SessionRow[]>
  /** Session rows with per-turn contribution segments (`sessions --contributions`).
   *  Same population and filtering semantics as getSessions; additive fields only. */
  getSessionsContributions(period: Period, provider: string, range?: DateRange, background?: boolean, configSource?: string | null): Promise<SessionDrillRow[]>
  /** One Claude Code session's cost diagnosis, read on demand (`sessions --id <id> --why`). */
  /** The contributions report of one session. Empty when it isn't in these days; an older command line tool refuses it. */
  getSessionParts(id: string, period: Period, provider: string, range?: DateRange, configSource?: string | null): Promise<SessionDrillRow[]>
  getSessionWhy(id: string): Promise<SessionWhy>
  getCompareModels(period: Period, provider: string, range?: DateRange, background?: boolean, configSource?: string | null): Promise<ModelStats[]>
  getCompare(period: Period, provider: string, modelA: string, modelB: string, range?: DateRange, configSource?: string | null): Promise<CompareJsonReport>
  /** Cohort mode facets: models, canonical projects, activity categories. */
  getCompareCohortModels(period: Period, provider: string, range?: DateRange, background?: boolean, configSource?: string | null): Promise<CohortFacets>
  /** Cohort mode report; projects contains exact ids from CohortFacets. */
  getCompareCohort(period: Period, provider: string, modelA: string, modelB: string, range?: DateRange, projects?: string[], category?: string, background?: boolean, configSource?: string | null): Promise<CohortComparisonReport>
  /** Compare periods (B minus A). Both ranges are required local YYYY-MM-DD keys. */
  getPeriodCompare(rangeA: DateRange, rangeB: DateRange, provider: string, background?: boolean, configSource?: string | null): Promise<PeriodDiffReport>
  /** Sessions behind one project/model contribution, joined across A and B. */
  getPeriodCompareSessions(rangeA: DateRange, rangeB: DateRange, provider: string, dimension: PeriodDimension, key: string, configSource?: string | null): Promise<PeriodSessionDiff>
  getYield(period: Period, provider: string, range?: DateRange, background?: boolean): Promise<YieldJsonReport>
  /** End the running `getYield` process, if any. */
  stopYield(): Promise<void>
  /** Null when this view was never checked. Optional: older preloads keep none. */
  getSavedYield?(period: Period, provider: string, range?: DateRange): Promise<SavedYield | null>
  /** Asks git, and can take minutes. Its progress comes as ticks of the provider `lines`. */
  getLines(): Promise<LinesReport>
  stopLines(): Promise<void>
  /** Null when it was never asked. */
  getSavedLines(): Promise<SavedLines | null>
  getResults(): Promise<ResultsJson>
  /** The Overview's answer with `overview.breakdown` filled in. An older command line tool refuses it. */
  getBreakdown(period: Period, provider: string, range?: DateRange, configSource?: string | null): Promise<MenubarPayload>
  getSpendFlow(period: Period, provider: string, range?: DateRange, background?: boolean): Promise<SpendFlow>
  /** Spend per canonical project × branch (`spend --format branch-json`). */
  getBranchSpend(period: Period, provider: string, range?: DateRange, background?: boolean): Promise<BranchSpendReport>
  getOptimizeReport(period: Period, provider: string, range?: DateRange, background?: boolean, configSource?: string | null): Promise<OptimizeJsonReport>
  /** The once-a-day optimize scan for this query scope, cached on disk.
   *  `maxAgeMs` 0 forces a recompute. Optional so an older preload degrades to
   *  no coach figures rather than throwing. */
  getOptimizeSnapshot?(period: Period, provider: string, range?: DateRange, configSource?: string | null, scope?: string, maxAgeMs?: number): Promise<OptimizeSnapshot>
  /** Whether the machine is on battery. Optional: an older preload reads as AC. */
  powerStatus?(): Promise<boolean>
  /** Subscribe to power-source changes; returns an unsubscribe fn. */
  onPowerStatus?(cb: (onBattery: boolean) => void): () => void
  syncMessages?(id:string,key:string,page?:number):Promise<import('../../../src/sharing/sync-types').Conversation>
  deviceSync?(action:string,id?:string,choice?:string):Promise<import('../../../src/sharing/sync-types').Connection[] | import('../../../src/sharing/sync-types').Report[]>
  getDevices(period: Period): Promise<CombinedUsage>
  getDevicesScan(): Promise<DeviceScanResult>
  getShareStatus(): Promise<ShareStatus>
  getIdentity(): Promise<Identity>
  getAliases(): Promise<AliasRow[]>
  getProxyPaths(): Promise<string[]>
  getAudit(period: Period, provider: string, range?: DateRange): Promise<AuditRow[]>
  getPriceOverrides(): Promise<PriceOverrideList>
  getProjectFilter(): Promise<ProjectFilter>
  setProjectFilter(filter: ProjectFilter): Promise<ProjectFilter>
  /** Every project that exists, filter NOT applied: the Projects pane's checklist. */
  getUnfilteredProjects(): Promise<ProjectsReport>
  /** Scope every report to one project path until cleared or the app restarts.
   *  Absent on the IDE host, which has its own workspace scope. */
  setTransientProject?(projectPath: string | null): Promise<void>
  /** The period, tool and range on screen. Background reads made for another
   *  one are dropped before they are sent. Absent on the IDE host. */
  setSelection?(period: Period, provider: string, range?: DateRange): Promise<void>
  setPriceOverride(model: string, rates: PriceRates): Promise<ActionResult>
  removePriceOverride(model: string): Promise<ActionResult>
  setCurrency(code: string): Promise<ActionResult>
  resetCurrency(): Promise<ActionResult>
  addAlias(from: string, to: string): Promise<ActionResult>
  removeAlias(from: string): Promise<ActionResult>
  removeDevice(name: string): Promise<ActionResult>
  /** `monthlyUsd` is the amount of a `custom` plan. */
  setPlan(id: string, provider: string, monthlyUsd?: number): Promise<ActionResult>
  resetPlan(provider: string): Promise<ActionResult>
  exportData(format: string, provider: string, outPath: string): Promise<ExportResult>
  chooseDirectory(): Promise<string | null>
  cliStatus(): Promise<{ found: boolean; path: string | null; error?: string }>
  telemetryStatus(): Promise<TelemetryStatus | null>
  setTelemetryEnabled(enabled: boolean): Promise<TelemetryStatus | null>
  completeOnboarding(enabled: boolean): Promise<TelemetryStatus | null>
  telemetryTrack(name: string, props?: Record<string, unknown>): Promise<boolean>
  /** Starts `codeburn recap` and gives the address of its page. */
  startRecap?(scope?: 'combined'): Promise<string>
  getNews?(): Promise<News | null>
  openExternal(url: string): Promise<void>
  /** The bundled tray app and Capacity Dock (Windows). Optional so a preload that
   *  predates them degrades to "not supported" rather than throwing. */
  companionStatus?(): Promise<CompanionStatus>
  /** The Plugins card's discrete actions, mirroring the macOS card. Optional for the same
   *  reason: a preload that predates them leaves the buttons inert rather than throwing. */
  companionInstall?(): Promise<CompanionActionResult>
  companionOpen?(): Promise<CompanionStatus>
  companionQuit?(): Promise<CompanionActionResult>
  companionUninstall?(): Promise<CompanionActionResult>
  companionSetDock?(enabled: boolean): Promise<CompanionStatus>
  /** The tray app's own settings. Null when there is no tray app to have any. */
  trayPrefs?(): Promise<TrayPrefs | null>
  setTrayAppPref?(patch: Record<string, unknown>): Promise<TrayPrefs | null>
  setTrayDockPref?(patch: Record<string, unknown>): Promise<TrayPrefs | null>
  setLaunchAtLogin?(enabled: boolean): Promise<TrayPrefs | null>
  /** The macOS menubar app. Optional so a preload that predates the card degrades to
   *  "not supported" rather than throwing. */
  macMenubarStatus?(): Promise<MacMenubarStatus>
  macMenubarInstall?(): Promise<MacMenubarInstall>
  macMenubarOpen?(): Promise<MacMenubarStatus>
  macMenubarSetDock?(enabled: boolean): Promise<MacMenubarStatus>
  macMenubarSettings?(): Promise<MacMenubarInstall>
  macMenubarQuit?(): Promise<MacMenubarInstall>
  macMenubarUninstall?(): Promise<MacMenubarInstall>
  /** Named steps of a running install: Downloading, Verifying, Installing, Starting. */
  onMacMenubarProgress?(cb: (phase: string) => void): () => void
  // Plugin management
  pluginList(): Promise<unknown>
  pluginInfo(name: string): Promise<unknown>
  pluginAdd(source: string): Promise<ActionResult>
  pluginRemove(name: string): Promise<ActionResult>
  pluginVerify(name: string): Promise<ActionResult>
  // Sync auto
  syncAutoStatus(): Promise<unknown>
  syncAutoEnable(cadence: string, attribution: boolean, accept: boolean): Promise<unknown>
  syncAutoDisable(): Promise<ActionResult>
}
