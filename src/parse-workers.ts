import { availableParallelism, totalmem } from 'os'
import { sep } from 'path'
import { MessageChannel, Worker, type MessagePort } from 'worker_threads'
import { billedCallsOf, type BilledCall } from './claude-background.js'
import { loadCodexParentReplayIndex } from './codex-fork-replay.js'
import { snapshotPricingState } from './models.js'
import type { ClaudeFileParse, NotedAs } from './parser.js'
import type { SessionSource } from './providers/types.js'

// A worker holds one file's entries plus its serialized result, which is what this
// budget is for; the parent keeps the results anyway. A flat 256 MB was measured
// wrong on Codex: a 260 MB rollout peaks near 430 MB per worker and scales linearly
// with the pool. So derive it from the
// average pending file instead, floored at the small-transcript figure and capped
// at 1 GB. Going over the budget is what turns a parallel parse into a swapping one.
const MIN_PER_WORKER_RSS_BYTES = 256 * 1024 * 1024
const MAX_PER_WORKER_RSS_BYTES = 1024 * 1024 * 1024
const PER_WORKER_RSS_OVERHEAD_BYTES = 128 * 1024 * 1024
const MEMORY_BUDGET_CAP_BYTES = 2 * 1024 * 1024 * 1024
const MIN_AVAILABLE_BYTES = 4 * 1024 * 1024 * 1024
const MIN_FILES_PER_WORKER = 50
const MIN_BYTES_PER_WORKER = 200 * 1024 * 1024
// Below this a parse is warm/incremental and the thread startup + result transfer
// costs more than the parallelism buys. Bytes, not file count: 250 pending files
// holding under a megabyte between them spawn threads that make the run ~5%
// SLOWER, and the file count only starts paying for itself around 400.
const MIN_PENDING_BYTES = 200 * 1024 * 1024

/// Half of the computer is for the programs people work in. The main thread works as
/// hard as the others, so it counts as one of the other half.
const threadsFor = (cores: number): number => Math.max(1, Math.floor(cores / 2) - 1)

let mostWorkers = Infinity

/// Runs `fn` with fewer threads than usual, for reading that nobody waits for.
export async function withParseWorkers<T>(most: number, fn: () => Promise<T>): Promise<T> {
  const outer = mostWorkers
  mostWorkers = most
  try {
    return await fn()
  } finally {
    mostWorkers = outer
  }
}

export type ParseWorkerDecision = { workers: number; reason: string }

export type SystemCapacity = { cores: number; availableBytes: number }

// `process.availableMemory()` respects a container's cgroup / rlimit, which is the
// case this gate exists for; where it is absent it falls back to total RAM. Free
// memory is deliberately NOT used: on macOS `os.freemem()` counts free pages, not
// available memory, and reads as a few hundred MB on an idle 128 GB machine — a
// gate built on it turns the feature on and off at random.
function currentSystemCapacity(): SystemCapacity {
  return {
    cores: availableParallelism(),
    availableBytes: typeof process.availableMemory === 'function' ? process.availableMemory() : totalmem(),
  }
}

