import { fork } from 'node:child_process'
import { totalmem } from 'node:os'
import { CACHE_HELD, CacheLockLostError } from './ends.js'
import { allowWriting, databasePath } from './home.js'
import { acquireWorkerLock } from './worker-lock.js'

export const OF_WORKER = '--of-worker'

/** Thrown before anything is written, by an update that reads only some logs and meets what only a pass over all of them can tell. */
export class FullScanRequired extends Error {}

/** What that process did. `none`: it found every log and every setting as the last update left them. */
export type FullPassResult = 'none' | 'files' | 'all'

let worker = process.pid
/** The process whose note says how far this database is up to date: this one, or the worker it writes for. */
export const writer = (): number => worker

/** In the process of `fullPassElsewhere`: it writes in place of the worker, which holds the lock and waits for it. It ends
 * with the worker, and starts no transaction once the worker is gone, also before it hears of that. */
export function writeForWorker(): void {
  worker = process.ppid
  const lock = process.connected ? acquireWorkerLock(databasePath()) : undefined
  lock?.release()
  if (lock !== null) throw new Error(`Only a running worker starts db refresh ${OF_WORKER}`)
  process.once('disconnect', () => process.exit(1))
  process.channel?.unref()
  allowWriting(() => process.connected && process.ppid === worker)
}

// V8 lets the 2 GB this pass keeps grow to 3 GB before it collects what is no longer used. A quarter on top is enough.
// And each of the nine heaps may fill twice 16 MB with new objects before it looks which are still used: 4 MB do.
export const LIGHT = ['--heap-growing-percent=25', '--max-semi-space-size=4']
// It keeps the memory of a thread that ended for threads to come, about 2 GB after the logs are read. It takes this
// switch only at the start of a process, and an older one does not know it and would not start.
const [major, minor] = process.versions.v8.split('.').map(Number) as [number, number]
export const KEEPS_PAGES = major > 14 || (major === 14 && minor >= 6)
if (KEEPS_PAGES) LIGHT.push('--no-memory-pool-share-memory-on-teardown')

const memory = () => Math.min(totalmem(), process.constrainedMemory() || Infinity)
const GB = 1024 ** 3

/** Whether this machine gives a first fill the memory that makes it faster, 6 GB in place of 3 with the largest history. */
export const roomy = (machine = memory()): boolean => machine >= 32 * GB
const FAST = ['--max-semi-space-size=64', '--max-old-space-size=8192']

/** Of the heap alone. A small machine gives a quarter of its memory, a large one what the largest history was seen to need. */
export function heapLimitMb(machine = memory()): number {
  return Math.min(4096, Math.floor(machine / 4 / 1024 / 1024))
}

/** The process of a full pass was ended from outside or ran out of memory. It says nothing of the logs. */
export class PassDiedError extends Error {}

/** A stopped pass gets this long to remove its lock files. In the middle of a write it hears of nothing. */
const TO_END_MS = 500

/** A pass over every log holds gigabytes, and a process that stays would keep a good part of them. So the worker lets
 * another process do it, which ends with the pass. `signal` stops it, and nothing it wrote remains. The promise ends after
 * that process, because the worker gives the lock back then and somebody else may write. `first`: it fills the database. */
export function fullPassElsewhere(signal: AbortSignal, first = false): Promise<FullPassResult> {
  return new Promise((resolve, reject) => {
    let error = ''
    // V8 says so before a long list of its own calls, and only the end is kept.
    let full = false
    const fast = first && roomy()
    const child = fork(process.argv[1]!, ['db', 'refresh', OF_WORKER], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], signal, execArgv: [...process.execArgv, ...(fast ? FAST : [...LIGHT, `--max-old-space-size=${heapLimitMb()}`])],
      // For macOS, which keeps what was freed for the next allocation, here 0.4 GB. Elsewhere it means nothing.
      env: { ...process.env, MallocSpaceEfficient: fast ? undefined : '1' },
    })
    let kill: NodeJS.Timeout | undefined
    let did: FullPassResult = 'all'
    child.once('message', pass => { did = pass as FullPassResult })
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      process.stderr.write(text)
      full ||= /heap out of memory|allocation failed/i.test(error + text)
      error = (error + text).slice(-500)
    })
    child.once('error', fault => {
      if (child.pid === undefined || !signal.aborted) return reject(fault)
      kill = setTimeout(() => child.kill('SIGKILL'), TO_END_MS)
    })
    child.once('close', (code, by) => {
      clearTimeout(kill)
      if (code === 0) return resolve(did)
      const said = `The full pass ended with ${by ?? code}: ${error.trim()}`
      // V8 without memory aborts, which Windows tells by a number of its own.
      const died = by !== null || code === 134 || full
      reject(code === CACHE_HELD ? new CacheLockLostError(said) : died && !signal.aborted ? new PassDiedError(said) : new Error(said))
    })
  })
}
