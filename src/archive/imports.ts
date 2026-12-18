import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { currentTzKey, dailyCachePath, toDateString, type DailyEntry } from '../daily-cache.js'
import { dateKey } from '../day-aggregator.js'
import { rescueRoot } from '../history-rescue.js'
import { adapters } from './adapter.js'
import { openWriter, readSnapshot } from './database.js'
import { filterRecord, type Captures } from './served.js'
import type { Day } from './schema.js'

// Saved history is never openable: these tables point at no frames.
const importSchema = `
  CREATE TABLE IF NOT EXISTS imported_sources (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    imported_at TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS imported_days (
    provider TEXT NOT NULL,
    date TEXT NOT NULL,
    calls INTEGER NOT NULL,
    cost REAL NOT NULL,
    savings REAL NOT NULL,
    sessions INTEGER,
    inputTokens INTEGER,
    outputTokens INTEGER,
    cacheReadTokens INTEGER,
    cacheWriteTokens INTEGER,
    editTurns INTEGER,
    oneShotTurns INTEGER,
    models TEXT,
    categories TEXT,
    projects TEXT,
    carried INTEGER NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, date)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS imported_calls (
    entry_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    family TEXT NOT NULL,
    deduplication_key TEXT NOT NULL,
    timestamp TEXT,
    date TEXT,
    model TEXT,
    call TEXT NOT NULL,
    PRIMARY KEY (entry_id, deduplication_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS imported_calls_day ON imported_calls(tool, date);
`

type Saved = { name: string; kind: string; path: string; size: number; mtime: number }

function savedFiles(): Saved[] {
  const files: Saved[] = []
  const add = (kind: string, path: string, name: string) => {
    try {
      const info = statSync(path)
      if (info.isFile()) files.push({ kind, path, name, size: info.size, mtime: info.mtimeMs })
    } catch { /* absent */ }
  }
  add('daily-cache', dailyCachePath(), 'daily-cache')
  const entries = join(rescueRoot(getCodeburnCacheDir()), 'entries')
  let names: string[] = []
  try { names = readdirSync(entries).filter(name => name.endsWith('.jsonl')).sort() } catch { /* absent */ }
  for (const name of names) add('history-rescue', join(entries, name), `history-rescue/${name}`)
  return files
}

// The old way's rules for a saved daily cache: a file that does not parse, or is not a cache, serves nothing
// and costs no earlier history (loadDailyCache falls through); a file written in another time zone is not used
// as it stands (adoptOlderDailyCaches drops it). undefined means the file was skipped and is tried again.
function importDays(db: DatabaseSync, path: string): number | undefined {
  let cache: { version?: unknown; tzKey?: string; days?: DailyEntry[] }
  try { cache = JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
  if (!cache || typeof cache !== 'object' || typeof cache.version !== 'number' || !Array.isArray(cache.days)) return undefined
  if (cache.tzKey !== undefined && cache.tzKey !== currentTzKey()) {
    db.exec('UPDATE imported_days SET stale=1')
    return undefined
  }
  db.exec('UPDATE imported_days SET stale=1')
  const upsert = db.prepare(`
    INSERT INTO imported_days (provider, date, calls, cost, savings, sessions, inputTokens, outputTokens,
      cacheReadTokens, cacheWriteTokens, editTurns, oneShotTurns, models, categories, projects, carried, stale)
    VALUES ($provider, $date, $calls, $cost, $savings, $sessions, $inputTokens, $outputTokens,
      $cacheReadTokens, $cacheWriteTokens, $editTurns, $oneShotTurns, $models, $categories, $projects, $carried, 0)
    ON CONFLICT(provider, date) DO UPDATE SET calls=$calls, cost=$cost, savings=$savings, sessions=$sessions,
      inputTokens=$inputTokens, outputTokens=$outputTokens, cacheReadTokens=$cacheReadTokens,
      cacheWriteTokens=$cacheWriteTokens, editTurns=$editTurns, oneShotTurns=$oneShotTurns, models=$models,
      categories=$categories, projects=$projects, carried=$carried, stale=0
  `)
  let slices = 0
  for (const day of cache.days ?? []) {
    for (const [provider, slice] of Object.entries(day.providers ?? {})) {
      const json = (value: unknown) => value === undefined ? null : JSON.stringify(value)
      upsert.run({
        provider, date: day.date, calls: slice.calls, cost: slice.cost, savings: slice.savingsUSD ?? 0,
        sessions: slice.sessions ?? null, inputTokens: slice.inputTokens ?? null, outputTokens: slice.outputTokens ?? null,
        cacheReadTokens: slice.cacheReadTokens ?? null, cacheWriteTokens: slice.cacheWriteTokens ?? null,
        editTurns: slice.editTurns ?? null, oneShotTurns: slice.oneShotTurns ?? null,
        models: json(slice.models), categories: json(slice.categories), projects: json(slice.projects), carried: +!!day.carried,
      })
      slices++
    }
  }
  return slices
}

type RescuedCall = { deduplicationKey: string; timestamp?: string; model?: string }

function* rescuedCalls(node: unknown): Generator<RescuedCall> {
  if (Array.isArray(node)) {
    for (const item of node) yield* rescuedCalls(item)
  } else if (node && typeof node === 'object') {
    const call = node as Partial<RescuedCall>
    if (typeof call.deduplicationKey === 'string' && typeof call.model === 'string') {
      yield call as RescuedCall
      return
    }
    for (const child of Object.values(node)) yield* rescuedCalls(child)
  }
}

function importRescue(db: DatabaseSync, path: string) {
  const insert = db.prepare(`INSERT OR IGNORE INTO imported_calls (entry_id, tool, family, deduplication_key, timestamp, date, model, call)
    VALUES ($entry_id, $tool, $family, $key, $timestamp, $date, $model, $call)`)
  let calls = 0
  for (const text of readFileSync(path, 'utf8').split('\n')) {
    if (!text) continue
    let line: { id?: string; tool?: string; family?: string; entry?: unknown }
    try { line = JSON.parse(text) } catch { continue }
    if (!line.id || !line.family) continue
    for (const call of rescuedCalls(line.entry)) {
      const timestamp = typeof call.timestamp === 'string' ? call.timestamp : null
      const tool = line.tool ?? (call as { provider?: string }).provider ?? line.family
      calls += Number(insert.run({
        entry_id: line.id, tool, family: line.family, key: call.deduplicationKey, timestamp, model: call.model ?? null,
        date: timestamp && Number.isFinite(Date.parse(timestamp)) ? dateKey(timestamp) : null,
        call: filterRecord(call).serialized,
      }).changes)
    }
  }
  return calls
}

export function importSaved(path: string) {
  const files = savedFiles()
  const { db } = openWriter(path)
  try {
    db.exec(importSchema)
    const known = db.prepare('SELECT size, mtime FROM imported_sources WHERE name=$name')
    const mark = db.prepare(`INSERT INTO imported_sources (name, kind, size, mtime, imported_at) VALUES ($name, $kind, $size, $mtime, $at)
      ON CONFLICT(name) DO UPDATE SET size=$size, mtime=$mtime, imported_at=$at`)
    const result = { files: 0, daySlices: 0, calls: 0 }
    for (const file of files) {
      const previous = known.get({ name: file.name })
      if (previous && Number(previous.size) === file.size && Number(previous.mtime) === file.mtime) continue
      if (file.kind === 'daily-cache') {
        const slices = importDays(db, file.path)
        if (slices === undefined) continue
        result.daySlices += slices
      } else result.calls += importRescue(db, file.path)
      mark.run({ name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, at: new Date().toISOString() })
      result.files++
    }
    db.exec('COMMIT')
    return result
  } finally {
    db.close()
  }
}

const hasImports = (db: DatabaseSync) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='imported_days'").get()

// The report's day rule (overlayProviderDaySlices): the from-logs slice wins
// inside the 7-day settle window and on any older day where it explains at
// least as many calls as the saved slice.
function settleCutoff(now = new Date()) {
  return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7))
}

