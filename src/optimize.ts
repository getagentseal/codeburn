import chalk from 'chalk'
import stripAnsi from 'strip-ansi'
import { createHash } from 'crypto'
import { readdir, stat } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'

import { isReadShapedBashCommand } from './bash-utils.js'
import { isBackgroundKey } from './claude-background.js'
import { CURSOR_IMPORT_KEY_PREFIX } from './cursor-import.js'
import { fileFacts, type FactsPass } from './scan-facts.js'
import { EDIT_TOOLS } from './classifier.js'
import { foldParsedLine, readSessionLines, readSessionFileSync } from './fs-utils.js'
import { discoverAllSessions, providerDisplayName } from './providers/index.js'
import { parseJsonlLine, shouldSkipLine } from './parser.js'
import type { DateRange, ParsedApiCall, ProjectSummary, SessionSummary } from './types.js'
import { billableOutputTokens, cacheWriteCostPerToken, calculateCost, getModelCosts, getShortModelName, hasNoPrice, pricingModelAt, type ModelCosts } from './models.js'
import { formatCost } from './currency.js'
import { formatTokens } from './format.js'
import { detectCacheExpiryReload } from './optimize-cache-expiry-reload.js'
import { detectOneHourCacheUnused } from './optimize-one-hour-cache.js'
import { applyModelCommand, recommendModelDefault, type ModelDefaultRecommendation } from './act/model-defaults.js'
import { wrapLines } from './text-table.js'
import { appliedFixGlyph, formatAppliedFix, type AppliedFix } from './act/types.js'
import { isUserStartedSession, userStartedProjects } from './session-population.js'
import { cut } from './terminal/draw/text.js'
import { countSessions, sessionTool, sessionBillableOutputTokens, transcriptName } from './session-output.js'
import { sessionLines } from './listed-sessions.js'
import { aggregateSessions, sessionCacheHitPercent, sessionDisplayName, sessionProjectLabel } from './sessions-report.js'
import { aggregateFileChurn, coachingNotesOf, type ReworkedFile } from './workflow-insights.js'

// ============================================================================
// Display constants
// ============================================================================

const ORANGE = '#FF8C42'
const DIM = '#666666'
const GOLD = '#FFD700'
const CYAN = '#5BF5E0'
const GREEN = '#5BF5A0'
const RED = '#F55B5B'

// ============================================================================
// Token estimation constants
// ============================================================================

export const AVG_TOKENS_PER_READ = 600
export const TOKENS_PER_MCP_TOOL = 400
// A deferred MCP tool sits in the prompt as its name line only (measured
// median 32 chars), not its schema.
export const TOKENS_PER_DEFERRED_MCP_TOOL = 9
export const TOOLS_PER_MCP_SERVER = 5
export const TOKENS_PER_AGENT_DEF = 80
export const TOKENS_PER_SKILL_DEF = 80
export const TOKENS_PER_COMMAND_DEF = 60
const CLAUDEMD_TOKENS_PER_LINE = 13
const BASH_TOKENS_PER_CHAR = 0.25

// ============================================================================
// Detector thresholds
// ============================================================================

const CLAUDEMD_HEALTHY_LINES = 200
const CLAUDEMD_HIGH_THRESHOLD_LINES = 400
const MIN_JUNK_READS_TO_FLAG = 3
const JUNK_READS_HIGH_THRESHOLD = 20
const JUNK_READS_MEDIUM_THRESHOLD = 5
const MIN_DUPLICATE_READS_TO_FLAG = 5
const DUPLICATE_READS_HIGH_THRESHOLD = 30
const DUPLICATE_READS_MEDIUM_THRESHOLD = 10
const MIN_EDITS_FOR_RATIO = 10
export const HEALTHY_READ_EDIT_RATIO = 4
const LOW_RATIO_HIGH_THRESHOLD = 2
const LOW_RATIO_MEDIUM_THRESHOLD = 3
const MIN_API_CALLS_FOR_CACHE = 10
const CACHE_EXCESS_HIGH_THRESHOLD = 15000
const UNUSED_MCP_HIGH_THRESHOLD = 3
// MCP tool coverage detector thresholds. A server only earns a finding when
// every condition holds: the inventory is large enough to matter, real-world
// usage is poor, and we observed it in enough sessions to trust the signal.
const MCP_COVERAGE_MIN_TOOLS = 10
const MCP_COVERAGE_MIN_SESSIONS = 2
const MCP_COVERAGE_LOW_THRESHOLD = 0.20
const MCP_COVERAGE_HIGH_IMPACT_TOKENS = 200_000
const MCP_PROFILE_MIN_PROJECTS = 3
const MCP_PROFILE_MIN_HOT_INVOCATIONS = 2
const MCP_PROFILE_HOT_INVOCATION_SHARE = 0.80
const MCP_PROFILE_MIN_COLD_LOADED_SESSIONS = 2
const MCP_PROFILE_HIGH_IMPACT_TOKENS = 200_000
const MCP_PROFILE_PREVIEW = 3
// Anthropic prices cache writes at 125% of base input and cache reads at
// roughly 10% of base input. We use these to keep overhead estimates honest:
// most MCP schema bytes live in the cached prefix and only get charged at
// the discount rate after the first turn of a session.
const CACHE_WRITE_MULTIPLIER = 1.25
const CACHE_READ_DISCOUNT = 0.10
const GHOST_AGENTS_HIGH_THRESHOLD = 5
const GHOST_AGENTS_MEDIUM_THRESHOLD = 2
const GHOST_SKILLS_HIGH_THRESHOLD = 10
const GHOST_SKILLS_MEDIUM_THRESHOLD = 5
const GHOST_COMMANDS_MEDIUM_THRESHOLD = 10
const MCP_NEW_CONFIG_GRACE_MS = 24 * 60 * 60 * 1000
const BASH_DEFAULT_LIMIT = 30000
const BASH_RECOMMENDED_LIMIT = 15000
const MIN_SESSIONS_FOR_OUTLIER = 3
// A project is still bootstrapping until it has twice the minimum sessions
// needed to evaluate outliers; below that, its peer average is too thin to
// distinguish founding work from waste.
const YOUNG_PROJECT_SESSION_LIMIT = 2 * MIN_SESSIONS_FOR_OUTLIER
const SESSION_OUTLIER_MULTIPLIER = 2
const MIN_SESSION_OUTLIER_COST_USD = 1
const SESSION_OUTLIER_PREVIEW = 5
const CONTEXT_BLOAT_MIN_INPUT_TOKENS = 75_000
const CONTEXT_BLOAT_MIN_RATIO = 25
const CONTEXT_BLOAT_TARGET_RATIO = 15
const CONTEXT_BLOAT_PREVIEW = 5
const CONTEXT_BLOAT_LOW_INPUT_TOKENS = 200_000
const CONTEXT_BLOAT_HIGH_INPUT_TOKENS = 500_000
const CONTEXT_BLOAT_LOW_MAX_CANDIDATES = 2
const CONTEXT_BLOAT_HIGH_MIN_CANDIDATES = 10
const CONTEXT_BLOAT_GROWTH_RATIO = 2
const CONTEXT_BLOAT_GROWTH_MAX_GAP_MS = 7 * 24 * 60 * 60 * 1000
const CONTEXT_BLOAT_RATIO_DISPLAY_CAP = 1000
const LOW_CACHE_HIT_TARGET_PERCENT = 80
const LOW_CACHE_HIT_MIN_INPUT_TOKENS = CONTEXT_BLOAT_MIN_INPUT_TOKENS
const LOW_CACHE_HIT_MIN_CALLS = 5
const LOW_CACHE_HIT_PREVIEW = 5
const WORTH_IT_MIN_COST_USD = 2
const PREMIUM_MIN_USD = 1
const PREMIUM_HIGH_USD = 20
const PREMIUM_MEDIUM_USD = 5
const WORTH_IT_NO_EDIT_MIN_COST_USD = 3
// A zero-edit session's full cost is an upper bound on recoverable waste, not
// a point estimate, so use a bounded fraction for honest savings numbers.
const WORTH_IT_NO_EDIT_RECOVERY_FRACTION = 0.5
const WORTH_IT_MIN_RETRIES = 3
const WORTH_IT_RETRY_WITH_EDIT_MIN_RETRIES = 2
const WORTH_IT_PREVIEW = 5
const WORTH_IT_LOW_MAX_CANDIDATES = 2
const WORTH_IT_LOW_MAX_TOTAL_COST_USD = 10
const WORTH_IT_HIGH_MIN_CANDIDATES = 10
const WORTH_IT_HIGH_TOTAL_COST_USD = 50
const CAPABILITY_RELIABILITY_MIN_EDIT_TURNS = 5
const CAPABILITY_RELIABILITY_MIN_RETRY_TURNS = 3
const CAPABILITY_RELIABILITY_MIN_RETRY_RATE = 0.50
const CAPABILITY_RELIABILITY_RECOVERY_FRACTION = 0.50
const CAPABILITY_RELIABILITY_PREVIEW = 5
const CAPABILITY_RELIABILITY_LOW_MAX_CANDIDATES = 1
const CAPABILITY_RELIABILITY_LOW_MAX_TOKENS = 50_000
const CAPABILITY_RELIABILITY_HIGH_MIN_CANDIDATES = 5
const CAPABILITY_RELIABILITY_HIGH_IMPACT_TOKENS = 200_000
// "mcp-deferral-gaps" finding family (#614): MCP tool schemas that sit in the
// prefix because tool search / deferral is off, overridden, or mistuned.
// Claude Code's tool search tool is literally named "ToolSearch"; seeing it
// invoked is direct transcript evidence that deferral was active.
const TOOL_SEARCH_TOOL_NAME = 'ToolSearch'
// Exported: the defer-enable / defer-threshold plan builders in
// src/act/plans.ts edit exactly this settings env key.
export const ENABLE_TOOL_SEARCH_VAR = 'ENABLE_TOOL_SEARCH'
const ANTHROPIC_BASE_URL_VAR = 'ANTHROPIC_BASE_URL'
const CLAUDE_CODE_USE_VERTEX_VAR = 'CLAUDE_CODE_USE_VERTEX'
// The only first-party API host. An unset ANTHROPIC_BASE_URL counts as
// first-party; any other host is an *unknown* proxy — deferral auto-disables
// there because most proxies don't forward tool_reference blocks, but we
// never claim the proxy is incapable, only unknown.
const FIRST_PARTY_API_HOST = 'api.anthropic.com'
// Claude Code changelog v2.1.7: "Enabled MCP tool search auto mode by
// default for all users." Sessions produced entirely by older versions
// could not have had deferral on without explicit opt-in.
const TOOL_SEARCH_DEFAULT_ON_VERSION = '2.1.7'
const DEFERRAL_OFF_MIN_MCP_SESSIONS = 2
const DEFERRAL_OFF_HIGH_IMPACT_TOKENS = 200_000
// Conservative: flag alwaysLoad servers only when strictly below one call
// per five sessions.
const ALWAYSLOAD_MAX_CALLS_PER_SESSION = 0.2
// Server-level alwaysLoad shipped in Claude Code v2.1.121; on older
// versions the key is inert and the server's tools defer normally, so the
// pin costs nothing there. Exported: the defer-alwaysload plan builder
// (src/act/plans.ts) gates on the same boundary against the INSTALLED
// version before offering to remove the pin.
export const ALWAYSLOAD_MIN_VERSION = '2.1.121'
const ALWAYSLOAD_HIGH_IMPACT_TOKENS = 200_000
// alwaysLoad blocks session startup on the server's connection, capped at 5s.
// Exported so the defer-alwaysload plan preview quotes the same cap.
export const ALWAYSLOAD_STARTUP_CAP_SECONDS = 5
// ENABLE_TOOL_SEARCH=auto:N defers only when defs exceed N% of the context
// window (default 10). Tuning advice is only worth emitting when the
// upfront-loaded defs are substantial.
const DEFER_THRESHOLD_CONTEXT_WINDOW_TOKENS = 200_000
const DEFER_THRESHOLD_DEFAULT_PERCENT = 10
// auto:N is documented for N 0-100; larger values clamp rather than reject
// so a nonsense override still gets tuning advice instead of silence.
const DEFER_THRESHOLD_MAX_PERCENT = 100
const DEFER_THRESHOLD_MIN_TOKENS_PER_SESSION = 5_000
const DEFER_THRESHOLD_MEDIUM_IMPACT_TOKENS = 200_000
// Idle compaction only fires once the context reaches this threshold, so a window at or below it blocks it: https://code.claude.com/docs/en/settings-reference.md#idlecompaction
const IDLE_COMPACT_DEFAULT_MIN_TOKENS = 200_000
const IDLE_COMPACT_FLOOR_TOKENS = 100_000
const IDLE_COMPACTION_MIN_VERSION = '2.1.290'
const AUTO_COMPACT_WINDOW_MAX_TOKENS = 1_000_000
const AUTO_COMPACT_WINDOW_VAR = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'
const IDLE_COMPACT_MIN_TOKENS_VAR = 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'
// "recurring-context": the same block opening session after session. 1.5 KB
// is roughly 400 tokens at BASH_TOKENS_PER_CHAR — below that a repeated
// opener costs too little to be worth a habit change, and five sessions is
// where "I keep pasting this" stops looking like coincidence.
const RECURRING_CONTEXT_MIN_CHARS = 1_500
const RECURRING_CONTEXT_MIN_SESSIONS = 5
const RECURRING_CONTEXT_NORMALIZE_SLACK = 4
const RECURRING_CONTEXT_PREVIEW = 3
const RECURRING_CONTEXT_PREVIEW_CHARS = 80
const RECURRING_CONTEXT_MEDIUM_IMPACT_TOKENS = 50_000
const RECURRING_CONTEXT_HIGH_IMPACT_TOKENS = 200_000

// ============================================================================
// Scoring constants
// ============================================================================

const HEALTH_WEIGHT_HIGH = 15
const HEALTH_WEIGHT_MEDIUM = 7
const HEALTH_WEIGHT_LOW = 3
const HEALTH_MAX_PENALTY = 80
const GRADE_A_MIN = 90
const GRADE_B_MIN = 75
const GRADE_C_MIN = 55
const GRADE_D_MIN = 30
// Rebalanced so a high-impact finding with zero observed tokens (e.g.
// detectGhostAgents firing on five files but tokensSaved=400) cannot
// outrank a medium-impact finding with many millions of tokens.
// Old: 0.7/0.3 → high+0 = 0.70, medium+1B = 0.65 (high+0 won).
// New: 0.5/0.5 → high+0 = 0.50, medium+1B = 0.75 (medium+1B wins).
// Token normalize lifted to 5M so the rank scales over a realistic range.
const URGENCY_IMPACT_WEIGHT = 0.5
const URGENCY_TOKEN_WEIGHT = 0.5
const URGENCY_TOKEN_NORMALIZE = 5_000_000

// ============================================================================
// File system constants
// ============================================================================

const MAX_IMPORT_DEPTH = 5
const IMPORT_PATTERN = /^@(\.\.?\/[^\s]+|\/[^\s]+)/gm
const COMMAND_PATTERN = /<command-name>([^<]+)<\/command-name>|(?:^|\s)\/([a-zA-Z][\w-]*)/gm

const JUNK_DIRS = [
  'node_modules', '.git', 'dist', 'build', '__pycache__', '.next',
  '.nuxt', '.output', 'coverage', '.cache', '.tsbuildinfo',
  '.venv', 'venv', '.svn', '.hg',
]
const JUNK_PATTERN = new RegExp(`/(?:${JUNK_DIRS.join('|')})/`)

const SHELL_PROFILES = ['.zshrc', '.bashrc', '.bash_profile', '.profile']

const TOP_ITEMS_PREVIEW = 3
const GHOST_NAMES_PREVIEW = 5
const GHOST_CLEANUP_COMMANDS_LIMIT = 10
const OPTIMIZE_TEXT_CAP = 2000
const OPTIMIZE_FIELD_CAP = 500

// ============================================================================
// Types
// ============================================================================

export type Impact = 'high' | 'medium' | 'low'
export type HealthGrade = 'A' | 'B' | 'C' | 'D' | 'F'

/// Where a paste-style suggestion belongs. Without this, users couldn't tell
/// whether a prompt should go into CLAUDE.md (permanent rule), be pasted at
/// the start of a future session (one-time constraint), be asked of Claude
/// in the current chat (one-time prompt), or be added to a shell config file.
/// Issue #277 — users were dropping one-time session openers into CLAUDE.md
/// permanently because the destination wasn't clearly stated.
export type PasteDestination =
  | 'claude-md'        // permanent project rule, append to CLAUDE.md
  | 'session-opener'   // one-time paste at the start of a NEW session
  | 'prompt'           // one-time ask in the current Claude conversation
  | 'shell-config'     // append to ~/.zshrc / ~/.bashrc
  | 'manual'           // instructions the user carries out directly

/// Provider-scoped remediation nouns. Cross-provider detectors and both
/// render surfaces (CLI + TUI) share this so `--provider codex` cannot still
/// tell the user to ask Claude or edit CLAUDE.md. Claude / unset / `all`
/// keep the shipped CLAUDE.md copy. Only `codex` has a file CodeBurn already
/// names (`AGENTS.md` in the Codex parser); every other provider stays on
/// the generic "project instructions" rather than inventing a filename.
export type OptimizeRemediationCopy = {
  agent: string
  instructionFile: string
}

const REMEDIATION_INSTRUCTION_FILES: Record<string, string> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
}

export function isDefaultClaudeProvider(provider?: string): boolean {
  return !provider || provider === 'all' || provider === 'claude'
}

export function optimizeRemediationCopy(provider?: string): OptimizeRemediationCopy {
  const key = !provider || provider === 'all' ? 'claude' : provider.toLowerCase()
  return {
    agent: providerDisplayName(key),
    instructionFile: REMEDIATION_INSTRUCTION_FILES[key] ?? 'project instructions',
  }
}

export function sessionOpenerLabel(copy: OptimizeRemediationCopy): string {
  return `Paste at the start of your NEXT expensive thread (one-time, do not add to ${copy.instructionFile}):`
}

export function askAgentLabel(copy: OptimizeRemediationCopy, rest: string): string {
  return `Ask ${copy.agent} to ${rest}:`
}

export function optimizePasteHeader(destination: PasteDestination | undefined, copy: OptimizeRemediationCopy): string {
  switch (destination) {
    case 'claude-md':      return `Suggested ${copy.instructionFile} addition (permanent rule)`
    case 'session-opener': return `One-time session opener (do NOT add to ${copy.instructionFile})`
    case 'prompt':         return `Ask ${copy.agent} in the current session`
    case 'shell-config':   return 'Add to your shell config'
    case 'manual':         return 'Manual action'
    default:               return 'Suggested action'
  }
}

/// Exact pre-#1049 TUI strings for unset/`all`/`claude`. Non-Claude providers
/// reuse the CLI header table so the two surfaces cannot drift on new copy.
export function optimizeTuiPasteHeader(destination: PasteDestination | undefined, provider?: string): string {
  if (isDefaultClaudeProvider(provider)) {
    switch (destination) {
      case 'claude-md':      return '── Suggested CLAUDE.md addition (permanent rule) '.padEnd(64, '─')
      case 'session-opener': return '── One-time session opener (do not add to CLAUDE.md) '.padEnd(64, '─')
      case 'prompt':         return '── Ask Claude in the current session '.padEnd(64, '─')
      case 'shell-config':   return '── Add to your shell config '.padEnd(64, '─')
      case 'manual':         return '── Manual action '.padEnd(64, '─')
      default:               return '── Suggested action '.padEnd(64, '─')
    }
  }
  return `── ${optimizePasteHeader(destination, optimizeRemediationCopy(provider))} `.padEnd(64, '─')
}

export function optimizeEmptyScanLines(provider?: string): [string, string, string] {
  if (isDefaultClaudeProvider(provider)) {
    return [
      'CodeBurn optimize scans your Claude Code sessions and config for',
      'token waste: junk directory reads, duplicate file reads, unused',
      'agents/skills/MCP servers, bloated CLAUDE.md, and more.',
    ]
  }
  const copy = optimizeRemediationCopy(provider)
  // scanSessions is Claude-only. Naming the provider's instruction file here
  // would claim a scan that did not run (Health A / 100 under --provider
  // codex with every listed detector claudeOnly-disabled).
  return [
    `Session-scan detectors do not cover ${copy.agent} yet.`,
    'junk directory reads, duplicate file reads, unused agents/skills/MCP,',
    'and bloated instruction files currently scan Claude Code only.',
  ]
}

export type WasteAction =
  | { type: 'paste'; label: string; text: string; destination?: PasteDestination }
  | { type: 'command'; label: string; text: string }
  | { type: 'file-content'; label: string; path: string; content: string }

export type Trend = 'active' | 'improving'

// Stable, kebab-case identifier per detector. Used to route findings to
// appliable plans (src/act/plans.ts) and for the `--only` filter, so these
// strings must not change once shipped.
export type FindingId =
  | 'read-edit-ratio'
  | 'build-folder-reads'
  | 'redundant-rereads'
  | 'warmup-heavy'
  | 'unused-mcp'
  | 'mcp-low-coverage'
  | 'mcp-project-scope'
  | 'mcp-deferral-off'
  | 'mcp-alwaysload-hygiene'
  | 'mcp-defer-threshold'
  | 'retry-heavy-capabilities'
  | 'low-worth-sessions'
  | 'context-heavy-sessions'
  | 'cost-outliers'
  | 'low-cache-hit-sessions'
  | 'one-hour-cache-unused'
  | 'cache-expiry-reload'
  | 'claude-md-too-long'
  | 'bash-output-cap'
  | 'unused-agents'
  | 'unused-skills'
  | 'unused-commands'
  | 'recurring-context'
  | 'fast-mode-background'
  | 'long-context-premium'
  | 'idle-compaction-blocked'

/// How a finding is meant to be acted on:
/// - `fix`   CodeBurn can write the change itself (`codeburn optimize --apply`)
/// - `nudge` behavioural, the user changes a habit
/// - `keep`  informational; the cost may well be justified
export type FindingClass = 'fix' | 'nudge' | 'keep'

/// Where a finding's `tokensSaved` number comes from:
/// - `measured`  summed from provider-counted usage on the parsed calls
/// - `estimated` a schema/heuristic model (per-tool sizes, recovery fractions)
/// A detector that mixes the two counts as `estimated`.
export type FindingBasis = 'measured' | 'estimated'

/// Static class per finding id. `fix` entries are exactly the ids `buildPlan`
/// (src/act/plans.ts) routes to a plan builder; tests assert the two lists
/// stay equal. Instances that lack the payload their builder needs fall back
/// to `nudge` via `findingClass`.
export const FINDING_CLASS: Record<FindingId, FindingClass> = {
  'read-edit-ratio': 'fix',          // CLAUDE.md rule block
  'build-folder-reads': 'fix',       // CLAUDE.md rule block
  'redundant-rereads': 'nudge',
  'warmup-heavy': 'nudge',
  'unused-mcp': 'fix',
  'mcp-low-coverage': 'fix',
  'mcp-project-scope': 'fix',
  'mcp-deferral-off': 'fix',
  'mcp-alwaysload-hygiene': 'fix',
  'mcp-defer-threshold': 'fix',
  'retry-heavy-capabilities': 'nudge',
  'low-worth-sessions': 'nudge',
  'context-heavy-sessions': 'keep',  // context-heavy work is often load-bearing
  'cost-outliers': 'nudge',
  'low-cache-hit-sessions': 'nudge',
  'one-hour-cache-unused': 'nudge',
  'cache-expiry-reload': 'nudge',
  'claude-md-too-long': 'nudge',     // trimming is a judgement call, not a rule block
  'bash-output-cap': 'fix',
  'unused-agents': 'fix',
  'unused-skills': 'fix',
  'unused-commands': 'fix',
  'recurring-context': 'nudge',
  'fast-mode-background': 'nudge',  // some runs pay for speed on purpose
  'long-context-premium': 'keep',   // the context may be needed
  'idle-compaction-blocked': 'nudge',
}

/// Ids whose plan is built from the `apply` payload: without it the plan
/// builder returns null, so the finding is only a nudge.
const CLASS_NEEDS_APPLY: ReadonlySet<FindingId> = new Set<FindingId>([
  'unused-mcp',
  'mcp-low-coverage',
  'mcp-project-scope',
  'mcp-deferral-off',
  'mcp-alwaysload-hygiene',
  'mcp-defer-threshold',
  'unused-agents',
  'unused-skills',
  'unused-commands',
])

/// Static basis per finding id. Only the two session-level detectors sum
/// provider-counted tokens end to end; everything else multiplies a modelled
/// per-unit size or a recovery fraction.
export const FINDING_BASIS: Record<FindingId, FindingBasis> = {
  'read-edit-ratio': 'estimated',          // reads x AVG_TOKENS_PER_READ
  'build-folder-reads': 'estimated',       // reads x AVG_TOKENS_PER_READ
  'redundant-rereads': 'estimated',        // reads x AVG_TOKENS_PER_READ
  'warmup-heavy': 'estimated',             // observed median minus a modelled baseline
  'unused-mcp': 'estimated',               // tools x TOKENS_PER_MCP_TOOL x sessions
  'mcp-low-coverage': 'estimated',         // schema-size model, only capped by observed cache tokens
  'mcp-project-scope': 'estimated',        // same schema-size model
  'mcp-deferral-off': 'estimated',         // schema-size model x affected sessions
  'mcp-alwaysload-hygiene': 'estimated',   // tools x TOKENS_PER_MCP_TOOL x loaded sessions
  'mcp-defer-threshold': 'estimated',      // definition-size model x sessions
  'retry-heavy-capabilities': 'estimated', // real turn tokens x recovery fraction
  'low-worth-sessions': 'estimated',       // real session tokens x recovery fraction
  'context-heavy-sessions': 'measured',    // counted input/cache tokens above the target ratio
  'cost-outliers': 'measured',             // counted session tokens above the peer average
  'low-cache-hit-sessions': 'estimated',   // counted tokens below the target hit ratio x read discount
  'one-hour-cache-unused': 'measured',     // counted one-hour write tokens x their own 60% premium
  'cache-expiry-reload': 'measured',       // counted cache-write tokens re-written after cache expiry
  'claude-md-too-long': 'estimated',       // lines x CLAUDEMD_TOKENS_PER_LINE
  'bash-output-cap': 'estimated',          // chars x BASH_TOKENS_PER_CHAR
  'unused-agents': 'estimated',            // count x TOKENS_PER_AGENT_DEF
  'unused-skills': 'estimated',            // count x TOKENS_PER_SKILL_DEF
  'unused-commands': 'estimated',          // count x TOKENS_PER_COMMAND_DEF
  // Provider usage is per API call: the first turn's input tokens mix the
  // system prompt, tool schemas and CLAUDE.md in with the pasted block, so
  // nothing counted isolates the block. Its size is modelled from its bytes.
  'recurring-context': 'estimated',        // block chars x BASH_TOKENS_PER_CHAR x repeats
  'fast-mode-background': 'measured',     // priced calls, fast minus standard
  'long-context-premium': 'measured',     // priced calls, tier minus base rates
  'idle-compaction-blocked': 'estimated',  // config conflict, no tokens counted
}

/// Scope label for a setting that lives in ~/.zshrc / ~/.bashrc. The MCP
/// deferral plans (defer-enable, defer-threshold) refuse to rewrite an
/// override found there and report it instead; bash-output-cap does append
/// its own marker block to the shell rc.
export const SHELL_PROFILE_SCOPE = 'shell profile'

export function findingClass(f: WasteFinding): FindingClass {
  const base = FINDING_CLASS[f.id]
  if (base !== 'fix') return base
  if (CLASS_NEEDS_APPLY.has(f.id) && !f.apply) return 'nudge'
  const apply = f.apply
  if ((apply?.kind === 'defer-enable' || apply?.kind === 'defer-threshold') && apply.settingScope === SHELL_PROFILE_SCOPE) {
    return 'nudge'
  }
  // Of the deferral causes only these two have a plan; the rest are manual
  // advice (Vertex policy, an outdated Claude Code, an unverified proxy).
  if (apply?.kind === 'defer-enable' && apply.cause !== 'env-false' && apply.cause !== 'proxy-verified') return 'nudge'
  return 'fix'
}

export function findingBasis(f: WasteFinding): FindingBasis {
  return f.basis ?? FINDING_BASIS[f.id]
}

const CLASS_ORDER: Record<FindingClass, number> = { fix: 0, nudge: 1, keep: 2 }

export const CLASS_HEADERS: Record<FindingClass, string> = {
  fix: 'Fix now (apply-able)',
  nudge: 'Habits',
  keep: 'FYI',
}

export type ClassTotals = { tokensSaved: number; savingsUSD: number; count: number }

/// A finding's dollars for `tokens` of its `tokensSaved` (the whole finding by
/// default): its own `savingsUSD` scaled to that share, else the blended rate.
export function findingUSD(f: WasteFinding, costRate: number, tokens = f.tokensSaved): number {
  if (f.savingsUSD === undefined) return tokens * costRate
  if (tokens === f.tokensSaved) return f.savingsUSD
  return f.tokensSaved > 0 ? f.savingsUSD * (tokens / f.tokensSaved) : 0
}

