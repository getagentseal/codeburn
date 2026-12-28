import { add, numbers, type Report, type Metrics } from './sync-types.js'
import type { DeviceUsage } from './host.js'
import type { Window } from './summary.js'

// A report from an older peer has no fingerprints. Never represent a partial
// set as a deduplicated total. Different SHAs (including rebases) stay distinct.
export function distinctCommits(reports: Report[]) {
  const ids = new Set<string>()
  let count = 0
  if (!reports.length || reports.some((p) => !p.categories.includes('git'))) return
  for (const p of reports) {
    let available = false
    for (const day of p.days)
      for (const r of day.rows)
        if (r.kind === 'git') {
          if (!r.commitKeys || r.analysis?.commits !== r.commitKeys.length) return
          available = true
          count += r.commitKeys.length
          for (const key of r.commitKeys) ids.add(key)
        }
    if (!available) return
  }
  return { unique: ids.size, duplicates: count - ids.size }
}

// Only use a saved projection for live charts when each device agrees with
// its own pre-deduplication snapshot for the requested period.
export function alignedDaily(raw: Report[], unique: Report[], live: DeviceUsage[], range: Window) {
  if (!live.length || live.length !== raw.length) return
  const daily: (Metrics & { date: string })[][] = []
  for (const device of live) {
    const current = device.payload?.current
    const before = raw.find((p) => p.id === device.id)
    const after = unique.find((p) => p.id === device.id)
    if (device.error || !current || !before || !after || !before.categories.includes('usage')) return
    const rows = (p: Report) =>
      p.days.flatMap((d) =>
        d.date >= range.from && d.date <= range.to
          ? d.rows.filter((r) => r.kind === 'usage').map((r) => ({ date: d.date, ...numbers(r) }))
          : [],
      )
    const total = numbers({})
    for (const r of rows(before)) add(total, r)
    if (current.calls !== total.calls || current.cost == null || Math.abs(current.cost - total.cost) > 0.00001) return
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const)
      if ((current[field] ?? 0) !== total[field]) return
    daily.push(rows(after))
  }
  return daily
}
