// Two periods against each other, read from the stored sums: the report, and the sessions behind one line of it.
import type { DatabaseSync } from 'node:sqlite'
import type { DailyCache, DailyEntry } from '../../daily-cache.js'
import { billableOutputTokens, findUnpricedModels, isExpectedFreeModel } from '../../models.js'
import { buildPeriodDiff, diffSessions, historyBasis, localRangeInfo, type PeriodDiffReport, type PeriodSide, type SessionDiffRow } from '../../period-diff.js'
import { spendProjectIdentity } from '../../spend-flow.js'
import type { DateRange, ProjectSummary } from '../../types.js'
import { computePricingCoverage } from '../../workflow-insights.js'
import { readPaths, readRange, type RangeSlice } from './folders.js'
import { folderKey } from './merged.js'
import { all, close, openScope, type FastRequest, type Scope } from './models.js'
import { modelRow } from './spend.js'

export type PeriodsRequest = Omit<FastRequest, 'range' | 'days' | 'route' | 'billing'> & { rangeA: DateRange; rangeB: DateRange }

const dateOf = (day: number) => String(day).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')

type Sums = {
  day: number; project_id: number; provider_id: number; model_id: number; route: string; cost: number; savings: number; estimated: number; calls: number
  input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number
}

/** The main folder of each log: the one with the most cost, of equal ones the first. Undefined when two are too close to tell. */
function mainFolders(slices: RangeSlice[]): Map<string, RangeSlice> | undefined {
  const main = new Map<string, RangeSlice>()
  const level = new Set<string>()
  for (const slice of slices) {
    const log = `${slice.session_id} ${slice.record}`
    const best = main.get(log)
    if (best && slice.cost !== best.cost && close(slice.cost, best.cost)) level.add(log)
    else if (best && slice.cost > best.cost) level.delete(log)
    if (!best || slice.cost > best.cost) main.set(log, slice)
  }
  return level.size ? undefined : main
}

/** `apart` gets the projects with work outside of the days `shared` with the other period. */
function readSide(q: Scope, shared: { from: number; to: number }, apart: Set<string>): PeriodSide | undefined {
  const paths = readPaths(q)
  const range = readRange(q, false)
  if (!paths || !range) return undefined
  const main = mainFolders(range.slices)
  if (!main) return undefined
  const side: PeriodSide = {
    totals: {
      cost: 0, calls: 0, sessions: new Set([...main.values()].map(slice => `${slice.provider_id} ${slice.folder} ${slice.native_id}`)).size,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, savingsUSD: 0, estimatedCostUSD: 0,
    },
    unpriced: [], pricingCoverage: null, projects: new Map(), models: new Map(), days: new Map(),
  }
  const { totals } = side
  const tokens = new Map<string, number>()
  const share = (shares: PeriodSide['projects'], key: string, row: Sums) => {
    const to = shares.get(key) ?? { cost: 0, calls: 0 }
    to.cost += row.cost
    to.calls += row.calls
    shares.set(key, to)
  }
  for (const row of all<Sums>(q, `SELECT d.day, d.project_id, d.provider_id, d.model_id, d.route, sum(d.cost_usd) cost, sum(d.savings_usd) savings,
      sum(d.cost_estimated_usd) estimated, sum(d.calls) calls, sum(d.input_tokens) input, sum(d.output_tokens) output, sum(d.reasoning_tokens) reasoning,
      sum(d.cache_read_tokens) cacheRead, sum(d.cache_write_tokens) cacheWrite
    FROM day_totals d WHERE ${q.within('d')} GROUP BY 1, 2, 3, 4, 5`)) {
    const tool = q.tools.get(row.provider_id)!
    const model = modelRow(tool, q.models.get(row.model_id)!, row.route)
    totals.cost += row.cost
    totals.calls += row.calls
    totals.inputTokens += row.input
    totals.outputTokens += billableOutputTokens(tool, row.output, row.reasoning)
    totals.cacheReadTokens += row.cacheRead
    totals.cacheWriteTokens += row.cacheWrite
    totals.savingsUSD += row.savings
    totals.estimatedCostUSD += row.estimated
    const project = spendProjectIdentity(paths(folderKey(row))).id
    share(side.projects, project, row)
    share(side.models, model, row)
    if (row.day < shared.from || row.day > shared.to) apart.add(project)
    tokens.set(model, (tokens.get(model) ?? 0) + row.input + row.output + row.cacheRead + row.cacheWrite)
    const date = dateOf(row.day)
    side.days.set(date, (side.days.get(date) ?? 0) + row.cost)
  }
  const models = [...side.models].map(([model, { cost, calls }]) => ({ model, cost, calls, tokens: tokens.get(model)! }))
  side.unpriced = findUnpricedModels(models).map(({ model, calls }) => ({ model, calls }))
  side.pricingCoverage = computePricingCoverage(
    models.reduce((sum, { model, calls }) => sum + (model === '<synthetic>' || isExpectedFreeModel(model) ? 0 : calls), 0),
    side.unpriced.reduce((sum, { calls }) => sum + calls, 0),
  )
  return side
}

