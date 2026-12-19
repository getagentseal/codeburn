import { toDateString } from '../daily-cache.js'
import type { DatabaseSync } from 'node:sqlite'

export type Cursor = {
  inode: string
  offset: number
  size: number
  mtimeMs?: number
  lastStoredAt?: string | null
}

export function parseCursor(value: string | null | undefined): Cursor | undefined {
  if (!value) return undefined
  try {
    const cursor = JSON.parse(value) as Partial<Cursor>
    if (typeof cursor.inode !== 'string' || !Number.isInteger(cursor.offset) || !Number.isInteger(cursor.size)) return undefined
    return cursor as Cursor
  } catch {
    return undefined
  }
}

export function dateOf(value: string | number | null | undefined): string | null {
  const time = typeof value === 'number' ? value : value ? Date.parse(value) : NaN
  return Number.isFinite(time) ? toDateString(new Date(time)) : null
}

/// A read declared to need only the days from a given date on was asked for an earlier day.
export class OutsideDeclaredDays extends Error {
  readonly reason = 'archive-incomplete'
  constructor() { super('archive-incomplete') }
}

export type Coverage = {
  affectedFrom: string | null
  affectedThrough: string | null
  reason: string
}

export function affects(range: Coverage, date: string): boolean {
  return (!range.affectedFrom || date >= range.affectedFrom) && (!range.affectedThrough || date <= range.affectedThrough)
}

export function readRanges(db: DatabaseSync, provider: string | null): Coverage[] {
  return db.prepare(`SELECT affected_from, affected_through, reason FROM source_coverage
    WHERE $provider IS NULL OR provider=$provider`).all({ provider }).map(row => ({
      affectedFrom: row.affected_from === null ? null : String(row.affected_from),
      affectedThrough: row.affected_through === null ? null : String(row.affected_through),
      reason: String(row.reason),
    }))
}

export function dayCoverage(ranges: readonly Coverage[], date: string, complete: boolean) {
  const range = ranges.find(candidate => affects(candidate, date))
  if (range) return { comparable: false, skipReason: range.reason }
  return complete || ranges.length ? { comparable: true } : { comparable: false, skipReason: 'archive-incomplete' }
}

export function oldestAffectedDay(ranges: readonly Coverage[], from: string, to: string): string | null {
  const known = ranges.filter(range => (!range.affectedThrough || range.affectedThrough >= from)
    && (!range.affectedFrom || range.affectedFrom <= to))
    .map(range => range.affectedFrom ?? (from || null))
    .filter((date): date is string => !!date)
    .map(date => date < from ? from : date).filter(date => date <= to)
  return known.sort()[0] ?? null
}