const tokenKeys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

export function daysWithImported(path: string, from: string, to: string, provider: string) {
  return readSnapshot(path, db => {
    const archived = new Map((db.prepare(`
      SELECT date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens
      FROM days WHERE provider=$provider AND date BETWEEN $from AND $to
    `).all({ provider, from, to }) as Day[]).map(day => [day.date, day]))
    const saved = new Map(hasImports(db) ? (db.prepare(`
      SELECT date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens FROM imported_days
      WHERE provider=$provider AND stale=0 AND date BETWEEN $from AND $to
    `).all({ provider, from, to }) as Day[]).map(day => [day.date, day]) : [])
    const cutoff = settleCutoff()
    const days = [...new Set([...archived.keys(), ...saved.keys()])].sort().map(date => {
      const live = archived.get(date)
      const kept = saved.get(date)
      const useSaved = !!kept && (!live || date < cutoff && live.calls < kept.calls)
      const day = useSaved ? kept! : live!
      return {
        date, calls: day.calls, cost: day.cost, inputTokens: day.inputTokens ?? 0, outputTokens: day.outputTokens ?? 0,
        cacheReadTokens: day.cacheReadTokens ?? 0, cacheWriteTokens: day.cacheWriteTokens ?? 0,
        source: useSaved ? 'imported' : 'archive', carried: useSaved,
      }
    })
    const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, importedDays: 0 }
    for (const day of days) {
      totals.calls += day.calls
      totals.cost += day.cost
      for (const key of tokenKeys) totals[key] += day[key]
      if (day.source === 'imported') totals.importedDays++
    }
    const complete = !!db.prepare('SELECT complete FROM state WHERE provider=$provider').get({ provider })?.complete
    return { days, totals, complete }
  })
}

const allCaptured: Captures = { sessions: true, turns: true, calls: true, tool_uses: true, edits: true, errors: true, lines: true }

export function toolStats(path: string) {
  return readSnapshot(path, db => {
    const imports = hasImports(db)
    const count = (sql: string, provider: string) => Number(db.prepare(sql).get({ provider })!.n)
    return Object.fromEntries(adapters.map(adapter => {
      const { provider } = adapter
      const captures = (adapter as { captures?: Captures }).captures ?? allCaptured
      const sources = count('SELECT count(*) AS n FROM sources WHERE provider=$provider', provider)
      const imported = imports ? {
        days: count('SELECT count(*) AS n FROM imported_days WHERE provider=$provider AND stale=0', provider),
        staleDays: count('SELECT count(*) AS n FROM imported_days WHERE provider=$provider AND stale=1', provider),
        calls: count('SELECT count(*) AS n FROM imported_calls WHERE tool=$provider', provider),
      } : { days: 0, staleDays: 0, calls: 0 }
      if (!sources && !imported.days && !imported.staleDays && !imported.calls) return null
      const facts = Object.fromEntries((['calls', 'turns', 'tool_uses', 'edits', 'errors'] as const).map(table => [table,
        captures[table] ? count(`SELECT ${table === 'calls' ? 'total(weight)' : 'count(*)'} AS n FROM ${table} WHERE provider=$provider AND counted=1`, provider) : 'not captured']))
      return [provider, { sources, ...facts, captured: captures, imported }]
    }).filter(entry => entry !== null) as [string, unknown][])
  })
}
