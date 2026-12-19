import { availableParallelism } from 'node:os'
import type { Worker } from 'node:worker_threads'
import { startWorker } from './pipeline.js'
import type { StatusInputsData } from './projection.js'
import type { SourceStatus, StatusFrame } from './status-derive.js'

/** Fewer sources than this are read back on the main thread: starting the workers would cost more. */
export const POOL_SOURCES = 8

/** How many workers read status inputs back; `CODEBURN_ARCHIVE_STATUS_WORKERS=0` keeps it all on the main thread. */
export function statusWorkers() {
  const text = process.env.CODEBURN_ARCHIVE_STATUS_WORKERS?.trim()
  const value = text ? Number(text) : NaN
  return Number.isInteger(value) && value >= 0 ? value : Math.max(1, Math.min(7, availableParallelism() - 1))
}

export type StatusTask = { previous?: SourceStatus['file']; frames: StatusFrame[]; start: number; offset: number }
export type StatusMessage = StatusTask & { kind: 'status'; id: number; path: string; generation: number }
export type StatusAnswer = { kind: 'status'; id: number; inputs?: StatusInputsData | null; error?: string }

type Slot = { worker: Worker; load: number; failed?: Error }

/**
 * Archive workers that read a step's frames back into status inputs, each through its own read handle on the frame
 * file. They read only; every database read and write stays with the caller.
 */
export class StatusPool {
  readonly depth: number
  private readonly slots: Slot[]
  private readonly waiting = new Map<number, { slot: Slot; resolve: (value: StatusInputsData | null | Error) => void }>()
  private next = 0

  constructor(private readonly path: string, private readonly generation: number, count = statusWorkers()) {
    this.slots = Array.from({ length: count }, () => {
      const slot: Slot = { worker: startWorker('claude'), load: 0 }
      slot.worker.on('message', (answer: StatusAnswer) => this.answer(answer))
      slot.worker.on('error', error => this.fail(slot, error))
      slot.worker.on('exit', code => this.fail(slot, new Error(`status worker exited (code ${code})`)))
      return slot
    })
    // Enough sources in flight to keep every worker busy while the caller writes the earlier ones.
    this.depth = count * 4
  }

  inputs(task: StatusTask): Promise<StatusInputsData | null | Error> {
    const slot = this.slots.filter(candidate => !candidate.failed).sort((a, b) => a.load - b.load)[0]
    if (!slot) return Promise.resolve(new Error('no status worker left'))
    const id = this.next++
    return new Promise(resolve => {
      this.waiting.set(id, { slot, resolve })
      slot.load++
      try {
        slot.worker.postMessage({ ...task, kind: 'status', id, path: this.path, generation: this.generation } satisfies StatusMessage)
      } catch (error) {
        this.settle(id, error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private settle(id: number, value: StatusInputsData | null | Error) {
    const waiting = this.waiting.get(id)
    if (!waiting) return
    this.waiting.delete(id)
    waiting.slot.load--
    waiting.resolve(value)
  }

  private answer({ id, inputs, error }: StatusAnswer) {
    this.settle(id, error !== undefined ? new Error(error) : inputs ?? null)
  }

  private fail(slot: Slot, error: Error) {
    slot.failed ??= error
    for (const [id, waiting] of [...this.waiting]) if (waiting.slot === slot) this.settle(id, slot.failed)
  }

  async close() {
    for (const slot of this.slots) slot.failed ??= new Error('status pool closed')
    await Promise.all(this.slots.map(slot => slot.worker.terminate()))
  }
}
