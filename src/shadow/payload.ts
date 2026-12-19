import { createHash } from 'node:crypto'
import pkg from '../../package.json' with { type: 'json' }
import { toDateString } from '../daily-cache.js'
import { sameNumber } from '../payload-equality.js'
import type { ShadowMismatch } from './compare.js'

function comparable(output: string) {
  const { generated, cursorSync, providerIssues, ...payload } = JSON.parse(output)
  for (const session of payload.liveSessions?.sessions ?? []) delete session.idleSeconds
  // Read from a file that changes between the two answers; not a figure either side derives.
  if (payload.telemetrySnapshot) delete payload.telemetrySnapshot.notebook
  return payload
}

function diagnostic(value: unknown): string | number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') return `string(${value.length}, ${createHash('sha256').update(value).digest('hex').slice(0, 8)})`
  if (Array.isArray(value)) return `array(${value.length})`
  return value === null ? 'null' : typeof value
}

type Difference = Pick<ShadowMismatch, 'field' | 'archive' | 'product'>

function difference(left: unknown, right: unknown, field: `payload.${string}`, fixed: boolean): Difference | undefined {
  if (left === right) return
  if (typeof left === 'number' && typeof right === 'number' && sameNumber(left, right)) return
  if (left && right && typeof left === 'object' && typeof right === 'object' && Array.isArray(left) === Array.isArray(right)) {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    // Deeper maps can be keyed by project names, paths and other private identifiers.
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const diff = difference(a[key], b[key], fixed ? `${field}.${key}` : field, false)
      if (diff) return diff
    }
    return
  }
  return { field, archive: diagnostic(left), product: diagnostic(right) }
}

export function comparePayload(stored: string, normal: string, archiveVersion: string): ShadowMismatch | undefined {
  const archive = comparable(stored)
  const product = comparable(normal)
  for (const key of new Set([...Object.keys(archive), ...Object.keys(product)])) {
    const fixed = ['current', 'history', 'today', 'month'].includes(key)
    const diff = difference(archive[key], product[key], `payload.${key}`, fixed)
    if (!diff) continue
    const now = new Date()
    return {
      time: now.toISOString(), date: toDateString(now), ...diff,
      archiveVersion, productVersion: pkg.version,
    }
  }
}