/// Decide how many parse worker threads a pending workload earns. Returning 0
/// means "parse serially" — the only behaviour before this existed, and still
/// the behaviour for every warm run, every small corpus, and every low-spec box.
export function decideParseWorkers(
  pending: { files: number; bytes: number },
  sys: SystemCapacity = currentSystemCapacity(),
  env: NodeJS.ProcessEnv = process.env,
): ParseWorkerDecision {
  // Every reason carries the full decision input, so a support log line explains
  // itself without a second run.
  const inputs = `${sys.cores} cores, ${Math.round(sys.availableBytes / 1e9 * 10) / 10} GB available, ${pending.files} pending files / ${Math.round(pending.bytes / 1e6)} MB`

  const override = env['CODEBURN_PARSE_WORKERS']
  if (override !== undefined && override !== '') {
    const n = Number(override)
    if (!Number.isFinite(n) || n < 0) return { workers: 0, reason: `invalid CODEBURN_PARSE_WORKERS=${override}` }
    const capped = Math.min(Math.floor(n), sys.cores)
    return { workers: capped, reason: `${capped === 0 ? 'forced serial' : 'forced'} by CODEBURN_PARSE_WORKERS=${override}; ${inputs}` }
  }

  // Workload gates first, so a warm run's log line says "warm", not whatever the
  // machine happened to look like at that moment.
  if (pending.bytes < MIN_PENDING_BYTES) return { workers: 0, reason: `below ${Math.round(MIN_PENDING_BYTES / 1e6)} MB pending; ${inputs}` }
  if (sys.cores <= 2) return { workers: 0, reason: `too few cores; ${inputs}` }
  if (sys.availableBytes < MIN_AVAILABLE_BYTES) return { workers: 0, reason: `below ${Math.round(MIN_AVAILABLE_BYTES / 1e9)} GB available memory; ${inputs}` }

  const memoryBudget = Math.min(0.25 * sys.availableBytes, MEMORY_BUDGET_CAP_BYTES)
  const perWorker = Math.min(
    MAX_PER_WORKER_RSS_BYTES,
    Math.max(MIN_PER_WORKER_RSS_BYTES, 2 * (pending.bytes / Math.max(1, pending.files)) + PER_WORKER_RSS_OVERHEAD_BYTES),
  )
  // Files and bytes each earn threads on their own: a few hundred huge rollouts
  // are as parallelisable as a few thousand small transcripts, and gating the
  // count on files alone would hand a 6 GB / 60-file workload a single thread.
  const workers = Math.min(
    mostWorkers,
    threadsFor(sys.cores),
    Math.floor(memoryBudget / perWorker),
    Math.max(
      Math.floor(pending.files / MIN_FILES_PER_WORKER),
      Math.floor(pending.bytes / MIN_BYTES_PER_WORKER),
    ),
  )
  return { workers, reason: inputs }
}

// In dist the entry is the bundled sibling of this module and a worker can load
// it directly. Running from source (tsx, vitest) the entry is TypeScript, and a
// worker thread inherits none of the parent's loader hooks — so register tsx's
// inside the thread before importing. tsx is a devDependency, which is exactly
// the only situation where the entry can be a .ts file at all.
function workerBootstrap(entryUrl: string): { source: string | URL; eval: boolean } {
  if (!entryUrl.endsWith('.ts')) return { source: new URL(entryUrl), eval: false }
  return {
    eval: true,
    // Chained, not awaited: the eval scope is CommonJS, and a top-level await of
    // the entry re-enters it as a require(esm) cycle.
    source: `
process.noDeprecation = true
import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(entryUrl)}) })
`,
  }
}

function workerEntryUrl(): string {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  return new URL(`./parse-worker${ext}`, import.meta.url).href
}

/// One whole-file parse for a worker to run. Both kinds carry exactly what the
/// serial per-file parse takes, so the worker can run that same function.
export type ParseJob =
  | { kind: 'claude'; filePath: string; noted?: NotedAs }
  | { kind: 'codex'; source: SessionSource }

export type ParseWorkerResult<T> =
  /// `size` is how many characters it came as.
  | { ok: true; parsed: T | null; size: number }
  | { ok: false; error: string }

export type ClaudeWorkerParse = ClaudeFileParse & { msgIds: string[]; path: string }

/// Hears how many bytes of a file were read since the last time, while it is parsed.
type Heard = (bytes: number) => void
type Task = { job: ParseJob; read?: Heard; resolve: (r: ParseWorkerResult<unknown>) => void }

/// `read` comes in between, everything else ends the job.
export type WorkerMessage = { json?: string | null; error?: string; read?: number }

/// What a worker asks the parent thread for, because the parent has it already or reads it once for all of them.
export type ParentQuestion =
  | { about: 'codex-replay'; args: Parameters<typeof loadCodexParentReplayIndex> }
  | { about: 'subagent-calls'; filePaths: string[] }
export type ParentRequest = { id: number; question: ParentQuestion }
export type ParentReply = { id: number; answer?: unknown; error?: string }