/** The saved days of the two periods with their cost, whole and by tool. */
function savedDays(db: DatabaseSync, scopes: Scope[]): DailyCache {
  const args = scopes.flatMap(q => [q.from, q.to])
  const days = new Map<number, DailyEntry>()
  for (const row of db.prepare('SELECT day, cost_usd cost FROM saved_whole_days WHERE day BETWEEN ? AND ? OR day BETWEEN ? AND ? ORDER BY day').all(...args)) {
    days.set(Number(row['day']), { date: dateOf(Number(row['day'])), cost: row['cost'], providers: Object.create(null) } as DailyEntry)
  }
  for (const row of db.prepare(`SELECT d.day, p.name, d.cost_usd cost FROM saved_days d JOIN providers p ON p.id = d.provider_id
      WHERE d.present = 1 AND (d.day BETWEEN ? AND ? OR d.day BETWEEN ? AND ?)`).all(...args)) {
    const day = days.get(Number(row['day']))
    if (!day) throw new Error('A saved day of a tool has no whole day')
    day.providers[String(row['name'])] = { cost: Number(row['cost']) } as DailyEntry['providers'][string]
  }
  return { days: [...days.values()] } as DailyCache
}

function openSides(db: DatabaseSync, { rangeA, rangeB, ...request }: PeriodsRequest): [Scope, Scope] | undefined {
  const a = openScope(db, { ...request, range: rangeA })
  const b = openScope(db, { ...request, range: rangeB })
  return a && b && [a, b]
}

export function fastPeriods(db: DatabaseSync, request: PeriodsRequest, withHistory: boolean): PeriodDiffReport | undefined {
  const scopes = openSides(db, request)
  if (!scopes) return undefined
  const shared = { from: Math.max(...scopes.map(q => q.from)), to: Math.min(...scopes.map(q => q.to)) }
  const apart = new Set<string>()
  const [sideA, sideB] = scopes.map(q => readSide(q, shared, apart))
  if (!sideA || !sideB) return undefined
  // More or less, or the same: two sums this close can say either. A project of only the same calls adds up the same twice, but a model adds up in
  // the order of the projects, and that one depends on the other days.
  for (const lens of ['projects', 'models'] as const) for (const [key, a] of sideA[lens]) {
    const b = sideB[lens].get(key)
    if (b && close(a.cost, b.cost) && (a.calls > 1 || b.calls > 1) && (lens === 'models' || a.cost !== b.cost || apart.has(key))) return undefined
  }
  const provider = request.provider ?? 'all'
  const [rangeA, rangeB] = [localRangeInfo(request.rangeA), localRangeInfo(request.rangeB)]
  let history
  if (withHistory) {
    const fresh = (side: PeriodSide) => [...side.days].map(([date, cost]) => ({ date, cost } as DailyEntry))
    history = historyBasis(savedDays(db, scopes), rangeA, rangeB, provider, fresh(sideA), fresh(sideB))
    // What the sessions do not explain of a day must be more than the rest of adding up in another order.
    if ([...history.days.A, ...history.days.B].some(day => close(day.historyCost, day.detailCost))) return undefined
  }
  return buildPeriodDiff({ provider, rangeA, rangeB, sideA, sideB, history })
}

