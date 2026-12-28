import { viewReports } from './sync-view.js'
import { add, numbers, type Report } from './sync-types.js'
export type Window = { from: string; to: string }
export function summary(reports: Report[], range: Window) {
  const total = numbers({}),
    sessions = new Set<string>()
  let linkedCalls = 0,
    edits = 0,
    firstTry = 0,
    actions = 0
  const coverage = new Set<string>()
  for (const peer of viewReports(reports)) {
    if (!peer.categories.includes('usage')) continue
    for (const day of peer.days) {
      if (day.date < range.from || day.date > range.to) continue
      for (const r of day.rows) {
        if (!peer.categories.includes(r.kind)) continue
        if (r.kind === 'usage') add(total, r)
        if (r.kind === 'sessions') {
          sessions.add(r.name)
          linkedCalls += r.calls
          coverage.add('sessions')
        }
        if (r.kind === 'actions') {
          actions += r.calls
          coverage.add('actions')
        }
        if (r.kind === 'results') {
          coverage.add('results')
          if (r.name === 'edits') edits += r.calls
          if (r.name === 'one-shot') firstTry += r.calls
        }
      }
    }
  }
  return {
    ...total,
    tokens: total.inputTokens + total.outputTokens + total.cacheReadTokens + total.cacheWriteTokens,
    sessions: sessions.size,
    linkedCalls,
    edits,
    firstTry,
    actions,
    coverage: [...coverage],
    devices: reports.filter((p) => p.categories.includes('usage')).length,
  }
}