/// The folder of the session a subagent's transcript lies in: `<session>/subagents/**/agent-x.jsonl` is filed beside `<session>.jsonl`.
export function sessionFolderOf(filePath: string): string | undefined {
  const at = filePath.lastIndexOf(`${sep}subagents${sep}`)
  return at < 0 ? undefined : filePath.slice(0, at)
}

/// The order to parse files in, as indexes: a session's subagents before the session, whose parse asks for their calls.
export function subagentsFirst(filePaths: readonly string[]): number[] {
  const subagents = new Map<string, number[]>()
  for (const [i, filePath] of filePaths.entries()) {
    const folder = sessionFolderOf(filePath)
    if (!folder) continue
    const session = `${folder}.jsonl`, mine = subagents.get(session)
    if (mine) mine.push(i)
    else subagents.set(session, [i])
  }
  return [...new Set(filePaths.flatMap((filePath, i) => [...subagents.get(filePath) ?? [], i]))]
}

export class ParseWorkerPool {
  private readonly workers: Worker[] = []
  private readonly idle: Worker[] = []
  private readonly inflight = new Map<Worker, Task>()
  private readonly queue: Task[] = []
  private readonly answerPorts: MessagePort[] = []
  private readonly subagentParses = new Map<string, Promise<ParseWorkerResult<ClaudeWorkerParse>>>()
  private closed = false

  constructor(size: number) {
    const boot = workerBootstrap(workerEntryUrl())
    const workerData = { pricing: snapshotPricingState() }
    try {
      for (let i = 0; i < size; i++) {
        const { port1, port2 } = new MessageChannel()
        this.answerOn(port1)
        this.answerPorts.push(port1)
        const worker = new Worker(boot.source, { eval: boot.eval, workerData: { ...workerData, parentAnswers: port2 }, transferList: [port2] })
        worker.on('message', (msg: WorkerMessage) => msg.read === undefined ? this.settle(worker, msg) : this.inflight.get(worker)?.read?.(msg.read))
        worker.on('error', (err: Error) => this.settle(worker, { error: err.message }, true))
        worker.on('exit', () => this.drop(worker))
        this.workers.push(worker)
        this.idle.push(worker)
      }
    } catch (err) {
      for (const w of this.workers) void w.terminate()
      for (const p of this.answerPorts) p.close()
      this.workers.length = 0
      this.idle.length = 0
      throw err
    }
  }

  get size(): number {
    return this.workers.length
  }

  /// Parse one file off-thread. Never rejects: a worker-side failure (or a dead
  /// pool) comes back as `ok: false` so the caller can fall back to an in-process
  /// parse and never lose a file to a crashed thread.
  submit<T>(job: ParseJob, read?: Heard): Promise<ParseWorkerResult<T>> {
    const result = new Promise<ParseWorkerResult<T>>((resolve) => {
      if (this.closed || this.workers.length === 0) {
        resolve({ ok: false, error: 'parse worker pool unavailable' })
        return
      }
      this.queue.push({ job, read, resolve: resolve as (r: ParseWorkerResult<unknown>) => void })
      this.pump()
    })
    if (job.kind === 'claude' && sessionFolderOf(job.filePath)) {
      this.subagentParses.set(job.filePath, result as Promise<ParseWorkerResult<unknown>> as Promise<ParseWorkerResult<ClaudeWorkerParse>>)
    }
    return result
  }

