import { formatMoney } from '../../lib/format'
import type { ActReportJson, FindingClass, MenubarPayload, OptimizeJsonReport, SessionDrillRow, SessionYieldJson, YieldEvidence, YieldJsonReport } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { kindOfWork } from '../names'
import { dayKey, type Outcome, OUTCOME_OF, OUTCOMES } from '../sessions/rows'

/** The first `count`, or all of them when only one more would be left out. */
export const firstOf = <T,>(list: T[], count: number) => list.length > count + 1 ? list.slice(0, count) : list

// --- what could be changed ---

export type Finding = OptimizeJsonReport['findings'][number]

export const sized = (finding: Finding) => finding.estimatedSavingsUSD > 0 || finding.tokensSaved > 0

/** The group with the largest finding first, and in each the largest first. */
export function groupsOf(findings: Finding[]): Array<{ id: FindingClass; findings: Finding[] }> {
  const groups = new Map<FindingClass, Finding[]>()
  for (const finding of [...findings].sort((a, b) => b.estimatedSavingsUSD - a.estimatedSavingsUSD || b.tokensSaved - a.tokensSaved)) groups.set(finding.class, [...groups.get(finding.class) ?? [], finding])
  return [...groups].map(([id, list]) => ({ id, findings: list }))
}

/** What saves next to nothing, to stay behind a button. None where one of them is chosen, or where there is nothing else. */
export function smallOf(findings: Finding[], chosen: string | null): Finding[] {
  const small = findings.filter(({ estimatedSavingsUSD: saves }) => saves > 0 && formatMoney(saves) === formatMoney(0))
  return small.length > 1 && small.length < findings.length && !small.some(finding => finding.id === chosen) ? small : []
}

export const stepText = ({ fix }: Finding) => fix.type === 'file-content' ? fix.content : fix.text

// --- sessions the reports only name by their id ---

export type Listed = (project: string, sessionId: string) => SessionDrillRow | undefined

/** The row of the session list an id stands for: its own, or that of the session a helper worked for. */
export function listedIn(rows: SessionDrillRow[] | null): Listed {
  const byId = new Map<string, SessionDrillRow>()
  for (const row of rows ?? []) {
    for (const one of [...row.subagents ?? [], row]) for (const key of [one.sessionId, `${one.project}\0${one.sessionId}`]) byId.set(key, row)
  }
  return (project, sessionId) => byId.get(`${project}\0${sessionId}`) ?? byId.get(sessionId)
}

export type Found = { key: string; project: string; sessionId: string; row?: SessionDrillRow; saves: number }

/** The sessions of a finding, helpers joined to the session they worked for. */
export function foundIn(finding: Finding, listed: Listed): Found[] {
  const found = new Map<string, Found>()
  for (const { project, sessionId, savingsUSD } of finding.sessions ?? []) {
    const row = listed(project, sessionId), key = row ? sessionRowKey(row) : `${project}\0${sessionId}`
    found.set(key, { key, project, sessionId, row, saves: (found.get(key)?.saves ?? 0) + savingsUSD })
  }
  return [...found.values()].sort((a, b) => b.saves - a.saves)
}

// --- whether the work shipped ---

export const LOST = ['notShipped', 'reverted', 'unclear'] as const

export type Result = { key: string; outcome: Outcome; detail: SessionYieldJson; row?: SessionDrillRow; cost: number }

/** The sessions of a check, the costliest first. A helper is part of the session it worked for where both have the same result; the session speaks for them, or else the one with the most commits. */
export function resultsIn(report: YieldJsonReport, listed: Listed): Result[] {
  const results = new Map<string, Result>()
  for (const detail of report.details) {
    const row = listed(detail.project, detail.sessionId), outcome = OUTCOME_OF[detail.category]
    const key = `${row ? sessionRowKey(row) : `${detail.project}\0${detail.sessionId}`}\0${outcome}`, was = results.get(key)
    const weight = (one: SessionYieldJson) => one.sessionId === row?.sessionId ? Infinity : one.commitCount
    results.set(key, { key, outcome, row, detail: was && weight(was.detail) >= weight(detail) ? was.detail : detail, cost: (was?.cost ?? 0) + detail.costUSD })
  }
  return [...results.values()].sort((a, b) => b.cost - a.cost)
}

