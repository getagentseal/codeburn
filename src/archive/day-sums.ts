import type { DatabaseSync } from 'node:sqlite'
import { beforeWriterCommit, commitWriter, rows } from './database.js'
import { mergeStatusDays, type StatusDay } from './status-days.js'
import { countedSourceDays, readStatusDays } from './status-facts.js'
import { trace } from './trace.js'

// Each day in status_day_sums holds what a read of every day (`mergeStatusDays` over `countedSourceDays` from the first
// day on) makes of that day, summed in source order. A range read takes such a day as it is when every source in its
// list is one the read sums from stored rows and has no rows outside the range: its first day in the range is then its
// first day, so it counts its session and projects there as the whole-history sum does. Any other day of the range,
// and any day still marked, is summed from status_days as before.

const EVERY = { from: '', to: '9999-12-31' }
/// What a commit spends summing marked days beyond the newest one (CODEBURN_DAY_SUMS_BUDGET_MS in tests).
const BUDGET_MS = 200

function commitBudget() {
  const value = Number(process.env.CODEBURN_DAY_SUMS_BUDGET_MS)
  return Number.isFinite(value) && value > 0 ? value : BUDGET_MS
}

/// Whether this process's last summing left days marked; undefined before it summed or after it failed.
let left: boolean | undefined

export function daysLeftMarked(): boolean | undefined {
  return left
}

/// Sums marked days again, newest first; days left over stay marked for the next commit. The number of days summed.
export function sumMarkedDays(db: DatabaseSync, budgetMs = commitBudget()): number {
  if (!db.prepare('SELECT 1 FROM status_day_marks LIMIT 1').get()) {
    left = false
    return 0
  }
  left = undefined
  const started = performance.now()
  db.exec('SAVEPOINT day_sums')
  try {
    // A source's count on a day hangs on its rows up to that day: a project counts on its first day, the session on
    // the first day holding it, or else on the first day with calls. So rows that changed on one day can move the
    // source's later days and its first day with calls, never another earlier day. Those days are marked for the day
    // alone (source 0): a day still marked after this commit is not widened again by the next.
    db.exec(`WITH changed AS (SELECT source_id, min(date) AS since FROM status_day_marks WHERE source_id <> 0 GROUP BY source_id),
      called AS (SELECT source_id, min(date) AS first FROM status_days JOIN changed USING (source_id)
        WHERE provider='claude' AND dimension='' AND facts->>'$.calls' > 0 GROUP BY source_id)
      INSERT OR IGNORE INTO status_day_marks (date, source_id)
        SELECT DISTINCT days.date, 0 FROM status_days days JOIN changed USING (source_id) LEFT JOIN called USING (source_id)
        WHERE days.provider='claude' AND days.dimension='' AND (days.date >= changed.since OR days.date <= called.first)`)
    db.exec(`INSERT OR IGNORE INTO status_day_marks (date, source_id) SELECT DISTINCT date, 0 FROM status_day_marks WHERE source_id <> 0;
      DELETE FROM status_day_marks WHERE source_id <> 0`)
    const dates = db.prepare('SELECT DISTINCT date FROM status_day_marks ORDER BY date DESC').all().map(row => String(row.date))
    const contributors = db.prepare(`SELECT DISTINCT source_id FROM status_days WHERE date=$date AND provider='claude' AND dimension=''
      ORDER BY source_id`)
    const put = db.prepare('INSERT OR REPLACE INTO status_day_sums (date, sources, day) VALUES ($date, $sources, $day)')
    const drop = db.prepare('DELETE FROM status_day_sums WHERE date=$date')
    const unmark = db.prepare('DELETE FROM status_day_marks WHERE date=$date')
    const counted = new Map<number, StatusDay[]>()
    let summed = 0
    for (const date of dates) {
      if (summed && performance.now() - started > budgetMs) break
      const ids = contributors.all({ date }).map(row => Number(row.source_id))
      const missing = new Set(ids.filter(id => !counted.has(id)))
      if (missing.size) for (const [id, days] of countedSourceDays(db, missing, new Map(), EVERY.from, EVERY.to, true)) counted.set(id, days)
      const [day] = mergeStatusDays(ids.flatMap(id => counted.get(id)!.filter(each => each.date === date)), EVERY.from, EVERY.to)
      if (day) put.run({ date, sources: JSON.stringify(ids), day: JSON.stringify(day) })
      else drop.run({ date })
      unmark.run({ date })
      summed++
    }
    db.exec('RELEASE day_sums')
    left = summed < dates.length
    trace('daySums', { summed, left: dates.length - summed, ms: Math.round(performance.now() - started) })
    return summed
  } catch (error) {
    db.exec('ROLLBACK TO day_sums; RELEASE day_sums')
    trace('daySums', { error: error instanceof Error ? error.message : String(error) })
    return 0
  }
}

