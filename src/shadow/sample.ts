import { totalmem } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import type { ShadowMismatch } from './compare.js'
import type { ArchiveAnswer } from './memo.js'
import { recordRead } from './stats.js'
import { noteRead, noteSample } from '../archive/telemetry.js'
import { archiveOnly } from '../archive/only.js'

export { comparePayload } from './payload.js'

export type Sample = { args: string[]; output: string; version: string; change?: number; fingerprint: string; repliedAt: string; retry?: true }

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

/// The normal-path child of one comparison was measured at up to 3.4 GB.
const CHILD_BYTES = 3.5 * 1024 ** 3
export const SAMPLE_INTERVAL_MS = 10 * 60_000

/// A comparison starts only when this helper and its child fit in half the machine's memory.
export function sampleMemoryOk(rss = process.memoryUsage().rss, total = totalmem()): boolean {
  return rss + CHILD_BYTES <= total / 2
}

type Budget = {
  minIntervalMs: number
  memoryOk: () => boolean
  compare: (sample: Sample, signal: AbortSignal) => Promise<ShadowMismatch | 'skippedMoved' | undefined>
}

function defaultBudget(): Budget {
  // Tests that follow a comparison end to end lift the budget; nothing else sets this.
  const lifted = process.env.CODEBURN_SAMPLE_BUDGET === 'off'
  return { minIntervalMs: lifted ? 0 : SAMPLE_INTERVAL_MS, memoryOk: lifted ? () => true : () => sampleMemoryOk(), compare }
}

/// Samples the first and every tenth answer this helper derived from the archive
/// (never a memo hit), at most once per interval and only with memory to spare.
/// A request that has to derive takes the turn back from a running comparison.
export function readSampler(
  archiveChange: () => number | undefined,
  exclusive: <T>(work: () => Promise<T>) => Promise<T> = work => work(),
  budget: Budget = defaultBudget(),
) {
  let derived = 0
  let lastAt: number | undefined
  let active: Promise<void> | undefined
  let pending: Sample | undefined
  let retry: string | undefined
  let current: AbortController | undefined
  const controller = new AbortController()

  async function run(sample: Sample): Promise<void> {
    await setImmediate()
    const turn = current = new AbortController()
    await exclusive(() => compareOnce(sample, turn.signal))
    const next = pending
    pending = undefined
    if (next) return run(next)
    active = undefined
  }

  async function compareOnce(sample: Sample, preempted: AbortSignal): Promise<void> {
    try {
      controller.signal.throwIfAborted()
      if (preempted.aborted) return recordRead('skippedBudget')
      const startedAt = new Date().toISOString()
      const start = performance.now()
      const mismatch = sample.change === undefined || archiveChange() !== sample.change
        ? 'skippedMoved' : await budget.compare(sample, AbortSignal.any([controller.signal, preempted]))
      if (mismatch === 'skippedMoved' || archiveChange() !== sample.change) {
        recordRead('skippedMoved')
        // On a machine in use a sample often overlaps a write. Try the same query once more.
        if (!sample.retry) retry = JSON.stringify(sample.args)
      } else {
        recordRead('sampled', mismatch, { repliedAt: sample.repliedAt, startedAt, milliseconds: performance.now() - start })
        noteSample(mismatch !== undefined, sample.args)
      }
    } catch {
      recordRead(preempted.aborted && !controller.signal.aborted ? 'skippedBudget' : 'failed')
    }
  }

  return {
    afterReply(read: ArchiveAnswer | { reason: string }, args: string[], output: string, change?: number, memo = false) {
      noteRead(read)
      if ('reason' in read) return recordRead(read)
      recordRead('answered')
      // Notebook-only never runs the old path, not even to compare.
      if (memo || archiveOnly()) return
      const key = JSON.stringify(args)
      const again = retry === key
      const due = ++derived === 1 || derived % 10 === 0
      if (!due && !again) return
      const now = Date.now()
      if ((lastAt !== undefined && now - lastAt < budget.minIntervalMs) || !budget.memoryOk()) {
        // A retry waits quietly for the budget; only a due sample counts as skipped.
        if (due) recordRead('skippedBudget')
        return
      }
      if (again) retry = undefined
      lastAt = now
      const sample: Sample = { args, output, change, fingerprint: read.fingerprint, version: read.version, repliedAt: new Date().toISOString(), ...(again ? { retry: true } : {}) }
      if (!active) active = run(sample)
      else if (!pending) pending = sample
      else recordRead('failed')
    },
    /// A request is about to derive: stop the comparison and drop the one waiting.
    preempt() {
      if (!active) return
      if (pending) {
        pending = undefined
        recordRead('skippedBudget')
      }
      current?.abort()
    },
    async drain(ms: number) {
      if (!active) return
      const timer = setTimeout(() => controller.abort(), ms)
      await active
      clearTimeout(timer)
    },
  }
}
