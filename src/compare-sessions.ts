import { isBackgroundKey } from './claude-background.js'
import { ESTIMATED_COST_LEGEND, formatCost, formatTokens, isEstimatedCost, markEstimated } from './format.js'
import { findUnpricedModels } from './models.js'
import { sessionTool } from './session-output.js'
import { cleanSessionProjectLabel, foldedSessionRows, type SessionRow } from './sessions-report.js'
import { renderTable } from './text-table.js'
import { CATEGORY_LABELS, type ParsedApiCall, type ProjectSummary, type SessionSummary, type TaskCategory } from './types.js'
import { workUnitSessionKey } from './work-units.js'

/// Session-vs-session difference engine (`codeburn compare --session-a/-b`).
/// The person picks both sessions; nothing here says the two did the same work.
/// Pure functions only: the caller parses (and merges project splits) and hands
/// the trees in. The totals come from the rows `codeburn sessions` lists, so a
/// parent includes its subagents and the figures match that command. All
/// differences are B − A.
///
/// Null means the tool did not record the value. It is never shown as zero, and
/// nothing is subtracted from it.

const EPSILON = 1e-9

export type SessionMetrics = {
  cost: number | null
  calls: number | null
  turns: number | null
  toolCalls: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  durationMs: number | null
  /// Sum of `categoryBreakdown[*].retries`: the classifier's existing
  /// edit-then-retry count, the same figure the activity panel reports.
  retries: number | null
  editTurns: number | null
  oneShotTurns: number | null
}

export type MetricDiff = {
  a: number | null
  b: number | null
  /// B − A, unrounded. Null when either side is not recorded.
  diff: number | null
  /// diff / |a| × 100. Null when a is 0 (no infinite percentage) or diff is null.
  pct: number | null
}

export type KeyedDiff = MetricDiff & { key: string }

export type CategoryDiff = {
  key: TaskCategory
  label: string
  turns: MetricDiff
  cost: MetricDiff
  retries: MetricDiff
}

export type SessionSide = {
  sessionId: string
  title: string
  project: string
  provider: string
  models: string[]
  startedAt: string
  endedAt: string
  /// Part of the cost is priced from estimated tokens (`SessionRow.isEstimated`).
  isEstimated: boolean
  /// Subagent sessions included in this side's figures.
  subagents: number
}

export type SessionComparison = {
  a: SessionSide
  b: SessionSide
  metrics: Record<keyof SessionMetrics, MetricDiff>
  /// Built-in tool calls by tool name, largest absolute movement first.
  tools: KeyedDiff[]
  /// MCP calls by server, largest absolute movement first.
  mcpServers: KeyedDiff[]
  categories: CategoryDiff[]
}

/// One row of `codeburn sessions` and the parsed sessions behind it: the
/// session itself, then any subagents folded into it.
export type ComparedSession = { row: SessionRow; sessions: SessionSummary[] }

export type SessionMatch = ({ ok: true } & ComparedSession) | { ok: false; error: string }

/// Resolves a user-typed id to exactly one session. An exact id wins; otherwise
/// a unique prefix is accepted. A Claude subagent can also be named by its agent
/// id without the `agent-` prefix, and then counts alone. More than one match is
/// an error, never a guess.
export function findSession(projects: ProjectSummary[], ref: string): SessionMatch {
  const wanted = ref.trim()
  if (!wanted) return { ok: false, error: 'empty session id' }
  const byKey = new Map<string, SessionSummary>()
  for (const project of projects) {
    for (const session of project.sessions) byKey.set(workUnitSessionKey(sessionTool(session), session.sessionId), session)
  }
  const sessionOf = (row: SessionRow): SessionSummary => byKey.get(workUnitSessionKey(row.provider, row.sessionId))!

  const rows: SessionRow[] = foldedSessionRows(projects).flatMap(row => [row, ...(row.subagents ?? [])])
  const matching = (test: (id: string) => boolean): SessionRow[] => rows.filter(row => {
    const { agentId } = sessionOf(row)
    return test(row.sessionId) || (agentId !== undefined && test(agentId))
  })
  const exact = matching(id => id === wanted)
  const candidates = exact.length > 0 ? exact : matching(id => id.startsWith(wanted))
  if (candidates.length === 0) return { ok: false, error: `no session matches "${wanted}" in this period` }
  if (candidates.length > 1) {
    const ids = candidates.slice(0, 5).map(row => `${row.sessionId} (${row.provider}, ${row.project})`)
    const more = candidates.length > 5 ? ` and ${candidates.length - 5} more` : ''
    return { ok: false, error: `"${wanted}" matches ${candidates.length} sessions: ${ids.join(', ')}${more}. Use a longer id, or narrow with --project or --provider` }
  }
  const row = candidates[0]!
  return { ok: true, row, sessions: [row, ...(row.subagents ?? [])].map(sessionOf) }
}

