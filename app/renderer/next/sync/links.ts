import type { OverviewBlock, BreakdownDetail, ResultsJson, DateRange } from '../../lib/types'
import type { Report, RecordRow } from '../../../../src/sharing/sync-types'

const index = (list: string[], name?: string) => (!name ? -1 : list.includes(name) ? list.indexOf(name) : list.push(name) - 1)
function accumulate(list: [number, number][], i: number, n: number) {
  const item = list.find((x) => x[0] === i)
  if (item) item[1] += n
  else list.push([i, n])
}
export function attach(reports: Report[], range: DateRange, pulls: ResultsJson['pullRequests'], block?: OverviewBlock) {
  const detail = block?.breakdown
  const seen = new Set<string>(),
    sessionIndex = new Map<string, number>()
  const linked = new Map<string, Set<string>>()
  let placed = 0
  const byName = new Map(pulls?.rows.map((r) => [r.label, r]))
  for (const peer of reports) {
    if (peer.local || !peer.categories.includes('sessions')) continue
    for (const day of peer.days) {
      if (day.date < range.from || day.date > range.to) continue
      for (const s of day.rows) {
        if (s.kind !== 'sessions' || !s.start || !s.end) continue
        const id = 'sync-' + s.name
        for (const part of s.segments ?? [])
          for (const pr of part.prs ?? []) {
            const item = byName.get(pr)
            if (!item) continue
            if (!linked.has(pr)) {
              linked.set(pr, new Set())
              if (!item.sessions) {
                item.firstStarted = s.start
                item.lastEnded = s.end
              }
            }
            if (!linked.get(pr)!.has(id)) {
              item.sessions++
              linked.get(pr)!.add(id)
            }
            if (s.start < item.firstStarted) item.firstStarted = s.start
            if (s.end > item.lastEnded) item.lastEnded = s.end
            if (!seen.has(id) && pulls) {
              pulls.distinctSessions++
              seen.add(id)
            }
          }
        if (!detail || !block) continue
        let i = sessionIndex.get(id)
        if (i == null) {
          i =
            detail.sessions.push([
              id,
              s.tool ?? 'unknown',
              s.project ?? peer.name,
              index(detail.names, s.project),
              index(detail.names, s.models?.[0]),
              Math.floor(Date.parse(s.start) / 60000),
              0,
            ]) - 1
          sessionIndex.set(id, i)
        }
        detail.sessions[i][6] += s.cost
        const bucket = block.bucket === 'hour' ? -1 : block.buckets.findLastIndex((d) => String(d) <= day.date)
        function link(row: BreakdownDetail | undefined, value: number, source: RecordRow, h = bucket) {
          if (!row) return
          if (!row.top.some((x) => x[0] === i)) row.sessions++
          accumulate(row.top, i!, value)
          row.known += value
          if (h >= 0) accumulate(row.over, h, value)
          if (source.project) accumulate((row.in.project ??= { top: [] }).top, index(detail!.names, source.project), value)
        }
        const find = (kind: keyof typeof detail.splits, name?: string) =>
          name ? detail.splits[kind]?.rows.find((r) => (r.key ?? r.name) === name) : undefined
        link(find('project', s.project), s.cost, s)
        link(find('tool', s.tool), s.cost, s)
        for (const part of s.segments ?? []) link(find('branch', part.branch), part.cost, s)
        for (const f of s.facts ?? []) {
          const h = block.bucket === 'hour' ? f.hour : bucket
          link(find('model', f.model), f.cost, s, h)
          link(find('work', f.task), f.cost, s, h)
          if (!f.model || !f.task) continue
          const tool = s.tool ?? 'unknown'
          let work = detail.work.find((w) => w.tool === tool && w.name === f.model && w.key === f.task)
          if (!work) {
            work = { tool, name: f.model, key: f.task, work: f.task, cost: 0, calls: 0, tokens: 0, estimated: 0 }
            detail.work.push(work)
          }
          work.cost += f.cost
          work.calls += f.calls
          work.tokens += f.inputTokens + f.outputTokens + f.cacheReadTokens + f.cacheWriteTokens
          if (!s.project || !f.cost || !peer.categories.includes('usage')) continue
          const flow = block.flow,
            m = index(flow.models, f.model),
            p = index(flow.projects, s.project),
            w = index(flow.work, f.task)
          const cell = flow.cells.find((c) => c[0] === m && c[1] === p && c[2] === w)
          if (cell) cell[3] += f.cost
          else flow.cells.push([m, p, w, f.cost])
          placed += f.cost
        }
        if (peer.categories.includes('actions'))
          for (const a of s.actions ?? []) {
            const group = detail.uses[a.group]
            let row = group.rows.find((r) => r.name === a.name)
            if (row) {
              link(row, a.count, s)
            }
          }
      }
    }
  }
  if (block) block.flow.missing = Math.max(0, block.flow.missing - placed)
}

// Prefer live readings. Only replace a peer's totals if its snapshot describes the same usage.
export function reconcile(data: import('../../lib/types').MenubarPayload, reports: Report[], unique: Report[], range: DateRange) {
  const summed = data.combined
  const calendar = new Map(data.history.daily.map((day) => [day.date, day]))
  const live = new Map(summed?.daily?.map((day) => [day.date, day]))
  const within = (date: string) => date >= range.from && date <= range.to
  const keys = ['cost', 'calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'savingsUSD'] as const
  for (const peer of unique) {
    if (peer.local || !peer.categories.includes('usage')) continue
    const original = reports.find((r) => r.id === peer.id)!
    const device = summed?.perDevice.find((d) => d.id === peer.id)
    const rows = original.days.filter((d) => within(d.date)).flatMap((d) => d.rows.filter((r) => r.kind === 'usage'))
    const same =
      device &&
      !device.error &&
      rows.reduce((n, r) => n + r.calls, 0) === device.calls &&
      Math.abs(rows.reduce((n, r) => n + r.cost, 0) - device.cost) < 1e-6
    const usage = new Map(peer.days.map((d) => [d.date, d.rows.find((r) => r.kind === 'usage')]))
    for (const [date, r] of usage) {
      if (!r) continue
      const day = calendar.get(date) ?? {
        date,
        cost: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        savingsUSD: 0,
        topModels: [],
      }
      for (const k of keys) day[k] += r[k]
      calendar.set(date, day)
    }
    if (!same || !summed) continue
    for (const day of original.days) {
      if (!within(day.date)) continue
      const prior = day.rows.find((r) => r.kind === 'usage'),
        next = usage.get(day.date)
      if (!prior || prior === next) continue
      const current = live.get(day.date)
      for (const k of keys) {
        const delta = prior[k] - (next?.[k] ?? 0)
        if (current) current[k] = Math.max(0, current[k] - delta)
        if (k === 'savingsUSD') continue
        const field = k === 'cacheWriteTokens' ? 'cacheCreateTokens' : k
        summed.combined[field] = Math.max(0, summed.combined[field] - delta)
        if (k !== 'cost' && k !== 'calls') summed.combined.totalTokens = Math.max(0, summed.combined.totalTokens - delta)
      }
    }
  }
  data.history.daily = [...calendar.values()].sort((a, b) => a.date.localeCompare(b.date))
}