export function fastPeriodSessions(db: DatabaseSync, request: PeriodsRequest, dimension: 'project' | 'model', key: string): SessionDiffRow[] | undefined {
  const scopes = openSides(db, request)
  const ranges = scopes?.map(q => readRange(q))
  if (!scopes || !ranges?.[0] || !ranges[1]) return undefined
  const split = new Set<string>()
  for (const range of ranges) {
    const seen = new Map<string, RangeSlice>()
    for (const slice of range!.slices) {
      const log = `${slice.session_id} ${slice.record}`
      if (seen.has(log)) split.add(`${slice.provider_id} ${slice.native_id}`)
      seen.set(log, slice)
    }
  }
  const sides = scopes.map((q, i) => {
    const { folders, slices } = ranges[i]!
    // The more expensive folder names a session that worked in two, so it must be clear which one that is.
    const ranked = [...folders.values()]
    const worked = new Map<string, Map<number, number>>()
    for (const slice of slices) {
      const session = `${slice.provider_id} ${slice.native_id}`
      if (split.has(session)) worked.set(session, (worked.get(session) ?? new Map()).set(slice.folder, folders.get(slice.folder)!.cost))
    }
    for (const costs of worked.values()) {
      if ([...costs.values()].sort((a, b) => a - b).some((cost, at, all) => at > 0 && close(cost, all[at - 1]!))) return undefined
    }
    const work = new Map<string, { cost: number; calls: number }>()
    if (dimension === 'model') {
      for (const row of all<Pick<Sums, 'project_id' | 'provider_id' | 'model_id' | 'route' | 'cost' | 'calls'> & { session_id: number; record: number }>(q, `SELECT x.session_id, x.record, x.project_id,
          x.provider_id, x.model_id, x.route, sum(x.cost_usd) cost, sum(x.calls) calls FROM session_day x
        WHERE ${q.within('x')} GROUP BY 1, 2, 3, 4, 5, 6`)) {
        if (modelRow(q.tools.get(row.provider_id)!, q.models.get(row.model_id)!, row.route) !== key) continue
        const slice = `${row.session_id} ${row.record} ${row.project_id}`
        const to = work.get(slice) ?? { cost: 0, calls: 0 }
        work.set(slice, { cost: to.cost + row.cost, calls: to.calls + row.calls })
      }
    }
    const projects = new Map(ranked.map(folder => [folder.id, { project: folder.name, projectPath: folder.path, sessions: [] as unknown[] }]))
    for (const slice of slices) {
      const folder = projects.get(slice.folder)!
      const share = work.get(`${slice.session_id} ${slice.record} ${slice.project_id}`)
      if (dimension === 'model' ? !share : spendProjectIdentity(folder).id !== key) continue
      folder.sessions.push({
        sessionId: slice.native_id, project: slice.name, totalCostUSD: slice.cost, apiCalls: slice.calls,
        ...(slice.title ? { title: slice.title } : {}),
        ...(share ? { modelBreakdown: { [key]: { costUSD: share.cost, calls: share.calls } } } : {}),
        ...(split.has(`${slice.provider_id} ${slice.native_id}`) ? { projectSplit: {} } : {}),
        turns: [{ assistantCalls: [{ provider: q.tools.get(slice.provider_id)! }] }],
      })
    }
    return [...projects.values()].filter(project => project.sessions.length) as unknown as ProjectSummary[]
  })
  const rows = sides[0] && sides[1] && diffSessions(sides[0], sides[1], dimension, key)
  // The logs add up the folders of a session in another order in each period, which leaves a rest when it worked in three. Where it cost the same in both
  // periods, that puts it before or after another such session.
  const inThree = new Set((sides[0] && sides[1] ? [sides[0], sides[1]] : []).flatMap(side => {
    const pieces = new Map<string, number>()
    for (const { sessionId } of side.flatMap(project => project.sessions)) pieces.set(sessionId, (pieces.get(sessionId) ?? 0) + 1)
    return [...pieces].filter(([, count]) => count > 2).map(([id]) => id)
  }))
  const still = rows?.filter(row => Math.abs(row.diff) <= 1e-9 * Math.max(row.costA, row.costB))
  if (still && still.length > 1 && still.some(row => inThree.has(row.sessionId))) return undefined
  // Two movements this close can stand in either order.
  if (rows?.some((row, i) => i > 0 && !still!.includes(row) && close(Math.abs(rows[i - 1]!.diff), Math.abs(row.diff)) && row.callsA + row.callsB + rows[i - 1]!.callsA + rows[i - 1]!.callsB > 2)) return undefined
  return rows
}
