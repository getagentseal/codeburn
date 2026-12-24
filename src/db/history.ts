import type { DatabaseSync } from 'node:sqlite'
import type { DailyCache, DailyEntry, ProviderDaySlice } from '../daily-cache.js'

/** Complete the normalized history inside the snapshot publication transaction.
 * Primary keys in the draft reorder projects and categories alphabetically.
 * The original order settles ties in filtered reports, so store it explicitly. */
export function indexHistory(db: DatabaseSync, cache: DailyCache): void {
  // syncDailyHistory replaces changed whole days and provider slices.
  // Their FK cascades remove their projections too. Surviving parents
  // already have the right project/category order, even after a restart.
  const whole = db.prepare('INSERT INTO report_history VALUES (?,?,?) ON CONFLICT(day) DO NOTHING')
  const moveDay = db.prepare('UPDATE report_history SET position=? WHERE day=? AND position<>?')
  const provider = db.prepare(`INSERT INTO report_providers VALUES (?,(SELECT id FROM providers WHERE name=?),?,?,?,?) ON CONFLICT(day,provider_id) DO NOTHING
    RETURNING provider_id`)
  const moveProvider = db.prepare(`UPDATE report_providers SET position=?
    WHERE day=? AND provider_id=(SELECT id FROM providers WHERE name=?) AND position<>?`)
  const project = db.prepare('INSERT INTO saved_whole_day_projects VALUES (?,?,?,?,?,?,?,?,?)')
  const wholeCategory = db.prepare('UPDATE saved_whole_day_categories SET position=? WHERE day=? AND category=? AND position IS NOT ?')
  const sliceCategory = db.prepare('UPDATE saved_day_categories SET position=? WHERE day=? AND provider_id=? AND category=? AND position IS NOT ?')
  const sliceProject = db.prepare('UPDATE saved_day_projects SET position=? WHERE day=? AND provider_id=? AND project_key=? AND position IS NOT ?')

  let providerCount = 0
  for (const [i, day] of cache.days.entries()) {
    const d = Number(day.date.replaceAll('-', ''))
    const inserted = whole.run(d, i, Number(!!day.projects)).changes
    if (!inserted) moveDay.run(i, d, i)
    for (const [j, [name, slice]] of Object.entries(day.providers ?? {}).entries()) {
      const id = provider.get(d, name, j, Number(!!slice.models), Number(!!slice.categories), Number(!!slice.projects))?.provider_id
      providerCount++
      if (id === undefined) {
        moveProvider.run(j, d, name, j)
        continue
      }
      for (const [k, key] of Object.keys(slice.categories ?? {}).entries()) sliceCategory.run(k, d, id, key, k)
      for (const [k, key] of Object.keys(slice.projects ?? {}).entries()) sliceProject.run(k, d, id, key, k)
    }
    if (!inserted) continue
    for (const [j, key] of Object.keys(day.categories ?? {}).entries()) wholeCategory.run(j, d, key, j)
    for (const [j, [key, p]] of Object.entries(day.projects ?? {}).entries()) {
      project.run(d, j, key, p.path ?? null, p.originKey ?? null, p.calls, p.sessions, p.cost, p.savingsUSD)
    }
  }
  const { days, ...metadata } = cache
  db.prepare("INSERT OR REPLACE INTO state(key,value) VALUES ('snapshot:history',?)")
    .run(JSON.stringify({ metadata, dayCount: days.length, providerCount }))
}

type UsageRow = {
  day: number
  provider_id?: number
  cost_usd: number
  savings_usd: number
  calls: number
  sessions: number | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  edit_turns: number | null
  one_shot_turns: number | null
}

function totals(r: UsageRow): ProviderDaySlice {
  return {
    calls: r.calls, cost: r.cost_usd, savingsUSD: r.savings_usd,
    ...(r.input_tokens !== null && { inputTokens: r.input_tokens }),
    ...(r.output_tokens !== null && { outputTokens: r.output_tokens }),
    ...(r.cache_read_tokens !== null && { cacheReadTokens: r.cache_read_tokens }),
    ...(r.cache_write_tokens !== null && { cacheWriteTokens: r.cache_write_tokens }),
    ...(r.sessions !== null && { sessions: r.sessions }),
    ...(r.edit_turns !== null && { editTurns: r.edit_turns }),
    ...(r.one_shot_turns !== null && { oneShotTurns: r.one_shot_turns }),
  }
}

type HistoryIndex = {
  metadata: Omit<DailyCache, 'days'>
  dayCount: number
  providerCount: number
}

type EntryKey = Pick<UsageRow, 'day' | 'provider_id'>
type ModelRow = EntryKey & {
  name: string; calls: number; cost_usd: number; savings_usd: number
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number
}
type CategoryRow = EntryKey & { category: string; turns: number; cost_usd: number; savings_usd: number; edit_turns: number; one_shot_turns: number }
type ProjectRow = { key_bytes: Uint8Array; path: string | null; origin_key: string | null; calls: number; sessions: number; cost_usd: number; savings_usd: number }