  private answerOn(port: MessagePort): void {
    port.on('message', ({ id, question }: ParentRequest) => {
      const answer = question.about === 'codex-replay' ? loadCodexParentReplayIndex(...question.args) : this.subagentCalls(question.filePaths)
      answer.then(
        answer => port.postMessage({ id, answer } satisfies ParentReply),
        (err: unknown) => port.postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies ParentReply),
      )
    })
    port.unref()
  }

  /// Null for a file no thread has begun: the asking thread may be the only one that could, so waiting might never end.
  private subagentCalls(filePaths: string[]): Promise<Array<BilledCall[] | null>> {
    const queued = new Set(this.queue.map(({ job }) => job.kind === 'claude' ? job.filePath : undefined))
    return Promise.all(filePaths.map(async filePath => {
      const parse = queued.has(filePath) ? undefined : this.subagentParses.get(filePath)
      this.subagentParses.delete(filePath)
      const result = await parse
      return result?.ok && result.parsed ? billedCallsOf(result.parsed.turns) : null
    }))
  }

  async close(): Promise<void> {
    this.closed = true
    const pending = [...this.queue]
    this.queue.length = 0
    for (const task of pending) task.resolve({ ok: false, error: 'parse worker pool closed' })
    await Promise.all(this.workers.map(w => w.terminate()))
    for (const p of this.answerPorts) p.close()
    this.workers.length = 0
    this.idle.length = 0
    this.inflight.clear()
  }

  private pump(): void {
    while (this.queue.length > 0 && this.idle.length > 0) {
      const worker = this.idle.pop()!
      const task = this.queue.shift()!
      this.inflight.set(worker, task)
      worker.postMessage(task.job)
    }
  }

  private settle(worker: Worker, msg: WorkerMessage, fatal = false): void {
    const task = this.inflight.get(worker)
    this.inflight.delete(worker)
    if (task) {
      if (msg.error !== undefined) task.resolve({ ok: false, error: msg.error })
      else task.resolve({ ok: true, parsed: msg.json == null ? null : JSON.parse(msg.json), size: msg.json?.length ?? 0 })
    }
    if (fatal) return
    if (!this.closed) {
      this.idle.push(worker)
      this.pump()
    }
  }

  // A thread that died takes its queue slot with it; the remaining files are
  // handed back for a serial parse rather than being lost.
  private drop(worker: Worker): void {
    const i = this.workers.indexOf(worker)
    if (i >= 0) this.workers.splice(i, 1)
    const j = this.idle.indexOf(worker)
    if (j >= 0) this.idle.splice(j, 1)
    const task = this.inflight.get(worker)
    if (task) {
      this.inflight.delete(worker)
      task.resolve({ ok: false, error: 'parse worker exited' })
    }
    if (this.workers.length === 0) {
      const pending = [...this.queue]
      this.queue.length = 0
      for (const t of pending) t.resolve({ ok: false, error: 'all parse workers exited' })
    }
  }
}

/// How many characters of parsed files may wait for a file before them. A session can be as large as thousands of others
/// together, and with fewer allowed to wait all other threads stood idle behind it.
const MOST_WAITING = 512 * 1024 * 1024

/// Yield results for `jobs` in the SAME order they were given, no matter which
/// worker finishes first. `order` is the order to parse them in, and `read`
/// hears how far each is: the bytes read since the last time, null at its end.
export async function* parseFilesInOrder<T>(
  pool: ParseWorkerPool,
  jobs: readonly ParseJob[],
  { order = [...jobs.keys()], read }: { order?: readonly number[]; read?: (job: number, bytes: number | null) => void } = {},
): AsyncGenerator<ParseWorkerResult<T>, void, void> {
  const results = new Map<number, Promise<ParseWorkerResult<T>>>()
  const sizeOf = (result: ParseWorkerResult<T>): number => result.ok ? result.size : 0
  const isStarted = new Set<number>()
  let place = 0, running = 0, waiting = 0
  const start = (job: number): void => {
    const result = pool.submit<T>(jobs[job]!, bytes => read?.(job, bytes))
    isStarted.add(job)
    results.set(job, result)
    running++
    void result.then(result => {
      running--
      waiting += sizeOf(result)
      read?.(job, null)
      goOn()
    })
  }
  // Every thread has a file to go on with, so that none waits for the next one in line.
  const goOn = (): void => {
    for (; place < order.length && running < pool.size * 2 && waiting < MOST_WAITING; place++) {
      if (!isStarted.has(order[place]!)) start(order[place]!)
    }
  }
  try {
    for (const job of jobs.keys()) {
      goOn()
      // It is needed now, however much waits for it.
      if (!isStarted.has(job)) start(job)
      const result = await results.get(job)!
      results.delete(job)
      waiting -= sizeOf(result)
      yield result
    }
  } finally {
    place = order.length
  }
}
