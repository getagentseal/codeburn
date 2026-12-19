import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { deserialize } from 'node:v8'
import { Worker } from 'node:worker_threads'
import { snapshotPricingState } from '../models.js'
import { adapters, defaultAdapter, type JsonlAdapter } from './adapter.js'
import { batches, RESULT_BYTES, type Source, type Window } from './plan.js'
import { readFrame, type ReadResult, type RetryResult } from './read.js'

// The bundle has entry files at two depths: dist/main.js, and dist/archive/*.js or dist/shadow/*.js.
// The worker sits in dist/archive, so the right relative path depends on which entry loaded this code.
export function archiveWorkerUrl(base: string, exists: (path: string) => boolean = existsSync): URL {
  const sameLevel = new URL('./archive/worker.js', base)
  if (exists(fileURLToPath(sameLevel))) return sameLevel
  return new URL('../archive/worker.js', base)
}

type WorkerReply = { kind: 'too-large' } | { data: Uint8Array }
type WorkerState = { worker: Worker; pending?: (result: WorkerReply | Error) => void; error?: Error; close: () => void }

export function startWorker(provider: string): Worker {
  // Workers price with the main thread's price list, so a call costs the same whichever thread read it.
  const options = { workerData: { ...snapshotPricingState(), provider }, resourceLimits: { maxYoungGenerationSizeMb: 2 } }
  if (import.meta.url.endsWith('.ts')) {
    const entry = new URL('./worker.ts', import.meta.url)
    return new Worker(`import('tsx/esm/api').then(tsx => tsx.tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)}))`, {
      eval: true, ...options,
    })
  }
  return new Worker(archiveWorkerUrl(import.meta.url), options)
}

function monitor(worker: Worker): WorkerState {
  const state: WorkerState = { worker, close: () => undefined }
  const fail = (error: Error) => {
    if (state.error) return
    state.error = error
    state.pending?.(error)
  }
  const onError = (error: Error) => fail(error)
  const onExit = (code: number) => fail(new Error(`archive worker exited before completing its batch (code ${code})`))
  const onMessage = (message: WorkerReply) => state.pending?.(message)
  worker.on('message', onMessage)
  worker.on('error', onError)
  worker.on('exit', onExit)
  state.close = () => {
    worker.off('message', onMessage)
    worker.off('error', onError)
    worker.off('exit', onExit)
  }
  return state
}

function submit(state: WorkerState, batch: Window[]): Promise<WorkerReply | Error> {
  const { worker } = state
  return new Promise(resolve => {
    let settled = false
    const finish = (result: WorkerReply | Error) => {
      if (settled) return
      settled = true
      if (state.pending === finish) state.pending = undefined
      resolve(result)
    }
    state.pending = finish
    if (state.error) {
      finish(state.error)
      return
    }
    try {
      worker.postMessage(batch)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export async function* pipeline(files: Source[], bytes: number, adapter: JsonlAdapter = defaultAdapter,
  workerLimit?: number): AsyncGenerator<{ window: Window; result: ReadResult }> {
  const memoryLimit = Math.floor(process.availableMemory() / (256 * 1024 * 1024))
  // Reserve the maximum wire size before dispatch. Oversized responses are
  // rebuilt synchronously at the head instead of waiting in the reorder queue.
  const queueBytes = 64 * 1024 * 1024
  const count = Math.min(Math.floor(queueBytes / RESULT_BYTES), workerLimit ?? availableParallelism() - 1,
    memoryLimit, Math.floor(bytes / (8 * 1024 * 1024)))
  const work = batches(files)
  if (count < 2 || !adapters.includes(adapter)) {
    for (const batch of work) {
      for (const window of batch) yield { window, result: readFrame(window, false, adapter) }
    }
    return
  }

  const workers: WorkerState[] = []
  const queue: { worker: WorkerState; batch: Window[]; result: Promise<WorkerReply | Error> }[] = []
  function schedule(worker: WorkerState) {
    const next = work.next()
    if (!next.done) queue.push({ worker, batch: next.value, result: submit(worker, next.value) })
  }
  try {
    for (let i = 0; i < count; i++) {
      const worker = monitor(startWorker(adapter.provider))
      workers.push(worker)
      schedule(worker)
    }
    while (queue.length) {
      const task = queue.shift()!
      const reply = await task.result
      if (reply instanceof Error) throw reply
      schedule(task.worker)
      if ('kind' in reply) {
        for (const window of task.batch) yield { window, result: readFrame(window, false, adapter) }
        continue
      }
      const results: (ReadResult | RetryResult)[] = deserialize(reply.data)
      for (const [index, window] of task.batch.entries()) {
        const result = results[index]
        if (!result) throw new Error(`archive worker returned no result for window ${window.start}`)
        const resolved: ReadResult = 'kind' in result ? readFrame(window, false, adapter) : result
        yield { window, result: resolved }
      }
    }
  } finally {
    await Promise.all(workers.map(worker => worker.worker.terminate()))
    for (const worker of workers) worker.close()
  }
}