/// What a session cost, zero on a free model. Undefined when nobody knows its price.
function knownCost({ totalCostUSD, turns }: SessionSummary): number | undefined {
  if (totalCostUSD > 0) return totalCostUSD
  const calls = turns.flatMap(turn => turn.assistantCalls)
  return calls.length > 0 && !calls.some(hasNoPrice) ? 0 : undefined
}

/// The blended rate can price a cheap session's tokens above all that session
/// cost. Its share then ends at its cost, and the finding is the sum of the shares.
export function capAtSessionCost(f: WasteFinding, projects: ProjectSummary[], costRate: number): WasteFinding {
  if (!f.sessions) return f
  const costs = new Map(projects.flatMap(p => p.sessions.map(s => [`${p.project}\0${s.sessionId}`, s] as const)))
  let capped = false
  const sessions = f.sessions.map(one => {
    const session = costs.get(`${one.project}\0${one.sessionId}`), cost = session && knownCost(session)
    const usd = one.usd ?? (one.tokens ?? 0) * costRate
    if (f.savingsUSD !== undefined || cost === undefined || usd <= cost) return { ...one, usd, cost }
    capped = true
    return { ...one, usd: cost, cost }
  })
  return { ...f, sessions, ...(capped ? { savingsUSD: sessions.reduce((sum, one) => sum + one.usd, 0) } : {}) }
}

/// What findings save together. Several can name the same session, which never saves more than it cost.
export function totalSavingsUSD(findings: WasteFinding[], costRate: number): number {
  const sessions = new Map<string, { usd: number; cost: number }>()
  for (const f of findings) for (const { project, sessionId, usd = 0, cost } of f.sessions ?? []) {
    if (cost === undefined) continue
    const key = `${project}\0${sessionId}`
    sessions.set(key, { cost, usd: (sessions.get(key)?.usd ?? 0) + usd })
  }
  return findings.reduce((sum, f) => sum + findingUSD(f, costRate), 0) - [...sessions.values()].reduce((sum, { usd, cost }) => sum + Math.max(0, usd - cost), 0)
}

export function classTotals(findings: WasteFinding[], costRate: number): Record<FindingClass, ClassTotals> {
  const totals: Record<FindingClass, ClassTotals> = {
    fix: { tokensSaved: 0, savingsUSD: 0, count: 0 },
    nudge: { tokensSaved: 0, savingsUSD: 0, count: 0 },
    keep: { tokensSaved: 0, savingsUSD: 0, count: 0 },
  }
  for (const f of findings) {
    const cls = findingClass(f)
    // A `fix` whose plan owns only part of its estimate (a mixed local +
    // claude.ai connector MCP finding) contributes only the apply-able
    // subset, so this subtotal and the "apply-able" headline never promise
    // what `--apply` cannot recover. The finding keeps the whole
    // opportunity in its own `tokensSaved`, so the fix subtotal can be
    // smaller than the findings listed under it.
    const tokens = cls === 'fix' ? f.applyTokensSaved ?? f.tokensSaved : f.tokensSaved
    const t = totals[cls]
    t.tokensSaved += tokens
    t.savingsUSD += findingUSD(f, costRate, tokens) - findingUSD(f, costRate)
    t.count++
  }
  // Each class for itself: a session named in two of them is in both.
  for (const cls of Object.keys(totals) as FindingClass[]) totals[cls].savingsUSD += totalSavingsUSD(findings.filter(f => findingClass(f) === cls), costRate)
  return totals
}

/// Group header with its own subtotal, shared by the CLI and the TUI so the
/// two never drift apart.
export function classHeaderLine(cls: FindingClass, totals: ClassTotals, costRate: number): string {
  const cost = costRate > 0 ? ` (~${formatCost(totals.savingsUSD)})` : ''
  const suffix = cls === 'fix' ? ' — codeburn optimize --apply' : ''
  const figure = totals.tokensSaved > 0 || totals.savingsUSD > 0 ? ` · ~${formatTokens(totals.tokensSaved)} tokens${cost}` : ''
  return `${CLASS_HEADERS[cls]}${figure} · ${totals.count} finding${totals.count === 1 ? '' : 's'}${suffix}`
}

// Cause taxonomy for defer-enable plans (mcp-deferral-off findings).
// 'proxy-verified' is never produced by the detector today: it is reserved
// for the #614 part-3 proxy verifier, which upgrades 'proxy-unknown' once a
// proxy provably forwards tool_reference blocks. The plan layer already
// accepts it and produces a real ENABLE_TOOL_SEARCH=true plan for it.
export type DeferEnableCause = 'env-false' | 'proxy-unknown' | 'proxy-verified' | 'vertex' | 'old-version'

// Machine-readable payload the apply layer needs but the human-facing `fix`
// text can't carry losslessly (full lists, per-server keeper paths). Only set
// on findings that have an appliable plan; absent otherwise.
export type FindingApply =
  | { kind: 'mcp-remove'; servers: string[] }
  // keepProjects gain the entry; removeProjects (the cold projects) are the
  // only per-project containers a scoped removal may touch.
  | { kind: 'mcp-project-scope'; servers: Array<{ server: string; keepProjects: string[]; removeProjects: string[] }> }
  | { kind: 'archive'; names: string[] }
  // settingPath/settingScope name the config file carrying the setting the
  // cause refers to (the ENABLE_TOOL_SEARCH override for 'env-false', the
  // ANTHROPIC_BASE_URL for the proxy causes, CLAUDE_CODE_USE_VERTEX for
  // 'vertex'); 'old-version' carries none. value is the observed setting
  // value, quoted in plan descriptions.
  | { kind: 'defer-enable'; cause: DeferEnableCause; settingPath?: string; settingScope?: string; value?: string }
  // One entry per flagged server; paths are the exact config files whose
  // entry carries `"alwaysLoad": true` (union across readable scopes).
  | { kind: 'defer-alwaysload'; servers: Array<{ server: string; paths: string[] }> }
  // recommendedPercent is the tightest auto:N that still defers; when
  // removeOverride is set the defs already exceed the default threshold, so
  // deleting the override (restoring default auto) is the fix instead.
  | { kind: 'defer-threshold'; settingPath: string; settingScope: string; value: string; recommendedPercent: number; removeOverride: boolean }

export type WasteFinding = {
  id: FindingId
  title: string
  explanation: string
  impact: Impact
  tokensSaved: number
  /// Savings attributable to the automatic mutation when it covers only a
  /// subset of the finding. Omitted when `tokensSaved` already describes the
  /// whole apply action (or when the finding is manual-only).
  applyTokensSaved?: number
  /// Per-server shares from the same capped cost pass as `tokensSaved`.
  /// Internal apply/report consumers use this to price only targets that a
  /// concrete mutation plan can actually edit; JSON output remains stable.
  applyTokensSavedByServer?: Record<string, number>
  /// Additional by-hand action retained when `fix` is an executable local
  /// command (for example, connector guidance beside a local MCP removal).
  /// Internal apply UI metadata; the stable optimize JSON mapper omits it.
  manualFollowUp?: { label: string; text: string }
  /// Dollars priced from the calls the finding points at (their own model
  /// rates or real cost). Absent: `tokensSaved` at the blended `costRate`.
  /// Read through `findingUSD`.
  savingsUSD?: number
  /// The sessions the finding was made in, each with its share: `usd` when
  /// `savingsUSD` is set, else `tokens` of `tokensSaved`. `capAtSessionCost`
  /// adds `usd` to all of them, and the `cost` of the session where it is known.
  sessions?: Array<{ project: string; sessionId: string; usd?: number; tokens?: number; cost?: number }>
  fix: WasteAction
  trend?: Trend
  apply?: FindingApply
  /// Set only when a detector's basis varies per run (see detectSessionOutliers);
  /// otherwise `FINDING_BASIS[id]` applies. Read through `findingBasis`.
  basis?: FindingBasis
}

export type OptimizeResult = {
  findings: WasteFinding[]
  costRate: number
  healthScore: number
  healthGrade: HealthGrade
  modelRecommendations?: ModelDefaultRecommendation[]
}

export type OptimizeJsonReport = {
  period: {
    label: string
    start: string | null
    end: string | null
  }
  summary: {
    healthScore: number
    healthGrade: HealthGrade
    findingCount: number
    periodCostUSD: number
    sessions: number
    calls: number
    potentialSavingsTokens: number
    potentialSavingsCostUSD: number
    potentialSavingsPercent: number | null
    costRateUSD: number
    /// Portion of `potentialSavingsCostUSD` coming from `measured`-basis
    /// findings. The total keeps its old meaning: measured plus estimated.
    measuredSavingsUSD: number
    /// Per-class subtotals; the three counts and token sums add up to
    /// `findingCount` and `potentialSavingsTokens`.
    byClass: Record<FindingClass, ClassTotals>
  }
  findings: Array<{
    id: FindingId
    title: string
    explanation: string
    severity: Impact
    trend: Trend | null
    tokensSaved: number
    estimatedSavingsUSD: number
    class: FindingClass
    basis: FindingBasis
    fix: WasteAction
    /// The sessions it was made in with each one's share, the biggest first (top 20 of `sessionCount`).
    sessions?: Array<{ project: string; sessionId: string; savingsUSD: number }>
    sessionCount?: number
  }>
  /// Files most reworked by edit-family calls, relative to project root (top 15).
  topReworkedFiles: ReworkedFile[]
  /// 1-3 templated one-liners keyed on the strongest workflow signals.
  coachingNotes: string[]
  modelRecommendations?: Array<ModelDefaultRecommendation>
  /// One entry per still-applied fix, re-measured on every run (see act/report.ts). Absent when that could not be read.
  appliedFixes?: Array<Omit<AppliedFix, 'ageDays' | 'note'>>
}

export type ToolCall = {
  name: string
  input: Record<string, unknown>
  sessionId: string
  project: string
  /// When the call happened. `recent` is derived from it against the scan's
  /// cutoff, so a scanned file can be reused across scans whose cutoffs differ.
  tsMs?: number
  recent?: boolean
  isSidechain?: boolean
}

export type ApiCallMeta = {
  cacheCreationTokens: number
  version: string
  sessionId?: string
  tsMs?: number
  recent?: boolean
}

/// One session's opening paste. `hash` groups sessions that open with the
/// same block; `chars` is the block's length, a floor for a block long
/// enough that the parser capped its text.
export type SessionOpener = {
  hash: string
  chars: number
  project: string
  preview: string
}

type ScanData = {
  toolCalls: ToolCall[]
  projectCwds: Set<string>
  apiCalls: ApiCallMeta[]
  commandNames: string[]
  openers: SessionOpener[]
}

// ============================================================================
// JSONL scanner
// ============================================================================

function cappedString(value: unknown, cap = OPTIMIZE_FIELD_CAP): string | undefined {
  return typeof value === 'string' ? value.slice(0, cap) : undefined
}

export function compactOptimizeInput(name: string, input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object') return {}
  const raw = input as Record<string, unknown>
  if (isReadTool(name)) {
    const filePath = cappedString(raw['file_path'], OPTIMIZE_TEXT_CAP)
    return filePath ? { file_path: filePath } : {}
  }
  // Only whether the command reads is ever asked of it, so that is all a call
  // keeps: the command text was most of what a scan held.
  if (BASH_TOOL_NAMES.has(name)) {
    const command = cappedString(raw['command'], OPTIMIZE_TEXT_CAP)
    return command && isReadShapedBashCommand(command) ? { readShaped: true } : {}
  }
  if (name === 'Agent' || name === 'Task') {
    const subagentType = cappedString(raw['subagent_type'])
    return subagentType ? { subagent_type: subagentType } : {}
  }
  if (name === 'Skill') {
    const skill = cappedString(raw['skill'])
    const skillName = cappedString(raw['name'])
    return {
      ...(skill ? { skill } : {}),
      ...(skillName ? { name: skillName } : {}),
    }
  }
  return {}
}

const FILE_READ_CONCURRENCY = 4
const RESULT_CACHE_TTL_MS = 60_000
const RECENT_WINDOW_HOURS = 48
const RECENT_WINDOW_MS = RECENT_WINDOW_HOURS * 60 * 60 * 1000
const DEFAULT_TREND_PERIOD_DAYS = 30
const DEFAULT_TREND_PERIOD_MS = DEFAULT_TREND_PERIOD_DAYS * 24 * 60 * 60 * 1000
const IMPROVING_THRESHOLD = 0.5

async function collectJsonlFiles(dirPath: string): Promise<string[]> {
  const files = await readdir(dirPath).catch(() => [])
  const result = files.filter(f => f.endsWith('.jsonl')).map(f => join(dirPath, f))
  for (const entry of files) {
    if (entry.endsWith('.jsonl')) continue
    const subPath = join(dirPath, entry, 'subagents')
    const subFiles = await readdir(subPath).catch(() => [])
    for (const sf of subFiles) {
      if (sf.endsWith('.jsonl')) result.push(join(subPath, sf))
    }
  }
  return result
}

/// Size and last write, the pair a scan memo keys on. Null when the file cannot
/// be stat'd, which is how the scan already treats a file it cannot read.
async function fileIdentity(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const s = await stat(filePath)
    return { size: s.size, mtimeMs: s.mtimeMs }
  } catch { return null }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let idx = 0
  async function next(): Promise<void> {
    while (idx < items.length) {
      const current = idx++
      await worker(items[current])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()))
}

type ScanFileResult = {
  calls: ToolCall[]
  cwds: string[]
  apiCalls: ApiCallMeta[]
  commandNames: string[]
  openers: SessionOpener[]
}

/// Whitespace-insensitive so the same block reflowed by a different paste
/// still groups, and ANSI-free so terminal output pasted twice matches.
function normalizeOpener(text: string): string {
  return stripAnsi(text).replace(/\s+/g, ' ').trim()
}

/// True when a program wrote this prompt rather than a person pasting it: an
/// SDK caller, or a parent agent writing a subagent's task. Either repeats by
/// design and has no home in CLAUDE.md. Both flags survive the parser's
/// large-line path, which is where generated prompts routinely land.
function isMachineWrittenPrompt(entry: Record<string, unknown>): boolean {
  return entry['promptSource'] === 'sdk' || entry['isSidechain'] === true
}

/// A session's opening block, or null when it is too small to matter or is
/// not a paste at all: system reminders carry CLAUDE.md and hook output,
/// slash command wrappers refer to a file that already exists. `chars` is a
/// floor: the parser caps the text of a very large user entry, so a huge
/// block is sized at that cap rather than its true length.
function toSessionOpener(text: string, project: string): SessionOpener | null {
  if (text.length < RECURRING_CONTEXT_MIN_CHARS) return null
  const head = text.trimStart()
  if (head.startsWith('<system-reminder>') || head.startsWith('<command-name>') || head.startsWith('<command-message>')) return null
  // Normalizing before the cap is what lets a re-flowed paste hash the same;
  // the pre-slice keeps the work per session bounded however long the block
  // is, with slack for whitespace that expands under re-flow.
  const normalized = normalizeOpener(text.slice(0, OPTIMIZE_TEXT_CAP * RECURRING_CONTEXT_NORMALIZE_SLACK))
    .slice(0, OPTIMIZE_TEXT_CAP)
  return {
    hash: createHash('sha1').update(normalized).digest('hex'),
    chars: text.length,
    project,
    preview: normalized.slice(0, RECURRING_CONTEXT_PREVIEW_CHARS),
  }
}

function inRange(timestamp: string | undefined, range: DateRange | undefined): boolean {
  if (!range) return true
  if (!timestamp) return false
  const ts = new Date(timestamp)
  return ts >= range.start && ts <= range.end
}

// An absent or unparseable timestamp is not recent: NaN >= cutoff is false.
function isRecentAt(tsMs: number | undefined, cutoff: number): boolean {
  return tsMs !== undefined && tsMs >= cutoff
}

export async function scanJsonlFile(
  filePath: string,
  project: string,
  dateRange: DateRange | undefined,
  recentCutoffMs = Date.now() - RECENT_WINDOW_MS,
): Promise<ScanFileResult> {
  const { record } = await scanFileRecord(filePath, project)
  return useProjection(projectRecord(record, dateRange), recentCutoffMs)
}

/// One file scanned once, independent of any query range: every item the
/// detectors can ask for, each carrying the instant it happened, plus the small
/// amount of state the line loop carried so a range filter can reproduce it.
///
/// The scan used to take the range with it - skipping lines below it, and
/// collecting only what fell inside - which meant one stored result per period
/// and three periods evicting each other. Scanning once and filtering per query
/// lets one entry serve every period.
type ScanFileRecord = {
  calls: ToolCall[]
  /// Consecutive lines naming the same cwd, with the instant of each.
  cwds: Array<{ value: string; tsMs: number[] }>
  apiCalls: Array<{ call: ApiCallMeta; versionIndex: number }>
  /// The version each line carried, in order, one entry per CHANGE of version:
  /// a run of lines repeating one version collapses to a single event whose
  /// anchor is the easiest of them to qualify (an unskippable line, else the
  /// latest timestamp), because whichever member of the run survives a range's
  /// skip threshold yields the same version string. Replayed per range, so a
  /// file that changed version partway through resolves exactly as a scan
  /// carrying that range would have.
  versionEvents: Array<{ version: string; anchor: string | null }>
  /// Each user entry that carried text: the slash commands it names, which is
  /// all of its text a detector reads, and its opening block when it is one.
  users: Array<{ tsMs: number; commands: string[]; opener: SessionOpener | null }>
  /// A line marking the file as a sidechain qualifies unless the range filter
  /// would have skipped it: `always` is one that can never be skipped, `maxTs`
  /// the latest timestamp among those that can.
  sidechainAlways: boolean
  sidechainMaxTs: string | null
}

/// What the line loop carries across lines, and therefore what a resumed read
/// has to be handed to continue where the last one stopped.
type ScanCarry = { version: string }
type ScanPass = { record: ScanFileRecord; carry: ScanCarry; offset: number }

const emptyCarry = (): ScanCarry => ({ version: '' })
const emptyRecord = (): ScanFileRecord => ({
  calls: [], cwds: [], apiCalls: [], users: [], versionEvents: [],
  sidechainAlways: false, sidechainMaxTs: null,
})

/// Can the range filter skip this line outright? Mirrors shouldSkipLine: only a
/// user or assistant line carrying a usable timestamp is ever skipped, and then
/// only for a threshold above it.
function skipTimestampOf(entry: Record<string, unknown>): string | null {
  const type = entry.type
  if (type !== 'user' && type !== 'assistant') return null
  const ts = entry.timestamp
  return typeof ts === 'string' && ts.length >= 10 ? ts : null
}

/// Where an earlier read of a file stopped, and what it had by then. The caller
/// proves the bytes below `fromOffset` have not changed before passing this.
type ScanResume = { fromOffset: number; carry: ScanCarry; into: ScanFileRecord }

/// The record of one file, filled entry by entry.
function recordNotes(filePath: string, project: string, resume?: ScanResume): { add: (entry: Record<string, unknown>) => void; pass: (offset: number) => ScanPass } {
  const record = resume?.into ?? emptyRecord()
  const carry = resume ? { ...resume.carry } : emptyCarry()
  const sessionId = basename(filePath, '.jsonl')
  const add = (entry: Record<string, unknown>): void => {
    const skipTs = skipTimestampOf(entry)

    if (entry.isSidechain === true) {
      if (skipTs === null) record.sidechainAlways = true
      else if (record.sidechainMaxTs === null || skipTs > record.sidechainMaxTs) record.sidechainMaxTs = skipTs
    }

    if (entry.version && typeof entry.version === 'string') {
      const last = record.versionEvents[record.versionEvents.length - 1]
      if (last && last.version === entry.version) {
        // Same version again: keep whichever of the run a range is likeliest to
        // still see - an unskippable line beats any timestamp, otherwise the
        // latest one.
        if (skipTs === null) last.anchor = null
        else if (last.anchor !== null && skipTs > last.anchor) last.anchor = skipTs
      } else {
        record.versionEvents.push({ version: entry.version, anchor: skipTs })
      }
      carry.version = entry.version
    }

    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : undefined
    const tsMs = ts === undefined ? Number.NaN : Date.parse(ts)

    if (entry.cwd && typeof entry.cwd === 'string') {
      const run = record.cwds[record.cwds.length - 1]
      if (run && run.value === entry.cwd) run.tsMs.push(tsMs)
      else record.cwds.push({ value: entry.cwd, tsMs: [tsMs] })
    }

    if (entry.type === 'user') {
      const msg = entry.message as Record<string, unknown> | undefined
      const msgContent = msg?.content
      const messages: string[] = []
      let opener: SessionOpener | null = null
      let sawText = false
      if (typeof msgContent === 'string') {
        messages.push(msgContent.slice(0, OPTIMIZE_TEXT_CAP))
        sawText = true
        opener = isMachineWrittenPrompt(entry) ? null : toSessionOpener(msgContent, project)
      } else if (Array.isArray(msgContent)) {
        let remaining = OPTIMIZE_TEXT_CAP
        for (const block of msgContent) {
          if (remaining <= 0) break
          if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
            const text = block.text.slice(0, remaining)
            messages.push(text)
            remaining -= text.length
            if (!sawText) {
              sawText = true
              opener = isMachineWrittenPrompt(entry) ? null : toSessionOpener(block.text, project)
            }
          }
        }
      }
      // An entry with no text at all is not recorded: the opening block is the
      // first user message that carries text, and this one never claims it.
      if (messages.length > 0) record.users.push({ tsMs, commands: messages.flatMap(commandNames), opener })
      return
    }

    if (entry.type !== 'assistant') return

    const msg = entry.message as Record<string, unknown> | undefined
    const usage = msg?.usage as Record<string, unknown> | undefined
    if (usage) {
      const cacheCreate = (usage.cache_creation_input_tokens as number) ?? 0
      if (cacheCreate > 0) {
        record.apiCalls.push({
          call: { cacheCreationTokens: cacheCreate, version: carry.version, sessionId, tsMs },
          versionIndex: record.versionEvents.length,
        })
      }
    }

    const blocks = msg?.content
    if (!Array.isArray(blocks)) return

    for (const block of blocks) {
      if (block?.type !== 'tool_use') continue
      const name = typeof block.name === 'string' ? block.name : ''
      record.calls.push({
        name,
        input: compactOptimizeInput(name, block.input),
        sessionId,
        project,
        tsMs,
      })
    }
  }
  return { add, pass: offset => ({ record, carry, offset }) }
}

/// Notes a transcript while it is read for something else, for `keepFacts`.
export function optimizeNotes(filePath: string, project: string): { add: (entry: Record<string, unknown>) => void; pass: (offset: number) => FactsPass<unknown> } {
  const notes = recordNotes(filePath, project)
  return { add: notes.add, pass: offset => storeScan(project, notes.pass(offset)) }
}

async function scanFileRecord(filePath: string, project: string, resume?: ScanResume): Promise<ScanPass> {
  const notes = recordNotes(filePath, project, resume)
  // Tracks the byte after the last line folded, where the next read resumes
  // (see foldParsedLine for a last line still missing its newline).
  const tracker: { lastCompleteLineOffset: number; unterminatedLineEnd?: number } = { lastCompleteLineOffset: resume?.fromOffset ?? 0 }
  const lines = readSessionLines(filePath, undefined, {
    largeLineAsBuffer: true,
    byteOffsetTracker: tracker,
    ...(resume ? { startByteOffset: resume.fromOffset } : {}),
  })
  for await (const line of lines) {
    if (typeof line === 'string' && !line.trim()) continue
    if (Buffer.isBuffer(line) && line.length === 0) continue
    const parsed = parseJsonlLine(line)
    if (parsed && foldParsedLine(tracker, parsed)) notes.add(parsed as Record<string, unknown>)
  }
  return notes.pass(tracker.lastCompleteLineOffset)
}

/// One range's view of a scanned file: the items it selected, held by
/// reference, plus the two values that depend on the range and are therefore
/// stamped onto those items each time the view is used. Keeping the selection
/// means a repeat of the same period walks what it returns rather than the
/// whole file; re-stamping means two periods can share the items safely,
/// because a request always stamps its own view before anything reads it.
type ScanProjection = { result: ScanFileResult; sidechain: boolean; versions: string[] }

function useProjection(projection: ScanProjection, recentCutoffMs: number): ScanFileResult {
  // One pass for all three range-or-clock derived stamps. Walking the selected
  // items twice - once to place the range's verdicts, once for recency - was
  // the larger half of what a warm scan cost.
  for (const call of projection.result.calls) {
    call.isSidechain = projection.sidechain
    call.recent = isRecentAt(call.tsMs, recentCutoffMs)
  }
  const apiCalls = projection.result.apiCalls
  for (let i = 0; i < apiCalls.length; i++) {
    const call = apiCalls[i]!
    call.version = projection.versions[i]!
    call.recent = isRecentAt(call.tsMs, recentCutoffMs)
  }
  return projection.result
}

/// Narrow one scanned file to a query range, reproducing exactly what a scan
/// that had carried the range would have collected: the same items, the same
/// order, the same carried version and sidechain verdict.
function projectRecord(record: ScanFileRecord, dateRange: DateRange | undefined): ScanProjection {
  // No range means everything, exactly as the range test did; with a range, an
  // absent or unparseable instant is NaN and compares false, as it did.
  const startMs = dateRange ? dateRange.start.getTime() : 0
  const endMs = dateRange ? dateRange.end.getTime() : 0
  const within = dateRange
    ? (tsMs: number): boolean => tsMs >= startMs && tsMs <= endMs
    : (): boolean => true
  // The threshold the line-level skip used, as the same ISO string it compared.
  const threshold = dateRange ? new Date(dateRange.start.getTime() - 86_400_000).toISOString() : null
  const qualifies = (skipTs: string | null): boolean =>
    threshold === null || skipTs === null || skipTs >= threshold
  const isSidechain = record.sidechainAlways || (record.sidechainMaxTs !== null && qualifies(record.sidechainMaxTs))

  // Stamped in place rather than copied, on the same terms as the recency flag
  // below: the record is owned by one serialized request at a time, and every
  // reader of these objects is downstream of this projection. Copying each call
  // instead cost more per request than re-reading the file had.
  const calls: ToolCall[] = []
  for (const call of record.calls) {
    if (!within(call.tsMs!)) continue
    calls.push(call)
  }
  const cwds: string[] = []
  for (const run of record.cwds) for (const tsMs of run.tsMs) if (within(tsMs)) cwds.push(run.value)
  const apiCalls: ApiCallMeta[] = []
  // The version a call carried is the last version line before it that the
  // range's own skip threshold would have left in place. Resolved for every
  // position once, in one forward pass, rather than walked back per call: a
  // range that skips every version line in a file would otherwise re-walk the
  // whole list for each of that file's calls.
  const versionBefore: string[] = new Array(record.versionEvents.length + 1)
  versionBefore[0] = ''
  for (let i = 0; i < record.versionEvents.length; i++) {
    const event = record.versionEvents[i]!
    versionBefore[i + 1] = qualifies(event.anchor) ? event.version : versionBefore[i]!
  }
  const versions: string[] = []
  for (const entry of record.apiCalls) {
    if (!within(entry.call.tsMs!)) continue
    versions.push(versionBefore[entry.versionIndex]!)
    apiCalls.push(entry.call)
  }
  const commandNamesInRange: string[] = []
  const openers: SessionOpener[] = []
  let sawUserText = false
  for (const user of record.users) {
    if (!within(user.tsMs)) continue
    for (const name of user.commands) commandNamesInRange.push(name)
    if (!sawUserText) {
      sawUserText = true
      if (user.opener) openers.push(user.opener)
    }
  }
  return { result: { calls, cwds, apiCalls, commandNames: commandNamesInRange, openers }, sidechain: isSidechain, versions }
}

// The session scan reads Claude Code transcripts only, so a `--provider` that
// excludes Claude leaves nothing for it to do. Callers must also skip the
// detectors it feeds (see `claudeOnly` in scanAndDetect) — the empty scan
// returned here is an absence of measurement, not a measurement of absence.
export function providerCoversClaude(provider?: string): boolean {
  return !provider || provider === 'all' || provider === 'claude'
}

