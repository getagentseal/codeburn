import type { DatabaseSync } from 'node:sqlite'
import { rows } from './database.js'
import { type InSelection, type StatusDay, mergeStatusDays } from './status-days.js'

const decoder = new TextDecoder()
const dimensions = ['models', 'categories', 'projects', 'byProject', 'byCategory', 'byTool', 'efficiency', 'modelTasks', 'spans'] as const
type Dimension = typeof dimensions[number]

export function dayWriter(db: DatabaseSync, provider: string) {
  const write = db.prepare(`INSERT INTO status_days (date, provider, source_id, first_turn, dimension, name, position, facts)
    VALUES ($date, $provider, $source_id, $first_turn, $dimension, $name, $position, $facts)`)
  const writeSession = db.prepare(`INSERT INTO status_sessions (date, source_id, first_turn, facts)
    VALUES ($date, $source_id, $first_turn, $facts)`)
  return (source_id: number, first_turn: number, days: StatusDay[]) => {
    let count = 0
    for (const day of days) {
      const { date, providers, session, ...base } = day
      if (session) writeSession.run({ date, source_id, first_turn, facts: JSON.stringify(session) })
      const put = (dimension: string, name: string, value: unknown) => {
        write.run({ date, provider, source_id, first_turn, dimension, name, position: count, facts: JSON.stringify(value) })
        count++
      }
      for (const key of dimensions) {
        for (const [name, value] of Object.entries(day[key] ?? {})) put(key, name, value)
        Reflect.deleteProperty(base, key)
      }
      put('', '', { ...base, provider: !!providers[provider] })
    }
    return count
  }
}

export function readStatusDays(
  db: DatabaseSync, active: Set<number>, tails: Map<number, { days: StatusDay[]; replaceFrom?: number }>, from: string, to: string,
  bySource = false, inSelection?: InSelection,
) {
  return mergeStatusDays([...countedSourceDays(db, active, tails, from, to, bySource, inSelection).values()].flat(), from, to, inSelection)
}

/// Each active source's days in the range, in `active` order, as a range read counts them: a source counts one
/// session on its first day in the range with calls, and once in each project it worked in.
export function countedSourceDays(
  db: DatabaseSync, active: Set<number>, tails: Map<number, { days: StatusDay[]; replaceFrom?: number }>, from: string, to: string,
  bySource = false, inSelection?: InSelection,
): Map<number, StatusDay[]> {
  const sources = new Map<number, StatusDay[]>()
  // Node 22.15 cuts a TEXT value at its first NUL, and names join their parts with one.
  // The sources read are Claude's: other tools' rows on the same days stay in SQLite.
  const select = db.prepare(`SELECT *, CAST(name AS BLOB) AS name_bytes FROM status_days WHERE date BETWEEN $from AND $to AND provider='claude'
    ORDER BY date, source_id, first_turn, dimension, position`)
  const one = db.prepare(`SELECT *, CAST(name AS BLOB) AS name_bytes FROM status_days WHERE source_id=$id AND date BETWEEN $from AND $to
    ORDER BY date, first_turn, dimension, position`)
  let day: StatusDay
  // A turn that crosses midnight is stored whole under each of its days; it is read once and shared, and nothing changes it.
  const spans = new Map<string, { text: string; value: ReturnType<typeof JSON.parse> }>()
  const span = (key: string, text: string) => {
    const held = spans.get(key)
    if (held?.text === text) return held.value
    const value = JSON.parse(text)
    spans.set(key, { text, value })
    return value
  }
  for (const row of bySource ? [...active].flatMap(id => [...rows(one, { id, from, to })]) : rows(select, { from, to })) {
    const id = Number(row.source_id)
    if (!active.has(id) || Number(row.first_turn) >= (tails.get(id)?.replaceFrom ?? Infinity)) continue
    const text = String(row.facts)
    const value = row.dimension === 'spans' ? span(`${id}\u0000${decoder.decode(row.name_bytes as Uint8Array)}`, text) : JSON.parse(text)
    if (row.dimension === '') {
      const { provider, ...totals } = value
      const slice = { ...totals, models: Object.create(null), categories: {}, projects: {} }
      day = {
        date: String(row.date), ...slice, providers: provider ? { [String(row.provider)]: slice } : {},
        byProject: Object.create(null), byCategory: Object.create(null), byTool: Object.create(null),
        efficiency: Object.create(null), modelTasks: Object.create(null), spans: Object.create(null),
      }
      const group = sources.get(id) ?? []
      group.push(day)
      sources.set(id, group)
    } else {
      Object.defineProperty(day![row.dimension as Dimension], decoder.decode(row.name_bytes as Uint8Array), { enumerable: true, value })
    }
  }
  const counted = new Map<number, StatusDay[]>()
  for (const id of active) {
    const days: StatusDay[] = []
    counted.set(id, days)
    let group = sources.get(id) ?? []
    const tail = tails.get(id)
    if (tail) group.push(...structuredClone(tail.days.filter(day => day.date >= from && day.date <= to)))
    if (inSelection) group = group.filter(day => inSelection(day.date))
    // The full session's first day may precede the selected range.
    if (!group.some(day => day.sessions)) {
      const first = group.find(day => day.calls)
      if (first) {
        first.sessions = 1
        for (const slice of Object.values(first.providers)) slice.sessions = 1
      }
    }
    const seen = new Set<string>()
    for (const day of group) {
      for (const [name, project] of Object.entries(day.projects ?? {})) {
        if (seen.has(name)) continue
        seen.add(name)
        project.sessions = 1
        for (const slice of Object.values(day.providers)) if (slice.projects?.[name]) slice.projects[name].sessions = 1
      }
      days.push(day)
    }
  }
  return counted
}