/** The cost of each outcome under the day or week a session began in, what of the first is from sessions begun before it, and what has no place there. */
export function outcomeColumns(report: YieldJsonReport, buckets: string[], listed: Listed): { columns: number[][]; earlier: number; unplaced: number } {
  const columns = buckets.map(() => OUTCOMES.map(() => 0))
  let earlier = 0, unplaced = 0
  for (const detail of report.details) {
    const day = dayKey(listed(detail.project, detail.sessionId)?.startedAt ?? '')
    // One that began earlier and went on is in the first column, where its part of these days begins.
    const at = day === null ? -1 : Math.max(0, buckets.findLastIndex(bucket => bucket <= day))
    if (day !== null && day < buckets[0]) earlier += detail.costUSD
    if (columns[at]) columns[at][OUTCOMES.indexOf(OUTCOME_OF[detail.category])] += detail.costUSD
    else unplaced += detail.costUSD
  }
  return { columns, earlier, unplaced }
}

export type Sure = 'proven' | 'matched' | 'inferred'
export const sureOf = (evidence: YieldEvidence): Sure => evidence === 'recorded' ? 'proven' : evidence === 'time-window' || evidence === 'family' ? 'inferred' : 'matched'

/** How the commits were tied to their sessions, as shares of the cost of the sessions that have one. */
export function surenessOf(report: YieldJsonReport): Array<{ id: Sure; share: number }> {
  const costs = { proven: 0, matched: 0, inferred: 0 }
  for (const { evidence, costUSD } of report.details) if (evidence) costs[sureOf(evidence)] += costUSD
  const total = costs.proven + costs.matched + costs.inferred
  return total > 0 ? (['proven', 'matched', 'inferred'] as const).filter(id => costs[id] > 0).map(id => ({ id, share: costs[id] / total })) : []
}

// --- redoing work ---

export type ReworkBy = 'work' | 'model'
export type Rework = { key: string; name: string; cost: number; edits?: number; redone?: number }

export function reworkOf(tax: MenubarPayload['current']['retryTax'], by: ReworkBy): { rows: Rework[]; rest: number } {
  const rows = by === 'work'
    ? (tax.byWork ?? []).map(row => ({ key: row.category, name: kindOfWork(row.name), cost: row.taxUSD, edits: row.editTurns, redone: row.retriedTurns }))
    : tax.byModel.map(row => ({ key: row.name, name: row.name, cost: row.taxUSD, edits: row.editTurns, redone: row.retriedTurns }))
  return { rows, rest: Math.max(0, tax.totalUSD - rows.reduce((sum, row) => sum + row.cost, 0)) }
}

// --- fixes already made ---

type AppliedFix = NonNullable<OptimizeJsonReport['appliedFixes']>[number]
export type FixState = 'worked' | 'partial' | 'no-effect' | 'young' | 'waiting' | 'undone' | 'compared' | 'unmeasurable' | 'pending'
export type Fix = { id: string; kind: string; text: string | null; at: string; undo: string; state: FixState; expected: number; saved: number | null; few: boolean; /** Edits without rework before it and since, as shares. */ clean: [before: number, since: number] | null }

const PENDING: Record<NonNullable<ActReportJson['actions']>[number]['status'], FixState> = { pending: 'waiting', reverted: 'undone', 'not-measurable': 'unmeasurable', measured: 'compared' }

/** The newest first. Why a fix has no result yet is only in the report of the fixes, which leaves out those younger than three days. */
export function fixesOf(applied: AppliedFix[], act: ActReportJson | null): Fix[] {
  return applied.filter(fix => !fix.temporary).map(fix => {
    const action = act?.actions?.find(one => one.id === fix.id)
    const rates = /one-shot rate ([\d.]+)% -> ([\d.]+)%/.exec(action?.note ?? '')
    const clean: Fix['clean'] = rates && [Number(rates[1]) / 100, Number(rates[2]) / 100]
    const state = fix.verdict !== 'pending' ? fix.verdict : action ? PENDING[action.status] : act?.actions ? 'young' : 'pending'
    return { id: fix.id, kind: fix.kind, text: action?.description || null, at: fix.appliedAt, undo: fix.undoCommand, state, expected: fix.estimatedTokens, saved: fix.verdict === 'pending' ? null : fix.realizedTokens, few: action?.confidence === 'low', clean }
  }).sort((a, b) => a.at < b.at ? 1 : -1)
}

/** Some of what was saved rests on too little use, or on use unlike that before. */
export const roughIn = (fixes: Fix[]) => fixes.some(fix => fix.few && !!fix.saved)

// --- files ---

/** Changed again: in more than one session, or more than once in one. */
export const changedAgain = (files: OptimizeJsonReport['topReworkedFiles']) => (files ?? []).filter(file => file.sessions > 1 || file.edits > 1)
