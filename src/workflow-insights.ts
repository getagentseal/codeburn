import { homedir } from 'os'

import { EDIT_TOOLS } from './classifier.js'
import { userStartedProjects } from './session-population.js'
import { CATEGORY_LABELS, type ProjectSummary, type TaskCategory } from './types.js'

// User-side mirror of compare-stats.ts scanSelfCorrections (which scans the
// assistant's own apologies). These match a *user* follow-up telling the
// assistant it got something wrong. Deliberately conservative: bare "wrong" or
// "undo" are excluded because they show up in ordinary task requests ("fix the
// wrong output", "undo the migration"), and "revert"/"undo" only match
// demonstratives ("that", "this", "the last") so an opening request like
// "revert the migration we shipped" never trips them. Every pattern requires a
// correction context so praise like "you were right" never counts.
export const USER_CORRECTION_PATTERNS: RegExp[] = [
  /\bthat'?s (?:not|n'?t) (?:what|right|correct|it)\b/i,
  /\bthat'?s (?:wrong|incorrect)\b/i,
  /\bthat is (?:wrong|incorrect|not right)\b/i,
  /\bnot what I (?:meant|wanted|asked|said)\b/i,
  /\bno,? I (?:meant|wanted|said|asked for)\b/i,
  /\byou (?:missed|forgot|misunderstood|broke)\b/i,
  /\brevert (?:that|it|this|your|the last|the change)\b/i,
  /\bundo (?:that|it|this|your|the last|the change)\b/i,
  // "answer" is deliberately absent from the noun list: injected skill/system
  // prose lands in the user-message slot and reads as ordinary writing where
  // "the wrong answer" is an idiom ("a well-composed page is never the wrong
  // answer" counted 4 phantom corrections on real data). The other nouns are
  // concrete work artifacts that prose rarely uses with "wrong".
  /\bwrong (?:file|approach|place|method|function|way|direction)\b/i,
  /\bstill (?:wrong|broken|failing|not working)\b/i,
]

export function matchesCorrection(text: string): boolean {
  return USER_CORRECTION_PATTERNS.some(p => p.test(text))
}

export type UserCorrectionStats = {
  corrections: number
  /// Turns carrying a real user prompt (non-empty userMessage). The denominator
  /// for correctionRate — continuation turns with no fresh prompt are excluded.
  userTurns: number
  correctionRate: number | null
}

/// One user-started session's prompt and correction counts.
function sessionCorrections(session: ProjectSummary['sessions'][number]): { userTurns: number; corrections: number } {
  if (session.archive) return { userTurns: session.archive.prompts, corrections: session.archive.corrections }
  // A correction is a FOLLOW-UP by definition: the session's opening
  // prompt cannot be correcting this assistant, however correction-shaped
  // its task text reads ("revert the last release", "you broke it" pasted
  // from a bug report). Skipping it trades a few missed corrections in
  // resumed transcripts for never counting openers — the conservative side.
  let userTurns = 0
  let corrections = 0
  let sawPrompt = false
  for (const turn of session.turns) {
    const msg = turn.userMessage
    if (!msg || !msg.trim()) continue
    userTurns++
    if (!sawPrompt) {
      sawPrompt = true
      continue
    }
    if (matchesCorrection(msg)) corrections++
  }
  return { userTurns, corrections }
}

function correctionStats(corrections: number, userTurns: number): UserCorrectionStats {
  return { corrections, userTurns, correctionRate: userTurns > 0 ? corrections / userTurns : null }
}

export function scanUserCorrections(projects: ProjectSummary[]): UserCorrectionStats {
  let corrections = 0
  let userTurns = 0
  for (const project of userStartedProjects(projects)) {
    for (const session of project.sessions) {
      const counts = sessionCorrections(session)
      userTurns += counts.userTurns
      corrections += counts.corrections
    }
  }
  return correctionStats(corrections, userTurns)
}

function callHasEditTools(tools: string[]): boolean {
  return tools.some(t => EDIT_TOOLS.has(t))
}

