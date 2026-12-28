import { samples } from './observations'
import { attach, reconcile } from './links'
import { viewReports } from '../../../../src/sharing/sync-view'
import { computeComparison, pickWinner } from '../../../../src/compare-metrics'
import { type Quality, quality, qualityFields } from '../../../../src/sharing/sync-types'
import type { CompareJsonReport, ModelStats } from '../../lib/types'
import { shiftDays } from '../frame/dates'
import { useMemo } from 'react'
import type { DateRange, MenubarPayload, OverviewBlock, Period, PeriodDiffReport, ResultsJson } from '../../lib/types'
import { type Report, type Metrics, type RecordRow } from '../../../../src/sharing/sync-types'
import { datesOf, mergeSessions, useRemote } from './native'

const splits = { models: 'model', tasks: 'work', tools: 'tool', projects: 'project', branches: 'branch' } as const
const fields = ['cost', 'calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const tokens = (r: Metrics) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens
function each(reports: Report[], range: DateRange, apply: (row: RecordRow, date: string, peer: Report) => void) {
  for (const peer of viewReports(reports))
    if (!peer.local)
      for (const d of peer.days)
        if (d.date >= range.from && d.date <= range.to)
          for (const row of d.rows) if (row.kind !== 'git' && row.kind !== 'archive' && peer.categories.includes(row.kind)) apply(row, d.date, peer)
}
type Pulls = NonNullable<ResultsJson['pullRequests']>
function addPull(p: Pulls, row: RecordRow, date: string) {
  if (!/^[\w.-]+\/[\w.-]+#\d+$/.test(row.name)) return
  const url = 'https://github.com/' + row.name.replace('#', '/pull/')
  const at = date + 'T12:00:00Z'
  let item = p.rows.find((v) => v.url === url)
  if (!item) {
    item = { url, label: row.name, firstStarted: at, lastEnded: at, cost: 0, calls: 0, sessions: 0, savingsUSD: 0, approx: true }
    p.rows.push(item)
  }
  item.cost += row.cost
  item.calls += row.calls
  if (row.delivery) {
    const d = row.delivery
    item.openedAt ??= d.openedAt
    item.mergedAt ??= d.mergedAt
    if (item.mergedAt) item.state = 'merged'
    item.followUpRounds ??= d.followUpRounds
    item.followUpPushes ??= d.followUpPushes
    item.oneShot ??= d.oneShot
    item.reviewCostUSD ??= d.reviewCostUSD
    if (item.openedAt && item.mergedAt) item.timeToMergeMs = Math.max(0, Date.parse(item.mergedAt) - Date.parse(item.openedAt))
  }
  item.approx = true
  if (!item.sessions && item.firstStarted > at) item.firstStarted = at
  if (!item.sessions && item.lastEnded < at) item.lastEnded = at
  p.distinctCost += row.cost
}
function emptyPulls(): Pulls {
  return { rows: [], distinctCost: 0, distinctSessions: 0 }
}
function amount(target: Pick<Metrics, (typeof fields)[number]>, r: Metrics) {
  for (const key of fields) target[key] += r[key]
}
function addSplit(block: OverviewBlock, key: keyof typeof splits, row: RecordRow, date: string, peer: Report) {
  const by = splits[key],
    split = block.splits[by],
    detail = block.breakdown
  const match = (r: { key?: string; name: string | null }) => (r.key ?? r.name) === row.name
  let index = split.rows.findIndex(match)
  if (index < 0) index = split.rows.push({ name: row.name, key: row.name, cost: 0 }) - 1
  const item = split.rows[index]
  item.cost += row.cost
  item.tokens = (item.tokens ?? 0) + tokens(row)
  let bucket = block.buckets.length - 1
  if (block.bucket === 'hour') bucket = -1
  else while (bucket >= 0 && String(block.buckets[bucket]) > date) bucket--
  if (bucket >= 0) {
    const cell = split.cells.find((c) => c[0] === bucket && c[1] === index)
    if (cell) {
      cell[2] += row.cost
      cell[3] += tokens(row)
    } else split.cells.push([bucket, index, row.cost, tokens(row)])
  }
  if (by === 'tool' && block.months) block.months.push([date.slice(0, 7), row.name, row.cost, 0])
  if (!detail) return
  const group = (detail.splits[by] ??= { rows: [] })
  let line = group.rows.find(match)
  if (!line) {
    line = { name: row.name, key: row.name, cost: 0, calls: 0, sessions: 0, known: 0, over: [], in: {}, top: [] }
    group.rows.push(line)
  }
  line.cost += row.cost
  line.calls += row.calls
  line.tokens = (line.tokens ?? 0) + tokens(row)
  if (by === 'model') {
    let m = detail.models.find((m) => m.tool === (row.tool ?? peer.id) && m.name === row.name)
    if (!m) {
      m = {
        tool: row.tool ?? peer.id,
        toolName: row.tool ?? peer.name,
        name: row.name,
        calls: 0,
        input: 0,
        output: 0,
        cacheWrite: 0,
        cacheRead: 0,
        cost: 0,
        estimated: 0,
        saved: 0,
      }
      detail.models.push(m)
    }
    m.calls += row.calls
    m.cost += row.cost
    m.input += row.inputTokens
    m.output += row.outputTokens
    m.cacheWrite += row.cacheWriteTokens
    m.cacheRead += row.cacheReadTokens
    m.saved += row.savingsUSD
  }
}
export function mergeReport(raw: MenubarPayload, reports: Report[], range: DateRange) {
  if (!reports.length) return raw
  const data = structuredClone(raw),
    b = data.overview,
    c = data.current
  if (b) {
    const first = reports
      .filter((p) => !p.local)
      .flatMap((p) => p.days.filter((d) => d.rows.some((r) => r.kind !== 'git' && r.kind !== 'archive')).map((d) => d.date))
      .sort()[0]
    if (first && (!b.firstDay || first < b.firstDay)) b.firstDay = first
    const start = first && first > range.from ? first : range.from
    if (first && b.bucket !== 'hour' && typeof b.buckets[0] === 'string' && start < b.buckets[0]) {
      const prefix: string[] = []
      let day = b.buckets[0]
      while (day > start) {
        day = shiftDays(day, b.bucket === 'week' ? -7 : -1)
        prefix.push(day)
      }
      b.buckets = [...prefix.reverse(), ...b.buckets]
      for (const split of Object.values(b.splits)) for (const cell of split.cells) cell[0] += prefix.length
      for (const cell of b.estimated ?? []) cell[0] += prefix.length
      for (const part of [...Object.values(b.breakdown?.splits ?? {}), ...Object.values(b.breakdown?.uses ?? {})])
        for (const line of part.rows) for (const cell of line.over) cell[0] += prefix.length
    }
  }
  let placed = 0,
    unplaced = 0
  each(reports, range, (r, date, peer) => {
    if (r.kind === 'pulls') addPull((c.pullRequests ??= emptyPulls()), r, date)
    if (r.kind === 'usage') amount(c, r)
    if (r.kind === 'tools')
      Object.defineProperty(c.providers, r.name, {
        value: (Object.hasOwn(c.providers, r.name) ? c.providers[r.name] : 0) + r.cost,
        writable: true,
        configurable: true,
        enumerable: true,
      })
    if (!b) return
    if (r.kind === 'actions' && b.breakdown) {
      const [group, ...rest] = r.name.split(' · ')
      if (group === 'server' || group === 'command' || group === 'skill' || group === 'helper') {
        const rows = b.breakdown.uses[group].rows,
          name = rest.join(' · ')
        let row = rows.find((x) => x.name === name)
        if (!row) {
          row = { name, uses: 0, calls: 0, known: 0, over: [], top: [], in: {}, sessions: 0 }
          rows.push(row)
        }
        row.uses += r.calls
        if (r.cost) row.cost = (row.cost ?? 0) + r.cost
      }
    }
    if (!b.firstDay || date < b.firstDay) b.firstDay = date
    if (r.kind === 'usage') {
      amount(b.total, r)
      b.total.tokens += tokens(r)
      if (date < b.total.from) b.total.from = date
      unplaced += r.cost
      b.flow.missing += r.cost
      if (b.bucket === 'hour') {
        const u = (b.unplaced ??= { cost: 0, tokens: 0 })
        u.cost += r.cost
        u.tokens = (u.tokens ?? 0) + tokens(r)
      }
    }
    if (r.kind === 'hours') {
      const h = b.hours,
        hour = Number(r.name)
      if (date < h.from) h.from = date
      if (h.days && !h.days.includes(date)) {
        const old = h.days
        h.days = [...old, date].sort()
        for (const cell of h.cells) cell[0] = h.days.indexOf(old[cell[0]])
      }
      const index = h.days ? h.days.indexOf(date) : (new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7
      const cell = h.cells.find((x) => x[0] === index && x[1] === hour)
      if (cell) {
        cell[2] += r.cost
        if (r.estimated) cell[3] = (cell[3] ?? 0) + r.estimated
      } else h.cells.push([index, hour, r.cost, r.estimated ?? 0])
      if (peer.categories.includes('usage')) {
        placed += r.cost
        if (b.bucket === 'hour' && range.from === range.to) {
          if (!b.sharedHours) {
            b.sharedHours = Array.from({ length: 24 }, () => ({ cost: 0, tokens: 0 }))
            for (const [index, , cost, count] of b.splits.model.cells) {
              b.sharedHours[index].cost += cost
              b.sharedHours[index].tokens += count
            }
          }
          b.sharedHours[hour].cost += r.cost
          b.sharedHours[hour].tokens += tokens(r)
        }
      }
    }
    if (r.kind === 'quality' && r.quality && peer.categories.includes('models')) {
      let model = b.models.find((m) => m.name === r.name)
      if (!model) {
        model = { name: r.name, prompts: 0, promptCost: 0, editTurns: 0, oneShotTurns: 0, work: null }
        b.models.push(model)
      }
      model.prompts += r.quality.totalTurns
      model.promptCost += r.quality.promptCost
      model.editTurns += r.quality.editTurns
      model.oneShotTurns += r.quality.oneShotTurns
    }
    if (r.kind === 'results') {
      if (r.name === 'edits') b.total.editTurns += r.calls
      else if (r.name === 'one-shot') b.total.oneShotTurns += r.calls
    }
    if (Object.hasOwn(splits, r.kind)) addSplit(b, r.kind as keyof typeof splits, r, date, peer)
  })
  if (b) {
    b.hours.missing += Math.max(0, unplaced - placed)
    b.hours.cells.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  }
  const sessions = mergeSessions(
    [],
    reports,
    range,
    b?.sessions.list.map((r) => r[0]),
  ).filter((s) => s.synced)
  c.sessions += sessions.length
  if (c.listedSessions != null) c.listedSessions += sessions.length
  if (b) {
    for (const part of [b.before, b.recent])
      if (part)
        each(reports, part, (r) => {
          if (r.kind === 'usage') {
            amount(part, r)
            part.tokens += tokens(r)
          }
        })
    const s = b.sessions
    if (b.total.sessions != null) b.total.sessions += sessions.length
    if (b.total.listedSessions != null) b.total.listedSessions += sessions.length
    delete b.total.everySession
    const idx = (a: string[], v?: string) => (v ? (a.includes(v) ? a.indexOf(v) : a.push(v) - 1) : -1)
    for (const row of sessions) {
      s.list.push([
        row.sessionId,
        idx(s.tools, row.provider),
        idx(s.projects, row.project),
        idx(s.models, row.models[0]),
        Math.floor(Date.parse(row.startedAt) / 60000),
        row.cost,
        row.turns,
        0,
        idx(s.folders, row.project),
        row.title ?? undefined,
      ])
      s.course?.push({ at: [] })
      s.cost += row.cost
      s.count++
    }
    if (sessions.length) {
      const order = s.list.map((_, i) => i).sort((a, b) => s.list[b][5] - s.list[a][5])
      s.list = order.map((i) => s.list[i])
      if (s.course) s.course = order.map((i) => s.course![i])
      let sum = 0
      s.half = 0
      for (const row of s.list) {
        if (sum >= s.cost / 2) break
        sum += row[5]
        s.half++
      }
    }
  }
  const unique = viewReports(reports)
  attach(unique, range, c.pullRequests, b)
  reconcile(data, reports, unique, range)
  return data
}
export function useMerged(raw: MenubarPayload | null, period: Period, range?: DateRange | null) {
  const reports = useRemote(),
    dates = datesOf(period, range)
  return useMemo(() => raw && mergeReport(raw, reports, dates), [raw, reports, dates.from, dates.to])
}
export function resultsOf(raw: ResultsJson, reports: Report[]) {
  if (!reports.length) return raw
  const data = structuredClone(raw)
  each(reports, datesOf('lifetime'), (r, date) => {
    if (r.kind === 'pulls') addPull((data.pullRequests ??= emptyPulls()), r, date)
    if (r.kind === 'tools') (data.months ??= []).push([date.slice(0, 7), r.name, r.cost, 0])
    if (r.kind === 'usage' && r.calls) {
      data.used = true
      if (!data.firstDay || date < data.firstDay) data.firstDay = date
    }
  })
  attach(viewReports(reports), datesOf('lifetime'), data.pullRequests)
  return data
}
const percent = (a: number, b: number) => (a === 0 ? null : ((b - a) * 100) / Math.abs(a))
export function periodsOf(raw: PeriodDiffReport, reports: Report[]) {
  if (!reports.length) return raw
  const data = structuredClone(raw)
  const { totals, normalized } = data
  for (const side of ['A', 'B'] as const) {
    const range = data[side === 'A' ? 'rangeA' : 'rangeB']
    const count = mergeSessions([], reports, range).length
    totals[side].sessions += count
    if (data.listedSessions) data.listedSessions[side] += count
    const costs = new Map<string, number>()
    each(reports, range, (r, date, peer) => {
      if (r.kind === 'sessions') costs.set(peer.id + date, (costs.get(peer.id + date) ?? 0) + r.cost)
    })
    each(reports, range, (r, date, peer) => {
      if (r.kind === 'usage') {
        amount(totals[side], r)
        totals[side].savingsUSD += r.savingsUSD
        const day = data.daily[side].find((d) => d.date === date)
        if (day) day.cost += r.cost
        if (!data.firstDay || date < data.firstDay) data.firstDay = date
        if (data.history) {
          const h = data.history
          h.historyCost[side] += r.cost
          const detail = Math.min(r.cost, costs.get(peer.id + date) ?? 0)
          h.detailCost[side] += detail
          h.aggregateOnly[side] += r.cost - detail
          const d = h.days[side].find((d) => d.date === date)
          if (d) {
            d.historyCost += r.cost
            d.detailCost += detail
            d.aggregateOnly += r.cost - detail
          } else h.days[side].push({ date, historyCost: r.cost, detailCost: detail, aggregateOnly: r.cost - detail })
        }
      }
      const kind = r.kind === 'tasks' ? 'work' : r.kind
      if (kind !== 'work' && kind !== 'projects' && kind !== 'models' && kind !== 'branches' && kind !== 'tools') return
      const rows = (data[kind] ??= [])
      let item = rows.find((v) => v.key === r.name)
      if (!item) {
        item = { key: r.name, costA: 0, costB: 0, callsA: 0, callsB: 0, diff: 0, pct: null, status: 'flat' }
        rows.push(item)
      }
      item[side === 'A' ? 'costA' : 'costB'] += r.cost
      item[side === 'A' ? 'callsA' : 'callsB'] += r.calls
      item.diff = item.costB - item.costA
      item.pct = percent(item.costA, item.costB)
      item.status = item.diff === 0 ? 'flat' : !item.costA ? 'new' : !item.costB ? 'gone' : item.diff > 0 ? 'up' : 'down'
    })
  }
  const { A, B } = totals
  for (const k of Object.keys(A) as (keyof typeof A)[]) {
    totals.diff[k] = B[k] - A[k]
    totals.pct[k] = percent(A[k], B[k])
  }
  function normalizedValue(a: number | null, b: number | null) {
    return { a, b, diff: a === null || b === null ? null : b - a, pct: a === null || b === null ? null : percent(a, b) }
  }
  normalized.perDay = normalizedValue(A.cost / data.rangeA.days, B.cost / data.rangeB.days)
  normalized.per100Calls = normalizedValue(A.calls ? (100 * A.cost) / A.calls : null, B.calls ? (100 * B.cost) / B.calls : null)
  return data
}
export function modelsOf(local: import('../../lib/types').ModelStats[], reports: Report[], range: DateRange) {
  if (!reports.length) return local
  const list = structuredClone(local)
  each(reports, range, (r, date) => {
    if (r.kind !== 'models' && r.kind !== 'quality') return
    if (r.kind === 'quality' && r.name === 'total') return
    let m = list.find((m) => m.model === r.name || m.name === r.name)
    if (!m) {
      m = {
        model: r.name,
        cost: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTurns: 0,
        editTurns: 0,
        oneShotTurns: 0,
        retries: 0,
        selfCorrections: 0,
        editCost: 0,
        firstSeen: date,
        lastSeen: date,
      }
      list.push(m)
    }
    if (r.quality)
      for (const k of ['totalTurns', 'editTurns', 'oneShotTurns', 'editCost', 'retries', 'selfCorrections'] as const)
        m[k] += r.quality[k]
    amount(m, r)
    if (date < m.firstSeen) m.firstSeen = date
    if (date > m.lastSeen) m.lastSeen = date
  })
  return list
}

export function comparisonOf(
  local: CompareJsonReport | null,
  a: ModelStats,
  b: ModelStats,
  reports: Report[],
  range: DateRange,
): CompareJsonReport {
  const data: CompareJsonReport = local
    ? structuredClone(local)
    : {
        period: { label: range.from + ' – ' + range.to, provider: 'all' },
        modelA: a,
        modelB: b,
        metrics: [],
        workingStyle: [],
        categories: [],
      }
  const measured = samples(reports, range, { a: a.model, b: b.model })
  if (measured) data.prompts = measured.prompts
  data.modelA = a
  data.modelB = b
  data.metrics = computeComparison(a, b)
  const styles: { label: string; key: keyof Quality; factor: number }[] = [
    { label: 'Delegation rate', key: 'delegations', factor: 100 },
    { label: 'Planning rate', key: 'plans', factor: 100 },
    { label: 'Avg tools / turn', key: 'toolCalls', factor: 1 },
    { label: 'Fast mode usage', key: 'fast', factor: 100 },
  ]
  for (const side of ['A', 'B'] as const) {
    const model = side === 'A' ? a : b
    const sum = quality()
    each(reports, range, (r, _day, peer) => {
      if (
        r.kind !== 'quality' ||
        !peer.categories.includes('models') ||
        !r.quality ||
        (r.name !== model.model && r.name !== model.name)
      )
        return
      for (const key of qualityFields) sum[key] += r.quality[key]
      for (const [category, q] of Object.entries(r.tasks ?? {})) {
        let entry = data.categories.find((c) => c.category === category)
        if (!entry) {
          entry = {
            category,
            turnsA: 0,
            turnsB: 0,
            editTurnsA: 0,
            editTurnsB: 0,
            oneShotRateA: null,
            oneShotRateB: null,
            winner: 'none',
          }
          data.categories.push(entry)
        }
        const rate = side === 'A' ? 'oneShotRateA' : 'oneShotRateB',
          edits = side === 'A' ? 'editTurnsA' : 'editTurnsB'
        const successes = ((entry[rate] ?? 0) * entry[edits]) / 100 + q.oneShotTurns
        entry[edits] += q.editTurns
        entry[side === 'A' ? 'turnsA' : 'turnsB'] += q.totalTurns
        entry[rate] = entry[edits] ? (successes * 100) / entry[edits] : null
        entry.winner = pickWinner(entry.oneShotRateA, entry.oneShotRateB, true)
      }
    })
    const key = side === 'A' ? 'valueA' : 'valueB'
    for (const { label, key: field, factor } of styles) {
      let entry = data.workingStyle.find((r) => r.label === label)
      if (!entry) {
        entry = { label, valueA: null, valueB: null, formatFn: factor === 1 ? 'decimal' : 'percent' }
        data.workingStyle.push(entry)
      }
      const known = entry[key] === null ? 0 : model.totalTurns - sum.totalTurns
      if (known + sum.totalTurns) entry[key] = ((entry[key] ?? 0) * known + sum[field] * factor) / (known + sum.totalTurns)
    }
  }
  return data
}

export function periodSessions(
  reports: Report[],
  before: DateRange,
  now: DateRange,
  by: import('../../lib/types').PeriodDimension,
  key: string,
) {
  const rows = new Map<string, import('../../lib/types').PeriodSessionDiff['sessions'][number]>()
  for (const side of ['A', 'B'] as const)
    each(reports, side === 'A' ? before : now, (s) => {
      if (s.kind !== 'sessions') return
      const parts =
        by === 'project'
          ? s.project === key
            ? [s]
            : []
          : by === 'tool'
            ? s.tool === key
              ? [s]
              : []
            : by === 'branch'
              ? s.segments?.filter((p) => p.branch === key)
              : s.facts?.filter((f) => (by === 'model' ? f.model : f.task) === key)
      if (!parts?.length) return
      const id = 'sync-' + s.name
      const row = rows.get(id) ?? {
        identity: id,
        provider: s.tool ?? 'unknown',
        project: s.project ?? '',
        sessionId: id,
        startedAt: s.start,
        costA: 0,
        costB: 0,
        diff: 0,
        callsA: 0,
        callsB: 0,
      }
      for (const p of parts) {
        row[side === 'A' ? 'costA' : 'costB'] += p.cost
        row[side === 'A' ? 'callsA' : 'callsB'] += p.calls
      }
      row.diff = row.costB - row.costA
      rows.set(id, row)
    })
  return [...rows.values()]
}
