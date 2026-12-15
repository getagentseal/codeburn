import { isDeepStrictEqual } from 'node:util'
import pkg from '../../package.json' with { type: 'json' }
import { toDateString } from '../daily-cache.js'
import type { ShadowMismatch } from './compare.js'

function comparable(output: string) {
  const { generated, cursorSync, providerIssues, ...payload } = JSON.parse(output)
  for (const session of payload.liveSessions?.sessions ?? []) delete session.idleSeconds
  return payload
}

function diagnostic(value: unknown): string | number {
  if (typeof value === 'number') return value
  if (Array.isArray(value)) return `array(${value.length})`
  return value === null ? 'null' : typeof value
}

export function comparePayload(stored: string, normal: string, archiveVersion: string): ShadowMismatch | undefined {
  const archive = comparable(stored)
  const product = comparable(normal)
  // Descend only through fixed schema keys. Deeper maps can be keyed by
  // project names, paths and other private identifiers.
  for (const key of new Set([...Object.keys(archive), ...Object.keys(product)])) {
    const a = archive[key]
    const b = product[key]
    if (isDeepStrictEqual(a, b)) continue
    let left = a
    let right = b
    let field: ShadowMismatch['field'] = `payload.${key}`
    let fixed = ['current', 'history', 'today', 'month'].includes(key)
    while (left && right && typeof left === 'object' && typeof right === 'object') {
      const sub = [...Object.keys(left), ...Object.keys(right)].find(k => !isDeepStrictEqual(left[k], right[k]))
      if (!sub) break
      if (fixed) field = `${field}.${sub}`
      fixed = false
      left = left[sub]
      right = right[sub]
    }
    const now = new Date()
    return {
      time: now.toISOString(), date: toDateString(now), field,
      archive: diagnostic(left), product: diagnostic(right),
      archiveVersion, productVersion: pkg.version,
    }
  }
}