/// Per-session ms from the session's first turn to the first assistant call
/// that used an edit-family tool. Returns null for sessions that never edited,
/// so those are excluded from the median rather than counted as zero.
export function sessionTimeToFirstEditMs(session: ProjectSummary['sessions'][number]): number | null {
  if (session.archive) return session.archive.firstEditMs
  const startMs = Date.parse(session.turns[0]?.timestamp ?? '')
  if (Number.isNaN(startMs)) return null
  for (const turn of session.turns) {
    for (const call of turn.assistantCalls) {
      if (!callHasEditTools(call.tools)) continue
      const editMs = Date.parse(call.timestamp)
      // The FIRST edit is the measurement target; if its timestamp is
      // unparseable the session's time-to-first-edit is unknown. Skipping to
      // the next parseable edit would silently measure a later one.
      if (Number.isNaN(editMs)) return null
      // Clamp: out-of-order timestamps across resumed transcripts would
      // otherwise pull the median negative.
      return Math.max(0, editMs - startMs)
    }
  }
  return null
}

export function medianTimeToFirstEditMs(projects: ProjectSummary[]): number | null {
  const samples: number[] = []
  for (const project of userStartedProjects(projects)) {
    for (const session of project.sessions) {
      const ms = sessionTimeToFirstEditMs(session)
      if (ms !== null) samples.push(ms)
    }
  }
  return median(samples)
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const samples = [...values].sort((a, b) => a - b)
  const mid = Math.floor(samples.length / 2)
  return samples.length % 2 === 0 ? (samples[mid - 1]! + samples[mid]!) / 2 : samples[mid]!
}

export type ReworkedFile = {
  path: string
  sessions: number
  edits: number
}

/// Forward-slash normalization: tool calls carry model-emitted paths verbatim,
/// so on Windows they arrive backslashed. Without this the relativize and
/// basename passes (which split on '/') are no-ops there and the full absolute
/// path, username included, would ship in a payload that can leave the machine.
function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/')
}

function relativizePath(absPath: string, projectPath: string): string {
  const project = normalizeSlashes(projectPath)
  if (project && (absPath === project || absPath.startsWith(project + '/'))) {
    return absPath.slice(project.length + 1) || absPath
  }
  const home = normalizeSlashes(homedir())
  if (absPath === home || absPath.startsWith(home + '/')) return '~' + absPath.slice(home.length)
  return absPath
}

/// Calls `visit` once per edited file of a session, in walk order: archive
/// facts first (keyed as stored), then each edit tool call of the turns. File
/// paths come from each call's toolSequence, which the parser/cache retain per
/// edit tool_use (see parser.ts and session-cache CachedCall.toolSequence).
function forEachFileEdit(session: ProjectSummary['sessions'][number], visit: (file: string, edits: number) => void): void {
  for (const [file, edits] of Object.entries(session.archive?.files ?? {})) visit(file, edits)
  for (const turn of session.turns) {
    for (const call of turn.assistantCalls) {
      if (!call.toolSequence) continue
      for (const step of call.toolSequence) {
        for (const tc of step) {
          if (!EDIT_TOOLS.has(tc.tool) || !tc.file) continue
          // Key on the normalized path so the same file emitted with
          // backslashes and forward slashes accumulates as one entry.
          visit(normalizeSlashes(tc.file), 1)
        }
      }
    }
  }
}

function rankFiles(files: Iterable<ReworkedFile>, limit: number): ReworkedFile[] {
  return [...files]
    .sort((a, b) => b.sessions - a.sessions || b.edits - a.edits || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit)
}

/// Ranks the files touched most by edit-family tool calls. Rank by distinct
/// sessions first (a file reworked across many sessions is the real churn
/// signal), then total edit calls, then the shown path. A file's path is shown
/// relative to the first project that edited it.
export function aggregateFileChurn(projects: ProjectSummary[], limit = 15): ReworkedFile[] {
  type Acc = { path: string; sessions: Set<string>; edits: number }
  const byPath = new Map<string, Acc>()

  for (const project of userStartedProjects(projects)) {
    for (const session of project.sessions) {
      forEachFileEdit(session, (file, edits) => {
        let acc = byPath.get(file)
        if (!acc) {
          acc = { path: relativizePath(file, project.projectPath), sessions: new Set(), edits: 0 }
          byPath.set(file, acc)
        }
        acc.sessions.add(session.sessionId)
        acc.edits += edits
      })
    }
  }

  return rankFiles([...byPath.values()].map(a => ({ path: a.path, sessions: a.sessions.size, edits: a.edits })), limit)
}