/// Parsers fill a missing field with 0, so a 0 alone cannot say whether it was
/// recorded. These are the logs where it was; anywhere else a 0 reads as not
/// recorded.
function recordedZeros(sessions: SessionSummary[]): { tools: boolean; tokens: boolean } {
  const calls = sessions.flatMap(session => session.turns.flatMap(turn => turn.assistantCalls.map(call => ({ call, session }))))
  // Cowork ledger rows and background usage carry tokens only: they list no tools.
  const claude = calls.some(({ call, session }) =>
    call.provider === 'claude' && !isBackgroundKey(call.deduplicationKey) && session.source?.kind !== 'claude-desktop-ledger')
  const codex = calls.some(({ call }) => call.provider === 'codex')
  return {
    // The coding tool writes its own tool calls down, whichever model answers.
    tools: claude || codex,
    // Token counts come from the model's API, and one that reports no cache use
    // is logged as 0 by the coding tool itself: Codex through a bridge, or
    // Claude Code on another vendor's model. Anthropic's API reports them all.
    tokens: claude && calls.every(({ call }) => call.model.startsWith('claude-') || call.model === '<synthetic>'),
  }
}

function sumCalls(breakdown: Record<string, { calls: number }>): number {
  let n = 0
  for (const entry of Object.values(breakdown)) n += entry.calls
  return n
}

/// $0 because no price is known, not because the call was free. A call with
/// estimated tokens has the basis `estimated` even when its model has no price.
function isUnpriced(call: ParsedApiCall): boolean {
  return call.costBasis === 'unpriced'
    || (call.costBasis === 'estimated' && findUnpricedModels([{ model: call.model, calls: 1, cost: call.costUSD }]).length > 0)
}

export function sessionMetrics({ row, sessions }: ComparedSession): SessionMetrics {
  let tools = 0
  let retries = 0
  let editTurns = 0
  let oneShotTurns = 0
  for (const session of sessions) {
    tools += sumCalls(session.toolBreakdown) + sumCalls(session.mcpBreakdown)
    for (const category of Object.values(session.categoryBreakdown)) {
      retries += category.retries
      editTurns += category.editTurns
      oneShotTurns += category.oneShotTurns
    }
  }
  const zeros = recordedZeros(sessions)
  const recorded = (n: number, zeroIsRecorded: boolean): number | null => (n > 0 || zeroIsRecorded ? n : null)
  const knownRetries = recorded(retries, zeros.tools)
  const unpriced = row.cost === 0
    && sessions.some(session => session.turns.some(turn => turn.assistantCalls.some(isUnpriced)))
  return {
    cost: unpriced ? null : row.cost,
    // Every listed session has usage, so a 0 here is a total with no requests,
    // prompts or time span behind it.
    calls: recorded(row.calls, false),
    turns: recorded(row.turns, false),
    durationMs: recorded(row.durationMs, false),
    toolCalls: recorded(tools, zeros.tools),
    inputTokens: recorded(row.inputTokens, zeros.tokens),
    outputTokens: recorded(row.outputTokens, zeros.tokens),
    cacheReadTokens: recorded(row.cacheReadTokens, zeros.tokens),
    cacheWriteTokens: recorded(row.cacheWriteTokens, zeros.tokens),
    retries: knownRetries,
    editTurns: recorded(editTurns, zeros.tools),
    // "Edited with no retry" says nothing where retries cannot be seen.
    oneShotTurns: knownRetries === null ? null : oneShotTurns,
  }
}

function diffOf(a: number | null, b: number | null): MetricDiff {
  if (a === null || b === null) return { a, b, diff: null, pct: null }
  const diff = b - a
  return { a, b, diff, pct: Math.abs(a) < EPSILON ? null : (diff / Math.abs(a)) * 100 }
}

/// Deterministic order: largest absolute movement first, then the larger count, then key.
function byMovement(x: KeyedDiff, y: KeyedDiff): number {
  return Math.abs(y.diff ?? 0) - Math.abs(x.diff ?? 0)
    || Math.max(y.a ?? 0, y.b ?? 0) - Math.max(x.a ?? 0, x.b ?? 0)
    || x.key.localeCompare(y.key)
}

