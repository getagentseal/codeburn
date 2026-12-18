import { appendFileSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'

/// Measuring only: CODEBURN_ARCHIVE_TIMINGS=<file> appends one JSON line per event. Unset, every helper is a pass-through.
const file = process.env.CODEBURN_ARCHIVE_TIMINGS
export const timingsOn = !!file

const MB = 1024 * 1024
const maxRss = () => Math.round(process.resourceUsage().maxRSS / 1024)

function emit(event: Record<string, unknown>) {
  appendFileSync(file!, JSON.stringify({ t: Date.now(), thread: isMainThread ? 'main' : 'worker', ...event }) + '\n')
}

export function addTiming(name: string, ms: number) {
  if (timingsOn) emit({ name, ms: Math.round(ms * 1000) / 1000 })
}

export function timeSync<T>(name: string, run: () => T): T {
  if (!timingsOn) return run()
  const started = performance.now()
  try { return run() } finally { addTiming(name, performance.now() - started) }
}

export async function timeAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (!timingsOn) return run()
  const started = performance.now()
  try { return await run() } finally { addTiming(name, performance.now() - started) }
}

/// Process memory at a phase boundary: current and peak-so-far resident size in MB.
export function markMemory(name: string) {
  if (timingsOn) emit({ name, mark: true, rssMb: Math.round(process.memoryUsage().rss / MB), peakRssMb: maxRss() })
}

export async function* timedIterator<T>(name: string, source: AsyncIterable<T>): AsyncGenerator<T> {
  if (!timingsOn) { yield* source; return }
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
