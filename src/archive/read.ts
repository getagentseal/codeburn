import { defaultAdapter, type JsonlAdapter, type ArchiveTranslator } from './adapter.js'
import { compression, FrameEncoder } from './codec.js'
import type { RuleDelta } from './schema.js'
import type { Window } from './plan.js'
import type { FilterMetrics, FrameInput } from './schema.js'
export { MAX_RECORD_BYTES } from './window.js'
import { readWindow } from './window.js'
import { addTiming, timingsOn } from './timings.js'

// A single record can require the input bytes, UTF-16 parser and output
// strings, and compression buffers simultaneously. Reserve half the build
// budget for one large record at a time, allowing eight copies.

type Result = {
  frame: FrameInput | null
  dependencies: string[]
  skipped?: { offset: number; bytes: number; lines: number }
}
export type ReadResult = Result | { error: string }
export type RetryResult = { kind: 'retry-locally' }
function addMetric(group: Record<string, RuleDelta>, name: string, delta: RuleDelta): void {
  const total = group[name] ??= { lines: 0, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
  total.lines += delta.lines
  total.bytesIn += delta.bytesIn
  total.bytesKept += delta.bytesKept
  total.bytesDropped += delta.bytesDropped
}

export function readFrame(window: Window, parallel?: false, adapter?: JsonlAdapter, translator?: ArchiveTranslator): ReadResult
export function readFrame(window: Window, parallel: true, adapter: JsonlAdapter): ReadResult | RetryResult
export function readFrame(window: Window, parallel = false, adapter: JsonlAdapter = defaultAdapter, translator?: ArchiveTranslator): ReadResult | RetryResult {
  let input
  const t0 = timingsOn ? performance.now() : 0
  try {
    input = readWindow(window, parallel, adapter)
  } catch (error) {
    return { error: `${window.source.path}: ${(error as Error).message}` }
  }
  const t1 = timingsOn ? performance.now() : 0
  const { filter, dependencies, status } = adapter.createFilter(translator)
  if (input && 'kind' in input) return input
  if (!input || (!input.body.length && !input.dropped && !input.skipped)) return { frame: null, dependencies }
  const { start, body } = input
  const metrics: FilterMetrics = { kinds: Object.create(null), rules: Object.create(null), redactions: Object.create(null) }
  const lines: FrameInput['lines'] = []
  const blobs = new Map<string, string>()
  const encoder = new FrameEncoder()
  let offset = 0
  const t2 = timingsOn ? performance.now() : 0
  let encodeMs = 0
  while (offset < body.length) {
    const lf = body.indexOf(10, offset)
    const raw = body.subarray(offset, lf)
    const line = filter(raw)
    if (line.invalid) return { error: `${window.source.path}: invalid JSON at byte ${start + offset}` }
    offset = lf + 1
    for (const blob of line.blobs) blobs.set(blob.hash, blob.data)
    for (const [kind, count] of Object.entries(line.redactions)) {
      metrics.redactions[kind] = (metrics.redactions[kind] ?? 0) + count
    }
    for (const [rule, delta] of Object.entries(line.ruleDeltas)) addMetric(metrics.rules, rule, delta)
    const bytesIn = raw.length + 1
    const retained = line.unchanged ? raw : line.serialized
    const e0 = timingsOn ? performance.now() : 0
    const bytesKept = retained === undefined ? 0 : encoder.add(retained)
    if (timingsOn) encodeMs += performance.now() - e0
    addMetric(metrics.kinds, line.kind, { lines: 1, bytesIn, bytesKept, bytesDropped: Math.max(0, bytesIn - bytesKept) })
    if (retained === undefined) continue
    lines.push(adapter.extract(line.parsed))
  }
  if (input.dropped) {
    const { bytes, kind, rule } = input.dropped
    const delta = { lines: 1, bytesIn: bytes, bytesKept: 0, bytesDropped: bytes }
    addMetric(metrics.kinds, kind, delta)
    addMetric(metrics.rules, rule, delta)
  }
  if (input.skipped) {
    const { bytes, lines } = input.skipped
    addMetric(metrics.kinds, 'oversized', { lines, bytesIn: bytes, bytesKept: 0, bytesDropped: bytes })
  }
  const end = start + body.length + (input.dropped?.bytes ?? 0) + (input.skipped?.bytes ?? 0)
  const t3 = timingsOn ? performance.now() : 0
  const data = encoder.finish()
  if (timingsOn) {
    const t4 = performance.now()
    addTiming('worker.readFile', t1 - t0)
    addTiming('worker.filterAndExtract', t3 - t2 - encodeMs)
    addTiming('worker.frameBuffer', encodeMs)
    addTiming('worker.compress', t4 - t3)
  }
  return {
    frame: {
      start,
      end,
      data,
      compression,
      metrics,
      status: input.skipped ? null : status?.(!!input.dropped),
      blobs,
      lines,
    },
    dependencies,
    skipped: input.skipped,
  }
}