// Session files a resident process (codeburn serve) has already scanned for the
// optimize detectors, keyed by the file's identity and the range it was scanned
// for. The scan re-read every Claude transcript overlapping the period on every
// request - about six of the seven seconds a desktop period switch cost - while
// all but the handful of files written since the last request produce exactly
// the same result. An unchanged file is served as it is; any other comes from
// the stored record (scan-facts.ts), which reads only what a file appended since
// it was stored, so a live transcript does not cost its whole length on every
// request, and a new process does not re-read the corpus. The recency flag is stamped
// afterwards, so a kept result is not pinned to the cutoff it was first scanned
// under. Bounded by bytes with age and least-recently-used eviction, like the
// shard memo.
// Held heap, not text: measured against a live heap on a 7GB corpus, the
// objects a scanned file retains cost about 1.8x the text they carry, so a
// budget counted in text alone lets the memo grow past the resident-set guard -
// which then drops every memo and hands the next request a cold scan.
const SCAN_RETAINED_FACTOR = 1.8
const CALL_SAMPLE_STRIDE = 16
// The desktop rotates through six named periods; holding a selection for each
// of them per file is references only, and past that the oldest is dropped.
const MAX_PROJECTIONS_PER_FILE = 6
const SCAN_MEMO_MAX_BYTES = 160 * 1024 * 1024
const SCAN_MEMO_MAX_AGE_MS = 10 * 60 * 1000
type ScanMemoEntry = {
  record: ScanFileRecord
  // Least-recently-used order; `bytes` below counts these too.
  projections: Map<string, ScanProjection>
  size: number
  mtimeMs: number
  /// The record plus every selection currently held for it.
  bytes: number
  usedAt: number
}
const scanFileMemo = new Map<string, ScanMemoEntry>()
let scanFileMemoBytes = 0

export function clearScanFileMemo(): void {
  scanFileMemo.clear()
  scanFileMemoBytes = 0
}

export function scanFileMemoStats(): { entries: number; bytes: number } {
  return { entries: scanFileMemo.size, bytes: scanFileMemoBytes }
}

/// Drop entries unused past the age bound, then least-recently-used entries
/// until the byte budget holds. `now` is injected so the rule is testable.
export function evictScanFileMemo(now: number, maxBytes: number = SCAN_MEMO_MAX_BYTES): void {
  // The map is held in least-recently-used order - a hit reinserts its entry at
  // the back - so the oldest and the least recently used are the same walk from
  // the front, and it stops at the first entry that is both fresh and within
  // budget. Sorting the whole map per insertion instead made a scan whose
  // working set does not fit cost more than having no memo at all.
  for (const [key, entry] of scanFileMemo) {
    if (scanFileMemoBytes <= maxBytes && now - entry.usedAt <= SCAN_MEMO_MAX_AGE_MS) break
    scanFileMemo.delete(key)
    scanFileMemoBytes -= entry.bytes
  }
}

/// What one scanned file costs to keep, in held heap. Tool inputs are already
/// compacted by the scanner and user messages are capped, so the text they hold
/// plus a flat per-record overhead, scaled by the measured retention factor,
/// tracks the real footprint closely enough to bound it.
function scanResultBytes(record: ScanFileRecord): number {
  let bytes = record.apiCalls.length * 96
  for (const run of record.cwds) bytes += 80 + run.tsMs.length * 8
  // Sampled, not exhaustive: measuring every tool input meant serializing the
  // whole corpus on every scan, which cost more than the memo saved.
  let sampled = 0
  let sampledBytes = 0
  for (let i = 0; i < record.calls.length; i += CALL_SAMPLE_STRIDE) {
    sampledBytes += JSON.stringify(record.calls[i]!.input).length
    sampled++
  }
  const averageInput = sampled > 0 ? sampledBytes / sampled : 0
  bytes += record.calls.length * (128 + averageInput)
  for (const user of record.users) {
    bytes += 96
    for (const name of user.commands) bytes += name.length
    if (user.opener) bytes += user.opener.preview.length + 96
  }
  return Math.round(bytes * SCAN_RETAINED_FACTOR)
}

/// What one range's selection costs to keep: slots holding references, not the
/// items themselves, which is the whole reason a period can have its own.
function projectionBytes(projection: ScanProjection): number {
  const { calls, cwds, apiCalls, commandNames, openers } = projection.result
  const slots = calls.length + cwds.length + apiCalls.length + commandNames.length
    + openers.length + projection.versions.length
  return slots * 24
}

/// The view of a stored file for one range, built once and kept. Selections are
/// held least-recently-used, so a period the desktop has moved on from is the
/// one dropped; the record itself stays, and rebuilding a selection is a walk,
/// not a read.
function rangeProjection(entry: ScanMemoEntry, dateRange: DateRange | undefined, recentCutoffMs: number): ScanFileResult {
  const rangeKey = dateRange ? `${dateRange.start.getTime()}-${dateRange.end.getTime()}` : 'all'
  const existing = entry.projections.get(rangeKey)
  if (existing) {
    entry.projections.delete(rangeKey)
    entry.projections.set(rangeKey, existing)
    return useProjection(existing, recentCutoffMs)
  }
  const projection = projectRecord(entry.record, dateRange)
  while (entry.projections.size >= MAX_PROJECTIONS_PER_FILE) {
    const oldest = entry.projections.entries().next().value
    if (oldest === undefined) break
    entry.projections.delete(oldest[0])
    const freed = projectionBytes(oldest[1])
    entry.bytes -= freed
    scanFileMemoBytes -= freed
  }
  entry.projections.set(rangeKey, projection)
  const held = projectionBytes(projection)
  entry.bytes += held
  scanFileMemoBytes += held
  return useProjection(projection, recentCutoffMs)
}

/// The name a file's record is stored under.
export const OPTIMIZE = 'optimize'

/// The stored form of a file's record (scan-facts.ts). Per-call session and
/// project are the file's own, so they are not repeated; an instant that did not
/// parse is NaN in memory and null in JSON, so it is written as null and read
/// back as NaN, never as 0.
type StoredScan = {
  project: string
  carry: ScanCarry
  sidechainAlways: boolean
  sidechainMaxTs: string | null
  versionEvents: ScanFileRecord['versionEvents']
  calls: Array<[name: string, input: Record<string, unknown>, tsMs: number | null]>
  cwds: Array<[value: string, tsMs: Array<number | null>]>
  apiCalls: Array<[cacheCreationTokens: number, tsMs: number | null, versionIndex: number]>
  users: Array<[tsMs: number | null, commands: string[], opener: SessionOpener | null]>
}

const storedMs = (tsMs: number | undefined): number | null => tsMs === undefined || Number.isNaN(tsMs) ? null : tsMs
const loadedMs = (tsMs: number | null): number => tsMs === null ? Number.NaN : tsMs

function storeScan(project: string, pass: ScanPass): FactsPass<StoredScan> {
  const { record, carry } = pass
  return {
    offset: pass.offset,
    facts: {
      project,
      carry,
      sidechainAlways: record.sidechainAlways,
      sidechainMaxTs: record.sidechainMaxTs,
      versionEvents: record.versionEvents,
      calls: record.calls.map(c => [c.name, c.input, storedMs(c.tsMs)]),
      cwds: record.cwds.map(run => [run.value, run.tsMs.map(storedMs)]),
      apiCalls: record.apiCalls.map(a => [a.call.cacheCreationTokens, storedMs(a.call.tsMs), a.versionIndex]),
      users: record.users.map(u => [storedMs(u.tsMs), u.commands, u.opener]),
    },
  }
}

function loadScan(filePath: string, stored: StoredScan): { record: ScanFileRecord; carry: ScanCarry } {
  const sessionId = basename(filePath, '.jsonl')
  const { project } = stored
  return {
    carry: { ...stored.carry },
    record: {
      calls: stored.calls.map(([name, input, tsMs]) => ({ name, input, sessionId, project, tsMs: loadedMs(tsMs) })),
      cwds: stored.cwds.map(([value, tsMs]) => ({ value, tsMs: tsMs.map(loadedMs) })),
      apiCalls: stored.apiCalls.map(([cacheCreationTokens, tsMs, versionIndex]) => ({
        call: { cacheCreationTokens, version: '', sessionId, tsMs: loadedMs(tsMs) },
        versionIndex,
      })),
      versionEvents: stored.versionEvents.map(e => ({ ...e })),
      users: stored.users.map(([tsMs, commands, opener]) => ({ tsMs: loadedMs(tsMs), commands, opener })),
      sidechainAlways: stored.sidechainAlways,
      sidechainMaxTs: stored.sidechainMaxTs,
    },
  }
}

/// A file's record from the facts store, scanned (or resumed) only when the
/// stored one no longer matches the file. Always read back through the stored
/// form, so a record served from disk is the very one a fresh scan would use.
async function storedRecord(filePath: string, project: string): Promise<ScanFileRecord> {
  const stored = await fileFacts<StoredScan>(OPTIMIZE, filePath, async resume => {
    if (resume && resume.facts.project === project) {
      const { record, carry } = loadScan(filePath, resume.facts)
      return storeScan(project, await scanFileRecord(filePath, project, { fromOffset: resume.fromOffset, carry, into: record }))
    }
    return storeScan(project, await scanFileRecord(filePath, project))
  })
  if (stored.project !== project) return (await scanFileRecord(filePath, project)).record
  return loadScan(filePath, stored).record
}

export async function scanJsonlFileMemoized(
  filePath: string,
  project: string,
  dateRange: DateRange | undefined,
  identity: { size: number; mtimeMs: number } | null,
  recentCutoffMs: number = Date.now() - RECENT_WINDOW_MS,
): Promise<ScanFileResult> {
  if (identity === null) return useProjection(projectRecord((await scanFileRecord(filePath, project)).record, dateRange), recentCutoffMs)
  // No range in the key: the record is what the file holds, not what one period
  // asked of it, so one entry answers every period the desktop rotates through.
  const key = `${filePath}\0${project}`
  const now = Date.now()
  const hit = scanFileMemo.get(key)
  if (hit && hit.size === identity.size && hit.mtimeMs === identity.mtimeMs) {
    hit.usedAt = now
    scanFileMemo.delete(key)
    scanFileMemo.set(key, hit)
    return rangeProjection(hit, dateRange, recentCutoffMs)
  }
  if (hit) {
    scanFileMemo.delete(key)
    scanFileMemoBytes -= hit.bytes
  }

  const record = await storedRecord(filePath, project)
  const bytes = scanResultBytes(record)
  const entry: ScanMemoEntry = {
    record,
    projections: new Map(),
    size: identity.size,
    mtimeMs: identity.mtimeMs,
    bytes,
    usedAt: now,
  }
  scanFileMemo.set(key, entry)
  scanFileMemoBytes += bytes
  evictScanFileMemo(now)
  return rangeProjection(entry, dateRange, recentCutoffMs)
}

async function scanSessions(dateRange?: DateRange, provider?: string): Promise<ScanData> {
  if (!providerCoversClaude(provider)) {
    return { toolCalls: [], projectCwds: new Set(), apiCalls: [], commandNames: [], openers: [] }
  }
  const sources = await discoverAllSessions('claude')
  const allCalls: ToolCall[] = []
  const allCwds = new Set<string>()
  const allApiCalls: ApiCallMeta[] = []
  const allCommandNames: string[] = []
  const allOpeners: SessionOpener[] = []

  const tasks: Array<{ file: string; project: string; identity: { size: number; mtimeMs: number } | null }> = []
  for (const source of sources) {
    const files = await collectJsonlFiles(source.path)
    for (const file of files) {
      const identity = await fileIdentity(file)
      // A file that cannot be stat'd is still scanned, as it always was; it
      // just has no identity to memoize under.
      if (identity && dateRange && identity.mtimeMs < dateRange.start.getTime()) continue
      tasks.push({ file, project: source.project, identity })
    }
  }

  // One cutoff for the whole scan rather than one per file, so every detector
  // reads the same window and a memoized file is stamped with the same verdict
  // a freshly read one would get.
  const recentCutoffMs = Date.now() - RECENT_WINDOW_MS
  // Joined in discovery order, not in the order the reads finish: sums, ties in
  // the previews and which settings file wins all follow this order, so a join
  // by completion made two runs over the same files disagree.
  const results: ScanFileResult[] = new Array(tasks.length)
  await runWithConcurrency(tasks.map((task, slot) => ({ ...task, slot })), FILE_READ_CONCURRENCY, async ({ file, project, identity, slot }) => {
    results[slot] = await scanJsonlFileMemoized(file, project, dateRange, identity, recentCutoffMs)
  })
  for (const { calls, cwds, apiCalls, commandNames, openers } of results) {
    allCalls.push(...calls)
    for (const cwd of cwds) allCwds.add(cwd)
    allApiCalls.push(...apiCalls)
    allCommandNames.push(...commandNames)
    allOpeners.push(...openers)
  }

  return { toolCalls: allCalls, projectCwds: allCwds, apiCalls: allApiCalls, commandNames: allCommandNames, openers: allOpeners }
}

// ============================================================================
// Shared helpers
// ============================================================================

function readJsonFile(path: string): Record<string, unknown> | null {
  const raw = readSessionFileSync(path)
  if (raw === null) return null
  try { return JSON.parse(raw) } catch { return null }
}

function shortHomePath(absPath: string): string {
  const home = homedir()
  return absPath.startsWith(home) ? '~' + absPath.slice(home.length) : absPath
}

function isReadTool(name: string): boolean {
  return name === 'Read' || name === 'FileReadTool'
}

type McpConfigEntry = {
  normalized: string
  // Every config name that maps to this namespace: "a.b" and "a:b" both
  // become "a_b", but each is its own key a plan has to find.
  originals: string[]
  mtime: number
  // Config files where this server entry carries `"alwaysLoad": true`
  // (union across all readable scopes, so the hygiene fix can name every
  // file to edit). Server-level only: the per-tool "anthropic/alwaysLoad"
  // variant lives in tool _meta served by the MCP server at runtime and is
  // not observable in static config. Requires Claude Code v2.1.121+.
  alwaysLoadPaths: string[]
}

/// A server's name as Claude Code writes it into tool names (mcp__<name>__tool):
/// every character outside letters, digits, "_" and "-" becomes "_".
export function mcpNamespace(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_')
}

/// The server half of an mcp__<server>__<tool> name. Either half may contain
/// "__", so the longest known server namespace wins; an unknown server falls
/// back to the first segment, the way the parser keys its MCP breakdown.
/// With servers "a" and "a__b" both configured, mcp__a__b__c is ambiguous in
/// Claude Code's own encoding (it joins with "__" and escapes nothing).
export function mcpServerOf(toolName: string, known: Iterable<string>): string | undefined {
  const rest = toolName.slice('mcp__'.length)
  let best: string | undefined
  for (const ns of known) {
    if (rest.startsWith(ns + '__') && ns.length > (best?.length ?? 0)) best = ns
  }
  return best ?? toolName.split('__')[1]
}

// Claude Code does not read mcpServers from ~/.claude/settings*.json (user
// servers live in ~/.claude.json), and the remove plan never edits them.
export function loadMcpConfigs(projectCwds: Iterable<string>): Map<string, McpConfigEntry> {
  const servers = new Map<string, McpConfigEntry>()
  const configPaths: string[] = []
  for (const cwd of projectCwds) {
    configPaths.push(join(cwd, '.mcp.json'))
    configPaths.push(join(cwd, '.claude', 'settings.json'))
    configPaths.push(join(cwd, '.claude', 'settings.local.json'))
  }

  for (const p of configPaths) {
    if (!existsSync(p)) continue
    const config = readJsonFile(p)
    if (!config) continue
    let mtime = 0
    try { mtime = statSync(p).mtimeMs } catch {}
    const serversObj = (config.mcpServers ?? {}) as Record<string, unknown>
    for (const [name, rawEntry] of Object.entries(serversObj)) {
      const normalized = mcpNamespace(name)
      const existing = servers.get(normalized)
      if (!existing || existing.mtime < mtime) {
        servers.set(normalized, {
          normalized,
          originals: existing?.originals ?? [],
          mtime,
          alwaysLoadPaths: existing?.alwaysLoadPaths ?? [],
        })
      }
      const server = servers.get(normalized)!
      if (!server.originals.includes(name)) server.originals.push(name)
      const entry = rawEntry as Record<string, unknown> | null
      if (entry && typeof entry === 'object' && entry.alwaysLoad === true) {
        servers.get(normalized)!.alwaysLoadPaths.push(p)
      }
    }
  }
  return servers
}

/// Server names owned by readable local MCP config, normalized the way
/// transcript namespaces are (mcpNamespace). `loadMcpConfigs` covers
/// project settings and .mcp.json; `~/.claude.json` adds the top-level and
/// per-project `mcpServers` containers the remove plan also edits.
///
/// A `claude_ai_*` namespace listed here is a local server that happens to
/// carry the connector prefix, not a claude.ai connector. Config we cannot
/// read simply contributes no names, which leaves those namespaces on the
/// conservative connector path.
export function localMcpServerNames(projectCwds: Iterable<string>, homeDir = homedir()): Set<string> {
  const names = new Set(loadMcpConfigs(projectCwds).keys())
  const userJson = readJsonFile(join(homeDir, '.claude.json'))
  const projects = (userJson?.['projects'] ?? {}) as Record<string, { mcpServers?: unknown } | null>
  const containers = [userJson?.['mcpServers'], ...Object.values(projects).map(entry => entry?.mcpServers)]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    for (const name of Object.keys(container)) names.add(mcpNamespace(name))
  }
  return names
}

// ============================================================================
// Detectors
// ============================================================================

export function detectJunkReads(calls: ToolCall[], dateRange?: DateRange, pricing?: FindingPricing): WasteFinding | null {
  const dirCounts = new Map<string, number>()
  let totalJunkReads = 0
  let recentJunkReads = 0
  let savingsUSD = 0

  for (const call of calls) {
    if (!isReadTool(call.name)) continue
    const filePath = call.input.file_path as string | undefined
    if (!filePath || !JUNK_PATTERN.test(filePath)) continue
    totalJunkReads++
    if (call.recent) recentJunkReads++
    if (pricing) savingsUSD += sessionTokensUSD(pricing, call.sessionId, AVG_TOKENS_PER_READ, 'input')
    for (const dir of JUNK_DIRS) {
      if (filePath.includes(`/${dir}/`)) {
        dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1)
        break
      }
    }
  }

  if (totalJunkReads < MIN_JUNK_READS_TO_FLAG) return null

  const hasRecentActivity = calls.some(c => c.recent)
  const trend = sessionTrend(recentJunkReads, totalJunkReads, dateRange, hasRecentActivity)
  if (trend === 'resolved') return null

  const sorted = [...dirCounts.entries()].sort((a, b) => b[1] - a[1])
  const dirList = sorted.slice(0, TOP_ITEMS_PREVIEW).map(([d, n]) => `${d}/ (${n}x)`).join(', ')
  const tokensSaved = totalJunkReads * AVG_TOKENS_PER_READ

  const detected = sorted.map(([d]) => d)
  const commonDefaults = ['node_modules', '.git', 'dist', '__pycache__']
  const extras = commonDefaults.filter(d => !dirCounts.has(d)).slice(0, Math.max(0, 6 - detected.length))
  const dirsToAvoid = [...detected, ...extras].join(', ')

  return {
    id: 'build-folder-reads',
    title: 'Claude is reading build/dependency folders',
    explanation: `Claude read into ${dirList} (${totalJunkReads} reads). These are generated or dependency directories, not your code. Tell Claude in CLAUDE.md to avoid them.`,
    impact: totalJunkReads > JUNK_READS_HIGH_THRESHOLD ? 'high' : totalJunkReads > JUNK_READS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    ...(pricing ? { savingsUSD } : {}),
    fix: {
      type: 'paste',
      destination: 'claude-md',
      label: 'Append to your project CLAUDE.md:',
      text: `Do not read or search files under these directories unless I explicitly ask: ${dirsToAvoid}.`,
    },
    trend,
  }
}

export function detectDuplicateReads(calls: ToolCall[], dateRange?: DateRange, pricing?: FindingPricing): WasteFinding | null {
  // A sidechain re-reading what its parent read is not a repeat: a subagent
  // starts on a fresh context and has to read it. Junk reads and the
  // read:edit ratio keep the full call population - that waste is waste
  // whoever does it, and the CLAUDE.md rule they suggest binds subagents too.
  calls = calls.filter(call => call.isSidechain !== true)
  const sessionFiles = new Map<string, { sessionId: string; files: Map<string, { count: number; recent: number }> }>()

  for (const call of calls) {
    if (!isReadTool(call.name)) continue
    const filePath = call.input.file_path as string | undefined
    if (!filePath || JUNK_PATTERN.test(filePath)) continue
    const key = `${call.project}:${call.sessionId}`
    if (!sessionFiles.has(key)) sessionFiles.set(key, { sessionId: call.sessionId, files: new Map() })
    const fm = sessionFiles.get(key)!.files
    const entry = fm.get(filePath) ?? { count: 0, recent: 0 }
    entry.count++
    if (call.recent) entry.recent++
    fm.set(filePath, entry)
  }

  let totalDuplicates = 0
  let recentDuplicates = 0
  let savingsUSD = 0
  const fileDupes = new Map<string, number>()

  for (const { sessionId, files } of sessionFiles.values()) {
    for (const [file, entry] of files) {
      if (entry.count <= 1) continue
      const extra = entry.count - 1
      totalDuplicates += extra
      if (pricing) savingsUSD += sessionTokensUSD(pricing, sessionId, extra * AVG_TOKENS_PER_READ, 'input')
      if (entry.recent > 1) recentDuplicates += entry.recent - 1
      const name = basename(file)
      fileDupes.set(name, (fileDupes.get(name) ?? 0) + extra)
    }
  }

  if (totalDuplicates < MIN_DUPLICATE_READS_TO_FLAG) return null

  const hasRecentActivity = calls.some(c => c.recent)
  const trend = sessionTrend(recentDuplicates, totalDuplicates, dateRange, hasRecentActivity)
  if (trend === 'resolved') return null

  const worst = [...fileDupes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_ITEMS_PREVIEW)
    .map(([name, n]) => `${name} (${n + 1}x)`)
    .join(', ')

  const tokensSaved = totalDuplicates * AVG_TOKENS_PER_READ

  return {
    id: 'redundant-rereads',
    title: 'Claude is re-reading the same files',
    explanation: `${totalDuplicates} redundant re-reads across sessions. Top repeats: ${worst}. Each re-read loads the same content into context again.`,
    impact: totalDuplicates > DUPLICATE_READS_HIGH_THRESHOLD ? 'high' : totalDuplicates > DUPLICATE_READS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    ...(pricing ? { savingsUSD } : {}),
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: 'Point Claude at exact locations in your prompt, for example:',
      text: 'In <file> lines <start>-<end>, look at the <function> function.',
    },
    trend,
  }
}

/**
 * Per-server breakdown of MCP tool inventory vs invocations, computed from the
 * `mcpInventory` field captured by the Claude parser.
 *
 * Each session that loaded a server contributes its observed tool list to
 * the union for that server. Invocations come from the existing
 * `mcpBreakdown` per-call counts plus the parser's `call.tools` stream.
 */
export type McpServerCoverage = {
  server: string
  toolsAvailable: number
  toolsInvoked: number
  unusedTools: string[]
  invocations: number
  loadedSessions: number
  coverageRatio: number
}

type McpSchemaCostEstimate = {
  cacheWriteTokens: number
  cacheReadTokens: number
  effectiveInputTokens: number
}

type McpSchemaCostAttribution = McpSchemaCostEstimate & {
  byServer: Record<string, McpSchemaCostEstimate>
  usd: number
}

type McpUnusedToolsByServer = Record<string, number | readonly string[]>

/**
 * Aggregate MCP inventory and invocations across the projects in scope.
 *
 * Returns one entry per `mcp__<server>__*` namespace observed in any
 * session's `mcpInventory`. Counts of invocations come from
 * `session.mcpBreakdown` (per-server call totals already maintained by the
 * parser).
 */
export function aggregateMcpCoverage(projects: ProjectSummary[]): McpServerCoverage[] {
  type ServerAcc = {
    inventory: Set<string>
    invokedTools: Set<string>
    invocations: number
    loadedSessions: number
  }
  const servers = new Map<string, ServerAcc>()

  function getOrInit(server: string): ServerAcc {
    let acc = servers.get(server)
    if (!acc) {
      acc = { inventory: new Set(), invokedTools: new Set(), invocations: 0, loadedSessions: 0 }
      servers.set(server, acc)
    }
    return acc
  }

  for (const project of projects) {
    for (const session of project.sessions) {
      // Only sessions with an observed inventory count toward `loadedSessions`.
      // Pure invocation-only sessions (server seen via `call.mcpTools` or
      // `session.mcpBreakdown` without any matching `deferred_tools_delta`)
      // could otherwise satisfy the `MCP_COVERAGE_MIN_SESSIONS` threshold
      // without giving us evidence that the schema was actually loaded.
      const inventoriedServers = new Set<string>()
      const sessionInvoked = new Map<string, Set<string>>()

      // Inventory: union of tools observed available in this session.
      for (const fqn of session.mcpInventory ?? []) {
        const parts = fqn.split('__')
        if (parts.length < 3 || parts[0] !== 'mcp') continue
        const server = parts[1]
        if (!server) continue
        const tool = parts.slice(2).join('__')
        if (!tool) continue
        const acc = getOrInit(server)
        acc.inventory.add(fqn)
        inventoriedServers.add(server)
      }

      // Invoked tools: walk turns to collect per-tool invocations. We can't
      // get this from session.mcpBreakdown alone because that's keyed by
      // server, not tool.
      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          for (const fqn of call.mcpTools) {
            const parts = fqn.split('__')
            if (parts.length < 3 || parts[0] !== 'mcp') continue
            const server = parts[1]
            if (!server) continue
            let invoked = sessionInvoked.get(server)
            if (!invoked) {
              invoked = new Set()
              sessionInvoked.set(server, invoked)
            }
            invoked.add(fqn)
          }
        }
      }

      // Invocation totals: trust mcpBreakdown which was already aggregated
      // turn-by-turn, including any invocations the inventory pass missed.
      for (const [server, data] of Object.entries(session.mcpBreakdown)) {
        const acc = getOrInit(server)
        acc.invocations += data.calls
      }

      for (const [server, invoked] of sessionInvoked) {
        const acc = getOrInit(server)
        for (const fqn of invoked) acc.invokedTools.add(fqn)
      }

      for (const server of inventoriedServers) {
        getOrInit(server).loadedSessions += 1
      }
    }
  }

  const result: McpServerCoverage[] = []
  for (const [server, acc] of servers) {
    if (acc.inventory.size === 0) continue
    // Coverage is only meaningful against tools we actually observed in the
    // inventory: invocations of tools never inventoried (older config, typo,
    // etc.) would otherwise inflate the numerator and could even drive
    // `unusedCount` negative.
    const invokedInInventory = new Set<string>()
    for (const fqn of acc.invokedTools) {
      if (acc.inventory.has(fqn)) invokedInInventory.add(fqn)
    }
    const unusedTools = Array.from(acc.inventory).filter(t => !invokedInInventory.has(t)).sort()
    const toolsInvoked = acc.inventory.size - unusedTools.length
    result.push({
      server,
      toolsAvailable: acc.inventory.size,
      toolsInvoked,
      unusedTools,
      invocations: acc.invocations,
      loadedSessions: acc.loadedSessions,
      coverageRatio: acc.inventory.size === 0 ? 0 : toolsInvoked / acc.inventory.size,
    })
  }
  result.sort((a, b) => b.toolsAvailable - a.toolsAvailable)
  return result
}

/**
 * Cache-aware token cost estimate for the unused-tool overhead of one or
 * more servers, summed across all sessions that loaded any of them.
 *
 * Returns three buckets:
 * - `cacheWriteTokens`: schema bytes paid at full input price (each
 *    cache-creation event in a session that loaded one of the servers).
 * - `cacheReadTokens`: schema bytes carried at the cache-read discount on
 *    subsequent turns (ongoing overhead).
 * - `effectiveInputTokens`: equivalent fresh-input tokens, weighted by
 *    cache pricing. Used to estimate dollar cost downstream by multiplying
 *    by the project's input rate.
 *
 * We cap each call's contribution at the observed cache-creation /
 * cache-read totals for that call: it is not meaningful to claim more MCP
 * overhead than the call's own cache bucket could possibly contain. The
 * cap is applied once across the combined unused-schema budget for all
 * flagged servers, not per server, so two flagged servers cannot both
 * independently claim the same call's cache bucket.
 *
 * Anthropic caches expire after roughly 5 minutes of inactivity, so a long
 * session can rebuild the cache multiple times. Every call that reports
 * `cacheCreationInputTokens > 0` is treated as another rebuild, not just
 * the very first one.
 *
 * "Loaded" is defined exclusively by observed inventory: a session that
 * invoked a server without ever emitting a `deferred_tools_delta` for it
 * does not count, matching the invariant `aggregateMcpCoverage` uses for
 * `loadedSessions`.
 */
export function estimateMcpSchemaCost(
  unusedToolCount: number,
  projects: ProjectSummary[],
  server: string,
): McpSchemaCostEstimate
export function estimateMcpSchemaCost(
  unusedToolCountsByServer: Record<string, number>,
  projects: ProjectSummary[],
  servers: string[],
): McpSchemaCostEstimate
export function estimateMcpSchemaCost(
  unusedToolCounts: Record<string, number> | number,
  projects: ProjectSummary[],
  serverOrServers: string | string[],
): McpSchemaCostEstimate {
  let servers: string[]
  let counts: Record<string, number>
  if (typeof unusedToolCounts === 'number') {
    if (typeof serverOrServers !== 'string') {
      throw new TypeError('single-server MCP cost estimates require a string server name')
    }
    servers = [serverOrServers]
    counts = { [serverOrServers]: unusedToolCounts }
  } else {
    if (!Array.isArray(serverOrServers)) {
      throw new TypeError('multi-server MCP cost estimates require a string[] server list')
    }
    servers = serverOrServers
    counts = unusedToolCounts
  }

  const attributed = estimateMcpSchemaCostAttributed(counts, projects, servers)
  return {
    cacheWriteTokens: attributed.cacheWriteTokens,
    cacheReadTokens: attributed.cacheReadTokens,
    effectiveInputTokens: attributed.effectiveInputTokens,
  }
}