/// The workflow signals of a set of sessions, kept so that sets from disjoint
/// sources merge exactly: sums, exact time-to-first-edit samples (a median
/// cannot be merged from medians), and per file its session ids, edit count
/// and the project paths that edited it. Never mutate one after it is built:
/// merged partials share entries with their inputs.
export type WorkflowPartial = {
  userTurns: number
  corrections: number
  firstEditMs: readonly number[]
  files: ReadonlyMap<string, { readonly sessions: ReadonlySet<string>; readonly edits: number; readonly projectPaths: ReadonlySet<string> }>
}

export type WorkflowOutput = UserCorrectionStats & {
  medianTimeToFirstEditMs: number | null
  topReworkedFiles: ReworkedFile[]
}

export function accumulateWorkflow(projects: ProjectSummary[]): WorkflowPartial {
  let userTurns = 0
  let corrections = 0
  const firstEditMs: number[] = []
  const files = new Map<string, { sessions: Set<string>; edits: number; projectPaths: Set<string> }>()
  for (const project of userStartedProjects(projects)) {
    for (const session of project.sessions) {
      const counts = sessionCorrections(session)
      userTurns += counts.userTurns
      corrections += counts.corrections
      const ms = sessionTimeToFirstEditMs(session)
      if (ms !== null) firstEditMs.push(ms)
      forEachFileEdit(session, (file, edits) => {
        let acc = files.get(file)
        if (!acc) {
          acc = { sessions: new Set(), edits: 0, projectPaths: new Set() }
          files.set(file, acc)
        }
        acc.sessions.add(session.sessionId)
        acc.edits += edits
        acc.projectPaths.add(project.projectPath)
      })
    }
  }
  return { userTurns, corrections, firstEditMs, files }
}

export function mergeWorkflow(a: WorkflowPartial, b: WorkflowPartial): WorkflowPartial {
  const files = new Map(a.files)
  for (const [file, entry] of b.files) {
    const other = files.get(file)
    files.set(file, other
      ? { sessions: new Set([...other.sessions, ...entry.sessions]), edits: other.edits + entry.edits, projectPaths: new Set([...other.projectPaths, ...entry.projectPaths]) }
      : entry)
  }
  return {
    userTurns: a.userTurns + b.userTurns,
    corrections: a.corrections + b.corrections,
    firstEditMs: [...a.firstEditMs, ...b.firstEditMs],
    files,
  }
}

/// The values the walks above return for the same sessions. `projectOrder`
/// is the request's project paths in walk order: a file is shown relative to
/// the earliest of its projects there, as the walk picks the first project
/// that edited it. A path missing from the order sorts after every listed one,
/// then by name.
export function finishWorkflow(partial: WorkflowPartial, projectOrder: readonly string[], limit = 15): WorkflowOutput {
  const rank = new Map<string, number>()
  projectOrder.forEach((path, index) => { if (!rank.has(path)) rank.set(path, index) })
  const position = (path: string) => rank.get(path) ?? Number.POSITIVE_INFINITY
  const first = (paths: ReadonlySet<string>) => {
    let best: string | undefined
    for (const path of paths) {
      if (best === undefined || position(path) < position(best) || (position(path) === position(best) && path < best)) best = path
    }
    return best ?? ''
  }
  const reworked = [...partial.files].map(([file, entry]) => ({
    path: relativizePath(file, first(entry.projectPaths)),
    sessions: entry.sessions.size,
    edits: entry.edits,
  }))
  return {
    ...correctionStats(partial.corrections, partial.userTurns),
    medianTimeToFirstEditMs: median(partial.firstEditMs),
    topReworkedFiles: rankFiles(reworked, limit),
  }
}