function callsByKey(sessions: SessionSummary[], pick: (session: SessionSummary) => Record<string, { calls: number }>): Map<string, number> {
  const calls = new Map<string, number>()
  for (const session of sessions) {
    for (const [key, entry] of Object.entries(pick(session))) calls.set(key, (calls.get(key) ?? 0) + entry.calls)
  }
  return calls
}

type CategoryTotals = { turns: number; cost: number; retries: number }

function categoryTotals(sessions: SessionSummary[]): Map<TaskCategory, CategoryTotals> {
  const totals = new Map<TaskCategory, CategoryTotals>()
  for (const session of sessions) {
    for (const [key, entry] of Object.entries(session.categoryBreakdown) as Array<[TaskCategory, SessionSummary['categoryBreakdown'][TaskCategory]]>) {
      const sum = totals.get(key) ?? { turns: 0, cost: 0, retries: 0 }
      totals.set(key, { turns: sum.turns + entry.turns, cost: sum.cost + entry.costUSD, retries: sum.retries + entry.retries })
    }
  }
  return totals
}

function sideOf({ row }: ComparedSession): SessionSide {
  return {
    sessionId: row.sessionId,
    title: row.title,
    project: row.project,
    provider: row.provider,
    models: row.models,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    isEstimated: row.isEstimated,
    subagents: row.subagents?.length ?? 0,
  }
}

export function buildSessionComparison(a: ComparedSession, b: ComparedSession): SessionComparison {
  const ma = sessionMetrics(a)
  const mb = sessionMetrics(b)
  const metrics = Object.fromEntries(
    (Object.keys(ma) as Array<keyof SessionMetrics>).map(key => [key, diffOf(ma[key], mb[key])]),
  ) as Record<keyof SessionMetrics, MetricDiff>

  // A tool one side never called is a real 0 only if that side recorded tools.
  const keyedDiffs = (pick: (session: SessionSummary) => Record<string, { calls: number }>): KeyedDiff[] => {
    const callsA = callsByKey(a.sessions, pick)
    const callsB = callsByKey(b.sessions, pick)
    return [...new Set([...callsA.keys(), ...callsB.keys()])]
      .map(key => ({
        key,
        ...diffOf(ma.toolCalls === null ? null : callsA.get(key) ?? 0, mb.toolCalls === null ? null : callsB.get(key) ?? 0),
      }))
      .sort(byMovement)
  }

  const categoriesA = categoryTotals(a.sessions)
  const categoriesB = categoryTotals(b.sessions)
  const categories = [...new Set([...categoriesA.keys(), ...categoriesB.keys()])]
    .map(key => {
      const ca = categoriesA.get(key)
      const cb = categoriesB.get(key)
      return {
        key,
        label: CATEGORY_LABELS[key] ?? key,
        turns: diffOf(ca?.turns ?? 0, cb?.turns ?? 0),
        cost: diffOf(ma.cost === null ? null : ca?.cost ?? 0, mb.cost === null ? null : cb?.cost ?? 0),
        retries: diffOf(ma.retries === null ? null : ca?.retries ?? 0, mb.retries === null ? null : cb?.retries ?? 0),
      }
    })
    .filter(row => row.turns.a !== 0 || row.turns.b !== 0)
    .sort((x, y) => Math.abs(y.cost.diff ?? 0) - Math.abs(x.cost.diff ?? 0) || x.key.localeCompare(y.key))

  return {
    a: sideOf(a),
    b: sideOf(b),
    metrics,
    tools: keyedDiffs(session => session.toolBreakdown),
    mcpServers: keyedDiffs(session => session.mcpBreakdown),
    categories,
  }
}