function estimateMcpSchemaCostAttributed(
  unusedToolsByServer: McpUnusedToolsByServer,
  projects: ProjectSummary[],
  servers: string[],
  pricing?: FindingPricing,
): McpSchemaCostAttribution {
  servers = [...new Set(servers)]
  const byServer: Record<string, McpSchemaCostEstimate> = {}
  for (const server of servers) {
    byServer[server] = { cacheWriteTokens: 0, cacheReadTokens: 0, effectiveInputTokens: 0 }
  }

  const addBucket = (
    loaded: Array<{ server: string; schemaTokens: number }>,
    bucket: number,
    key: 'cacheWriteTokens' | 'cacheReadTokens',
  ): number => {
    if (bucket <= 0) return 0
    const totalSchemaTokens = loaded.reduce((sum, entry) => sum + entry.schemaTokens, 0)
    if (totalSchemaTokens <= 0) return 0
    const charged = Math.min(totalSchemaTokens, bucket)
    for (const entry of loaded) {
      byServer[entry.server]![key] += charged * (entry.schemaTokens / totalSchemaTokens)
    }
    return charged
  }
  let usd = 0

  for (const project of projects) {
    for (const session of project.sessions) {
      const inventory = new Set(session.mcpInventory ?? [])
      const inventoryCounts = new Map<string, number>()
      for (const fqn of inventory) {
        const parts = fqn.split('__')
        if (parts[0] !== 'mcp' || !parts[1] || parts.length < 3) continue
        inventoryCounts.set(parts[1], (inventoryCounts.get(parts[1]) ?? 0) + 1)
      }

      const loaded: Array<{ server: string; schemaTokens: number }> = []
      for (const server of servers) {
        const unused = unusedToolsByServer[server]
        const toolCount = typeof unused === 'number'
          ? Math.min(unused, inventoryCounts.get(server) ?? 0)
          : [...new Set(unused ?? [])].reduce((count, fqn) => count + (inventory.has(fqn) ? 1 : 0), 0)
        if (toolCount > 0) loaded.push({ server, schemaTokens: toolCount * TOKENS_PER_DEFERRED_MCP_TOOL })
      }
      if (loaded.length === 0) continue

      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          // A cache bucket is shared by every flagged schema loaded on this
          // call. Charge it once, then attribute the capped amount in
          // proportion to each server's unused schema. This conserves the
          // combined total and makes any local-only subset additive.
          // The tool lines sit in the prefix: a call that read cache read
          // them; only a call with no cache read wrote them.
          if (call.usage.cacheReadInputTokens > 0) {
            const charged = addBucket(loaded, call.usage.cacheReadInputTokens, 'cacheReadTokens')
            if (pricing && charged > 0) usd += schemaChargeUSD(pricing, call.model, charged, 'cacheRead')
          } else {
            const charged = addBucket(loaded, call.usage.cacheCreationInputTokens, 'cacheWriteTokens')
            if (pricing && charged > 0) usd += schemaChargeUSD(pricing, call.model, charged, 'cacheWrite')
          }
        }
      }
    }
  }

  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  for (const estimate of Object.values(byServer)) {
    estimate.effectiveInputTokens = estimate.cacheWriteTokens * CACHE_WRITE_MULTIPLIER
      + estimate.cacheReadTokens * CACHE_READ_DISCOUNT
    cacheWriteTokens += estimate.cacheWriteTokens
    cacheReadTokens += estimate.cacheReadTokens
  }
  return {
    cacheWriteTokens,
    cacheReadTokens,
    effectiveInputTokens: cacheWriteTokens * CACHE_WRITE_MULTIPLIER + cacheReadTokens * CACHE_READ_DISCOUNT,
    byServer,
    usd,
  }
}

/// The effective schema tokens per loaded session that mcp-low-coverage
/// charges each of `servers`, from the same per-call attribution as the finding.
export function mcpLowCoverageSchemaPerSession(
  projects: ProjectSummary[], coverage: McpServerCoverage[], servers: string[],
): Record<string, number> {
  const covByServer = new Map(coverage.filter(c => servers.includes(c.server)).map(c => [c.server, c]))
  const unused = Object.fromEntries([...covByServer].map(([server, c]) => [server, c.unusedTools]))
  const cost = estimateMcpSchemaCostAttributed(unused, projects, servers)
  return Object.fromEntries(servers.map(server => {
    const loaded = covByServer.get(server)?.loadedSessions ?? 0
    return [server, loaded > 0 ? (cost.byServer[server]?.effectiveInputTokens ?? 0) / loaded : 0]
  }))
}

/// Cached schema tokens at the call model's own cache rate; unpriced models
/// keep the effective-input weighting at the blended rate.
function schemaChargeUSD(pricing: FindingPricing, model: string, tokens: number, kind: 'cacheWrite' | 'cacheRead'): number {
  const rate = modelRate(pricing, model, kind)
    ?? pricing.fallbackRate * (kind === 'cacheWrite' ? CACHE_WRITE_MULTIPLIER : CACHE_READ_DISCOUNT)
  return tokens * rate
}

/**
 * Find MCP servers whose tool inventory is largely unused. Replaces the
 * older server-only `detectUnusedMcp` (which only flagged servers with
 * literal zero invocations).
 *
 * A server is flagged when, taken together:
 *   - it exposed more than `MCP_COVERAGE_MIN_TOOLS` tools,
 *   - we saw it loaded in at least `MCP_COVERAGE_MIN_SESSIONS` sessions,
 *   - the coverage ratio is below `MCP_COVERAGE_LOW_THRESHOLD`.
 *
 * Token-savings estimates use the cache-aware accounting from
 * `estimateMcpSchemaCost` so we don't mistake cached-prefix carry-over for
 * fresh-input billing.
 */
export function detectMcpToolCoverage(
  projects: ProjectSummary[],
  coverage = aggregateMcpCoverage(projects),
  localServerNames: ReadonlySet<string> = new Set(),
  pricing?: FindingPricing,
): WasteFinding | null {
  if (coverage.length === 0) return null

  const flagged = coverage.filter(c =>
    c.toolsAvailable > MCP_COVERAGE_MIN_TOOLS
    && c.loadedSessions >= MCP_COVERAGE_MIN_SESSIONS
    && c.coverageRatio < MCP_COVERAGE_LOW_THRESHOLD,
  )
  if (flagged.length === 0) return null

  flagged.sort((a, b) => (b.toolsAvailable - b.toolsInvoked) - (a.toolsAvailable - a.toolsInvoked))

  const lines: string[] = []
  const removeCommands: string[] = []
  const unusedToolsByServer: Record<string, readonly string[]> = {}
  const flaggedServers: string[] = []
  const localServers: string[] = []
  const connectorServers: string[] = []
  // Local, but named like a connector: the transcript cannot tell the two
  // apart, so the removal targets the config entry and the guidance warns
  // about a possible same-name connector instead of asserting one.
  const ambiguousServers: string[] = []

  for (const c of flagged) {
    unusedToolsByServer[c.server] = c.unusedTools
    flaggedServers.push(c.server)
    const pct = Math.round(c.coverageRatio * 100)
    lines.push(
      `${c.server}: ${c.toolsInvoked}/${c.toolsAvailable} tools used (${pct}% coverage) across ${c.loadedSessions} session${c.loadedSessions === 1 ? '' : 's'}`,
    )
    if (c.server.startsWith('claude_ai_') && !localServerNames.has(c.server)) {
      connectorServers.push(c.server)
    } else {
      if (c.server.startsWith('claude_ai_')) ambiguousServers.push(c.server)
      localServers.push(c.server)
      removeCommands.push(`claude mcp remove '${c.server}'`)
    }
  }

  // Single combined cost pass: caps each call's contribution at the
  // total unused-schema budget across all flagged servers, so two
  // flagged servers cannot independently claim the same call's cache
  // bucket and overstate `tokensSaved`.
  const cost = estimateMcpSchemaCostAttributed(unusedToolsByServer, projects, flaggedServers, pricing)
  const tokensSaved = Math.round(cost.effectiveInputTokens)
  const applyTokensSavedByServer = Object.fromEntries(localServers.map(server => [
    server,
    cost.byServer[server]?.effectiveInputTokens ?? 0,
  ]))
  const localTokensSaved = Object.values(applyTokensSavedByServer).reduce((sum, value) => sum + value, 0)
  const applyTokensSaved = localServers.length > 0 && connectorServers.length > 0
    ? Math.round(localTokensSaved)
    : undefined
  const impact: Impact = tokensSaved >= MCP_COVERAGE_HIGH_IMPACT_TOKENS
    ? 'high'
    : flagged.length >= UNUSED_MCP_HIGH_THRESHOLD
      ? 'high'
      : 'medium'
  // `claude_ai_*` is Claude Code's transcript namespace for server-side
  // claude.ai connectors, which are not local mcpServers entries, so
  // `claude mcp remove` and the file-editing apply plan cannot own them --
  // unless readable local config claims the exact name (`ambiguousServers`).
  // Coverage is aggregate here; project-level config attribution is deliberately
  // out of scope, hence the instruction to inspect /mcp per affected project.
  const one = connectorServers.length === 1
  const connectorLabels = connectorServers.map(server =>
    `claude.ai ${server.slice('claude_ai_'.length).replaceAll('_', ' ')}`,
  )
  const connectorEvidence = connectorServers.map((server, index) =>
    `${connectorLabels[index]} (${server})`,
  )
  const connectorGuidance = connectorServers.length > 0
    ? ` ${connectorEvidence.join(', ')} ${one ? 'is a claude.ai connector namespace' : 'are claude.ai connector namespaces'}, separate from any similarly named local MCP server. Transcript inventory is aggregated across the selected projects; use /mcp in each project where ${one ? 'it loads' : 'they load'}, or manage ${one ? 'it' : 'them'} in claude.ai Settings > Connectors.`
    : ''
  const oneAmbiguous = ambiguousServers.length === 1
  const ambiguousNote = ambiguousServers.length > 0
    ? `If you also use ${oneAmbiguous ? 'a claude.ai connector' : 'claude.ai connectors'} named ${ambiguousServers.join(', ')}, manage ${oneAmbiguous ? 'it' : 'them'} with /mcp or in claude.ai Settings > Connectors.`
    : ''
  const ambiguousGuidance = ambiguousServers.length > 0
    ? ` ${ambiguousServers.join(', ')} ${oneAmbiguous ? 'is a local MCP config entry whose name matches' : 'are local MCP config entries whose names match'} the claude.ai connector namespace, so the removal below edits local config only. ${ambiguousNote}`
    : ''
  const connectorText = [
    connectorServers.length > 0
      ? `Open /mcp in each affected project and disable ${connectorLabels.join(', ')}, or manage ${one ? 'it' : 'them'} in claude.ai Settings > Connectors.`
      : '',
    ambiguousNote,
  ].filter(Boolean).join(' ')
  const connectorAction = connectorText
    ? {
        label: connectorServers.length === 0
          ? 'Check for a same-name claude.ai connector:'
          : one ? 'Manage the underused claude.ai connector where it loads:'
            : 'Manage the underused claude.ai connectors where they load:',
        text: connectorText,
      }
    : undefined
  const fix: WasteAction = localServers.length > 0
    ? {
        type: 'command',
        label: localServers.length === 1
          ? 'Remove the underused local server, or trim its tools in your MCP config:'
          : 'Remove underused local servers, or trim their tools in your MCP config:',
        text: removeCommands.join('\n'),
      }
    : {
        type: 'paste',
        destination: 'manual',
        label: connectorAction!.label,
        text: connectorAction!.text,
      }

  return {
    id: 'mcp-low-coverage',
    title: `${flagged.length} MCP server${flagged.length === 1 ? '' : 's'} with low tool coverage`,
    explanation:
      `Each unused tool adds a deferred name line to every session's prompt, ` +
      `carried in the cached prefix on every turn. ` +
      `${lines.join('; ')}.${connectorGuidance}${ambiguousGuidance}`,
    impact,
    tokensSaved,
    ...(pricing ? { savingsUSD: cost.usd } : {}),
    ...(applyTokensSaved !== undefined ? { applyTokensSaved } : {}),
    ...(localServers.length > 0 ? { applyTokensSavedByServer } : {}),
    ...(localServers.length > 0 && connectorAction ? { manualFollowUp: connectorAction } : {}),
    fix,
    ...(localServers.length > 0
      ? { apply: { kind: 'mcp-remove' as const, servers: localServers } }
      : {}),
  }
}

type McpProjectProfileStats = {
  project: string
  projectKey: string
  projectPath: string
  loadedSessions: number
  invocations: number
}

type McpProfileCandidate = {
  server: string
  toolsAvailable: number
  hotProjects: McpProjectProfileStats[]
  coldProjects: McpProjectProfileStats[]
  coldProjectKeys: Set<string>
  loadedProjects: number
  loadedSessions: number
  invocations: number
  hotShare: number
  estimatedTokensSaved: number
}

function projectProfileLabel(project: ProjectSummary): string {
  return project.projectPath || project.project
}

function projectProfileKey(project: ProjectSummary): string {
  return projectProfileLabel(project)
}

const loadedMcpServers = new WeakMap<object, Set<string>>()

/// The servers whose tools a session had, from `mcp__<server>__<tool>`.
function mcpServersLoadedIn(session: ProjectSummary['sessions'][number]): Set<string> {
  const known = loadedMcpServers.get(session)
  if (known) return known
  const servers = new Set<string>()
  for (const fqn of session.mcpInventory ?? []) {
    const parts = fqn.split('__')
    if (parts.length >= 3 && parts[0] === 'mcp' && parts[1]) servers.add(parts[1])
  }
  loadedMcpServers.set(session, servers)
  return servers
}

function lowCoverageMcpServers(coverage: McpServerCoverage[]): Set<string> {
  return new Set(
    coverage
      .filter(c =>
        c.toolsAvailable > MCP_COVERAGE_MIN_TOOLS
        && c.loadedSessions >= MCP_COVERAGE_MIN_SESSIONS
        && c.coverageRatio < MCP_COVERAGE_LOW_THRESHOLD,
      )
      .map(c => c.server),
  )
}

function estimateMcpProfileColdSchemaCost(
  projects: ProjectSummary[],
  serverToolCounts: Map<string, number>,
  coldProjectKeysByServer: Map<string, Set<string>>,
  pricing?: FindingPricing,
): McpSchemaCostEstimate & { usd: number } {
  if (serverToolCounts.size === 0 || coldProjectKeysByServer.size === 0) {
    return { cacheWriteTokens: 0, cacheReadTokens: 0, effectiveInputTokens: 0, usd: 0 }
  }

  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  let usd = 0
  for (const project of projects) {
    const projectKey = projectProfileKey(project)
    for (const session of project.sessions) {
      let schemaTokens = 0
      for (const [server, toolsAvailable] of serverToolCounts) {
        if (!coldProjectKeysByServer.get(server)?.has(projectKey)) continue
        if (!mcpServersLoadedIn(session).has(server)) continue
        schemaTokens += toolsAvailable * TOKENS_PER_DEFERRED_MCP_TOOL
      }
      if (schemaTokens === 0) continue

      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          if (call.usage.cacheReadInputTokens > 0) {
            const charged = Math.min(schemaTokens, call.usage.cacheReadInputTokens)
            cacheReadTokens += charged
            if (pricing) usd += schemaChargeUSD(pricing, call.model, charged, 'cacheRead')
          } else if (call.usage.cacheCreationInputTokens > 0) {
            const charged = Math.min(schemaTokens, call.usage.cacheCreationInputTokens)
            cacheWriteTokens += charged
            if (pricing) usd += schemaChargeUSD(pricing, call.model, charged, 'cacheWrite')
          }
        }
      }
    }
  }

  const effectiveInputTokens = cacheWriteTokens * CACHE_WRITE_MULTIPLIER + cacheReadTokens * CACHE_READ_DISCOUNT
  return { cacheWriteTokens, cacheReadTokens, effectiveInputTokens, usd }
}

/// The effective cold-project schema tokens per cold loaded session that
/// mcp-project-scope charges each scoped server, from the finding's own pass.
export function mcpProjectScopeSchemaPerSession(
  projects: ProjectSummary[], coverage: McpServerCoverage[],
  scoped: Array<{ server: string; removeProjects: string[] }>,
): Record<string, number> {
  const tools = new Map(coverage.map(c => [c.server, c.toolsAvailable]))
  return Object.fromEntries(scoped.map(({ server, removeProjects }) => {
    const cold = new Set(removeProjects)
    const cost = estimateMcpProfileColdSchemaCost(projects, new Map([[server, tools.get(server) ?? 0]]), new Map([[server, cold]]))
    const sessions = projects
      .filter(p => cold.has(projectProfileKey(p)))
      .reduce((n, p) => n + p.sessions.filter(s => mcpServersLoadedIn(s).has(server)).length, 0)
    return [server, sessions > 0 ? cost.effectiveInputTokens / sessions : 0]
  }))
}

function collectMcpProjectProfiles(
  projects: ProjectSummary[],
  coverage: McpServerCoverage[],
): McpProfileCandidate[] {
  const suppressedServers = lowCoverageMcpServers(coverage)
  const coverageByServer = new Map(coverage.map(c => [c.server, c]))
  const byServer = new Map<string, Map<string, McpProjectProfileStats>>()

  function getProjectStats(server: string, project: ProjectSummary): McpProjectProfileStats {
    let serverProjects = byServer.get(server)
    if (!serverProjects) {
      serverProjects = new Map()
      byServer.set(server, serverProjects)
    }
    const key = projectProfileKey(project)
    let stats = serverProjects.get(key)
    if (!stats) {
      stats = {
        project: project.project,
        projectKey: key,
        projectPath: projectProfileLabel(project),
        loadedSessions: 0,
        invocations: 0,
      }
      serverProjects.set(key, stats)
    }
    return stats
  }

  for (const project of projects) {
    for (const session of project.sessions) {
      for (const server of mcpServersLoadedIn(session)) {
        getProjectStats(server, project).loadedSessions++
      }
      for (const [server, data] of Object.entries(session.mcpBreakdown)) {
        getProjectStats(server, project).invocations += data.calls
      }
    }
  }

  const candidates: McpProfileCandidate[] = []
  for (const [server, projectStats] of byServer) {
    if (suppressedServers.has(server)) continue
    const coverageStats = coverageByServer.get(server)
    if (!coverageStats) continue
    if (coverageStats.toolsAvailable === 0) continue

    const loaded = Array.from(projectStats.values()).filter(p => p.loadedSessions > 0)
    if (loaded.length < MCP_PROFILE_MIN_PROJECTS) continue
    const invocations = loaded.reduce((sum, p) => sum + p.invocations, 0)
    if (invocations < MCP_PROFILE_MIN_HOT_INVOCATIONS) continue

    loaded.sort((a, b) =>
      b.invocations - a.invocations
      || b.loadedSessions - a.loadedSessions
      || a.projectPath.localeCompare(b.projectPath),
    )
    const invokedProjects = loaded.filter(p => p.invocations > 0)
    if (invokedProjects.length === 0) continue
    const hotProjects = invokedProjects.slice(0, 2)
    const hotInvocations = hotProjects.reduce((sum, p) => sum + p.invocations, 0)
    const hotShare = hotInvocations / invocations
    if (hotShare < MCP_PROFILE_HOT_INVOCATION_SHARE) continue

    const coldProjects = loaded.filter(p => p.invocations === 0)
    const coldLoadedSessions = coldProjects.reduce((sum, p) => sum + p.loadedSessions, 0)
    if (coldLoadedSessions < MCP_PROFILE_MIN_COLD_LOADED_SESSIONS) continue

    const coldProjectKeys = new Set(coldProjects.map(project => project.projectKey))
    const cost = estimateMcpProfileColdSchemaCost(
      projects,
      new Map([[server, coverageStats.toolsAvailable]]),
      new Map([[server, coldProjectKeys]]),
    )

    candidates.push({
      server,
      toolsAvailable: coverageStats.toolsAvailable,
      hotProjects,
      coldProjects,
      coldProjectKeys,
      loadedProjects: loaded.length,
      loadedSessions: loaded.reduce((sum, p) => sum + p.loadedSessions, 0),
      invocations,
      hotShare,
      estimatedTokensSaved: Math.round(cost.effectiveInputTokens),
    })
  }

  candidates.sort((a, b) =>
    b.estimatedTokensSaved - a.estimatedTokensSaved
    || b.coldProjects.length - a.coldProjects.length
    || b.loadedSessions - a.loadedSessions
    || a.server.localeCompare(b.server),
  )
  return candidates
}

export function detectMcpProfileAdvisor(
  projects: ProjectSummary[],
  coverage = aggregateMcpCoverage(projects),
  provider?: string,
  pricing?: FindingPricing,
): WasteFinding | null {
  const candidates = collectMcpProjectProfiles(projects, coverage)
  if (candidates.length === 0) return null

  const preview = candidates.slice(0, MCP_PROFILE_PREVIEW)
  const lines = preview.map(candidate => {
    const hot = candidate.hotProjects
      .slice(0, 2)
      .map(p => `${p.projectPath} (${p.invocations} call${p.invocations === 1 ? '' : 's'})`)
      .join(', ')
    const cold = candidate.coldProjects
      .slice(0, 3)
      .map(p => `${p.projectPath} (${p.loadedSessions} loaded session${p.loadedSessions === 1 ? '' : 's'})`)
      .join(', ')
    const coldExtra = candidate.coldProjects.length > 3 ? `, +${candidate.coldProjects.length - 3} more` : ''
    return `${candidate.server}: ${Math.round(candidate.hotShare * 100)}% of ${candidate.invocations} calls in ${hot}; loaded but unused in ${cold}${coldExtra}`
  })
  const extra = candidates.length > preview.length ? `; +${candidates.length - preview.length} more` : ''
  const serverToolCounts = new Map(candidates.map(c => [c.server, c.toolsAvailable]))
  const coldProjectKeysByServer = new Map(candidates.map(c => [c.server, c.coldProjectKeys]))
  const combinedCost = estimateMcpProfileColdSchemaCost(projects, serverToolCounts, coldProjectKeysByServer, pricing)
  const tokensSaved = Math.round(combinedCost.effectiveInputTokens)
  const impact: Impact = tokensSaved >= MCP_PROFILE_HIGH_IMPACT_TOKENS
    || candidates.length >= UNUSED_MCP_HIGH_THRESHOLD
    ? 'high'
    : 'medium'

  return {
    id: 'mcp-project-scope',
    title: `${candidates.length} MCP server${candidates.length === 1 ? '' : 's'} should be project-scoped`,
    explanation:
      `These MCP servers look useful in a small set of projects but are loaded into other projects where they are not invoked. ` +
      `Project-scoping them keeps the hot-project workflow while avoiding their tool lines elsewhere. ${lines.join('; ')}${extra}.`,
    impact,
    tokensSaved,
    ...(pricing ? { savingsUSD: combinedCost.usd } : {}),
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: askAgentLabel(optimizeRemediationCopy(provider), 'turn this into a project-scoped MCP profile'),
      text: [
        `Review these MCP profile recommendations before changing config (${preview.length} of ${candidates.length} shown):`,
        ...preview.map(candidate => {
          const hot = candidate.hotProjects.map(p => p.projectPath).join(', ')
          const cold = candidate.coldProjects.slice(0, 3).map(p => p.projectPath).join(', ')
          return `- Keep ${candidate.server} available for ${hot}; remove or project-scope it away from ${cold}. Re-add it only in projects that actually need it.`
        }),
      ].join('\n'),
    },
    apply: {
      kind: 'mcp-project-scope',
      servers: candidates.map(c => ({
        server: c.server,
        keepProjects: c.hotProjects.map(p => p.projectPath),
        removeProjects: c.coldProjects.map(p => p.projectPath),
      })),
    },
  }
}

type CapabilityKind = 'mcp' | 'skill'

type CapabilityRef = {
  kind: CapabilityKind
  name: string
}

type CapabilityReliabilityAccumulator = CapabilityRef & {
  editTurns: number
  retryTurns: number
  oneShotTurns: number
  retries: number
  tokensTouched: number
  projects: Set<string>
  retryTurnSavings: Map<string, number>
}

export type CapabilityReliabilityCandidate = {
  kind: CapabilityKind
  name: string
  editTurns: number
  retryTurns: number
  oneShotTurns: number
  retries: number
  retryRate: number
  tokensTouched: number
  tokensSaved: number
  projects: string[]
}

function capabilityKey(ref: CapabilityRef): string {
  return `${ref.kind}:${ref.name}`
}

function formatCapabilityKind(kind: CapabilityKind): string {
  return kind === 'mcp' ? 'MCP server' : 'skill'
}

function mcpServerFromToolName(fqn: string): string | null {
  const parts = fqn.split('__')
  if (parts.length < 3 || parts[0] !== 'mcp') return null
  return parts[1] || null
}

function collectReliabilityCapabilities(turn: ProjectSummary['sessions'][number]['turns'][number]): Map<string, CapabilityRef> {
  const capabilities = new Map<string, CapabilityRef>()

  for (const call of turn.assistantCalls) {
    for (const fqn of call.mcpTools) {
      const server = mcpServerFromToolName(fqn)
      if (!server) continue
      const ref: CapabilityRef = { kind: 'mcp', name: server }
      capabilities.set(capabilityKey(ref), ref)
    }
    for (const rawSkill of call.skills ?? []) {
      const skill = rawSkill.trim()
      if (!skill) continue
      const ref: CapabilityRef = { kind: 'skill', name: skill }
      capabilities.set(capabilityKey(ref), ref)
    }
  }

  return capabilities
}

function turnEffectiveTokenTotal(turn: ProjectSummary['sessions'][number]['turns'][number]): number {
  return Math.round(turn.assistantCalls.reduce((sum, call) =>
    sum
    + call.usage.inputTokens
    + call.usage.outputTokens
    + call.usage.cacheCreationInputTokens * CACHE_WRITE_MULTIPLIER
    + call.usage.cacheReadInputTokens * CACHE_READ_DISCOUNT,
  0))
}

function reliabilityTurnKey(
  project: ProjectSummary,
  session: ProjectSummary['sessions'][number],
  turn: ProjectSummary['sessions'][number]['turns'][number],
  turnIndex: number,
): string {
  return `${project.projectPath || project.project}:${session.sessionId}:${turn.timestamp}:${turnIndex}`
}

function getReliabilityAccumulator(
  stats: Map<string, CapabilityReliabilityAccumulator>,
  ref: CapabilityRef,
): CapabilityReliabilityAccumulator {
  const key = capabilityKey(ref)
  let acc = stats.get(key)
  if (!acc) {
    acc = {
      ...ref,
      editTurns: 0,
      retryTurns: 0,
      oneShotTurns: 0,
      retries: 0,
      tokensTouched: 0,
      projects: new Set(),
      retryTurnSavings: new Map(),
    }
    stats.set(key, acc)
  }
  return acc
}

function findCapabilityReliabilityCandidates(projects: ProjectSummary[]): CapabilityReliabilityCandidate[] {
  const stats = new Map<string, CapabilityReliabilityAccumulator>()

  for (const project of projects) {
    for (const session of project.sessions) {
      for (let turnIndex = 0; turnIndex < session.turns.length; turnIndex++) {
        const turn = session.turns[turnIndex]!
        if (!turn.hasEdits) continue

        const capabilities = collectReliabilityCapabilities(turn)
        if (capabilities.size === 0) continue

        const turnTokens = turnEffectiveTokenTotal(turn)
        const turnKey = reliabilityTurnKey(project, session, turn, turnIndex)
        const recoverableTokens = turn.retries > 0
          ? Math.round(turnTokens * CAPABILITY_RELIABILITY_RECOVERY_FRACTION)
          : 0

        for (const ref of capabilities.values()) {
          const acc = getReliabilityAccumulator(stats, ref)
          acc.editTurns++
          acc.tokensTouched += turnTokens
          acc.projects.add(project.project)
          if (turn.retries > 0) {
            acc.retryTurns++
            acc.retries += turn.retries
            acc.retryTurnSavings.set(turnKey, recoverableTokens)
          } else {
            acc.oneShotTurns++
          }
        }
      }
    }
  }

  const candidates: CapabilityReliabilityCandidate[] = []
  for (const acc of stats.values()) {
    if (acc.editTurns < CAPABILITY_RELIABILITY_MIN_EDIT_TURNS) continue
    if (acc.retryTurns < CAPABILITY_RELIABILITY_MIN_RETRY_TURNS) continue
    const retryRate = acc.retryTurns / acc.editTurns
    if (retryRate < CAPABILITY_RELIABILITY_MIN_RETRY_RATE) continue

    candidates.push({
      kind: acc.kind,
      name: acc.name,
      editTurns: acc.editTurns,
      retryTurns: acc.retryTurns,
      oneShotTurns: acc.oneShotTurns,
      retries: acc.retries,
      retryRate,
      tokensTouched: acc.tokensTouched,
      tokensSaved: Array.from(acc.retryTurnSavings.values()).reduce((sum, tokens) => sum + tokens, 0),
      projects: Array.from(acc.projects).sort(),
    })
  }

  candidates.sort((a, b) =>
    b.retryRate - a.retryRate
    || b.retries - a.retries
    || b.tokensSaved - a.tokensSaved
    || a.kind.localeCompare(b.kind)
    || a.name.localeCompare(b.name)
  )
  return candidates
}