const keepsSums = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='status_day_marks'").get()
let filling = false

beforeWriterCommit(db => {
  // A writer that opened a notebook without the sums (a test's own schema) leaves it as it was.
  if (!filling && keepsSums(db)) sumMarkedDays(db)
})

/// For a writer with nothing else to do: sums marked days, newest first, for about `budgetMs` (at least one day), and
/// commits them on their own. The dates still marked; 0 also when summing failed, so an idle writer does not retry.
export function fillMarkedDays(db: DatabaseSync, budgetMs: number): number {
  if (!keepsSums(db) || !db.prepare('SELECT 1 FROM status_day_marks LIMIT 1').get()) {
    left = false
    return 0
  }
  filling = true
  let summed: number
  try {
    summed = sumMarkedDays(db, budgetMs)
    commitWriter(db)
  } finally {
    filling = false
  }
  return summed ? Number(db.prepare('SELECT count(DISTINCT date) AS n FROM status_day_marks').get()!.n) : 0
}

/// The settled sources' days of a range, merged as `mergeStatusDays(readStatusDays(settled))` merges them: from the
/// day sums where a day's sum holds exactly what the range counts, the other days from status_days. Undefined when
/// the notebook keeps no sums.
export function summedStatusDays(db: DatabaseSync, settled: Set<number>, from: string, to: string): StatusDay[] | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='status_days_mark_insert'").get()) return undefined
  const lists = new Map<string, number[]>()
  for (const row of rows(db.prepare('SELECT date, sources FROM status_day_sums'))) lists.set(String(row.date), JSON.parse(String(row.sources)))
  const marked = new Set<string>()
  const markedSources = new Set<number>()
  for (const row of rows(db.prepare('SELECT date, source_id FROM status_day_marks'))) {
    marked.add(String(row.date))
    markedSources.add(Number(row.source_id))
  }
  const inRange = (date: string) => date >= from && date <= to
  const outside = new Set<number>()
  for (const [date, ids] of lists) if (!inRange(date)) for (const id of ids) outside.add(id)
  const unsummed = new Set([...marked].filter(inRange))
  for (const [date, ids] of lists) {
    if (inRange(date) && ids.some(id => !settled.has(id) || outside.has(id) || markedSources.has(id))) unsummed.add(date)
  }
  const days: StatusDay[] = []
  for (const row of rows(db.prepare('SELECT date, day FROM status_day_sums WHERE date BETWEEN $from AND $to ORDER BY date'), { from, to })) {
    if (unsummed.has(String(row.date))) continue
    days.push(...mergeStatusDays([JSON.parse(String(row.day))], EVERY.from, EVERY.to))
  }
  if (unsummed.size) {
    const contributors = db.prepare("SELECT DISTINCT source_id FROM status_days WHERE date=$date AND provider='claude' AND dimension=''")
    const ids = new Set<number>()
    for (const date of unsummed) for (const row of contributors.all({ date })) ids.add(Number(row.source_id))
    const read = readStatusDays(db, new Set([...settled].filter(id => ids.has(id))), new Map(), from, to, true)
    days.push(...read.filter(day => unsummed.has(day.date)))
    days.sort((a, b) => a.date.localeCompare(b.date))
  }
  return days
}

/// `merged` with `fresh` added on the days it holds: each such day is merged again from the two. Callers rewrite a
/// day's project rows and push days, so each day and its provider slices are copied, not shared.
export function overlayMergedDays(merged: StatusDay[], fresh: StatusDay[], from = EVERY.from, to = EVERY.to): StatusDay[] {
  const dates = new Set(fresh.map(day => day.date))
  const touched = mergeStatusDays([...merged.filter(day => dates.has(day.date)), ...fresh], from, to)
  const kept = merged.filter(day => !dates.has(day.date)).map(day => ({
    ...day, providers: Object.fromEntries(Object.entries(day.providers).map(([name, slice]) => [name, { ...slice }])),
  }))
  return [...kept, ...touched].sort((a, b) => a.date.localeCompare(b.date))
}