/// Share (0-1) of cost-bearing calls that resolved a price. `unpricedCalls` are
/// the calls of models with usage but no pricing table entry (findUnpricedModels).
/// Returns 1 when there is nothing to price (no coverage gap to report).
export function computePricingCoverage(totalCostBearingCalls: number, unpricedCalls: number): number {
  if (totalCostBearingCalls <= 0) return 1
  const priced = Math.max(0, totalCostBearingCalls - unpricedCalls)
  return priced / totalCostBearingCalls
}

export type CategoryOneShot = { category: string; rate: number; editTurns: number }

/// Minimum edit turns before a category's one-shot rate is trusted (shared by
/// worstOneShotCategory and the coaching gate so they can never disagree).
export const MIN_ONE_SHOT_EDIT_TURNS = 5

/// The task category with the weakest one-shot rate (over enough edit turns to
/// trust), used by the coaching notes. Rate is a percentage (0-100), matching
/// model-efficiency and the report's category one-shot figures.
export function worstOneShotCategory(projects: ProjectSummary[], minEditTurns = MIN_ONE_SHOT_EDIT_TURNS): CategoryOneShot | null {
  const acc = new Map<string, { editTurns: number; oneShotTurns: number }>()
  for (const project of userStartedProjects(projects)) {
    for (const session of project.sessions) {
      for (const [cat, d] of Object.entries(session.categoryBreakdown)) {
        const e = acc.get(cat) ?? { editTurns: 0, oneShotTurns: 0 }
        e.editTurns += d.editTurns
        e.oneShotTurns += d.oneShotTurns
        acc.set(cat, e)
      }
    }
  }
  let worst: CategoryOneShot | null = null
  for (const [cat, d] of acc) {
    if (d.editTurns < minEditTurns) continue
    const rate = (d.oneShotTurns / d.editTurns) * 100
    if (!worst || rate < worst.rate) {
      worst = { category: CATEGORY_LABELS[cat as TaskCategory] ?? cat, rate, editTurns: d.editTurns }
    }
  }
  return worst
}

// Coaching-note thresholds. Kept conservative so a note only fires on a signal
// strong enough to act on.
const ONE_SHOT_LOW_PERCENT = 60
const CORRECTION_HIGH_RATE = 0.15
const CORRECTION_MIN_COUNT = 3
const CHURN_MIN_SESSIONS = 3
const TTFE_SLOW_MS = 5 * 60 * 1000

export type CoachingInput = {
  worstOneShot?: CategoryOneShot | null
  corrections?: number
  correctionRate?: number | null
  topReworkedFile?: ReworkedFile | null
  medianTimeToFirstEditMs?: number | null
}

function formatDurationShort(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
  return `${Math.round(ms / 1000)}s`
}

/// 1-3 templated one-liners keyed on the strongest workflow signals. Pure
/// templating on already-computed numbers. Copy is dry and specific and uses no
/// em-dashes (UI copy house style).
export function buildCoachingNotes(input: CoachingInput): string[] {
  const notes: string[] = []

  const ws = input.worstOneShot
  if (ws && ws.editTurns >= MIN_ONE_SHOT_EDIT_TURNS && ws.rate < ONE_SHOT_LOW_PERCENT) {
    notes.push(`One-shot rate on ${ws.category} is ${Math.round(ws.rate)}% over ${ws.editTurns} edit turns. Add the constraints up front or split the work into smaller edits.`)
  }

  if (input.correctionRate != null && input.correctionRate >= CORRECTION_HIGH_RATE && (input.corrections ?? 0) >= CORRECTION_MIN_COUNT) {
    notes.push(`You corrected the assistant on ${Math.round(input.correctionRate * 100)}% of prompts (${input.corrections} times). State the requirements in the first message to cut the back and forth.`)
  }

  const cf = input.topReworkedFile
  if (cf && cf.sessions >= CHURN_MIN_SESSIONS) {
    notes.push(`${cf.path} was reworked across ${cf.sessions} sessions (${cf.edits} edits). A focused pass on it may cost less than the repeated churn.`)
  }

  if (input.medianTimeToFirstEditMs != null && input.medianTimeToFirstEditMs >= TTFE_SLOW_MS) {
    notes.push(`Median time to first edit is ${formatDurationShort(input.medianTimeToFirstEditMs)}. Point the assistant at the target file to cut the exploration before it starts editing.`)
  }

  return notes.slice(0, 3)
}