export function detectCapabilityReliability(projects: ProjectSummary[], provider?: string): WasteFinding | null {
  projects = userStartedProjects(projects)
  const candidates = findCapabilityReliabilityCandidates(projects)
  if (candidates.length === 0) return null

  const candidateKeys = new Set(candidates.map(c => capabilityKey(c)))
  const uniqueRetryTurnSavings = new Map<string, number>()
  const retryTurnUSD = new Map<string, number>()
  for (const project of projects) {
    for (const session of project.sessions) {
      for (let turnIndex = 0; turnIndex < session.turns.length; turnIndex++) {
        const turn = session.turns[turnIndex]!
        if (!turn.hasEdits || turn.retries <= 0) continue
        const capabilities = collectReliabilityCapabilities(turn)
        if (capabilities.size === 0) continue

        const hasFlaggedCapability = Array.from(capabilities.keys()).some(key => candidateKeys.has(key))
        if (!hasFlaggedCapability) continue

        const key = reliabilityTurnKey(project, session, turn, turnIndex)
        const tokens = Math.round(turnEffectiveTokenTotal(turn) * CAPABILITY_RELIABILITY_RECOVERY_FRACTION)
        uniqueRetryTurnSavings.set(key, Math.max(uniqueRetryTurnSavings.get(key) ?? 0, tokens))
        const turnCost = turn.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0)
        retryTurnUSD.set(key, turnCost * CAPABILITY_RELIABILITY_RECOVERY_FRACTION)
      }
    }
  }

  const tokensSaved = Array.from(uniqueRetryTurnSavings.values()).reduce((sum, tokens) => sum + tokens, 0)
  const savingsUSD = Array.from(retryTurnUSD.values()).reduce((sum, usd) => sum + usd, 0)
  const preview = candidates.slice(0, CAPABILITY_RELIABILITY_PREVIEW)
  const list = preview.map(c => {
    const percent = Math.round(c.retryRate * 100)
    const projects = c.projects.length > 1 ? ` across ${c.projects.length} projects` : ` in ${c.projects[0] ?? 'one project'}`
    return `${formatCapabilityKind(c.kind)} ${c.name}: ${c.retryTurns}/${c.editTurns} edit turns retried (${percent}%), ${c.retries} retries${projects}`
  }).join('; ')
  const extra = candidates.length > preview.length ? `; +${candidates.length - preview.length} more` : ''

  const names = preview
    .map(c => `${formatCapabilityKind(c.kind)} ${c.name}`)
    .join(', ')

  let impact: Impact
  if (candidates.length >= CAPABILITY_RELIABILITY_HIGH_MIN_CANDIDATES || tokensSaved >= CAPABILITY_RELIABILITY_HIGH_IMPACT_TOKENS) {
    impact = 'high'
  } else if (candidates.length <= CAPABILITY_RELIABILITY_LOW_MAX_CANDIDATES && tokensSaved < CAPABILITY_RELIABILITY_LOW_MAX_TOKENS) {
    impact = 'low'
  } else {
    impact = 'medium'
  }

  const kindSet = new Set(candidates.map(c => c.kind))
  const noun = kindSet.size === 1
    ? (kindSet.has('mcp') ? 'MCP server' : 'skill')
    : 'MCP/skill capability'
  const pluralNoun = noun === 'MCP/skill capability' ? 'MCP/skill capabilities' : `${noun}s`
  const verb = candidates.length === 1 ? 'correlates' : 'correlate'

  return {
    id: 'retry-heavy-capabilities',
    title: `${candidates.length} ${candidates.length === 1 ? noun : pluralNoun} ${verb} with retry-heavy edits`,
    explanation: `Edit turns using these capabilities are retry-heavy: ${list}${extra}. This is a correlation report, not proof of causation; compare the retry-heavy turns with one-shot turns before changing MCP scope or skill instructions.`,
    impact,
    tokensSaved,
    savingsUSD,
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: askAgentLabel(optimizeRemediationCopy(provider), 'audit the retry-heavy capability before changing config'),
      text: `Investigate these retry-correlated capabilities: ${names}. Compare edit turns with retries against one-shot edit turns, identify whether the MCP server or skill actually caused rework, then propose a scoped MCP config or skill-instruction change with session evidence. Do not remove a capability solely because it appears in this report.`,
    },
  }
}

export function detectUnusedMcp(
  calls: ToolCall[],
  projects: ProjectSummary[],
  projectCwds: Set<string>,
  mcpCoverage = aggregateMcpCoverage(projects),
  pricing?: FindingPricing,
): WasteFinding | null {
  const configured = loadMcpConfigs(projectCwds)
  if (configured.size === 0) return null

  const calledServers = new Set<string>()
  for (const call of calls) {
    if (!call.name.startsWith('mcp__')) continue
    const seg = mcpServerOf(call.name, configured.keys())
    if (seg) calledServers.add(seg)
  }
  for (const p of projects) {
    for (const s of p.sessions) {
      for (const server of Object.keys(s.mcpBreakdown)) calledServers.add(server)
    }
  }

  // Servers that the new coverage detector will flag fall under its
  // jurisdiction (per-tool granularity, cache-aware costing) and we
  // suppress them here to avoid double-flagging. Importantly, we suppress
  // only the servers that actually clear the coverage detector's
  // thresholds — a small, inventoried-but-uninvoked server that the
  // coverage detector skips would otherwise become a blind spot.
  const coverageReportedServers = new Set(
    mcpCoverage
      .filter(c =>
        c.toolsAvailable > MCP_COVERAGE_MIN_TOOLS
        && c.loadedSessions >= MCP_COVERAGE_MIN_SESSIONS
        && c.coverageRatio < MCP_COVERAGE_LOW_THRESHOLD,
      )
      .map(c => c.server),
  )

  const now = Date.now()
  const unused: string[] = []
  for (const entry of configured.values()) {
    if (calledServers.has(entry.normalized)) continue
    if (coverageReportedServers.has(entry.normalized)) continue
    if (entry.mtime > 0 && now - entry.mtime < MCP_NEW_CONFIG_GRACE_MS) continue
    unused.push(...entry.originals)
  }

  if (unused.length === 0) return null

  // The servers come from Claude Code config, so only Claude sessions load them.
  const claudeProjects = projects.map(p => ({ sessions: p.sessions.filter(isClaudeSession) }))
  const totalSessions = countSessions(claudeProjects)
  const schemaTokensPerSession = unused.length * TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL
  const tokensSaved = schemaTokensPerSession * Math.max(totalSessions, 1)

  return {
    id: 'unused-mcp',
    title: `${unused.length} MCP server${unused.length > 1 ? 's' : ''} configured but never used`,
    explanation: `Never called in this period: ${unused.join(', ')}. Each server loads ~${TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL} tokens of tool schema into every session.`,
    impact: unused.length >= UNUSED_MCP_HIGH_THRESHOLD ? 'high' : 'medium',
    tokensSaved,
    ...(pricing ? { savingsUSD: perSessionSchemaUSD(pricing, claudeProjects.flatMap(p => p.sessions), tokensSaved) } : {}),
    apply: { kind: 'mcp-remove', servers: unused },
    fix: {
      type: 'command',
      label: `Remove unused server${unused.length > 1 ? 's' : ''}:`,
      text: unused.map(s => `claude mcp remove ${s}`).join('\n'),
    },
  }
}

// ============================================================================
// MCP deferral gap detectors — the "mcp-deferral-gaps" family (#614)
// ============================================================================
//
// Shared invariant: `session.mcpInventory` comes ONLY from
// `deferred_tools_delta` attachments, which Claude Code emits only when tool
// search / deferral is ACTIVE. Inventory presence is therefore direct
// evidence deferral was on; deferral-off sessions still show MCP invocations
// (mcpBreakdown, mcp__ tool calls) but never an inventory.

type DeferralEnvHit = {
  value: string
  // Human-readable config scope, e.g. "user settings" / "project local
  // settings" / "shell profile". Surfaced verbatim in explanations so the
  // user knows which file carries the override.
  scope: string
  path: string
}

// Settings scopes are searched most-specific first (project local >
// project > user local > user), matching Claude Code's effective settings
// precedence, so the hit we report is the value that actually takes
// effect. Shell profiles come last: settings "env" entries override the
// inherited environment. `homeDir` is injectable for tests (PlanContext
// style in src/act/plans.ts).
function claudeSettingsScopes(projectCwds: Iterable<string>, homeDir: string): Array<{ scope: string; path: string }> {
  const scopes: Array<{ scope: string; path: string }> = []
  for (const cwd of projectCwds) {
    scopes.push({ scope: 'project local settings', path: join(cwd, '.claude', 'settings.local.json') })
    scopes.push({ scope: 'project settings', path: join(cwd, '.claude', 'settings.json') })
  }
  scopes.push({ scope: 'user local settings', path: join(homeDir, '.claude', 'settings.local.json') })
  scopes.push({ scope: 'user settings', path: join(homeDir, '.claude', 'settings.json') })
  return scopes
}

function findClaudeSetting(
  key: string,
  projectCwds: Iterable<string>,
  homeDir: string,
): { value: unknown; scope: string; path: string } | null {
  for (const { scope, path } of claudeSettingsScopes(projectCwds, homeDir)) {
    if (!existsSync(path)) continue
    const value = readJsonFile(path)?.[key]
    if (value !== undefined) return { value, scope, path }
  }
  return null
}

export function findDeferralEnvSetting(
  name: string,
  projectCwds: Iterable<string>,
  homeDir = homedir(),
): DeferralEnvHit | null {
  for (const { scope, path } of claudeSettingsScopes(projectCwds, homeDir)) {
    if (!existsSync(path)) continue
    const config = readJsonFile(path)
    const env = config?.env as Record<string, unknown> | undefined
    const value = env?.[name]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return { value: String(value), scope, path }
    }
  }
  // Callers only pass the three *_VAR constants today, but the function is
  // exported — escape regex metacharacters so a future caller can't
  // silently mis-match.
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const linePattern = new RegExp(`^\\s*(?:export\\s+)?${escapedName}\\s*=\\s*['"]?([^'"\\s]+)['"]?`, 'm')
  for (const profile of SHELL_PROFILES) {
    const path = join(homeDir, profile)
    if (!existsSync(path)) continue
    const content = readSessionFileSync(path)
    if (content === null) continue
    const match = content.match(linePattern)
    if (match) return { value: match[1]!, scope: SHELL_PROFILE_SCOPE, path }
  }
  return null
}

function isEnvValueFalse(value: string): boolean {
  return value.toLowerCase() === 'false' || value === '0'
}

// Unset counts as first-party; only a URL whose host resolves to
// api.anthropic.com does too. Anything else — including an unparseable
// value — is an unknown proxy and we never assume its capability.
function isFirstPartyBaseUrl(value: string): boolean {
  try {
    return new URL(value).hostname === FIRST_PARTY_API_HOST
  } catch {
    return false
  }
}

// Both exported: the defer-alwaysload plan builder (src/act/plans.ts) gates
// on the installed Claude Code version with the same comparison the detector
// uses on observed versions. versionPredates returns false for unparseable
// input, so gates that must fail closed check parseVersion separately.
export function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function versionPredates(version: string, reference: string): boolean {
  const v = parseVersion(version)
  const ref = parseVersion(reference)
  if (!v || !ref) return false
  for (let i = 0; i < 3; i++) {
    if (v[i] !== ref[i]) return v[i]! < ref[i]!
  }
  return false
}

function anySessionHasMcpInventory(projects: ProjectSummary[]): boolean {
  return projects.some(p => p.sessions.some(s => (s.mcpInventory?.length ?? 0) > 0))
}

// Deferral is a Claude Code mechanism, and both suppression signals for this
// family (ToolSearch calls, mcpInventory) exist only in Claude Code
// transcripts. Usage evidence must therefore be Claude-scoped too: the
// Codex/Copilot/opencode/Hermes parsers also normalize MCP calls into
// mcpBreakdown, but those sessions can never carry the counter-evidence, so
// counting them would flag a "deferral gap" Claude Code never had.
function isClaudeSession(session: SessionSummary): boolean {
  return session.turns.some(t => t.assistantCalls.some(c => c.provider === 'claude'))
}

/**
 * mcp-deferral-off: MCP tool definitions are being loaded upfront in every
 * session because tool search / deferral is inactive.
 *
 * Signal: MCP overhead exists (configured servers and/or observed mcp__
 * invocations), yet across the whole window there is not a single ToolSearch
 * invocation and not a single session with an mcpInventory — which
 * deferral-active sessions always produce (see family invariant above).
 *
 * Cause attribution probes config in a fixed order, each producing a
 * distinct explanation: ENABLE_TOOL_SEARCH=false override, non-first-party
 * ANTHROPIC_BASE_URL (unknown proxy: deferral auto-disables because most
 * proxies don't forward tool_reference blocks), CLAUDE_CODE_USE_VERTEX
 * (tool search is disabled by default on Vertex AI, changelog v2.1.119),
 * every observed Claude Code version predating v2.1.7 (when tool search
 * auto mode became on by default), else a generic transcript-evidence
 * message.
 */
// Cause attribution for mcp-deferral-off. Probes config in a fixed order —
// false override, unknown proxy, Vertex, stale version, explicit-but-
// ineffective override, generic — each producing a distinct explanation and
// fix. Split out so the detector stays focused on evidence gathering.
function attributeDeferralOffCause(
  enableToolSearch: DeferralEnvHit | null,
  projectCwds: Set<string>,
  apiCalls: ApiCallMeta[],
  homeDir: string,
): { cause: string; fix: WasteAction; apply?: FindingApply } {
  if (enableToolSearch && isEnvValueFalse(enableToolSearch.value)) {
    return {
      cause: `Cause: ${ENABLE_TOOL_SEARCH_VAR}=${enableToolSearch.value} is set in ${enableToolSearch.scope} (${shortHomePath(enableToolSearch.path)}), forcing all tool definitions upfront.`,
      fix: {
        type: 'paste',
        destination: 'prompt',
        label: 'Ask Claude to remove the stale override:',
        text: `Remove the ${ENABLE_TOOL_SEARCH_VAR}=${enableToolSearch.value} setting from ${enableToolSearch.path}. Tool search is on by default on first-party endpoints, so deleting the override re-enables MCP tool deferral.`,
      },
      apply: { kind: 'defer-enable', cause: 'env-false', settingPath: enableToolSearch.path, settingScope: enableToolSearch.scope, value: enableToolSearch.value },
    }
  }
  const baseUrl = findDeferralEnvSetting(ANTHROPIC_BASE_URL_VAR, projectCwds, homeDir)
  if (baseUrl && !isFirstPartyBaseUrl(baseUrl.value)) {
    return {
      cause: `Cause: ${ANTHROPIC_BASE_URL_VAR} points at a non-first-party host in ${baseUrl.scope} (${shortHomePath(baseUrl.path)}). Tool deferral silently auto-disables behind proxies because most don't forward tool_reference blocks; whether this proxy can is unknown.`,
      fix: {
        type: 'paste',
        destination: 'shell-config',
        label: `Verify your proxy forwards tool_reference blocks first (an explicit override fails on proxies that don't), then force tool search back on with:`,
        text: `export ${ENABLE_TOOL_SEARCH_VAR}=true`,
      },
      apply: { kind: 'defer-enable', cause: 'proxy-unknown', settingPath: baseUrl.path, settingScope: baseUrl.scope, value: baseUrl.value },
    }
  }
  const vertex = findDeferralEnvSetting(CLAUDE_CODE_USE_VERTEX_VAR, projectCwds, homeDir)
  if (vertex && !isEnvValueFalse(vertex.value)) {
    return {
      cause: `Cause: ${CLAUDE_CODE_USE_VERTEX_VAR} is set in ${vertex.scope} (${shortHomePath(vertex.path)}), and tool search is disabled by default on Vertex AI.`,
      fix: {
        type: 'paste',
        destination: 'shell-config',
        label: 'Opt in to tool search on Vertex (disabled by default there):',
        text: `export ${ENABLE_TOOL_SEARCH_VAR}=true`,
      },
      apply: { kind: 'defer-enable', cause: 'vertex', settingPath: vertex.path, settingScope: vertex.scope, value: vertex.value },
    }
  }
  const versions = apiCalls.map(c => c.version).filter(v => v.length > 0)
  if (versions.length > 0 && versions.every(v => versionPredates(v, TOOL_SEARCH_DEFAULT_ON_VERSION))) {
    return {
      cause: `Cause: every observed Claude Code version in this period predates v${TOOL_SEARCH_DEFAULT_ON_VERSION}, where MCP tool search became on by default.`,
      fix: {
        type: 'command',
        label: 'Update Claude Code to get default-on MCP tool deferral:',
        text: 'claude update',
      },
      apply: { kind: 'defer-enable', cause: 'old-version' },
    }
  }
  // false and auto values were handled earlier, so a hit here is an explicit
  // truthy override that is already applied — re-suggesting the same export
  // would be redundant.
  if (enableToolSearch) {
    return {
      cause: `Cause: none determinable — ${ENABLE_TOOL_SEARCH_VAR}=${enableToolSearch.value} is already set in ${enableToolSearch.scope} (${shortHomePath(enableToolSearch.path)}), yet transcripts show no deferral activity.`,
      fix: {
        type: 'paste',
        destination: 'prompt',
        label: 'The override is already on; ask Claude to investigate why deferral is still inactive:',
        text: `${ENABLE_TOOL_SEARCH_VAR}=${enableToolSearch.value} is set in ${enableToolSearch.path}, but sessions show no ToolSearch calls and no deferred-tool inventory. Check whether requests pass through a proxy that strips tool_reference blocks and whether the running Claude Code version supports tool search.`,
      },
    }
  }
  return {
    cause: `Cause: none determinable from config — no disabling override, proxy, or Vertex setting found.`,
    fix: {
      type: 'paste',
      destination: 'shell-config',
      label: 'Deferral is on by default on first-party endpoints; to force it explicitly, add:',
      text: `export ${ENABLE_TOOL_SEARCH_VAR}=true`,
    },
  }
}

export function detectMcpDeferralOff(
  calls: ToolCall[],
  projects: ProjectSummary[],
  projectCwds: Set<string>,
  apiCalls: ApiCallMeta[],
  homeDir = homedir(),
  pricing?: FindingPricing,
  unusedMcpServers: Set<string> = new Set(),
): WasteFinding | null {
  // Deferral-active evidence anywhere in the window suppresses the finding.
  if (calls.some(c => c.name === TOOL_SEARCH_TOOL_NAME)) return null
  if (anySessionHasMcpInventory(projects)) return null

  const configured = loadMcpConfigs(projectCwds)
  // Servers pinned with alwaysLoad load upfront BY DESIGN: they are never
  // deferred (so their missing inventory is not evidence deferral is
  // broken), and their schema cost is mcp-alwaysload-hygiene's jurisdiction
  // — charging it here too would double-count the same tokens.
  const pinnedServers = new Set(
    [...configured.values()].filter(e => e.alwaysLoadPaths.length > 0).map(e => e.normalized),
  )
  // unused-mcp already charges a never-called server's schema.
  const configuredUnpinned = [...configured.keys()].filter(s => !pinnedServers.has(s) && !unusedMcpServers.has(s))

  // `calls` comes from scanSessions, which reads Claude Code JSONL only, so
  // it is already Claude-scoped (see isClaudeSession for why that matters).
  const observedServers = new Set<string>()
  for (const call of calls) {
    if (!call.name.startsWith('mcp__')) continue
    const seg = mcpServerOf(call.name, configured.keys())
    if (seg && !pinnedServers.has(seg)) observedServers.add(seg)
  }
  let invocations = 0
  const claudeSessions: SessionSummary[] = []
  const mcpCallSessions: SessionSummary[] = []
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!isClaudeSession(session)) continue
      claudeSessions.push(session)
      let sessionCalls = 0
      for (const [server, data] of Object.entries(session.mcpBreakdown)) {
        if (pinnedServers.has(server)) continue
        observedServers.add(server)
        sessionCalls += data.calls
      }
      if (sessionCalls > 0) mcpCallSessions.push(session)
      invocations += sessionCalls
    }
  }

  const servers = new Set([...configuredUnpinned, ...observedServers])
  if (servers.size === 0) return null

  // Configured servers load their schemas into every session; with only
  // invocation evidence we can vouch just for the sessions that called MCP.
  const affected = configuredUnpinned.length > 0 ? claudeSessions : mcpCallSessions
  const affectedSessions = affected.length
  if (affectedSessions < DEFERRAL_OFF_MIN_MCP_SESSIONS) return null

  const enableToolSearch = findDeferralEnvSetting(ENABLE_TOOL_SEARCH_VAR, projectCwds, homeDir)
  // auto / auto:N overrides — including out-of-range N, which the threshold
  // detector clamps — are the defer-threshold detector's jurisdiction (it
  // can compute the tuned N); reporting them here too would double-flag the
  // same schema overhead. This regex must stay identical to the one in
  // detectMcpDeferThreshold or values could slip through both detectors.
  if (enableToolSearch && /^auto(?::\d+)?$/.test(enableToolSearch.value)) return null

  // Without deferral there is never an inventory, so per-server tool counts
  // are unknown — follow detectUnusedMcp's convention of 5 tools x 400
  // tokens per server.
  const perServerSchemaTokens = TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL
  const perSessionSchemaTokens = servers.size * perServerSchemaTokens
  const tokensSaved = perSessionSchemaTokens * affectedSessions
  const callRate = affectedSessions > 0 ? invocations / affectedSessions : 0
  // Pluralize on the rendered value so 0.98 and 1.0 read consistently.
  const callRateText = callRate.toFixed(1)

  const evidence =
    `~${formatTokens(perSessionSchemaTokens)} tokens of MCP tool schema ` +
    `(${servers.size} server${servers.size === 1 ? '' : 's'} at ~${formatTokens(perServerSchemaTokens)} tokens/server) sit in the prompt prefix of ` +
    `${affectedSessions} session${affectedSessions === 1 ? '' : 's'} at ` +
    `${callRateText} MCP call${callRateText === '1.0' ? '' : 's'}/session, with zero ToolSearch calls ` +
    `and no deferred-tool inventory observed — tool deferral appears inactive. ` +
    `Deferral would move ~all of that schema out of the prefix.`

  const { cause, fix, apply } = attributeDeferralOffCause(enableToolSearch, projectCwds, apiCalls, homeDir)

  return {
    id: 'mcp-deferral-off',
    title: 'MCP tool deferral appears inactive',
    explanation: `${evidence} ${cause}`,
    impact: tokensSaved >= DEFERRAL_OFF_HIGH_IMPACT_TOKENS ? 'high' : 'medium',
    tokensSaved,
    ...(pricing ? { savingsUSD: perSessionSchemaUSD(pricing, affected, tokensSaved) } : {}),
    fix,
    ...(apply ? { apply } : {}),
  }
}

/**
 * mcp-alwaysload-hygiene: servers pinned with `"alwaysLoad": true` (an
 * .mcp.json / settings mcpServers sibling of type/url, Claude Code
 * v2.1.121+) whose observed call rate doesn't justify exempting them from
 * deferral. alwaysLoad puts the server's full tool schema in every
 * session's prefix even though deferral is available, and additionally
 * blocks session startup on that server's connection (capped at
 * ALWAYSLOAD_STARTUP_CAP_SECONDS).
 */
export function detectMcpAlwaysLoadHygiene(
  projects: ProjectSummary[],
  projectCwds: Set<string>,
  apiCalls: ApiCallMeta[] = [],
  mcpCoverage = aggregateMcpCoverage(projects),
  pricing?: FindingPricing,
  unusedMcpServers: Set<string> = new Set(),
): WasteFinding | null {
  const configured = loadMcpConfigs(projectCwds)
  const pinned = [...configured.values()].filter(e => e.alwaysLoadPaths.length > 0 && !unusedMcpServers.has(e.normalized))
  if (pinned.length === 0) return null

  // When every observed Claude Code version predates server-level
  // alwaysLoad support, the key is inert — the tools defer normally, so
  // the pin costs nothing and the finding's claim would be false.
  const versions = apiCalls.map(c => c.version).filter(v => v.length > 0)
  if (versions.length > 0 && versions.every(v => versionPredates(v, ALWAYSLOAD_MIN_VERSION))) return null

  const totalSessions = countSessions(projects)
  if (totalSessions === 0) return null

  const coverageByServer = new Map(mcpCoverage.map(c => [c.server, c]))
  const invocationsByServer = new Map<string, number>()
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const [server, data] of Object.entries(session.mcpBreakdown)) {
        invocationsByServer.set(server, (invocationsByServer.get(server) ?? 0) + data.calls)
      }
    }
  }

  const lines: string[] = []
  const fixLines: string[] = []
  const applyServers: Array<{ server: string; paths: string[] }> = []
  let tokensSaved = 0
  let savingsUSD = 0
  const allSessions = projects.flatMap(p => p.sessions)
  for (const entry of pinned) {
    const invocations = invocationsByServer.get(entry.normalized) ?? 0
    const callRate = invocations / totalSessions
    if (callRate >= ALWAYSLOAD_MAX_CALLS_PER_SESSION) continue
    // Prefer real inventory numbers when a session observed them; without
    // an inventory fall back to the 5 tools x 400 tokens convention, and
    // charge every session since alwaysLoad forces the load unconditionally.
    const coverage = coverageByServer.get(entry.normalized)
    const toolsAvailable = coverage?.toolsAvailable ?? TOOLS_PER_MCP_SERVER
    const loadedSessions = coverage?.loadedSessions ?? totalSessions
    const serverTokens = toolsAvailable * TOKENS_PER_MCP_TOOL * loadedSessions
    tokensSaved += serverTokens
    if (pricing) {
      const sessions = coverage ? allSessions.filter(s => mcpServersLoadedIn(s).has(entry.normalized)) : allSessions
      savingsUSD += perSessionSchemaUSD(pricing, sessions, serverTokens)
    }
    lines.push(`${entry.originals.join(', ')}: ${invocations} call${invocations === 1 ? '' : 's'} across ${totalSessions} session${totalSessions === 1 ? '' : 's'}`)
    fixLines.push(`- Remove "alwaysLoad": true from ${entry.originals.join(', ')} in ${entry.alwaysLoadPaths.map(shortHomePath).join(', ')}.`)
    // Original (config-key) name plus the exact files carrying the pin, so
    // the defer-alwaysload plan edits precisely what was observed.
    for (const server of entry.originals) applyServers.push({ server, paths: entry.alwaysLoadPaths })
  }
  if (lines.length === 0) return null

  return {
    id: 'mcp-alwaysload-hygiene',
    title: `${lines.length} alwaysLoad MCP server${lines.length === 1 ? '' : 's'} rarely used`,
    explanation:
      `These servers are pinned with alwaysLoad, so their tool schemas sit in every session's prefix ` +
      `despite deferral being available, and session startup blocks on each server's connection ` +
      `(up to ${ALWAYSLOAD_STARTUP_CAP_SECONDS}s). Usage doesn't justify the pin: ${lines.join('; ')}.`,
    impact: tokensSaved >= ALWAYSLOAD_HIGH_IMPACT_TOKENS ? 'high' : 'medium',
    tokensSaved,
    ...(pricing ? { savingsUSD } : {}),
    apply: { kind: 'defer-alwaysload', servers: applyServers },
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: 'Ask Claude to unpin the rarely-used servers (tool search still discovers their tools on demand):',
      text: fixLines.join('\n'),
    },
  }
}

/**
 * mcp-defer-threshold: an explicit ENABLE_TOOL_SEARCH=auto or auto:N
 * override whose threshold the configured MCP definitions never reach —
 * auto defers only when defs exceed N% of the context window (default 10),
 * so everything still loads upfront while carrying substantial per-session
 * cost. Lowest priority of the family; emitted only on a substantial gap.
 */
