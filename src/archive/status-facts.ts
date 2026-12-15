import type { DatabaseSync } from 'node:sqlite'
import { type StatusDay, mergeStatusDays } from './status-days.js'

const dimensions = ['models', 'categories', 'projects', 'byProject', 'byCategory', 'byTool'] as const
type Dimension = typeof dimensions[number]

export function dayWriter(db: DatabaseSync) {
  const write = db.prepare(`INSERT INTO status_days (date, source_id, open, dimension, name, facts)
    VALUES ($date, $source_id, $open, $dimension, $name, $facts)`)
  return (source_id: number, open: number, days: StatusDay[]) => {
    let count = 0
    for (const day of days) {
      const { date, providers, ...base } = day
      const put = (dimension: string, name: string, value: unknown) => {
        write.run({ date, source_id, open, dimension, name, facts: JSON.stringify(value) })
        count++
      }
      for (const key of dimensions) {
        for (const [name, value] of Object.entries(day[key] ?? {})) put(key, name, value)
        Reflect.deleteProperty(base, key)
      }
      put('', '', { ...base, provider: !!providers.claude })
    }
    return count
  }
}

export function readStatusDays(
  db: DatabaseSync, active: Set<number>, tails: Map<number, StatusDay[]>, from: string, to: string,
) {
  const days: StatusDay[] = []
  const sources = new Map<number, StatusDay>()
  let current = ''
  const rows = db.prepare(`SELECT * FROM status_days WHERE date BETWEEN $from AND $to
    ORDER BY date, dimension, name, source_id, open`)
  for (const row of rows.iterate({ from, to })) {
    const id = Number(row.source_id)
    if (!active.has(id) || (row.open && tails.has(id))) continue
    const date = String(row.date)
    if (date !== current) { sources.clear(); current = date }
    const key = id * 2 + Number(row.open)
    const value = JSON.parse(String(row.facts))
    if (row.dimension === '') {
      const { provider, ...totals } = value
      const slice = { ...totals, models: Object.create(null), categories: {}, projects: {} }
      const day: StatusDay = {
        date, ...slice, providers: provider ? { claude: slice } : {},
        byProject: Object.create(null), byCategory: Object.create(null), byTool: Object.create(null),
      }
      sources.set(key, day)
      days.push(day)
    } else {
      const day = sources.get(key)!
      Object.defineProperty(day[row.dimension as Dimension], String(row.name), { enumerable: true, value })
    }
  }
  for (const tail of tails.values()) for (const day of tail) {
    if (day.date >= from && day.date <= to) days.push(day)
  }
  return mergeStatusDays(days)
}
