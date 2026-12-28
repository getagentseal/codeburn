import { categories, metrics, type Snapshot, type Category } from './sync-types.js'

export const quickKeys: readonly Category[] = ['usage', 'models', 'tools', 'tasks', 'projects', 'results']
export const quickOnly = (keys: Category[]) => keys.filter((k) => quickKeys.includes(k))

// A fast refresh replaces the numeric series, never adds it to the full one.
// Keep exact model and project contributions on days whose totals did not
// change. Full history owns session details, text permissions and Git rows.
export function overlay(full?: Snapshot, quick?: Snapshot): Snapshot | undefined {
  if (!quick) return full ? { ...full, fullSaved: full.saved } : undefined
  if (!full) return quick
  if ((quick.started ?? quick.saved) <= (full.started ?? full.saved)) return { ...full, fullSaved: full.saved }
  const days = new Map(full.days.map((d) => [d.date, d]))
  for (const fresh of quick.days) {
    const old = days.get(fresh.date)
    const prior = old?.rows.find((r) => r.kind === 'usage')
    const current = fresh.rows.find((r) => r.kind === 'usage')
    if (
      prior &&
      current &&
      metrics.every((k) => prior[k] === current[k]) &&
      quick.categories.every((k) => full.categories.includes(k))
    ) {
      const corrections = fresh.rows.filter((r) => r.kind === 'results')
      if (corrections.length && old)
        days.set(fresh.date, { date: fresh.date, rows: [...old.rows.filter((r) => r.kind !== 'results'), ...corrections] })
      continue
    }
    days.set(fresh.date, {
      date: fresh.date,
      rows: [...fresh.rows, ...(old?.rows.filter((r) => !quick.categories.includes(r.kind)) ?? [])],
    })
  }
  return {
    saved: Math.max(full.saved, quick.saved),
    fullSaved: full.saved,
    categories: categories.filter((k) => full.categories.includes(k) || quick.categories.includes(k)),
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  }
}