export function detectMcpDeferThreshold(
  projects: ProjectSummary[],
  projectCwds: Set<string>,
  homeDir = homedir(),
  pricing?: FindingPricing,
): WasteFinding | null {
  const setting = findDeferralEnvSetting(ENABLE_TOOL_SEARCH_VAR, projectCwds, homeDir)
  if (!setting) return null
  // Must accept exactly what detectMcpDeferralOff yields to this detector
  // (any auto:N, N unbounded), or an out-of-range N would silently slip
  // through both detectors. Oversized values clamp to 100% — a threshold
  // that can never trigger, the strongest form of this finding.
  const match = /^auto(?::(\d+))?$/.exec(setting.value)
  if (!match) return null
  const percent = match[1] !== undefined
    ? Math.min(DEFER_THRESHOLD_MAX_PERCENT, parseInt(match[1], 10))
    : DEFER_THRESHOLD_DEFAULT_PERCENT

  // Inventory anywhere in the window means the auto threshold did trigger
  // and deferral is working; nothing to tune.
  if (anySessionHasMcpInventory(projects)) return null

  const configured = loadMcpConfigs(projectCwds)
  const servers = new Set(configured.keys())
  // Claude-scoped for the same reason as detectMcpDeferralOff: other
  // providers' sessions carry MCP breakdowns but not this override's cost.
  const claudeSessions: SessionSummary[] = []
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!isClaudeSession(session)) continue
      claudeSessions.push(session)
      for (const server of Object.keys(session.mcpBreakdown)) servers.add(server)
    }
  }
  const totalSessions = claudeSessions.length
  if (servers.size === 0) return null
  if (totalSessions === 0) return null

  // No inventory (see suppression above) means per-server tool counts are
  // unknown — same 5 tools x 400 tokens convention as detectUnusedMcp.
  const defsPerSession = servers.size * TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL
  const onePercent = DEFER_THRESHOLD_CONTEXT_WINDOW_TOKENS / 100
  const thresholdTokens = percent * onePercent
  // Deferral kicks in only when defs EXCEED the threshold; at or below it,
  // everything loads upfront.
  if (defsPerSession > thresholdTokens) return null
  if (defsPerSession < DEFER_THRESHOLD_MIN_TOKENS_PER_SESSION) return null

  const tokensSaved = defsPerSession * totalSessions
  // Largest integer N such that the defs still exceed N% — i.e. the loosest
  // auto:N at which deferral actually kicks in.
  const recommendedPercent = Math.max(0, Math.ceil(defsPerSession / onePercent) - 1)
  // If the defs already exceed the default 10% threshold, the override is
  // pure downside: removing it restores default auto behavior, which defers.
  const removeOverride = defsPerSession > DEFER_THRESHOLD_DEFAULT_PERCENT * onePercent

  return {
    id: 'mcp-defer-threshold',
    title: 'MCP tool search auto threshold never triggers',
    explanation:
      `${ENABLE_TOOL_SEARCH_VAR}=${setting.value} is set in ${setting.scope} (${shortHomePath(setting.path)}), ` +
      `deferring MCP tool definitions only when they exceed ${percent}% of the ${formatTokens(DEFER_THRESHOLD_CONTEXT_WINDOW_TOKENS)}-token context window ` +
      `(~${formatTokens(thresholdTokens)} tokens). Your estimated ~${formatTokens(defsPerSession)} tokens of definitions per session fit under that, ` +
      `so every tool still loads upfront in all ${totalSessions} session${totalSessions === 1 ? '' : 's'}.`,
    impact: tokensSaved >= DEFER_THRESHOLD_MEDIUM_IMPACT_TOKENS ? 'medium' : 'low',
    tokensSaved,
    ...(pricing ? { savingsUSD: perSessionSchemaUSD(pricing, claudeSessions, tokensSaved) } : {}),
    apply: {
      kind: 'defer-threshold',
      settingPath: setting.path,
      settingScope: setting.scope,
      value: setting.value,
      recommendedPercent,
      removeOverride,
    },
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: 'Ask Claude to tighten the auto threshold:',
      text: removeOverride
        ? `Remove the ${ENABLE_TOOL_SEARCH_VAR}=${setting.value} override from ${setting.path}; the default auto threshold (${DEFER_THRESHOLD_DEFAULT_PERCENT}%) already defers this volume of tool definitions.`
        : `In ${setting.path}, change ${ENABLE_TOOL_SEARCH_VAR}=${setting.value} to ${ENABLE_TOOL_SEARCH_VAR}=auto:${recommendedPercent} so ~${formatTokens(defsPerSession)} tokens of MCP tool definitions per session are deferred instead of loaded upfront.`,
    },
  }
}

function parseAutoCompactWindow(value: unknown): number | null {
  const match = /^(\d+)(k?)$/i.exec(String(value).trim())
  const tokens = match ? Number(match[1]) * (match[2] ? 1000 : 1) : NaN
  return tokens >= IDLE_COMPACT_FLOOR_TOKENS && tokens <= AUTO_COMPACT_WINDOW_MAX_TOKENS ? tokens : null
}

export function detectIdleCompactionBlocked(
  projects: ProjectSummary[],
  projectCwds: Set<string>,
  apiCalls: ApiCallMeta[],
  homeDir = homedir(),
): WasteFinding | null {
  const onOneHourCache = projects.some(p => p.sessions.some(s => s.turns.some(t =>
    t.assistantCalls.some(c => c.provider === 'claude' && (c.cacheCreationOneHourTokens ?? 0) > 0))))
  if (!onOneHourCache) return null
  if (!apiCalls.some(c => parseVersion(c.version) && !versionPredates(c.version, IDLE_COMPACTION_MIN_VERSION))) return null
  if (findClaudeSetting('idleCompaction', projectCwds, homeDir)?.value === false) return null
  if (findClaudeSetting('autoCompactEnabled', projectCwds, homeDir)?.value === false) return null
  const disableAuto = findDeferralEnvSetting('DISABLE_AUTO_COMPACT', projectCwds, homeDir)
  if (disableAuto && !isEnvValueFalse(disableAuto.value)) return null

  const envWindow = findDeferralEnvSetting(AUTO_COMPACT_WINDOW_VAR, projectCwds, homeDir)
  const keyWindow = findClaudeSetting('autoCompactWindow', projectCwds, homeDir)
  const fromEnv = envWindow !== null && parseAutoCompactWindow(envWindow.value) !== null
  const windowHit = fromEnv ? envWindow : keyWindow
  const window = windowHit ? parseAutoCompactWindow(windowHit.value) : null
  if (!windowHit || window === null) return null

  const thresholdHit = findDeferralEnvSetting(IDLE_COMPACT_MIN_TOKENS_VAR, projectCwds, homeDir)
  const thresholdSet = thresholdHit !== null && /^\d+$/.test(thresholdHit.value) && Number(thresholdHit.value) > 0
  const threshold = thresholdSet ? Math.max(IDLE_COMPACT_FLOOR_TOKENS, Number(thresholdHit.value)) : IDLE_COMPACT_DEFAULT_MIN_TOKENS
  if (window > threshold) return null

  const windowSetting = fromEnv ? `${AUTO_COMPACT_WINDOW_VAR}=${windowHit.value}` : `"autoCompactWindow": ${windowHit.value}`
  const thresholdWhere = thresholdSet
    ? `${IDLE_COMPACT_MIN_TOKENS_VAR}=${thresholdHit.value} in ${thresholdHit.scope} (${shortHomePath(thresholdHit.path)})`
    : 'its default'
  const thresholdFile = thresholdSet && thresholdHit.scope !== SHELL_PROFILE_SCOPE ? shortHomePath(thresholdHit.path) : '~/.claude/settings.json'
  const lowerThreshold = `"${IDLE_COMPACT_MIN_TOKENS_VAR}": "${IDLE_COMPACT_FLOOR_TOKENS}"`

  return {
    id: 'idle-compaction-blocked',
    title: 'Auto-compact window blocks idle compaction',
    explanation:
      `${windowSetting} in ${windowHit.scope} (${shortHomePath(windowHit.path)}) compacts at ${formatTokens(window)} tokens, ` +
      `at or below the ${formatTokens(threshold)}-token idle compaction threshold (${thresholdWhere}). ` +
      `Idle compaction (on by default since Claude Code v${IDLE_COMPACTION_MIN_VERSION}) only runs once the context reaches that threshold, so it never runs: ` +
      `a conversation left for about an hour is not compacted before its prompt cache expires, and the next message writes the whole context to the cache again. ` +
      `Unsetting the window does not help on a 200K-context model, which compacts before 200K too; \`/autocompact\` with no argument shows the window in use.`,
    impact: 'low',
    tokensSaved: 0,
    fix: window > IDLE_COMPACT_FLOOR_TOKENS
      ? {
        type: 'paste',
        destination: 'manual',
        label: `Lower the idle compaction threshold below the window, in the "env" block of ${thresholdFile}:`,
        text: lowerThreshold,
      }
      : {
        type: 'paste',
        destination: 'manual',
        label: `The window is at its ${formatTokens(IDLE_COMPACT_FLOOR_TOKENS)} minimum, so no threshold can sit below it. Raise the window in ${shortHomePath(windowHit.path)} and lower the threshold:`,
        text: fromEnv
          ? `"env": { "${AUTO_COMPACT_WINDOW_VAR}": "150000", ${lowerThreshold} }`
          : `"autoCompactWindow": 150000,\n"env": { ${lowerThreshold} }`,
      },
  }
}

function expandImports(filePath: string, seen: Set<string>, depth: number): { totalLines: number; importedFiles: number } {
  if (depth > MAX_IMPORT_DEPTH || seen.has(filePath)) return { totalLines: 0, importedFiles: 0 }
  seen.add(filePath)
  const content = readSessionFileSync(filePath)
  if (content === null) return { totalLines: 0, importedFiles: 0 }

  let totalLines = content.split('\n').length
  let importedFiles = 0
  const dir = join(filePath, '..')

  IMPORT_PATTERN.lastIndex = 0
  for (const match of content.matchAll(IMPORT_PATTERN)) {
    const rawPath = match[1]
    if (!rawPath) continue
    const resolved = rawPath.startsWith('/') ? rawPath : join(dir, rawPath)
    if (!existsSync(resolved)) continue
    const nested = expandImports(resolved, seen, depth + 1)
    totalLines += nested.totalLines
    importedFiles += 1 + nested.importedFiles
  }

  return { totalLines, importedFiles }
}

export function detectBloatedClaudeMd(projectCwds: Set<string>): WasteFinding | null {
  const bloated: { path: string; expandedLines: number; imports: number }[] = []

  for (const cwd of projectCwds) {
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md']) {
      const fullPath = join(cwd, name)
      if (!existsSync(fullPath)) continue
      const { totalLines, importedFiles } = expandImports(fullPath, new Set(), 0)
      if (totalLines > CLAUDEMD_HEALTHY_LINES) {
        bloated.push({ path: `${shortHomePath(cwd)}/${name}`, expandedLines: totalLines, imports: importedFiles })
      }
    }
  }

  if (bloated.length === 0) return null

  const sorted = bloated.sort((a, b) => b.expandedLines - a.expandedLines)
  const worst = sorted[0]
  const totalExtraLines = sorted.reduce((s, b) => s + (b.expandedLines - CLAUDEMD_HEALTHY_LINES), 0)
  const tokensSaved = totalExtraLines * CLAUDEMD_TOKENS_PER_LINE

  const list = sorted.slice(0, TOP_ITEMS_PREVIEW).map(b => {
    const importNote = b.imports > 0 ? ` with ${b.imports} @-import${b.imports > 1 ? 's' : ''}` : ''
    return `${b.path} (${b.expandedLines} lines${importNote})`
  }).join(', ')

  return {
    id: 'claude-md-too-long',
    title: `Your CLAUDE.md is too long`,
    explanation: `${list}. CLAUDE.md plus all @-imported files load into every API call. Trimming below ${CLAUDEMD_HEALTHY_LINES} lines saves ~${formatTokens(tokensSaved)} tokens per call.`,
    impact: worst.expandedLines > CLAUDEMD_HIGH_THRESHOLD_LINES ? 'high' : 'medium',
    tokensSaved,
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: 'Ask Claude in the current session to trim it:',
      text: `Review CLAUDE.md and all @-imported files. Cut total expanded content to under ${CLAUDEMD_HEALTHY_LINES} lines. Remove anything Claude can figure out from the code itself. Keep only rules, gotchas, and non-obvious conventions.`,
    },
  }
}

export const READ_TOOL_NAMES = new Set(['Read', 'Grep', 'Glob', 'FileReadTool', 'GrepTool', 'GlobTool'])
export const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'FileEditTool', 'FileWriteTool', 'NotebookEdit'])
export const BASH_TOOL_NAMES = new Set(['Bash', 'BashTool', 'PowerShell', 'PowerShellTool'])
// Writing a new file has nothing to read first; counting Write flagged subagents
// that produce reports as editing blind. Not EDIT_TOOL_NAMES: act report baselines use that.
const RATIO_EDIT_TOOL_NAMES = new Set(['Edit', 'FileEditTool', 'NotebookEdit'])

export function detectLowReadEditRatio(calls: ToolCall[]): WasteFinding | null {
  let reads = 0
  let edits = 0
  let recentEdits = 0
  let recentReads = 0
  for (const call of calls) {
    if (READ_TOOL_NAMES.has(call.name)) {
      reads++
      if (call.recent) recentReads++
    } else if (BASH_TOOL_NAMES.has(call.name) && call.input['readShaped'] === true) {
      // A session that looks things up with rg/cat/git log IS reading (#941):
      // ignoring shell reads scored disciplined rg-first workflows as
      // reckless editors (90%+ of real reads were invisible to this ratio).
      reads++
      if (call.recent) recentReads++
    } else if (RATIO_EDIT_TOOL_NAMES.has(call.name)) {
      edits++
      if (call.recent) recentEdits++
    }
  }

  if (edits < MIN_EDITS_FOR_RATIO) return null
  const ratio = reads / edits
  if (ratio >= HEALTHY_READ_EDIT_RATIO) return null

  const impact: Impact = ratio < LOW_RATIO_HIGH_THRESHOLD ? 'high' : ratio < LOW_RATIO_MEDIUM_THRESHOLD ? 'medium' : 'low'
  const extraReadsNeeded = Math.max(Math.round(edits * HEALTHY_READ_EDIT_RATIO) - reads, 0)
  const tokensSaved = extraReadsNeeded * AVG_TOKENS_PER_READ

  let trend: Trend | 'resolved' = 'active'
  if (recentEdits >= MIN_EDITS_FOR_RATIO) {
    const recentRatio = recentReads / recentEdits
    if (recentRatio >= HEALTHY_READ_EDIT_RATIO) trend = 'resolved'
    else if (recentRatio > ratio * (1 / IMPROVING_THRESHOLD)) trend = 'improving'
  }
  if (trend === 'resolved') return null

  return {
    id: 'read-edit-ratio',
    title: 'Claude edits more than it reads',
    explanation: `Claude made ${reads} reads and ${edits} edits (ratio ${ratio.toFixed(1)}:1). A healthy ratio is ${HEALTHY_READ_EDIT_RATIO}+ reads per edit. Editing without reading leads to retries and wasted tokens.`,
    impact,
    tokensSaved,
    fix: {
      type: 'paste',
      destination: 'claude-md',
      label: 'Add to your CLAUDE.md:',
      text: 'Before editing any file, read it first. Before modifying a function, grep for all callers. Research before you edit.',
    },
    trend,
  }
}

const DEFAULT_CACHE_BASELINE_TOKENS = 50_000
const CACHE_BASELINE_QUANTILE = 0.25
const CACHE_BLOAT_MULTIPLIER = 1.4
const CACHE_VERSION_MIN_SAMPLES = 5
const CACHE_VERSION_DIFF_THRESHOLD = 10_000

function computeBudgetAwareCacheBaseline(projects: ProjectSummary[]): number {
  const sessions = projects.flatMap(p => p.sessions)
  if (sessions.length === 0) return DEFAULT_CACHE_BASELINE_TOKENS
  const cacheWrites = sessions.map(s => s.totalCacheWriteTokens).filter(n => n > 0)
  if (cacheWrites.length < MIN_API_CALLS_FOR_CACHE) return DEFAULT_CACHE_BASELINE_TOKENS
  const sorted = cacheWrites.sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length * CACHE_BASELINE_QUANTILE)] || DEFAULT_CACHE_BASELINE_TOKENS
}

export function detectCacheBloat(apiCalls: ApiCallMeta[], projects: ProjectSummary[], dateRange?: DateRange, pricing?: FindingPricing): WasteFinding | null {
  if (apiCalls.length < MIN_API_CALLS_FOR_CACHE) return null

  const sorted = apiCalls.map(c => c.cacheCreationTokens).sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const baseline = computeBudgetAwareCacheBaseline(projects)
  const bloatThreshold = baseline * CACHE_BLOAT_MULTIPLIER

  if (median < bloatThreshold) return null

  const recentCalls = apiCalls.filter(c => c.recent)
  const totalBloated = apiCalls.filter(c => c.cacheCreationTokens > bloatThreshold).length
  const recentBloated = recentCalls.filter(c => c.cacheCreationTokens > bloatThreshold).length
  const trend = sessionTrend(recentBloated, totalBloated, dateRange, recentCalls.length > 0)
  if (trend === 'resolved') return null

  const versionCounts = new Map<string, { total: number; count: number }>()
  for (const call of apiCalls) {
    if (!call.version) continue
    const entry = versionCounts.get(call.version) ?? { total: 0, count: 0 }
    entry.total += call.cacheCreationTokens
    entry.count++
    versionCounts.set(call.version, entry)
  }
  const versionAvgs = [...versionCounts.entries()]
    .filter(([, d]) => d.count >= CACHE_VERSION_MIN_SAMPLES)
    .map(([v, d]) => ({ version: v, avg: Math.round(d.total / d.count) }))
    .sort((a, b) => b.avg - a.avg)

  const excess = median - baseline
  const tokensSaved = excess * apiCalls.length
  const savingsUSD = pricing
    ? apiCalls.reduce((sum, call) => sum + sessionTokensUSD(pricing, call.sessionId, excess, 'cacheWrite'), 0)
    : undefined

  let versionNote = ''
  if (versionAvgs.length >= 2) {
    const [high, ...rest] = versionAvgs
    const low = rest[rest.length - 1]
    if (high.avg - low.avg > CACHE_VERSION_DIFF_THRESHOLD) {
      versionNote = ` Version ${high.version} averages ${formatTokens(high.avg)} vs ${low.version} at ${formatTokens(low.avg)}.`
    }
  }

  return {
    id: 'warmup-heavy',
    title: 'Session warmup is unusually large',
    explanation: `Median cache_creation per call is ${formatTokens(median)} tokens, about ${formatTokens(excess)} above your baseline of ${formatTokens(baseline)}.${versionNote}`,
    impact: excess > CACHE_EXCESS_HIGH_THRESHOLD ? 'high' : 'medium',
    tokensSaved,
    ...(savingsUSD !== undefined ? { savingsUSD } : {}),
    fix: {
      type: 'paste',
      destination: 'shell-config',
      label: 'Check for recent Claude Code updates or heavy MCP/skill additions. As a workaround (not officially supported), add to ~/.zshrc or ~/.bashrc:',
      text: 'export ANTHROPIC_CUSTOM_HEADERS=\'User-Agent: claude-cli/2.1.98 (external, sdk-cli)\'',
    },
    trend,
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  try {
    const entries = await readdir(dir)
    return entries.filter(e => e.endsWith('.md')).map(e => e.replace(/\.md$/, ''))
  } catch { return [] }
}

async function listSkillDirs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  try {
    const entries = await readdir(dir)
    const names: string[] = []
    for (const entry of entries) {
      if (existsSync(join(dir, entry, 'SKILL.md'))) names.push(entry)
    }
    return names
  } catch { return [] }
}

export async function detectGhostAgents(calls: ToolCall[]): Promise<WasteFinding | null> {
  const defined = await listMarkdownFiles(join(homedir(), '.claude', 'agents'))
  if (defined.length === 0) return null

  const invoked = new Set<string>()
  for (const call of calls) {
    if (call.name !== 'Agent' && call.name !== 'Task') continue
    const subType = call.input.subagent_type as string | undefined
    if (subType) invoked.add(subType)
  }

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_AGENT_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    id: 'unused-agents',
    title: `${ghosts.length} custom agent${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `Defined in ~/.claude/agents/ but never invoked in this period: ${list}. Each adds ~${TOKENS_PER_AGENT_DEF} tokens to the Task tool schema on every session.`,
    impact: ghosts.length >= GHOST_AGENTS_HIGH_THRESHOLD ? 'high' : ghosts.length >= GHOST_AGENTS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused agent${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/agents/${name}.md ~/.claude/agents/.archived/`).join('\n'),
    },
    apply: { kind: 'archive', names: ghosts },
  }
}

export async function detectGhostSkills(calls: ToolCall[], commandNames: string[] = []): Promise<WasteFinding | null> {
  const defined = await listSkillDirs(join(homedir(), '.claude', 'skills'))
  if (defined.length === 0) return null

  const invoked = new Set<string>()
  for (const call of calls) {
    if (call.name !== 'Skill') continue
    const skillName = (call.input.skill as string) || (call.input.name as string)
    if (skillName) invoked.add(skillName)
  }
  for (const name of commandNames) invoked.add(name)

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_SKILL_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    id: 'unused-skills',
    title: `${ghosts.length} skill${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `In ~/.claude/skills/ but not invoked this period: ${list}. Each adds ~${TOKENS_PER_SKILL_DEF} tokens of metadata to every session.`,
    impact: ghosts.length >= GHOST_SKILLS_HIGH_THRESHOLD ? 'high' : ghosts.length >= GHOST_SKILLS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused skill${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/skills/${name} ~/.claude/skills/.archived/`).join('\n'),
    },
    apply: { kind: 'archive', names: ghosts },
  }
}

/// The slash commands a user message names, as the ghost-command detector
/// counts them: `<command-name>` tags and `/name` tokens.
export function commandNames(text: string): string[] {
  const names: string[] = []
  for (const m of text.matchAll(COMMAND_PATTERN)) {
    const name = (m[1] || m[2] || '').trim().replace(/^\//, '')
    if (name) names.push(name)
  }
  return names
}

export async function detectGhostCommands(names: string[]): Promise<WasteFinding | null> {
  const defined = await listMarkdownFiles(join(homedir(), '.claude', 'commands'))
  if (defined.length === 0) return null

  const invoked = new Set(names)

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_COMMAND_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    id: 'unused-commands',
    title: `${ghosts.length} slash command${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `In ~/.claude/commands/ but not referenced this period: ${list}. Each adds ~${TOKENS_PER_COMMAND_DEF} tokens of definition per session.`,
    impact: ghosts.length >= GHOST_COMMANDS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused command${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/commands/${name}.md ~/.claude/commands/.archived/`).join('\n'),
    },
    apply: { kind: 'archive', names: ghosts },
  }
}

export function detectBashBloat(projectCwds: Iterable<string> = []): WasteFinding | null {
  const setting = findDeferralEnvSetting('BASH_MAX_OUTPUT_LENGTH', projectCwds)?.value ?? process.env['BASH_MAX_OUTPUT_LENGTH']
  const configured = setting ? parseInt(setting, 10) : null

  if (configured !== null && configured <= BASH_RECOMMENDED_LIMIT) return null

  const limit = configured ?? BASH_DEFAULT_LIMIT
  const extraChars = limit - BASH_RECOMMENDED_LIMIT
  const tokensSaved = Math.round(extraChars * BASH_TOKENS_PER_CHAR)

  return {
    id: 'bash-output-cap',
    title: 'Shrink bash output limit',
    explanation: `Your bash output cap is ${(limit / 1000).toFixed(0)}K chars (${configured ? 'configured' : 'default'}). Most output fits in ${(BASH_RECOMMENDED_LIMIT / 1000).toFixed(0)}K. The extra ~${formatTokens(tokensSaved)} tokens per bash call is trailing noise.`,
    impact: 'medium',
    tokensSaved,
    // Claude Code on Windows takes it from the user's variables, not from a shell file.
    fix: process.platform === 'win32'
      ? { type: 'command', label: 'Run once, then open a new terminal:', text: `setx BASH_MAX_OUTPUT_LENGTH ${BASH_RECOMMENDED_LIMIT}` }
      : {
          type: 'paste',
          destination: 'shell-config',
          label: 'Add to ~/.zshrc or ~/.bashrc:',
          text: `export BASH_MAX_OUTPUT_LENGTH=${BASH_RECOMMENDED_LIMIT}`,
        },
  }
}

/// The same long block opening many sessions: a spec, a repo dump, a standing
/// brief. Every repeat is input tokens for context that could live in
/// CLAUDE.md or in a file read on demand. The first paste is the honest cost
/// of saying it once, so only the repeats count as savings.
export function detectRecurringContext(openers: SessionOpener[]): WasteFinding | null {
  type Group = { sessions: number; chars: number; preview: string; projects: Set<string> }
  const groups = new Map<string, Group>()
  for (const o of openers) {
    const g = groups.get(o.hash)
    if (!g) {
      groups.set(o.hash, { sessions: 1, chars: o.chars, preview: o.preview, projects: new Set([o.project]) })
      continue
    }
    g.sessions++
    // Only the hashed prefix is known to match, so size the block by the
    // smallest occurrence rather than claiming the longest.
    g.chars = Math.min(g.chars, o.chars)
    g.projects.add(o.project)
  }

  const repeated = [...groups.values()]
    .filter(g => g.sessions >= RECURRING_CONTEXT_MIN_SESSIONS)
    .map(g => ({ ...g, tokens: Math.round((g.sessions - 1) * g.chars * BASH_TOKENS_PER_CHAR) }))
    .sort((a, b) => b.tokens - a.tokens)
  if (repeated.length === 0) return null

  const tokensSaved = repeated.reduce((sum, g) => sum + g.tokens, 0)
  const top = repeated[0]
  const preview = repeated.slice(0, RECURRING_CONTEXT_PREVIEW)
  const list = preview
    .map(g => {
      const where = g.projects.size === 1
        ? [...g.projects][0].split('-').filter(Boolean).pop() ?? [...g.projects][0]
        : `${g.projects.size} projects`
      return `"${g.preview}..." — ${g.sessions} sessions in ${where}, ~${formatTokens(g.tokens)} tokens`
    })
    .join('; ')
  const extra = repeated.length > preview.length ? `; +${repeated.length - preview.length} more` : ''

  return {
    id: 'recurring-context',
    title: `Same ${(top.chars / 1024).toFixed(1)} KB block pasted at the start of ${top.sessions} sessions`,
    explanation: `These sessions open with a block you have pasted before, so you pay input tokens for the same context every time: ${list}${extra}. Standing rules belong in CLAUDE.md; reference material belongs in a file Claude reads on demand. Only the repeats are counted, not the first paste.`,
    impact: tokensSaved >= RECURRING_CONTEXT_HIGH_IMPACT_TOKENS ? 'high' : tokensSaved >= RECURRING_CONTEXT_MEDIUM_IMPACT_TOKENS ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'paste',
      destination: 'prompt',
      label: 'Ask Claude to give this block a permanent home:',
      text: `I open many sessions by pasting this block:\n"${top.preview}..."\nMove it into CLAUDE.md if it is a standing rule, or into a file you read on demand if it is reference material, then tell me the one-line pointer to start sessions with instead.`,
    },
  }
}

function sessionTokenTotal(session: ProjectSummary['sessions'][number]): number {
  return session.totalInputTokens
    + sessionBillableOutputTokens(session)
    + session.totalCacheReadTokens
    + session.totalCacheWriteTokens
}

// Sidechain transcripts are real usage, so they stay in project totals and in
// token/cost calibration. They are not user-started sessions, however, and
// should never enter optimize heuristics whose unit is a human work session.
// Keep that distinction local to optimize instead of deleting sidechains from
// ProjectSummary, which would under-report the work delegated to subagents.
// A session left with only Claude Code's background usage, because its messages
// count in a fork, stays out of them too. So does a day of an imported bill: it
// is no session, and nothing says what was edited or committed in it.
function isOptimizeSession(session: ProjectSummary['sessions'][number]): boolean {
  return isUserStartedSession(session)
    && !session.turns.some(t => t.assistantCalls.some(c => c.deduplicationKey?.startsWith(CURSOR_IMPORT_KEY_PREFIX)))
    && !(session.apiCalls === 0 && session.turns.some(t => t.assistantCalls.some(c => isBackgroundKey(c.deduplicationKey))))
}

function optimizeSessionCount(projects: ProjectSummary[]): number {
  return projects.reduce(
    (total, project) => total + project.sessions.filter(isUserStartedSession).length,
    0,
  )
}

function sessionEffectiveContextTokens(session: ProjectSummary['sessions'][number]): number {
  return session.totalInputTokens
    + session.totalCacheReadTokens * CACHE_READ_DISCOUNT
    + session.totalCacheWriteTokens * CACHE_WRITE_MULTIPLIER
}

function formatContextRatio(ratio: number): string {
  if (ratio >= CONTEXT_BLOAT_RATIO_DISPLAY_CAP) return `${CONTEXT_BLOAT_RATIO_DISPLAY_CAP}+`
  return ratio.toFixed(1)
}

// ============================================================================
// Worth-it / low-worth-session detector helpers
// ============================================================================

