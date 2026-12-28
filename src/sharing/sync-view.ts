import {
  quality,
  qualityFields,
  add,
  numbers,
  type Day,
  type RecordRow,
  type Report,
  type Category,
  type Metrics,
} from './sync-types.js'

// Rebuild only dimensions supported by retained session contributions.
export function dimensions(sessions: RecordRow[], allowed: readonly Category[]) {
  const rows = new Map<string, RecordRow>()
  function put(kind: Category, name: string | undefined, value: Partial<Metrics>, tool?: string) {
    if (!name || !allowed.includes(kind)) return
    const id = JSON.stringify([kind, name, tool])
    const row: RecordRow = rows.get(id) ?? { kind, name, tool, ...numbers({}) }
    add(row, numbers(value))
    rows.set(id, row)
    return row
  }
  for (const s of sessions) {
    put('usage', 'total', s)
    put('projects', s.project, s)
    put('tools', s.tool, s)
    for (const x of s.facts ?? []) {
      if (x.quality) {
        const q = put('quality', x.model ?? 'total', {})
        if (q) {
          const sum = (q.quality ??= quality())
          for (const k of qualityFields) sum[k] += x.quality[k]
          if (x.task) {
            const tasks = (q.tasks ??= Object.create(null))
            const task = (tasks[x.task] ??= quality())
            for (const k of qualityFields) task[k] += x.quality[k]
          }
        }
        put('results', 'edits', { calls: x.quality.editTurns })
        put('results', 'one-shot', { calls: x.quality.oneShotTurns })
      }
      put('models', x.model, x, s.tool)
      put('tasks', x.task, x)
      if (x.hour != null) put('hours', String(x.hour), x)
    }
    for (const part of s.segments ?? []) {
      put('branches', part.branch, part)
      for (const pr of part.prs ?? []) put('pulls', pr, { cost: part.cost / part.prs!.length, calls: part.calls / part.prs!.length })
    }
    for (const a of s.actions ?? []) put('actions', a.group + ' · ' + a.name, { calls: a.count, cost: a.cost })
  }
  return [...rows.values()]
}
export function precise(day: Day, allowed: Category[]) {
  const sessions = day.rows.filter((r) => r.kind === 'sessions')
  if (!sessions.length) return
  const derived = dimensions(sessions, allowed)
  for (const kind of ['projects', 'models', 'actions'] as const) {
    const fresh = derived.filter((r) => r.kind === kind)
    const old = day.rows.filter((r) => r.kind === kind)
    const sum = (rows: RecordRow[], key: 'cost' | 'calls') => rows.reduce((v, r) => v + r[key], 0)
    if (
      !fresh.length ||
      (old.length && (sum(old, 'calls') !== sum(fresh, 'calls') || Math.abs(sum(old, 'cost') - sum(fresh, 'cost')) > 1e-6))
    )
      continue
    day.rows = day.rows.filter((r) => r.kind !== kind).concat(fresh)
  }
}
export function viewReports(reports: Report[], provider = 'all', project?: string, account?: string): Report[] {
  const seen = new Set<string>()
  return [...reports]
    .sort((a, b) => Number(b.local) - Number(a.local))
    .map((peer) => ({
      ...peer,
      days: peer.days.flatMap((day) => {
        const sessions = day.rows.filter((r) => r.kind === 'sessions')
        const kept: RecordRow[] = [],
          removed: RecordRow[] = []
        for (const s of sessions) {
          const key = JSON.stringify([
            day.date,
            s.name,
            s.calls,
            s.cost,
            s.inputTokens,
            s.outputTokens,
            s.cacheReadTokens,
            s.cacheWriteTokens,
          ])
          if (seen.has(key)) removed.push(s)
          else {
            seen.add(key)
            kept.push(s)
          }
        }
        if (provider !== 'all' || project || account) {
          const selected = kept.filter(
            (s) =>
              (provider === 'all' || s.tool === provider) &&
              (!project || s.project === project || s.projectKey === project) &&
              (!account || s.account === account),
          )
          const rows = dimensions(selected, peer.categories)
          if (!project && !account && peer.categories.includes('tools')) {
            const original = day.rows.find((r) => r.kind === 'tools' && r.name === provider)
            if (original && removed.length === 0) {
              const scoped = rows.filter((r) => r.kind !== 'tools' && r.kind !== 'usage')
              scoped.push(original)
              if (peer.categories.includes('usage')) scoped.push({ kind: 'usage', name: 'total', ...numbers(original) })
              return [{ date: day.date, rows: [...selected, ...scoped] }]
            }
          }
          return selected.length ? [{ date: day.date, rows: [...selected, ...rows] }] : []
        }
        if (!removed.length) return [day]
        const rest = day.rows.filter((r) => !removed.includes(r)).map((r) => structuredClone(r))
        for (const debit of dimensions(removed, peer.categories)) {
          const row = rest.find((r) => r.kind === debit.kind && r.name === debit.name && (!r.tool || r.tool === debit.tool))
          if (!row) continue
          if (row.quality && debit.quality) {
            for (const k of qualityFields) row.quality[k] = Math.max(0, row.quality[k] - debit.quality[k])
            for (const [task, q] of Object.entries(debit.tasks ?? {})) {
              const entry = Object.hasOwn(row.tasks ?? {}, task) ? row.tasks?.[task] : undefined
              if (entry) for (const k of qualityFields) entry[k] = Math.max(0, entry[k] - q[k])
            }
          }
          for (const field of Object.keys(numbers({})) as (keyof Metrics)[]) row[field] = Math.max(0, row[field] - debit[field])
        }
        const usage = rest.find((r) => r.kind === 'usage')
        if (!kept.length && usage && !usage.calls && usage.cost < 1e-7) {
          const monthly = rest.filter((r) => r.analysis)
          return monthly.length ? [{ date: day.date, rows: monthly }] : []
        }
        return [{ date: day.date, rows: rest.filter((r) => r.analysis || r.kind === 'sessions' || r.cost || r.calls || r.quality || r.savingsUSD) }]
      }),
    }))
}

// An export is deliberately independent of the renderer and never contains local file IDs.
export function exportReports(reports: Report[], provider = 'all', project?: string, account?: string) {
  const unique = viewReports(reports, provider, project, account)
  const totals = numbers({}),
    sessions = new Set<string>()
  const devices = unique.map(({ local, name, saved, categories, days }) => ({
    local,
    name,
    saved,
    categories,
    days: days.map((d) => ({
      date: d.date,
      rows: d.rows.map(({ localId, ...row }) => {
        if (row.kind === 'usage') add(totals, row)
        if (row.kind === 'sessions') sessions.add(row.name)
        return row
      }),
    })),
  }))
  return {
    totals: {
      ...totals,
      tokens: totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens,
      listedSessions: sessions.size,
    },
    devices,
  }
}