export function renderSessionComparisonJson(comparison: SessionComparison): string {
  return JSON.stringify(comparison, null, 2)
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

function formatPct({ diff, pct }: MetricDiff): string {
  if (diff === null) return ''
  if (pct === null) return Math.abs(diff) < EPSILON ? '' : 'new'
  if (Math.abs(pct) < 0.5) return '0%'
  return `${pct > 0 ? '+' : ''}${Math.round(pct)}%`
}

type MetricFormat = (n: number) => string
const count: MetricFormat = n => Math.round(n).toLocaleString('en-US')

const NOT_RECORDED = 'not recorded'
const UNPRICED = 'unpriced'

function cell(n: number | null, format: MetricFormat, missing = NOT_RECORDED): string {
  return n === null ? missing : format(n)
}

function signedDiff(diff: number | null, format: MetricFormat): string {
  if (diff === null) return '-'
  if (Math.abs(diff) < EPSILON) return '0'
  return `${diff > 0 ? '+' : '-'}${format(Math.abs(diff))}`
}

const METRIC_ROWS: Array<{ key: keyof SessionMetrics; label: string; format: MetricFormat }> = [
  { key: 'cost', label: 'Cost', format: formatCost },
  { key: 'calls', label: 'API calls', format: count },
  { key: 'turns', label: 'Turns', format: count },
  { key: 'toolCalls', label: 'Tool calls', format: count },
  { key: 'durationMs', label: 'Wall clock', format: formatDuration },
  { key: 'inputTokens', label: 'Input tokens', format: formatTokens },
  { key: 'outputTokens', label: 'Output tokens', format: formatTokens },
  { key: 'cacheReadTokens', label: 'Cache reads', format: formatTokens },
  { key: 'cacheWriteTokens', label: 'Cache writes', format: formatTokens },
  { key: 'retries', label: 'Retries', format: count },
  { key: 'editTurns', label: 'Edit turns', format: count },
  { key: 'oneShotTurns', label: 'One-shot edits', format: count },
]

function sideLabel(side: SessionSide): string {
  const name = side.title || side.sessionId
  const subagents = side.subagents > 0 ? `, with ${side.subagents} subagent${side.subagents === 1 ? '' : 's'}` : ''
  return `${name} (${side.provider}, ${cleanSessionProjectLabel(side.project)}, ${side.startedAt.slice(0, 16).replace('T', ' ')}${subagents})`
}

const TOOL_ROWS = 12

export function renderSessionComparisonText(comparison: SessionComparison, opts: { color?: boolean } = {}): string {
  const { a, b, metrics } = comparison
  // A figure that reads as zero gets no estimated mark (see isEstimatedCost).
  const costCell = (n: number | null, side: SessionSide): string =>
    markEstimated(cell(n, formatCost, UNPRICED), n !== null && side.isEstimated && isEstimatedCost(n, n))
  const out: string[] = [
    `A  ${sideLabel(a)}`,
    `B  ${sideLabel(b)}`,
    '',
    renderTable(
      [{ header: 'Metric' }, { header: 'A', right: true }, { header: 'B', right: true }, { header: 'B − A', right: true }, { header: '%', right: true }],
      METRIC_ROWS.map(({ key, label, format }) => {
        const m = metrics[key]
        const [cellA, cellB] = key === 'cost' ? [costCell(m.a, a), costCell(m.b, b)] : [cell(m.a, format), cell(m.b, format)]
        return [label, cellA, cellB, signedDiff(m.diff, format), formatPct(m)]
      }),
      opts,
    ),
  ]
  if (a.isEstimated || b.isEstimated) out.push(ESTIMATED_COST_LEGEND)

  const toolTable = (title: string, keyHeader: string, rows: KeyedDiff[]): void => {
    if (rows.length === 0) return
    const shown = rows.slice(0, TOOL_ROWS)
    out.push('', title, renderTable(
      [{ header: keyHeader }, { header: 'A', right: true }, { header: 'B', right: true }, { header: 'B − A', right: true }],
      shown.map(r => [r.key, cell(r.a, count), cell(r.b, count), signedDiff(r.diff, count)]),
      opts,
    ))
    if (rows.length > shown.length) out.push(`  ${rows.length - shown.length} more in --format json`)
  }
  toolTable('Tool calls by tool', 'Tool', comparison.tools)
  toolTable('MCP calls by server', 'Server', comparison.mcpServers)

  if (comparison.categories.length > 0) {
    out.push('', 'By activity', renderTable(
      [{ header: 'Activity' }, { header: 'Turns A', right: true }, { header: 'Turns B', right: true }, { header: 'Cost A', right: true }, { header: 'Cost B', right: true }, { header: 'Retries A', right: true }, { header: 'Retries B', right: true }],
      comparison.categories.map(c => [
        c.label, cell(c.turns.a, count), cell(c.turns.b, count), costCell(c.cost.a, a), costCell(c.cost.b, b), cell(c.retries.a, count), cell(c.retries.b, count),
      ]),
      opts,
    ))
  }
  return out.join('\n')
}
