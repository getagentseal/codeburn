import { alignedDaily } from './combined.js'
import type { DeviceUsage } from './host.js'
import { getSharingDir, loadRemotes } from './store.js'
import { cached } from './sync.js'
import { summary, type Window } from './summary.js'
import { viewReports } from './sync-view.js'
import type { Report, Category } from './sync-types.js'

// No peer identity, folder, model, action or message leaves this process.
export async function savedSummary(range: Window, provider = 'all', dir = getSharingDir(), live?: DeviceUsage[]) {
  const reports: Report[] = []
  for (const remote of await loadRemotes(dir)) {
    const s = await cached(dir, remote)
    if (!s?.categories.includes('usage') || (provider !== 'all' && !s.categories.includes('tools'))) continue
    reports.push({
      ...s,
      days: s.days.filter((d) => d.date >= range.from && d.date <= range.to),
      local: false,
      id: remote.fingerprint,
      name: '',
    })
  }
  if (!reports.length) return
  const { buildDurablePeriod } = await import('../usage-aggregator.js')
  const { periodInfoFromQuery } = await import('../cli-date.js')
  const { projectDays } = await import('./sync-source.js')
  const { days, liveProjects, cache } = await buildDurablePeriod(periodInfoFromQuery(range, 'month'))
  if (cache.complete === false) return
  const keys: Category[] = ['usage', 'sessions', 'tools', 'actions', 'results']
  reports.unshift({
    local: true,
    id: 'local',
    name: '',
    saved: Date.now(),
    categories: keys,
    days: projectDays(days, liveProjects, keys, true),
  })
  const unique = viewReports(reports, provider)
  const daily = live && provider === 'all' ? alignedDaily(reports, unique, live, range) : undefined
  return { ...summary(unique, range), aligned: !!daily, daily, oldest: Math.min(...reports.map((p) => p.saved)) }
}