// Use (\s|$|--) instead of \b after commit/push so `git commit-tree` and
// `git commit-graph` are not treated as deliveries. The `--` clause keeps
// `git commit --amend` matching as a real delivery command. Git's global
// options (`git -C dir commit`, `git -c user.name=x commit`) may sit between
// `git` and the subcommand.
const DELIVERY_COMMAND_PATTERNS = [
  /(?:^|[;&|(\n]\s*|\b(?:do|then)\s+)git(?:\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?)*\s+(?:commit|push)(?=\s|$|--)(?![^;&|\n]*--dry-run)/,
  /(?:^|[;&|(\n]\s*|\b(?:do|then)\s+)gh\s+pr\s+(?:create|merge)(?=\s|$|--)(?![^;&|\n]*--dry-run)/,
]

// bashBreakdown keys are base command names (`git`), so delivery is read from
// the full command text each call keeps in its tool sequence.
function sessionDeliveryCommand(session: ProjectSummary['sessions'][number]): string | null {
  for (const turn of session.turns) {
    for (const call of turn.assistantCalls) {
      for (const tool of call.toolSequence?.flat() ?? []) {
        const command = tool.command
        if (command && DELIVERY_COMMAND_PATTERNS.some(pattern => pattern.test(command))) return command
      }
    }
  }
  return null
}

function hasCategoryBreakdownData(session: ProjectSummary['sessions'][number]): boolean {
  return Object.values(session.categoryBreakdown).some(category =>
    category.turns > 0
    || category.costUSD > 0
    || category.retries > 0
    || category.editTurns > 0
    || category.oneShotTurns > 0
  )
}

function sessionEditTurns(session: ProjectSummary['sessions'][number]): number {
  if (hasCategoryBreakdownData(session)) {
    return Object.values(session.categoryBreakdown).reduce((sum, c) => sum + c.editTurns, 0)
  }
  return session.turns.filter(turn => turn.hasEdits).length
}

function sessionOneShotTurns(session: ProjectSummary['sessions'][number]): number {
  if (hasCategoryBreakdownData(session)) {
    return Object.values(session.categoryBreakdown).reduce((sum, c) => sum + c.oneShotTurns, 0)
  }
  return session.turns.filter(turn => turn.hasEdits && turn.retries === 0).length
}

function sessionRetryCount(session: ProjectSummary['sessions'][number]): number {
  if (hasCategoryBreakdownData(session)) {
    return Object.values(session.categoryBreakdown).reduce((sum, c) => sum + c.retries, 0)
  }
  return session.turns.reduce((sum, turn) => sum + turn.retries, 0)
}

// Counted the way the classifier counts retries: one per edit tool call.
function sessionEditSteps(session: ProjectSummary['sessions'][number]): number {
  let steps = 0
  for (const turn of session.turns) {
    for (const call of turn.assistantCalls) {
      const tools = call.toolSequence?.length ? call.toolSequence.flat().map(t => t.tool) : call.tools
      steps += tools.filter(tool => EDIT_TOOLS.has(tool)).length
    }
  }
  return steps
}

// Token-savings estimate for a low-worth candidate. Two regimes:
//   - No-edit sessions: a bounded fraction of full session tokens is counted
//     as recoverable. Full cost is an upper bound, not a point estimate:
//     read-only work may still contain useful exploration or analysis.
//   - Sessions with edits but with retries / no one-shot: only the retry
//     fraction is counted as recoverable. Edits may still have been useful;
//     we credit the model with that and only flag the retry overhead.
// A retry is a re-edit, so the fraction is retries over edit steps, not over
// user prompts (an agent loop can make dozens of edits per prompt).
function lowWorthRecoveryFraction(
  session: ProjectSummary['sessions'][number],
  editTurns: number,
  retries: number,
): number {
  if (editTurns === 0) return WORTH_IT_NO_EDIT_RECOVERY_FRACTION
  const editSteps = sessionEditSteps(session)
  if (editSteps === 0) return 0
  return Math.min(1, Math.max(0, retries / editSteps))
}

// Session-opener texts, the single source of truth shared by the optimize
// findings below and by `codeburn guard` (SessionStart hook). Kept as
// constants so the two surfaces can never drift.
export const LOW_WORTH_OPENER = 'Before continuing, name the deliverable in one sentence (PR title, file changed, command output you expect). Stop and check with me if (a) you spend more than 10 minutes without an edit, or (b) the same approach fails twice. Do not retry past two attempts on any single fix.'
export const CONTEXT_HEAVY_OPENER = 'Start fresh before continuing. Use only the current goal, the relevant files, the failing command/output, and the constraints below. Restate the working context in under 10 bullets before editing.'

export type LowWorthCandidate = {
  project: string
  sessionId: string
  date: string
  cost: number
  tokens: number
  /// The session's real cost times the same recovery fraction as `tokens`.
  recoverableUSD: number
  reasons: string[]
}

export function findLowWorthCandidates(projects: ProjectSummary[]): LowWorthCandidate[] {
  const candidates: LowWorthCandidate[] = []

  for (const project of projects) {
    for (const session of project.sessions) {
      if (!isOptimizeSession(session)) continue
      if (session.totalCostUSD < WORTH_IT_MIN_COST_USD) continue
      if (sessionDeliveryCommand(session)) continue

      const editTurns = sessionEditTurns(session)
      const oneShotTurns = sessionOneShotTurns(session)
      const retries = sessionRetryCount(session)
      const reasons: string[] = []

      if (editTurns === 0 && session.totalCostUSD >= WORTH_IT_NO_EDIT_MIN_COST_USD) {
        reasons.push('no edit turns')
      }
      if (retries >= WORTH_IT_MIN_RETRIES) {
        reasons.push(`${retries} retries`)
      }
      if (
        editTurns > 0
        && oneShotTurns === 0
        && retries >= WORTH_IT_RETRY_WITH_EDIT_MIN_RETRIES
      ) {
        reasons.push('no one-shot edit turns')
      }

      if (reasons.length === 0) continue

      const fraction = lowWorthRecoveryFraction(session, editTurns, retries)
      candidates.push({
        project: project.project,
        sessionId: session.sessionId,
        date: session.firstTimestamp.slice(0, 10),
        cost: session.totalCostUSD,
        tokens: Math.round(sessionTokenTotal(session) * fraction),
        recoverableUSD: session.totalCostUSD * fraction,
        reasons,
      })
    }
  }

  candidates.sort((a, b) =>
    b.cost - a.cost
    || a.date.localeCompare(b.date)
    || a.project.localeCompare(b.project)
    || a.sessionId.localeCompare(b.sessionId)
  )
  return candidates
}

export function detectLowWorthSessions(projects: ProjectSummary[], provider?: string): WasteFinding | null {
  const candidates = findLowWorthCandidates(projects)
  if (candidates.length === 0) return null

  const preview = candidates.slice(0, WORTH_IT_PREVIEW)
  const list = preview
    .map(s => `${s.project}/${s.sessionId} on ${s.date}: ${formatCost(s.cost)} (${s.reasons.join(', ')})`)
    .join('; ')
  const extra = candidates.length > preview.length ? `; +${candidates.length - preview.length} more` : ''
  // Per-candidate `tokens` is already the recoverable estimate (bounded
  // no-edit fraction, retry-fraction for edit-with-retries). Sum across candidates.
  const tokensSaved = Math.round(candidates.reduce((sum, s) => sum + s.tokens, 0))
  const savingsUSD = candidates.reduce((sum, s) => sum + s.recoverableUSD, 0)
  const totalCost = candidates.reduce((sum, s) => sum + s.cost, 0)

  // Three tiers consistent with detectContextBloat: high at >=10 candidates
  // or >=$50 total spend at risk; low at <=2 candidates AND <$10 total;
  // medium in between.
  let impact: Impact
  if (candidates.length >= WORTH_IT_HIGH_MIN_CANDIDATES || totalCost >= WORTH_IT_HIGH_TOTAL_COST_USD) {
    impact = 'high'
  } else if (candidates.length <= WORTH_IT_LOW_MAX_CANDIDATES && totalCost < WORTH_IT_LOW_MAX_TOTAL_COST_USD) {
    impact = 'low'
  } else {
    impact = 'medium'
  }

  return {
    id: 'low-worth-sessions',
    title: `${candidates.length} possibly low-worth expensive session${candidates.length === 1 ? '' : 's'}`,
    explanation: `Sessions with meaningful spend but weak delivery signals: ${list}${extra}. This is a review candidate, not proof of waste: CodeBurn flags missing edit turns, repeated retries, and sessions without git delivery commands so you can decide whether the work was worth its cost before it becomes a habit.`,
    impact,
    tokensSaved,
    savingsUSD,
    sessions: candidates.map(({ project, sessionId, recoverableUSD }) => ({ project, sessionId, usd: recoverableUSD })),
    fix: {
      type: 'paste',
      destination: 'session-opener',
      label: sessionOpenerLabel(optimizeRemediationCopy(provider)),
      text: LOW_WORTH_OPENER,
    },
  }
}

export type ContextBloatCandidate = {
  project: string
  sessionId: string
  date: string
  effectiveInputTokens: number
  outputTokens: number
  ratio: number
  excessInputTokens: number
  growthRatio: number | null
}

export function findContextBloatCandidates(projects: ProjectSummary[]): ContextBloatCandidate[] {
  const candidates: ContextBloatCandidate[] = []

  for (const project of projects) {
    const sessions = project.sessions.filter(isOptimizeSession).sort((a, b) =>
      new Date(a.firstTimestamp).getTime() - new Date(b.firstTimestamp).getTime()
    )
    let previousInputTokens: number | null = null
    let previousTimestampMs: number | null = null

    for (const session of sessions) {
      const inputTokens = sessionEffectiveContextTokens(session)
      // Generated tokens: exclusive providers add reasoning; inclusive ones
      // already folded it into totalOutputTokens (#1078 / #1115).
      const outputTokens = sessionBillableOutputTokens(session)
      const ratio = inputTokens / Math.max(outputTokens, 1)
      const currentMs = new Date(session.firstTimestamp).getTime()
      const gapMs = previousTimestampMs !== null ? currentMs - previousTimestampMs : null
      // Suppress growth ratio when the previous session is too far back to be
      // a meaningful baseline (e.g. a small test run weeks before a real
      // working session would otherwise produce alarming "1000x" figures).
      const growthRatio = previousInputTokens !== null
        && previousInputTokens > 0
        && gapMs !== null
        && gapMs <= CONTEXT_BLOAT_GROWTH_MAX_GAP_MS
        ? inputTokens / previousInputTokens
        : null

      // Anchor growth to the immediately previous project session, even if
      // that session is below threshold and never becomes a finding.
      previousInputTokens = inputTokens
      previousTimestampMs = currentMs

      if (inputTokens < CONTEXT_BLOAT_MIN_INPUT_TOKENS) continue
      if (ratio < CONTEXT_BLOAT_MIN_RATIO) continue

      candidates.push({
        project: project.project,
        sessionId: session.sessionId,
        date: session.firstTimestamp.slice(0, 10),
        effectiveInputTokens: inputTokens,
        outputTokens,
        ratio,
        excessInputTokens: Math.max(0, inputTokens - outputTokens * CONTEXT_BLOAT_TARGET_RATIO),
        growthRatio,
      })
    }
  }

  candidates.sort((a, b) =>
    b.excessInputTokens - a.excessInputTokens
    || a.date.localeCompare(b.date)
    || a.project.localeCompare(b.project)
    || a.sessionId.localeCompare(b.sessionId)
  )
  return candidates
}

export function detectContextBloat(projects: ProjectSummary[], excludedSessionIds?: ReadonlySet<string>, provider?: string): WasteFinding | null {
  const candidates = findContextBloatCandidates(projects)
    .filter(c => !excludedSessionIds?.has(c.sessionId))
  if (candidates.length === 0) return null

  const preview = candidates.slice(0, CONTEXT_BLOAT_PREVIEW)
  const list = preview
    .map(c => {
      const growth = c.growthRatio !== null && c.growthRatio >= CONTEXT_BLOAT_GROWTH_RATIO
        ? `, ${c.growthRatio.toFixed(1)}x previous session input`
        : ''
      return `${c.project}/${c.sessionId} on ${c.date}: ${formatTokens(c.effectiveInputTokens)} effective input/cache vs ${formatTokens(c.outputTokens)} output (${formatContextRatio(c.ratio)}:1${growth})`
    })
    .join('; ')
  const extra = candidates.length > preview.length ? `; +${candidates.length - preview.length} more` : ''
  // Savings estimate only counts context above a healthier 15:1 input-output ratio.
  // Detection stays stricter at 25:1 so borderline sessions are not shown.
  const tokensSaved = Math.round(candidates.reduce((sum, c) => sum + c.excessInputTokens, 0))
  const totalInputTokens = candidates.reduce((sum, c) => sum + c.effectiveInputTokens, 0)

  // Tier on candidate count first, total context size second. A single 600K
  // session is "high"; 1-2 modest-sized sessions are "low"; everything in
  // between is "medium".
  let impact: Impact
  if (candidates.length >= CONTEXT_BLOAT_HIGH_MIN_CANDIDATES || totalInputTokens >= CONTEXT_BLOAT_HIGH_INPUT_TOKENS) {
    impact = 'high'
  } else if (candidates.length <= CONTEXT_BLOAT_LOW_MAX_CANDIDATES && totalInputTokens < CONTEXT_BLOAT_LOW_INPUT_TOKENS) {
    impact = 'low'
  } else {
    impact = 'medium'
  }

  return {
    id: 'context-heavy-sessions',
    title: `${candidates.length} context-heavy session${candidates.length === 1 ? '' : 's'}`,
    explanation: `Effective input/cache tokens swamp output in these sessions: ${list}${extra}. This can come from stale context carryover, inherently context-heavy work, or abandoned runs that loaded too much context; starting fresh with only the current goal and relevant files can cut repeated prompt overhead.`,
    impact,
    tokensSaved,
    sessions: candidates.map(({ project, sessionId, excessInputTokens }) => ({ project, sessionId, tokens: excessInputTokens })),
    fix: {
      type: 'paste',
      destination: 'session-opener',
      label: sessionOpenerLabel(optimizeRemediationCopy(provider)),
      text: CONTEXT_HEAVY_OPENER,
    },
  }
}

export function detectSessionOutliers(projects: ProjectSummary[], excludedSessionIds?: ReadonlySet<string>, provider?: string): WasteFinding | null {
  type Outlier = {
    project: string
    sessionId: string
    date: string
    cost: number
    avgCost: number
    ratio: number
    tokenExcess: number
  }

  const outliers: Outlier[] = []
  // Modelled costs (Kiro, Cursor, some Cline sessions) are not comparable
  // against provider-reported ones, so they leave the peer math. Providers
  // that only ever estimate would lose the finding entirely, so those fall
  // back to the full set and the finding reports itself as estimated.
  let usedEstimatedCosts = false

  for (const project of projects) {
    const costed = project.sessions.filter(s => isOptimizeSession(s) && s.totalCostUSD > 0)
    const exact = costed.filter(s => (s.totalEstimatedCostUSD ?? 0) === 0)
    const sessions = exact.length >= MIN_SESSIONS_FOR_OUTLIER ? exact : costed
    const fellBack = sessions.length > exact.length
    if (sessions.length < MIN_SESSIONS_FOR_OUTLIER) continue

    const totalCost = sessions.reduce((sum, s) => sum + s.totalCostUSD, 0)
    const totalTokens = sessions.reduce((sum, s) => sum + sessionTokenTotal(s), 0)
    for (const session of sessions) {
      const avgCost = (totalCost - session.totalCostUSD) / (sessions.length - 1)
      const avgTokens = (totalTokens - sessionTokenTotal(session)) / (sessions.length - 1)
      if (avgCost <= 0) continue

      const ratio = session.totalCostUSD / avgCost
      if (ratio <= SESSION_OUTLIER_MULTIPLIER) continue
      if (session.totalCostUSD < MIN_SESSION_OUTLIER_COST_USD) continue
      // Avoid reporting the same session under both this finding and the
      // context-bloat finding. Context-bloat takes priority because its
      // suggested fix ("start fresh") is more concrete than the generic
      // "tighter constraint" advice here.
      if (excludedSessionIds?.has(session.sessionId)) continue

      if (fellBack) usedEstimatedCosts = true
      outliers.push({
        project: project.project,
        sessionId: session.sessionId,
        date: session.firstTimestamp.slice(0, 10),
        cost: session.totalCostUSD,
        avgCost,
        ratio,
        tokenExcess: Math.max(0, sessionTokenTotal(session) - avgTokens),
      })
    }
  }

  if (outliers.length === 0) return null

  outliers.sort((a, b) => b.cost - a.cost)
  const preview = outliers.slice(0, SESSION_OUTLIER_PREVIEW)
  const list = preview
    .map(o => `${o.project}/${o.sessionId} on ${o.date}: ${formatCost(o.cost)} (${o.ratio.toFixed(1)}x avg)`)
    .join('; ')
  const extra = outliers.length > preview.length ? `; +${outliers.length - preview.length} more` : ''
  const tokensSaved = Math.round(outliers.reduce((sum, o) => sum + o.tokenExcess, 0))
  const totalExcessCost = outliers.reduce((sum, o) => sum + Math.max(0, o.cost - o.avgCost), 0)

  return {
    id: 'cost-outliers',
    title: `${outliers.length} high-cost session outlier${outliers.length === 1 ? '' : 's'}`,
    explanation: `Sessions costing more than ${SESSION_OUTLIER_MULTIPLIER}x their peer-session average in the same project: ${list}${extra}. These usually come from broad prompts, runaway loops, or context-heavy work that should be split into smaller sessions.`,
    impact: outliers.length >= 3 || totalExcessCost >= 10 ? 'high' : 'medium',
    tokensSaved,
    sessions: outliers.map(({ project, sessionId, tokenExcess }) => ({ project, sessionId, tokens: tokenExcess })),
    ...(usedEstimatedCosts ? { basis: 'estimated' as const } : {}),
    fix: {
      type: 'paste',
      destination: 'session-opener',
      label: sessionOpenerLabel(optimizeRemediationCopy(provider)),
      text: 'Before making changes, summarize the smallest viable plan. Keep context narrow, avoid broad searches, and stop after the first working patch so I can review before continuing.',
    },
  }
}

export function detectLowCacheHitSessions(projects: ProjectSummary[]): WasteFinding | null {
  type Candidate = { project: string; sessionId: string; provider: string; hitPercent: number; totalInput: number; missedReads: number }
  const candidates: Candidate[] = []

  for (const project of projects) {
    for (const session of project.sessions) {
      if (!isOptimizeSession(session)) continue
      const reads = session.totalCacheReadTokens
      const writes = session.totalCacheWriteTokens
      const hitPercent = sessionCacheHitPercent(session.totalInputTokens, reads, writes)
      if (hitPercent === null) continue
      if (session.apiCalls < LOW_CACHE_HIT_MIN_CALLS) continue
      const totalInput = session.totalInputTokens + reads + writes
      if (totalInput < LOW_CACHE_HIT_MIN_INPUT_TOKENS) continue
      if (hitPercent >= LOW_CACHE_HIT_TARGET_PERCENT) continue
      candidates.push({
        project: project.project,
        sessionId: session.sessionId,
        provider: sessionTool(session),
        hitPercent,
        totalInput,
        missedReads: totalInput * LOW_CACHE_HIT_TARGET_PERCENT / 100 - reads,
      })
    }
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => b.missedReads - a.missedReads || a.sessionId.localeCompare(b.sessionId))
  const preview = candidates.slice(0, LOW_CACHE_HIT_PREVIEW)
  const list = preview
    .map(c => `${c.project}/${c.sessionId} (${providerDisplayName(c.provider)}): ${c.hitPercent.toFixed(1)}% of ${formatTokens(c.totalInput)} input`)
    .join('; ')
  const extra = candidates.length > preview.length ? `; +${candidates.length - preview.length} more` : ''
  const tokensSaved = Math.round(candidates.reduce((sum, c) => sum + c.missedReads, 0) * (1 - CACHE_READ_DISCOUNT))

  return {
    id: 'low-cache-hit-sessions',
    title: `${candidates.length} session${candidates.length === 1 ? '' : 's'} with a low cache hit rate`,
    explanation: `These sessions read less than ${LOW_CACHE_HIT_TARGET_PERCENT}% of their input from the prompt cache: ${list}${extra}. Healthy agent sessions usually sit above ${LOW_CACHE_HIT_TARGET_PERCENT}%. Low rates come from switching models or tools mid-session, editing instruction files mid-session, or long pauses that let the cache expire, so the full prompt is paid again.`,
    impact: candidates.length >= 3 || tokensSaved >= CONTEXT_BLOAT_HIGH_INPUT_TOKENS ? 'high' : 'medium',
    tokensSaved,
    sessions: candidates.map(({ project, sessionId, missedReads }) => ({ project, sessionId, tokens: missedReads * (1 - CACHE_READ_DISCOUNT) })),
    fix: {
      type: 'paste',
      destination: 'manual',
      label: 'Keep the prompt cache valid:',
      text: 'Stay on one model per session, and start a new session after editing instruction files or MCP config instead of continuing the old one.',
    },
  }
}

/// The call's tokens priced again at `speed`; `provider` undefined drops the
/// long-context tier, as `tieredCostsFor` applies it only to tiered providers.
function repricedCallUSD(call: ParsedApiCall, speed: ParsedApiCall['speed'], provider: string | undefined): number {
  const u = call.usage
  return calculateCost(
    pricingModelAt(call.model, call.timestamp), u.inputTokens,
    billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
    u.cacheCreationInputTokens, u.cacheReadInputTokens, u.webSearchRequests,
    speed, call.cacheCreationOneHourTokens ?? 0, provider,
  )
}

function premiumImpact(usd: number): Impact {
  return usd > PREMIUM_HIGH_USD ? 'high' : usd > PREMIUM_MEDIUM_USD ? 'medium' : 'low'
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export function detectFastModeBackground(projects: ProjectSummary[]): WasteFinding | null {
  let calls = 0
  let premiumUSD = 0
  const sessions: WasteFinding['sessions'] = []
  const models = new Set<string>()
  for (const project of projects) {
    for (const session of project.sessions) {
      if (session.isSidechain !== true) continue
      let usd = 0
      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          if (call.speed !== 'fast' || call.supplementaryAccounting) continue
          const premium = call.costUSD - repricedCallUSD(call, 'standard', call.provider)
          if (premium <= 0) continue
          calls++
          premiumUSD += premium
          usd += premium
          models.add(getShortModelName(call.model))
        }
      }
      if (usd > 0) sessions.push({ project: project.project, sessionId: session.sessionId, usd })
    }
  }
  if (premiumUSD < PREMIUM_MIN_USD) return null

  return {
    id: 'fast-mode-background',
    title: `Fast mode cost ${formatCost(premiumUSD)} extra on background agents`,
    explanation: `${plural(calls, 'fast-mode call')} ran inside subagent sessions on ${[...models].sort().join(', ')}, where nobody waits for the reply. At standard speed the same tokens would have cost ${formatCost(premiumUSD)} less. Some background runs need the speed, so this is a habit check, not a rule.`,
    impact: premiumImpact(premiumUSD),
    // Standard speed bills the same tokens at a lower rate: dollars saved, no tokens.
    tokensSaved: 0,
    savingsUSD: premiumUSD,
    sessions,
    fix: {
      type: 'paste',
      destination: 'manual',
      label: 'Keep fast mode for interactive work:',
      text: 'Use fast mode only for interactive work. Turn it off before long subagent or background runs, where nobody waits for the speed.',
    },
  }
}

export function detectLongContextPremium(projects: ProjectSummary[]): WasteFinding | null {
  let totalCalls = 0
  let tokensAbove = 0
  let premiumUSD = 0
  const sessions = new Map<string, { project: string; sessionId: string; usd: number }>()
  const byModel = new Map<string, { threshold: number; calls: number }>()
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          if (call.supplementaryAccounting) continue
          totalCalls++
          const threshold = getModelCosts(pricingModelAt(call.model, call.timestamp))?.longContextTier?.thresholdTokens
          if (threshold === undefined) continue
          // Priced at the call's speed minus fast, so fast-mode-background owns the fast premium.
          const speed = call.speed === 'fast' ? 'standard' : call.speed
          const premium = repricedCallUSD(call, speed, call.provider) - repricedCallUSD(call, speed, undefined)
          if (premium <= 0) continue
          const u = call.usage
          const prompt = u.inputTokens + u.cacheReadInputTokens + Math.max(u.cacheCreationInputTokens, call.cacheCreationOneHourTokens ?? 0)
          tokensAbove += Math.max(0, prompt - threshold)
          premiumUSD += premium
          const key = `${project.projectPath}\0${session.sessionId}`
          sessions.set(key, { project: project.project, sessionId: session.sessionId, usd: (sessions.get(key)?.usd ?? 0) + premium })
          const name = getShortModelName(call.model)
          const entry = byModel.get(name) ?? { threshold, calls: 0 }
          entry.calls++
          byModel.set(name, entry)
        }
      }
    }
  }
  if (premiumUSD < PREMIUM_MIN_USD) return null

  const crossed = [...byModel.values()].reduce((sum, m) => sum + m.calls, 0)
  const models = [...byModel.entries()].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]))
  const list = models.map(([name, m]) => `${name} above ${formatTokens(m.threshold)}: ${plural(m.calls, 'call')}`).join('; ')
  const share = ((crossed / totalCalls) * 100).toFixed(1)
  const limits = models.map(([name, m]) => `${formatTokens(m.threshold)} on ${name}`).join(', ')

  return {
    id: 'long-context-premium',
    title: `${plural(crossed, 'call')} crossed the long-context price line, ${formatCost(premiumUSD)} extra`,
    explanation: `${crossed} of ${totalCalls} calls (${share}%) in ${plural(sessions.size, 'session')} sent more prompt tokens than the model's long-context threshold (${list}), so each of those requests billed at the higher tier. The context may have been needed; this is what it cost.`,
    impact: premiumImpact(premiumUSD),
    tokensSaved: tokensAbove,
    savingsUSD: premiumUSD,
    sessions: [...sessions.values()],
    fix: {
      type: 'paste',
      destination: 'manual',
      label: 'Stay under the long-context price line:',
      text: `Compact or start a fresh session before the prompt passes ${limits}.`,
    },
  }
}

function findYoungProjectFirstSessionIds(projects: ProjectSummary[]): Set<string> {
  const firstSessionIds = new Set<string>()

  for (const project of projects) {
    const costed = project.sessions.filter(s => isOptimizeSession(s) && s.totalCostUSD > 0)
    if (costed.length >= YOUNG_PROJECT_SESSION_LIMIT) continue

    let firstSession: ProjectSummary['sessions'][number] | null = null
    for (const session of costed) {
      if (
        firstSession === null
        || new Date(session.firstTimestamp).getTime() < new Date(firstSession.firstTimestamp).getTime()
      ) {
        firstSession = session
      }
    }

    if (firstSession) firstSessionIds.add(firstSession.sessionId)
  }

  return firstSessionIds
}

// ============================================================================
// Scoring
// ============================================================================

const HEALTH_WEIGHTS: Record<Impact, number> = {
  high: HEALTH_WEIGHT_HIGH,
  medium: HEALTH_WEIGHT_MEDIUM,
  low: HEALTH_WEIGHT_LOW,
}

export function computeHealth(findings: WasteFinding[]): { score: number; grade: HealthGrade } {
  if (findings.length === 0) return { score: 100, grade: 'A' }
  let penalty = 0
  for (const f of findings) penalty += HEALTH_WEIGHTS[f.impact] ?? 0
  const score = Math.max(0, 100 - Math.min(HEALTH_MAX_PENALTY, penalty))
  const grade: HealthGrade =
    score >= GRADE_A_MIN ? 'A' :
    score >= GRADE_B_MIN ? 'B' :
    score >= GRADE_C_MIN ? 'C' :
    score >= GRADE_D_MIN ? 'D' : 'F'
  return { score, grade }
}

const URGENCY_WEIGHTS: Record<Impact, number> = { high: 1, medium: 0.5, low: 0.2 }

function urgencyScore(f: WasteFinding): number {
  const normalizedTokens = Math.min(1, f.tokensSaved / URGENCY_TOKEN_NORMALIZE)
  return URGENCY_WEIGHTS[f.impact] * URGENCY_IMPACT_WEIGHT + normalizedTokens * URGENCY_TOKEN_WEIGHT
}

type TrendInputs = {
  recentCount: number
  recentWindowMs: number
  baselineCount: number
  baselineWindowMs: number
  hasRecentActivity: boolean
}

export function computeTrend(inputs: TrendInputs): Trend | 'resolved' {
  const { recentCount, recentWindowMs, baselineCount, baselineWindowMs, hasRecentActivity } = inputs
  if (baselineCount === 0) return 'active'
  if (recentCount === 0 && hasRecentActivity) return 'resolved'
  if (!hasRecentActivity) return 'active'
  const baselineRate = baselineCount / baselineWindowMs
  const recentRate = recentCount / Math.max(recentWindowMs, 1)
  if (recentRate < baselineRate * IMPROVING_THRESHOLD) return 'improving'
  return 'active'
}

