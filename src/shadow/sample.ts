import { execFile } from 'node:child_process'
import { constants, setPriority } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import pkg from '../../package.json' with { type: 'json' }
import { toDateString } from '../daily-cache.js'
import type { ShadowCapture } from './capture.js'
import type { ShadowMismatch } from './compare.js'
import { recordRead } from './stats.js'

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

type Sample = { args: string[]; output: string; version: string }

export function readSampler() {
  let answered = 0
  let active: Promise<void> | undefined
  let pending: Sample | undefined
  const controller = new AbortController()

  function run({ args, output, version }: Sample): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // A one-shot inherits serve hydration (bypassing snapshots), but has
      // no serve capture, so the normal parse cannot recurse or warm this heap.
      const loader = import.meta.url.endsWith('.ts') ? ['--import', 'tsx'] : []
      const child = execFile(process.execPath, [...loader, process.argv[1], ...args], {
        timeout: 120_000, maxBuffer: 64 * 1024 * 1024, signal: controller.signal,
      }, (error, stdout) => {
        if (error) return reject(error)
        try {
          recordRead('sampled', comparePayload(output, stdout, version))
          resolve()
        } catch (error) { reject(error) }
      })
      if (child.pid) {
        try { setPriority(child.pid, constants.priority.PRIORITY_LOW) } catch { /* unsupported */ }
      }
    }).catch(() => recordRead('failed')).then(() => {
      const next = pending
      pending = undefined
      if (next) return run(next)
      active = undefined
    })
  }

  return {
    afterReply(read: NonNullable<ShadowCapture['read']>, args: string[], output: string) {
      if ('reason' in read) return recordRead(read)
      recordRead('answered')
      if (++answered !== 1 && answered % 10 !== 0) return
      const sample = { args, output, version: read.version }
      if (!active) active = run(sample)
      else if (!pending) pending = sample
      else recordRead('failed')
    },
    async drain(ms: number) {
      if (!active) return
      const timer = setTimeout(() => controller.abort(), ms)
      await active
      clearTimeout(timer)
    },
  }
}
