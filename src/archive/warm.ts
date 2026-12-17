import { Worker } from 'node:worker_threads'

// After a reboot, or once memory pressure has evicted it, the archive is out of the OS cache, and the
// first read of it waits on tens of thousands of scattered page reads (about 2 s on a 1.4 GB archive).
// One sequential pass over the file takes a fraction of that, and the scattered reads after it find
// their pages in memory. The pass runs on its own thread so module loading or a synchronous query on
// the main thread does not hold it up. Best effort: a missing or unreadable file reads nothing.
const pass = `
const { closeSync, fstatSync, openSync, readSync } = require('node:fs')
const { parentPort, workerData: { path, onlyIfCold, stop } } = require('node:worker_threads')
const stopped = new Int32Array(stop)
let fd
let total = 0
try {
  fd = openSync(path, 'r')
  const size = fstatSync(fd).size
  // A page read from memory takes a few microseconds and one from an SSD tens, so the median of a
  // spread of single-page reads tells a cached file from a cold one even on a busy machine.
  const page = Buffer.allocUnsafe(4096)
  const times = []
  for (let i = 0; onlyIfCold && i < 32; i++) {
    const started = performance.now()
    readSync(fd, page, 0, 4096, Math.floor(size * (i + 0.5) / 32 / 4096) * 4096)
    times.push(performance.now() - started)
  }
  times.sort((a, b) => a - b)
  if (!onlyIfCold || times[16] >= 0.02) {
    const chunk = Buffer.allocUnsafe(1 << 20)
    for (let read; !Atomics.load(stopped, 0) && (read = readSync(fd, chunk, 0, chunk.length, total)) > 0;) total += read
  }
} catch {
  // A missing file reads nothing; one cut or removed mid-pass leaves the rest cold, as it was.
} finally {
  if (fd !== undefined) closeSync(fd)
}
parentPort.postMessage(total)
`

export function warmFile(path: string, options: { onlyIfCold?: boolean; signal?: AbortSignal } = {}): Promise<number> {
  if (options.signal?.aborted) return Promise.resolve(0)
  const stop = new SharedArrayBuffer(4)
  const worker = new Worker(pass, { eval: true, workerData: { path, onlyIfCold: !!options.onlyIfCold, stop } })
  options.signal?.addEventListener('abort', () => Atomics.store(new Int32Array(stop), 0, 1), { once: true })
  return new Promise(resolve => {
    worker.once('message', total => resolve(Number(total)))
    worker.once('error', () => resolve(0))
    worker.once('exit', () => resolve(0))
  })
}