function sessionTrend(
  recentItemCount: number,
  totalItemCount: number,
  dateRange: DateRange | undefined,
  hasRecentActivity: boolean,
): Trend | 'resolved' {
  const now = Date.now()
  const baselineCount = totalItemCount - recentItemCount
  const periodStart = dateRange ? dateRange.start.getTime() : now - DEFAULT_TREND_PERIOD_MS
  const recentStart = now - RECENT_WINDOW_MS
  const baselineWindowMs = Math.max(recentStart - periodStart, 1)
  return computeTrend({
    recentCount: recentItemCount,
    recentWindowMs: RECENT_WINDOW_MS,
    baselineCount,
    baselineWindowMs,
    hasRecentActivity,
  })
}

// ============================================================================
// Cost estimation
// ============================================================================

const INPUT_COST_RATIO = 0.7
const DEFAULT_COST_PER_TOKEN = 0

export function computeInputCostRate(projects: ProjectSummary[]): number {
  const sessions = projects.flatMap(p => p.sessions)
  const totalCost = sessions.reduce((s, sess) => s + sess.totalCostUSD, 0)
  const totalTokens = sessions.reduce((s, sess) =>
    s + sess.totalInputTokens + sess.totalCacheReadTokens + sess.totalCacheWriteTokens, 0)
  if (totalTokens === 0 || totalCost === 0) return DEFAULT_COST_PER_TOKEN
  return (totalCost * INPUT_COST_RATIO) / totalTokens
}

/// Rates for pricing a finding from the calls it points at. `fallbackRate` is
/// the blended input rate, kept for tokens whose session or model is unpriced.
export type FindingPricing = {
  fallbackRate: number
  /// Each session's most-called model, by session id and by the name of its file.
  sessionModels: ReadonlyMap<string, string>
  costs: (model: string) => ModelCosts | null
}

export function findingPricing(projects: ProjectSummary[], fallbackRate: number): FindingPricing {
  const sessionModels = new Map<string, string>()
  for (const project of projects) {
    for (const session of project.sessions) {
      const counts = new Map<string, number>()
      let best: string | undefined
      let bestCount = 0
      for (const turn of session.turns) {
        for (const call of turn.assistantCalls) {
          const n = (counts.get(call.model) ?? 0) + 1
          counts.set(call.model, n)
          if (n > bestCount) { best = call.model; bestCount = n }
        }
      }
      if (best === undefined) continue
      sessionModels.set(session.sessionId, best)
      const name = transcriptName(session)
      if (!sessionModels.has(name)) sessionModels.set(name, best)
    }
  }
  const memo = new Map<string, ModelCosts | null>()
  const costs = (model: string): ModelCosts | null => {
    if (!memo.has(model)) memo.set(model, getModelCosts(model))
    return memo.get(model)!
  }
  return { fallbackRate, sessionModels, costs }
}

type TokenKind = 'input' | 'cacheWrite' | 'cacheRead'

/// One token of `kind` at `model`'s own price; undefined when it has none.
function modelRate(pricing: FindingPricing, model: string | undefined, kind: TokenKind): number | undefined {
  const costs = model === undefined ? null : pricing.costs(model)
  if (!costs) return undefined
  if (kind === 'input') return costs.inputCostPerToken
  if (kind === 'cacheWrite') return cacheWriteCostPerToken(model!, costs)
  return costs.cacheReadCostPerToken
}

/// `tokens` of one session at its own model's rate, else at the blended rate.
export function sessionTokensUSD(pricing: FindingPricing, sessionId: string | undefined, tokens: number, kind: TokenKind): number {
  const model = sessionId === undefined ? undefined : pricing.sessionModels.get(sessionId)
  return tokens * (modelRate(pricing, model, kind) ?? pricing.fallbackRate)
}

/// The token kind a measured finding prices its tokens at, so `act report`
/// prices that fix's realized tokens the same way. Absent: the blended rate.
export const FINDING_TOKEN_KIND: Readonly<Record<string, 'input' | 'cacheWrite'>> = {
  // Their act baselines store effective tokens (writes x1.25, reads x0.1),
  // which the input rate prices as the finding's per-call cache rates.
  'mcp-low-coverage': 'input',
  'mcp-project-scope': 'input',
  'unused-mcp': 'input',
  'mcp-deferral-off': 'input',
  'mcp-alwaysload-hygiene': 'input',
  'mcp-defer-threshold': 'input',
  'redundant-rereads': 'input',
  'build-folder-reads': 'input',
}

/// Schema tokens charged once per session, priced at the input rate of each
/// session in `sessions`: the token count times their mean rate.
function perSessionSchemaUSD(pricing: FindingPricing, sessions: SessionSummary[], tokens: number): number {
  if (sessions.length === 0) return tokens * pricing.fallbackRate
  const meanRate = sessions.reduce((sum, s) => sum + sessionTokensUSD(pricing, s.sessionId, 1, 'input'), 0) / sessions.length
  return tokens * meanRate
}

// ============================================================================
// Main entry points
// ============================================================================

type CacheEntry = { data: OptimizeResult; ts: number }
const resultCache = new Map<string, CacheEntry>()

export function cacheKey(projects: ProjectSummary[], dateRange: DateRange | undefined, provider?: string): string {
  const dr = dateRange ? `${dateRange.start.getTime()}-${dateRange.end.getTime()}` : 'all'
  // Fingerprint enough of the dataset that two materially different inputs
  // cannot collide onto one cached OptimizeResult. Project count + api-call
  // sum alone collided any two datasets sharing those two numbers, and served
  // stale findings when cost/tokens moved (e.g. a re-price) while call count
  // held - reachable in the long-lived menubar process within the 60s TTL.
  // Cost is scaled to whole micro-dollars so float jitter cannot thrash the key.
  let calls = 0, cost = 0, savings = 0, proxied = 0, sidechains = 0
  const sessions = countSessions(projects)
  const sidechainIdentities: string[] = []
  for (const p of projects) {
    calls += p.totalApiCalls
    cost += p.totalCostUSD
    savings += p.totalSavingsUSD
    proxied += p.totalProxiedCostUSD
    for (const session of p.sessions) {
      if (session.isSidechain !== true) continue
      sidechains++
      sidechainIdentities.push(`${p.projectPath}\0${session.sessionId}`)
    }
  }
  const sidechainDigest = createHash('sha256')
    .update(sidechainIdentities.sort().join('\0'))
    .digest('base64url')
  // Costs scaled to whole micro-dollars so float jitter cannot thrash the key.
  const fingerprint = `${projects.length}:${sessions}:${sidechains}:${sidechainDigest}:${calls}:${Math.round(cost * 1e6)}:${Math.round(savings * 1e6)}:${Math.round(proxied * 1e6)}`
  // The provider decides whether the Claude session scan runs at all, so two
  // filters that happen to share a project fingerprint must not share a result.
  return `${provider ?? 'all'}:${dr}:${fingerprint}`
}

export async function scanAndDetect(
  projects: ProjectSummary[],
  dateRange?: DateRange,
  provider?: string,
): Promise<OptimizeResult> {
  if (projects.length === 0) {
    return { findings: [], costRate: 0, healthScore: 100, healthGrade: 'A', modelRecommendations: [] }
  }

  const key = cacheKey(projects, dateRange, provider)
  const cached = resultCache.get(key)
  if (cached && Date.now() - cached.ts < RESULT_CACHE_TTL_MS) return cached.data

  const costRate = computeInputCostRate(projects)
  const pricing = findingPricing(projects, costRate)
  const behavioralProjects = userStartedProjects(projects)
  const scanCoversClaude = providerCoversClaude(provider)
  const { toolCalls, projectCwds, apiCalls, commandNames, openers } = await scanSessions(dateRange, provider)
  const mcpCoverage = aggregateMcpCoverage(projects)

  const findings: WasteFinding[] = []
  // Priority order for the per-session findings: low-worth → context-bloat →
  // outliers. Each later detector excludes sessions already named by an
  // earlier one so a single session is not listed in three findings.
  const lowWorthSessionIds = new Set(findLowWorthCandidates(behavioralProjects).map(c => c.sessionId))
  const contextBloatVisibleIds = new Set(
    findContextBloatCandidates(behavioralProjects)
      .filter(c => !lowWorthSessionIds.has(c.sessionId))
      .map(c => c.sessionId),
  )
  const firstSessionIds = findYoungProjectFirstSessionIds(behavioralProjects)
  const outlierExclusions = new Set([...lowWorthSessionIds, ...contextBloatVisibleIds, ...firstSessionIds])
  // Detectors fed by the session scan or by `~/.claude` config only mean
  // anything when the run covers Claude. Under a different `--provider` they
  // must be skipped rather than handed an empty scan: emptiness reads as
  // "never invoked", so every skill, agent and command would be reported as
  // unused when it was simply not measured.
  const claudeOnly = (detect: () => WasteFinding | null): (() => WasteFinding | null) =>
    scanCoversClaude ? detect : () => null
  const unusedMcp = scanCoversClaude ? detectUnusedMcp(toolCalls, projects, projectCwds, mcpCoverage, pricing) : null
  const unusedMcpServers = new Set(unusedMcp?.apply?.kind === 'mcp-remove' ? unusedMcp.apply.servers.map(mcpNamespace) : [])
  // A reported reload already includes the one-hour premium on the same write.
  const oneHourReloads = new Set<ParsedApiCall>()
  const reload = detectCacheExpiryReload(projects, oneHourReloads)
  const syncDetectors: Array<() => WasteFinding | null> = [
    claudeOnly(() => detectCacheBloat(apiCalls, projects, dateRange, pricing)),
    claudeOnly(() => detectLowReadEditRatio(toolCalls)),
    claudeOnly(() => detectJunkReads(toolCalls, dateRange, pricing)),
    claudeOnly(() => detectDuplicateReads(toolCalls, dateRange, pricing)),
    () => unusedMcp,
    () => detectMcpToolCoverage(projects, mcpCoverage, localMcpServerNames(projectCwds), pricing),
    () => detectMcpProfileAdvisor(projects, mcpCoverage, provider, pricing),
    // mcp-deferral-gaps family (#614): detection only, no apply plans yet.
    claudeOnly(() => detectMcpDeferralOff(toolCalls, projects, projectCwds, apiCalls, undefined, pricing, unusedMcpServers)),
    claudeOnly(() => detectMcpAlwaysLoadHygiene(projects, projectCwds, apiCalls, mcpCoverage, pricing, unusedMcpServers)),
    claudeOnly(() => detectMcpDeferThreshold(projects, projectCwds, undefined, pricing)),
    claudeOnly(() => detectIdleCompactionBlocked(projects, projectCwds, apiCalls)),
    () => detectCapabilityReliability(behavioralProjects, provider),
    () => detectLowWorthSessions(behavioralProjects, provider),
    () => detectContextBloat(behavioralProjects, lowWorthSessionIds, provider),
    () => detectSessionOutliers(behavioralProjects, outlierExclusions, provider),
    () => detectLowCacheHitSessions(behavioralProjects),
    () => detectFastModeBackground(projects),
    () => detectLongContextPremium(projects),
    () => detectOneHourCacheUnused(projects, reload ? oneHourReloads : undefined),
    () => reload,
    claudeOnly(() => detectBloatedClaudeMd(projectCwds)),
    claudeOnly(() => detectBashBloat(projectCwds)),
    claudeOnly(() => detectRecurringContext(openers)),
  ]
  for (const detect of syncDetectors) {
    const finding = detect()
    if (finding) findings.push(capAtSessionCost(finding, projects, costRate))
  }

  const ghostResults = scanCoversClaude
    ? await Promise.all([
      detectGhostAgents(toolCalls),
      detectGhostSkills(toolCalls, commandNames),
      detectGhostCommands(commandNames),
    ])
    : []
  for (const f of ghostResults) if (f) findings.push(f)

  // Urgency first, then class: every surface lists the apply-able fixes
  // before the habit nudges, and orders by urgency inside each group.
  findings.sort((a, b) => urgencyScore(b) - urgencyScore(a))
  findings.sort((a, b) => CLASS_ORDER[findingClass(a)] - CLASS_ORDER[findingClass(b)])
  const { score, grade } = computeHealth(findings)
  
  const modelRecommendations: ModelDefaultRecommendation[] = []
  for (const project of behavioralProjects) {
    const rec = recommendModelDefault(project, { now: dateRange?.end })
    if (rec) modelRecommendations.push(rec)
  }

  const result: OptimizeResult = { findings, costRate, healthScore: score, healthGrade: grade, modelRecommendations }
  resultCache.set(key, { data: result, ts: Date.now() })
  return result
}

// ============================================================================
// CLI rendering
// ============================================================================

const PANEL_WIDTH = 62
const SEP = '\u2500'
const IMPACT_COLORS: Record<Impact, string> = { high: RED, medium: ORANGE, low: DIM }
const GRADE_COLORS: Record<HealthGrade, string> = { A: GREEN, B: GREEN, C: GOLD, D: ORANGE, F: RED }

const wrap = (text: string, width: number, indent: string): string => wrapLines(text, width).replace(/^(?=.)/gm, indent)

/// Section header for a finding's fix block, declaring its intended
/// destination. Issue #277: users were dropping one-time session openers
/// into CLAUDE.md as permanent rules because the prompts had no labeled
/// home in the output.
function renderActionHeader(action: WasteAction, copy: OptimizeRemediationCopy): string {
  const headerWidth = PANEL_WIDTH - 4
  const fillTo = (label: string): string => {
    const inner = ` ${label} `
    const trailing = Math.max(2, headerWidth - inner.length - 4)
    return `--${inner}${SEP.repeat(trailing)}`.padEnd(headerWidth)
  }
  switch (action.type) {
    case 'file-content':
      return fillTo(`Suggested ${action.path} addition`)
    case 'command':
      return fillTo('Run this command')
    case 'paste':
      return fillTo(optimizePasteHeader(action.destination, copy))
  }
}

function renderFinding(n: number, f: WasteFinding, costRate: number, copy: OptimizeRemediationCopy): string[] {
  const lines: string[] = []
  const costSaved = findingUSD(f, costRate)
  const impactLabel = f.impact.charAt(0).toUpperCase() + f.impact.slice(1)
  const trendBadge = f.trend === 'improving' ? ' improving \u2193 ' : ''
  const savings = `~${formatTokens(f.tokensSaved)} tokens (~${formatCost(costSaved)})`
  const titlePad = PANEL_WIDTH - f.title.length - impactLabel.length - trendBadge.length - 8
  const pad = titlePad > 0 ? ' ' + SEP.repeat(titlePad) + ' ' : '  '

  lines.push(chalk.hex(DIM)(`  ${SEP}${SEP}${SEP} `) +
    chalk.bold(`${n}. ${f.title}`) +
    chalk.hex(DIM)(pad) +
    chalk.hex(IMPACT_COLORS[f.impact])(impactLabel) +
    (trendBadge ? chalk.hex(GREEN)(trendBadge) : '') +
    chalk.hex(DIM)(` ${SEP}${SEP}${SEP}`))
  lines.push('')
  lines.push(wrap(f.explanation, PANEL_WIDTH - 4, '  '))
  lines.push('')
  if (f.tokensSaved > 0 || costSaved > 0) {
    lines.push(chalk.hex(GOLD)(`  Potential savings: ${savings}`) + chalk.dim(`  ${findingBasis(f)}`))
    lines.push('')
  }

  // Destination header — issue #277. Tells the user where each suggestion
  // belongs (CLAUDE.md / session opener / current chat / shell config) so
  // permanent rules and one-time prompts are no longer interchangeable in
  // the output.
  const a = f.fix
  lines.push(chalk.hex(ORANGE)(`  ${renderActionHeader(a, copy)}`))
  lines.push(chalk.hex(DIM)(`  ${a.label}`))
  if (a.type === 'file-content') {
    for (const line of a.content.split('\n')) lines.push(chalk.hex(CYAN)(`    ${line}`))
  } else if (a.type === 'command') {
    for (const line of a.text.split('\n')) lines.push(chalk.hex(CYAN)(`    ${line}`))
  } else {
    for (const line of a.text.split('\n')) lines.push(chalk.hex(CYAN)(`    ${line}`))
  }
  lines.push('')
  return lines
}

function renderWorkflowSection(reworkedFiles: ReworkedFile[], coachingNotes: string[]): string[] {
  const lines: string[] = []
  if (reworkedFiles.length > 0) {
    lines.push(chalk.bold.hex(ORANGE)('  Top reworked files'))
    lines.push(chalk.hex(DIM)('  ' + SEP.repeat(PANEL_WIDTH)))
    for (const f of reworkedFiles) {
      const meta = chalk.dim(`${f.sessions} session${f.sessions === 1 ? '' : 's'}, ${f.edits} edit${f.edits === 1 ? '' : 's'}`)
      lines.push(`  ${f.path}  ${meta}`)
    }
    lines.push('')
  }
  if (coachingNotes.length > 0) {
    lines.push(chalk.bold.hex(ORANGE)('  Coaching notes'))
    lines.push(chalk.hex(DIM)('  ' + SEP.repeat(PANEL_WIDTH)))
    for (const note of coachingNotes) {
      lines.push(wrap('- ' + note, PANEL_WIDTH, '  '))
    }
    lines.push('')
  }
  return lines
}

const APPLIED_FIX_COLORS: Record<AppliedFix['verdict'], string> = {
  worked: GREEN,
  partial: GOLD,
  'no-effect': RED,
  pending: DIM,
}

// Closes the loop after --apply: every still-applied fix gets its measured
// verdict back here, on every run.
function renderAppliedFixes(appliedFixes: AppliedFix[]): string[] {
  if (appliedFixes.length === 0) return []
  const lines = [chalk.bold.hex(ORANGE)('  Applied fixes'), '']
  for (const fix of appliedFixes) {
    lines.push(chalk.hex(APPLIED_FIX_COLORS[fix.verdict])(`  ${appliedFixGlyph(fix)} ${formatAppliedFix(fix)}`))
  }
  lines.push('')
  return lines
}

export function renderOptimize(
  findings: WasteFinding[],
  costRate: number,
  periodLabel: string,
  periodCost: number,
  sessionCount: number,
  callCount: number,
  healthScore: number,
  healthGrade: HealthGrade,
  reworkedFiles: ReworkedFile[],
  coachingNotes: string[],
  appliedHeader?: string,
  previouslyApplied?: Record<string, string>,
  modelRecommendations?: Array<ModelDefaultRecommendation & { name?: string }>,
  appliedFixes: AppliedFix[] = [],
  provider?: string,
): string {
  const copy = optimizeRemediationCopy(provider)
  const lines: string[] = []
  lines.push('')
  lines.push(`  ${chalk.bold.hex(ORANGE)('CodeBurn config health')}${chalk.dim('  ' + periodLabel)}`)
  lines.push(chalk.hex(DIM)('  ' + SEP.repeat(PANEL_WIDTH)))

  const issueSuffix = findings.length > 0 ? `, ${findings.length} issue${findings.length > 1 ? 's' : ''}` : ''
  const measured = findings.filter(f => findingBasis(f) === 'measured').length
  lines.push('  ' + [
    `${sessionCount} session${sessionCount === 1 ? '' : 's'}`,
    `${callCount.toLocaleString()} calls`,
    chalk.hex(GOLD)(formatCost(periodCost)),
    `Health: ${chalk.bold.hex(GRADE_COLORS[healthGrade])(healthGrade)}${chalk.dim(` (${healthScore}/100${issueSuffix})`)}`,
  ].join(chalk.hex(DIM)('   ')))
  if (findings.length > 0) {
    lines.push(chalk.dim(`  ${measured} measured · ${findings.length - measured} estimated`))
  }
  if (appliedHeader) lines.push('  ' + chalk.hex(GREEN)(appliedHeader))
  lines.push('')

  if (findings.length === 0) {
    lines.push(chalk.hex(GREEN)('  Nothing to fix. Your setup is lean.'))
    lines.push('')
    for (const line of optimizeEmptyScanLines(provider)) {
      lines.push(chalk.dim(`  ${line}`))
    }
    lines.push('')
    lines.push(...renderAppliedFixes(appliedFixes))
    lines.push(...renderWorkflowSection(reworkedFiles, coachingNotes))
    return lines.join('\n')
  }

  const totalTokens = findings.reduce((s, f) => s + f.tokensSaved, 0)
  const totalCost = totalSavingsUSD(findings, costRate)
  const pctRaw = periodCost > 0 ? (totalCost / periodCost) * 100 : 0
  const pct = pctRaw >= 1 ? pctRaw.toFixed(0) : pctRaw.toFixed(1)

  const totals = classTotals(findings, costRate)
  const costText = costRate > 0 ? ` (~${formatCost(totalCost)}, ~${pct}% of spend)` : ''
  // The headline is the whole board; name the apply-able slice separately so
  // it never reads as "what CodeBurn can fix for you".
  const applyable = costRate > 0 && totals.fix.count > 0 ? ` — apply-able: ~${formatCost(totals.fix.savingsUSD)}` : ''
  lines.push(chalk.hex(GREEN)(`  Potential savings: ~${formatTokens(totalTokens)} tokens${costText}${applyable}`))
  lines.push('')

  // One block per class, in fix -> nudge -> keep order; numbering runs
  // continuously across the blocks so `--only` picks stay unambiguous.
  let n = 0
  for (const cls of ['fix', 'nudge', 'keep'] as const) {
    const group = findings.filter(f => findingClass(f) === cls)
    if (group.length === 0) continue
    lines.push(chalk.bold.hex(ORANGE)(`  ${classHeaderLine(cls, totals[cls], costRate)}`))
    lines.push('')
    for (const f of group) {
      const appliedOn = previouslyApplied?.[f.id]
      const shown = appliedOn ? { ...f, title: `${f.title} (previously applied ${appliedOn}, re-flagged)` } : f
      lines.push(...renderFinding(++n, shown, costRate, copy))
    }
  }

  lines.push(chalk.hex(DIM)('  ' + SEP.repeat(PANEL_WIDTH)))
  lines.push('')

  lines.push(...renderAppliedFixes(appliedFixes))
  lines.push(...renderWorkflowSection(reworkedFiles, coachingNotes))

  if (modelRecommendations && modelRecommendations.length > 0) {
    lines.push(chalk.bold.hex(ORANGE)('  Model defaults recommendation'))
    lines.push(chalk.hex(DIM)('  ' + SEP.repeat(PANEL_WIDTH)))
    for (const rec of modelRecommendations) {
      lines.push(`  ${rec.name ?? rec.project}: ${chalk.bold(rec.currentModel)} -> ${chalk.bold.hex(GREEN)(rec.candidateModel)}`)
      lines.push(chalk.dim(`  Current:  ${(rec.currentOneShotRate*100).toFixed(1)}% one-shot over ${rec.currentEditTurns} edits, ${formatCost(rec.currentCostPerEdit)}/edit`))
      lines.push(chalk.dim(`  Candidate: ${(rec.candidateOneShotRate*100).toFixed(1)}% one-shot over ${rec.candidateEditTurns} edits, ${formatCost(rec.candidateCostPerEdit)}/edit`))
      lines.push(`  To apply: ${chalk.hex(CYAN)(applyModelCommand(rec))}`)
      lines.push('')
    }
  }

  return lines.join('\n')
}

// File churn + coaching notes for the workflow-intelligence section. Both are
// derived from the same parsed projects the detectors already ran on, so this
// adds no extra file I/O.
function buildWorkflowReport(projects: ProjectSummary[], placeOf?: Parameters<typeof aggregateFileChurn>[2]): { topReworkedFiles: ReworkedFile[]; coachingNotes: string[] } {
  const topReworkedFiles = aggregateFileChurn(projects, undefined, placeOf)
  return { topReworkedFiles, coachingNotes: coachingNotesOf(projects, topReworkedFiles) }
}

const SESSION_NAME_ROOM = 40

export async function runOptimize(
  projects: ProjectSummary[],
  periodLabel: string,
  dateRange?: DateRange,
  opts: { format?: 'text' | 'json'; appliedHeader?: string; previouslyApplied?: Record<string, string>; appliedFixes?: AppliedFix[]; provider?: string } = {},
): Promise<void> {
  const format = opts.format ?? 'text'
  if (projects.length === 0 && format === 'text') {
    console.log(chalk.dim('\n  No usage data found for this period.\n'))
    return
  }

  if (format === 'text') {
    process.stderr.write(chalk.dim('  Analyzing your sessions...\n'))
  }

  const result = await scanAndDetect(projects, dateRange, opts.provider)
  const { findings, costRate, healthScore, healthGrade } = result
  const sessionCount = optimizeSessionCount(projects)
  const periodCost = projects.reduce((s, p) => s + p.totalCostUSD, 0)
  const callCount = projects.reduce((s, p) => s + p.totalApiCalls, 0)

  if (format === 'json') {
    const { projectPlaces } = await import('./usage-aggregator.js')
    console.log(JSON.stringify(buildOptimizeJsonReport(projects, periodLabel, result, dateRange, opts.appliedFixes, projectPlaces(projects)), null, 2))
    return
  }

  const { projectNames, projectPlaces } = await import('./usage-aggregator.js')
  const { describeSessions } = await import('./session-name.js')
  const nameOf = projectNames(projects), rows = describeSessions(aggregateSessions(projects), projects, projectPlaces(projects))
  const byId = new Map(rows.map(row => [row.sessionId, row]))
  const named = findings.map(finding => ({ ...finding, explanation: sessionLines(finding.explanation, ({ project, id, day }) => {
    const row = byId.get(id)
    return `- ${row ? `${cut(sessionDisplayName(row), SESSION_NAME_ROOM)} in ${sessionProjectLabel(row)}` : `${id} in ${project}`}${day ? `, ${day}` : ''}`
  }).join('\n') }))
  const { topReworkedFiles, coachingNotes } = buildWorkflowReport(projects)
  const output = renderOptimize(named, costRate, periodLabel, periodCost, sessionCount, callCount, healthScore, healthGrade, topReworkedFiles, coachingNotes, opts.appliedHeader, opts.previouslyApplied, result.modelRecommendations?.map(rec => ({ ...rec, name: nameOf(rec) })), opts.appliedFixes, opts.provider)
  console.log(output)
}

const FINDING_SESSIONS_SENT = 20

export function buildOptimizeJsonReport(
  projects: ProjectSummary[],
  periodLabel: string,
  result: OptimizeResult,
  dateRange?: DateRange,
  appliedFixes?: AppliedFix[],
  placeOf?: Parameters<typeof aggregateFileChurn>[2],
): OptimizeJsonReport {
  const periodCostUSD = projects.reduce((s, p) => s + p.totalCostUSD, 0)
  const calls = projects.reduce((s, p) => s + p.totalApiCalls, 0)
  const potentialSavingsTokens = result.findings.reduce((s, f) => s + f.tokensSaved, 0)
  const potentialSavingsCostUSD = totalSavingsUSD(result.findings, result.costRate)
  const potentialSavingsPercent = periodCostUSD > 0
    ? Math.round((potentialSavingsCostUSD / periodCostUSD) * 1000) / 10
    : null

  return {
    period: {
      label: periodLabel,
      start: dateRange?.start.toISOString() ?? null,
      end: dateRange?.end.toISOString() ?? null,
    },
    summary: {
      healthScore: result.healthScore,
      healthGrade: result.healthGrade,
      findingCount: result.findings.length,
      periodCostUSD,
      sessions: optimizeSessionCount(projects),
      calls,
      potentialSavingsTokens,
      potentialSavingsCostUSD,
      potentialSavingsPercent,
      costRateUSD: result.costRate,
      measuredSavingsUSD: totalSavingsUSD(result.findings.filter(f => findingBasis(f) === 'measured'), result.costRate),
      byClass: classTotals(result.findings, result.costRate),
    },
    findings: result.findings.map(f => ({
      id: f.id,
      title: f.title,
      explanation: f.explanation,
      severity: f.impact,
      trend: f.trend ?? null,
      tokensSaved: f.tokensSaved,
      estimatedSavingsUSD: findingUSD(f, result.costRate),
      class: findingClass(f),
      basis: findingBasis(f),
      fix: f.fix,
      ...(f.sessions ? {
        sessions: [...f.sessions]
          .map(({ project, sessionId, usd, tokens = 0 }) => ({ project, sessionId, savingsUSD: usd ?? tokens * result.costRate }))
          .sort((a, b) => b.savingsUSD - a.savingsUSD)
          .slice(0, FINDING_SESSIONS_SENT),
        sessionCount: f.sessions.length,
      } : {}),
    })),
    ...buildWorkflowReport(projects, placeOf),
    modelRecommendations: result.modelRecommendations,
    appliedFixes: appliedFixes?.map(f => ({
      id: f.id,
      kind: f.kind,
      findingId: f.findingId,
      appliedAt: f.appliedAt,
      verdict: f.verdict,
      estimatedTokens: f.estimatedTokens,
      realizedTokens: f.realizedTokens,
      undoCommand: f.undoCommand,
      ...(f.temporary ? { temporary: true as const } : {}),
    })),
  }
}
