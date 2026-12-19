import { appendFileSync } from 'node:fs'
import { isMainThread, Worker } from 'node:worker_threads'
import { trace, tracePhaseSample, traceOn } from './trace.js'

/// Measuring only: CODEBURN_ARCHIVE_TIMINGS=<file> appends one JSON line per event. The notebook trace (./trace.ts)
/// takes the same events: each timeAsync phase and memory mark as a line, the many-times-a-step timings summed by name.
/// With both off, every helper is a pass-through.
const file = process.env.CODEBURN_ARCHIVE_TIMINGS
export const timingsOn = !!file

const MB = 1024 * 1024
const maxRss = () => Math.round(process.resourceUsage().maxRSS / 1024)

function emit(event: Record<string, unknown>) {
  appendFileSync(file!, JSON.stringify({ t: Date.now(), thread: isMainThread ? 'main' : 'worker', ...event }) + '\n')
}

export function addTiming(name: string, ms: number) {
  if (timingsOn) emit({ name, ms: Math.round(ms * 1000) / 1000 })
  if (traceOn()) tracePhaseSample(name, ms)
}

export function timeSync<T>(name: string, run: () => T): T {
  if (!timingsOn && !traceOn()) return run()
  const started = performance.now()
  try { return run() } finally { addTiming(name, performance.now() - started) }
}

export async function timeAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
  const traced = traceOn()
  if (!timingsOn && !traced) return run()
  const started = performance.now()
  let ok = false
  try {
    const value = await run()
    ok = true
    return value
  } finally {
    const ms = performance.now() - started
    if (timingsOn) emit({ name, ms: Math.round(ms * 1000) / 1000 })
    if (traced) trace('phase', { name, ms: Math.round(ms * 10) / 10, ...ok ? {} : { ok } })
  }
}

/// Process memory at a phase boundary: current and peak-so-far resident size in MB.
export function markMemory(name: string) {
  const traced = traceOn()
  if (!timingsOn && !traced) return
  const mark = { name, rssMb: Math.round(process.memoryUsage().rss / MB), peakRssMb: maxRss() }
  if (timingsOn) emit({ ...mark, mark: true })
  if (traced) trace('mem', mark)
}

export async function* timedIterator<T>(name: string, source: AsyncIterable<T>): AsyncGenerator<T> {
  if (!timingsOn && !traceOn()) { yield* source; return }
  const iterator = source[Symbol.asyncIterator]()
  try {
    for (;;) {
      const started = performance.now()
      const next = await iterator.next()
      addTiming(name, performance.now() - started)
      if (next.done) return
      yield next.value
    }
  } finally {
    await iterator.return?.()
  }
}

if (timingsOn && isMainThread) process.on('exit', () => markMemory('process-exit'))

// A sampler thread keeps counting while the main thread is busy; its lines are the memory-by-time series.
if (timingsOn && isMainThread) {
  const sampler = new Worker(`
    const { appendFileSync } = require('node:fs')
    const { workerData } = require('node:worker_threads')
    setInterval(() => appendFileSync(workerData.file, JSON.stringify({ t: Date.now(), thread: 'sampler', name: 'rss-sample',
      rssMb: Math.round(process.memoryUsage().rss / 1048576) }) + '\\n'), 500)
  `, { eval: true, workerData: { file } })
  sampler.unref()
}
