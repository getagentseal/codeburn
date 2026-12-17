import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { archivePath, readSnapshot } from './database.js'
import { SCHEMA_VERSION, type Day } from './schema.js'
import { dateOf, dayCoverage, oldestAffectedDay, readRanges, type Coverage } from './coverage.js'

export type ArchiveShadowDay = Day & { comparable: boolean; skipReason?: string }
export type ArchiveShadowDays = {
  days: ArchiveShadowDay[]
  version?: string
  skipReason?: string
  movingFromDay?: string
  oldestAffectedDay?: string | null
  ranges?: Coverage[]
}

export function readStep(db: DatabaseSync, provider = 'claude') {
  const state = db.prepare(`SELECT complete, derivation_key, step_started_at, step_completed_at
    FROM state WHERE provider=$provider`).get({ provider })
  if (!state || typeof state.step_started_at !== 'string' || typeof state.step_completed_at !== 'string') return
  const movingFromDay = dateOf(state.step_started_at)
  if (!movingFromDay) return
  return {
    complete: !!state.complete,
    key: String(state.derivation_key),
    boundary: { movingFromDay, lastCompletedStepTime: state.step_completed_at },
  }
}

export function shadowBoundary() {
  const path = archivePath()
  const unknown = { movingFromDay: null, lastCompletedStepTime: null }
  if (!existsSync(path)) return unknown
  try {
    return readSnapshot(path, readStep, 0)?.boundary ?? unknown
  } catch {
    return unknown
  }
}

export function archiveDays(from: string, to: string): ArchiveShadowDays {
  const path = archivePath()
  if (!existsSync(path)) return { days: [], skipReason: 'archive-missing' }
  try {
    return readSnapshot(path, db => {
      const state = readStep(db)
      if (!state) return { days: [], skipReason: 'archive-incomplete' }
      const ranges = readRanges(db, 'claude')
      const days = db.prepare(`
        SELECT date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens
        FROM days WHERE provider='claude' AND date BETWEEN $from AND $to ORDER BY date
      `).all({ from, to }) as Day[]
      const { key } = state
      return {
        days: days.map(day => {
          return { ...day, ...dayCoverage(ranges, day.date, state.complete) }
        }),
        ranges,
        movingFromDay: state.boundary.movingFromDay,
        oldestAffectedDay: oldestAffectedDay(ranges, from, to),
        ...(state.complete || ranges.length ? {} : { skipReason: 'archive-incomplete' }),
        version: /^[a-f0-9]{64}$/.test(key) ? key : `schema-${SCHEMA_VERSION}`,
      }
    }, 0)
  } catch {
    return { days: [], skipReason: 'archive-unavailable' }
  }
}
