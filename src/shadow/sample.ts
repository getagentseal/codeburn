import { setImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import type { ShadowMismatch } from './compare.js'
import type { ArchiveAnswer } from './memo.js'
import { recordRead } from './stats.js'

export { comparePayload } from './payload.js'

type Sample = { args: string[]; output: string; version: string; change?: number; fingerprint: string; repliedAt: string; retry?: true }

function compare(sample: Sample, signal: AbortSignal): Promise<ShadowMismatch | 'skippedMoved' | undefined> {
  const workerData = { cli: process.argv[1], ...sample }
  const source = new URL('./sample-worker.ts', import.meta.url)
  const worker = import.meta.url.endsWith('.ts')
    ? new Worker(`import('tsx/esm/api').then(tsx => tsx.tsImport(${JSON.stringify(source.href)}, ${JSON.stringify(import.meta.url)}))`, {
      eval: true, workerData,
    })
    : new Worker(new URL('./shadow/sample-worker.js', import.meta.url), { workerData })
  const abort = () => worker.postMessage('abort')
  signal.addEventListener('abort', abort)
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort)
      reject(new Error('Comparison ended without a result'))
    })
  })
}

export function readSampler(archiveChange: () => number | undefined, exclusive: <T>(work: () => Promise<T>) => Promise<T> = work => work()) {
  let answered = 0
  let active: Promise<void> | undefined
  let pending: Sample | undefined
  let retry: string | undefined
  const controller = new AbortController()

  async function run(sample: Sample): Promise<void> {
    await setImmediate()
    await exclusive(() => compareOnce(sample))
    const next = pending
    pending = undefined
    if (next) return run(next)
    active = undefined
  }

  async function compareOnce(sample: Sample): Promise<void> {
    try {
      controller.signal.throwIfAborted()
      const startedAt = new Date().toISOString()
      const start = performance.now()
      const mismatch = sample.change === undefined || archiveChange() !== sample.change
        ? 'skippedMoved' : await compare(sample, controller.signal)
      if (mismatch === 'skippedMoved' || archiveChange() !== sample.change) {
        recordRead('skippedMoved')
        // On a machine in use a sample often overlaps a write. Try the same query once more.
        if (!sample.retry) retry = JSON.stringify(sample.args)
      } else recordRead('sampled', mismatch, { repliedAt: sample.repliedAt, startedAt, milliseconds: performance.now() - start })
    } catch {
      recordRead('failed')
    }
  }

  return {
    afterReply(read: ArchiveAnswer | { reason: string }, args: string[], output: string, change?: number) {
      if ('reason' in read) return recordRead(read)
      recordRead('answered')
      const again = retry === JSON.stringify(args)
      if (again) retry = undefined
      if (++answered !== 1 && answered % 10 !== 0 && !again) return
      const sample: Sample = { args, output, change, fingerprint: read.fingerprint, version: read.version, repliedAt: new Date().toISOString(), ...(again ? { retry: true } : {}) }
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