// Read only the project breakdowns a report actually uses. The history chart
// needs every day's totals but a weekly report needs only a few days' project
// identities. Both project tables have a primary key starting with the slice.
function projectReader(db: DatabaseSync, lazy: boolean) {
  // Project keys contain an embedded NUL. Read bytes so older SQLite bindings
  // cannot silently truncate two paths to the same project label.
  const columns = `CAST(project_key AS BLOB) AS key_bytes,path,origin_key,calls,sessions,cost_usd,savings_usd`
  const whole = db.prepare(`SELECT ${columns} FROM saved_whole_day_projects WHERE day=? ORDER BY position`)
  const slice = db.prepare(`SELECT ${columns} FROM saved_day_projects WHERE day=? AND provider_id=? ORDER BY position`)
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

  function load(day: number, provider?: number) {
    if (!db.isOpen) throw new Error('SQLite history must be read within its snapshot')
    const rows = provider === undefined ? whole.all(day) : slice.all(day, provider)
    const projects: NonNullable<ProviderDaySlice['projects']> = Object.create(null)
    for (const row of rows as ProjectRow[]) {
      projects[decoder.decode(row.key_bytes)] = {
        calls: row.calls, sessions: row.sessions, cost: row.cost_usd, savingsUSD: row.savings_usd,
        ...(row.path !== null && { path: row.path }), ...(row.origin_key !== null && { originKey: row.origin_key }),
      }
    }
    return projects
  }

  return (entry: ProviderDaySlice, day: number, provider?: number) => {
    if (!lazy) {
      entry.projects = load(day, provider)
      return
    }
    // Preserve normal property semantics for spreads, structuredClone, and
    // reducers that replace a breakdown. Release the statement after access.
    function store(value: ProviderDaySlice['projects']) {
      Object.defineProperty(entry, 'projects', { value, enumerable: true, configurable: true, writable: true })
      return value
    }
    Object.defineProperty(entry, 'projects', {
      enumerable: true, configurable: true, get: () => store(load(day, provider)), set: store,
    })
  }
}

/** Preserve opaque days, skinny pre-v14 slices, and explicit zeroes separately.
 * The whole-day totals can include spend that no provider could still identify. */
export function readHistory(db: DatabaseSync, { lazyProjects = false } = {}): DailyCache {
  const state = db.prepare("SELECT value FROM state WHERE key='snapshot:history'").get()
  if (!state) throw new Error('Missing SQLite history metadata')
  const { metadata, dayCount, providerCount } = JSON.parse(String(state.value)) as HistoryIndex
  const attachProjects = projectReader(db, lazyProjects)
  const days = new Map<number, DailyEntry>()
  const byProvider = new Map<string, ProviderDaySlice>()
  const whole = db.prepare(`SELECT d.*, h.has_projects FROM saved_whole_days d
    JOIN report_history h USING(day) ORDER BY h.position`).all() as (UsageRow & { carried: number; has_projects: number })[]
  if (whole.length !== dayCount) throw new Error('Incomplete SQLite history days')
  for (const r of whole) {
    const d = String(r.day).padStart(8, '0')
    const entry = {
      ...totals(r), date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`,
      models: Object.create(null), categories: Object.create(null), providers: Object.create(null),
    } as DailyEntry
    if (r.has_projects) attachProjects(entry, r.day)
    if (r.carried) entry.carried = true
    days.set(r.day, entry)
  }
  const slices = db.prepare(`SELECT d.*,p.name,h.has_models,h.has_categories,h.has_projects FROM report_providers h
    JOIN saved_days d USING(day,provider_id) JOIN providers p ON p.id=d.provider_id
    WHERE d.present=1 ORDER BY h.day,h.position`).all() as
    (UsageRow & { name: string; has_models: number; has_categories: number; has_projects: number })[]
  if (slices.length !== providerCount) throw new Error('Incomplete SQLite history provider slices')
  for (const r of slices) {
    const slice = totals(r)
    if (r.has_models) slice.models = Object.create(null)
    if (r.has_categories) slice.categories = Object.create(null)
    if (r.has_projects) attachProjects(slice, r.day, r.provider_id)
    days.get(r.day)!.providers[r.name] = slice
    byProvider.set(`${r.day}:${r.provider_id}`, slice)
  }

  const target = (row: EntryKey) => row.provider_id === undefined
    ? days.get(row.day)! : byProvider.get(`${row.day}:${row.provider_id}`)!
  for (const prefix of ['saved_day', 'saved_whole_day']) {
    const filter = prefix === 'saved_day'
      ? 'JOIN report_providers h ON h.day=d.day AND h.provider_id=d.provider_id'
      : 'JOIN report_history h ON h.day=d.day'
    const models = db.prepare(`SELECT d.*,m.name FROM ${prefix}_models d ${filter}
      JOIN models m ON m.id=d.model_id ORDER BY d.day,d.position`).all()
    for (const row of models as ModelRow[]) {
      target(row).models![row.name] = {
        calls: row.calls, cost: row.cost_usd, savingsUSD: row.savings_usd,
        inputTokens: row.input_tokens, outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens,
      }
    }
    const categories = db.prepare(`SELECT d.* FROM ${prefix}_categories d ${filter} ORDER BY d.day,d.position`).all()
    for (const row of categories as CategoryRow[]) {
      target(row).categories![row.category] = {
        turns: row.turns, cost: row.cost_usd, savingsUSD: row.savings_usd,
        editTurns: row.edit_turns, oneShotTurns: row.one_shot_turns,
      }
    }
  }
  return { ...metadata, days: [...days.values()] }
}
