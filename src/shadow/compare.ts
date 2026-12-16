import pkg from '../../package.json' with { type: 'json' }
import { dayCoverage } from '../archive/coverage.js'
import { archiveDays } from '../archive/shadow.js'
import type { ProviderDaySlice } from '../daily-cache.js'
import { recordComparison } from './stats.js'

const fields = ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
type Field = typeof fields[number]
export type ShadowDay = Pick<ProviderDaySlice, Field> & { date: string; carried?: true }

export type ShadowSample = {
  productDays: ShadowDay[]
  from: string
  to: string
  selected?: Set<string>
  skipReason?: string
}

export type ShadowMismatch = {
  time: string
  date: string
  field: Field | `payload.${string}`
  archive: number | string
  product: number | string
  archiveVersion: string
  productVersion: string
}

export function compareStatus({ productDays, from, to, selected, skipReason }: ShadowSample): void {
  const stored = archiveDays(from, to)
  const archive = new Map(stored.days.map(day => [day.date, day]))
  const product = new Map(productDays.map(day => [day.date, day]))
  const dates = new Set([...archive.keys(), ...product.keys()])
  const now = new Date()
  const mismatches: ShadowMismatch[] = []
  let days = 0
  const skipped: Record<string, number> = {}
  let moving = 0
  const globalSkip = skipReason ?? stored.skipReason
  for (const date of dates) {
    if (date < from || date > to || (selected && !selected.has(date)) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    const right = product.get(date)
    // A carried day keeps a total saved by an earlier generation (expired logs or
    // older accounting) that no surviving source can reproduce.
    const reason = globalSkip ?? (right?.carried ? 'product-carried' : undefined)
      ?? (stored.ranges ? dayCoverage(stored.ranges, date, true).skipReason : undefined)
    if (reason) {
      skipped[reason] = (skipped[reason] ?? 0) + 1
      continue
    }
    const left = archive.get(date)
    const dayMismatches: ShadowMismatch[] = []
    let invalid = false
    for (const field of fields) {
      const a = left ? left[field] : 0
      // Legacy cache slices can have calls and cost but no token breakdown.
      const b = right ? right[field] : 0
      if (b === undefined) continue
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        const incomplete = Number.isFinite(a) ? 'product-incomplete' : 'archive-unavailable'
        skipped[incomplete] = (skipped[incomplete] ?? 0) + 1
        invalid = true
        break
      }
      if (field === 'cost' ? Math.abs(a - b) <= 1e-9 : a === b) continue
      if (date >= stored.movingFromDay!) {
        moving++
        break
      }
      dayMismatches.push({
        time: now.toISOString(), date, field, archive: a, product: b,
        archiveVersion: stored.version!, productVersion: pkg.version,
      })
    }
    if (!invalid) {
      days++
      mismatches.push(...dayMismatches)
    }
  }
  recordComparison(days, skipped, moving, mismatches)
}
