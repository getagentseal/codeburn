import { viewReports } from '../../../../src/sharing/sync-view'
import { quality, qualityFields, numbers, add, type Report, type RecordRow, type Category } from '../../../../src/sharing/sync-types'
import type { DateRange } from '../../lib/types'

export type Entry = RecordRow & { devices: string[]; date: string }
export function rollup(reports: Report[], kind: Category, range: DateRange, device: string, query: string) {
  const groups = new Map<string, Entry>()
  const seen = new Set<string>()
  for (const peer of device || kind === 'sessions' ? reports : viewReports(reports)) {
    if (device && peer.id !== device) continue
    for (const day of peer.days) {
      if (day.date < range.from || day.date > range.to) continue
      for (const r of day.rows) {
        if (r.kind !== kind) continue
        const key = kind === 'usage' ? day.date : r.name
        let row = groups.get(key)
        if (!row) {
          row = { ...r, ...numbers({}), devices: [], date: day.date }
          delete row.quality
          delete row.tasks
          delete row.editsMeasured
          delete row.promptsMeasured
          delete row.story
          delete row.helpers
          delete row.actions
          delete row.facts
          delete row.localId
          delete row.segments
          groups.set(key, row)
        }
        if (!row.devices.includes(peer.name)) row.devices.push(peer.name)
        if (kind === 'sessions') {
          const identity = day.date + ':' + r.name
          if (seen.has(identity)) continue
          seen.add(identity)
        }
        if (r.quality) {
          const q = (row.quality ??= quality())
          for (const k of qualityFields) q[k] += r.quality[k]
        }
        add(row, r)
      }
    }
  }
  const needle = query.trim().toLowerCase()
  return [...groups.values()]
    .filter((r) => [r.name, r.date, r.tool, r.project, ...(r.models ?? []), ...r.devices].join(' ').toLowerCase().includes(needle))
    .sort((a, b) =>
      kind === 'sessions'
        ? (b.start ?? '').localeCompare(a.start ?? '')
        : kind === 'usage'
          ? b.date.localeCompare(a.date)
          : b.cost - a.cost,
    )
}
