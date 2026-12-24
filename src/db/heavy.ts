// The three helpers that hold gigabytes for a while: a full pass of the worker, the server of the logs that the desktop app keeps beside the
// one of the database, and the check of an answer in test builds. One at a time: the full pass goes first, the check comes last.
import { readFileSync, rmSync, statSync } from 'node:fs'
import { databasePath } from './home.js'
import { writeOwn } from './own-file.js'
import { readWorkerNote } from './route-note.js'

const LOOK_MS = 1000
const TOUCH_MS = 5000
/** Reading many logs can keep a process from touching its file for that long. */
const ALIVE_MS = 60_000
/** A full pass lasts minutes. Whoever waits longer than this for another helper goes on beside it. */
const LONGEST_MS = 10 * 60_000

const file = () => databasePath() + '.logs.json'

export const fullPassRuns = (): boolean => readWorkerNote()?.pass === true

/** Whether the server of the logs holds what it read. */
export function logsServerRuns(): boolean {
  try {
    if (Date.now() - statSync(file()).mtimeMs >= ALIVE_MS) return false
    process.kill((JSON.parse(readFileSync(file(), 'utf8')) as { pid: number }).pid, 0)
    return true
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

async function until(done: () => boolean, stopped: () => boolean = () => false, beat?: () => void): Promise<void> {
  const last = performance.now() + LONGEST_MS
  for (let looks = 1; !done() && !stopped() && performance.now() < last; looks++) {
    if (looks % 10 === 0) beat?.()
    await new Promise(resolve => setTimeout(resolve, LOOK_MS))
  }
}

/** For the worker, once its note names the full pass. The check hears of it by itself. */
export const logsServerGone = (stopped: () => boolean): Promise<void> => until(() => !logsServerRuns(), stopped)

/** For the server of the logs. `idle`: whether nobody waits for an answer. `leave`: ends it, for a full pass that is due. */
export function besideDatabase(idle: () => boolean, leave: () => void) {
  let timer: NodeJS.Timeout | undefined
  let touched = 0
  const mark = () => {
    touched = Date.now()
    try { writeOwn(file(), JSON.stringify({ pid: process.pid })) } catch { /* The others do not wait then. */ }
  }
  const unmark = () => { try { rmSync(file(), { force: true }) } catch { /* It grows old. */ } }
  return {
    /** Before the first log is read. A question somebody looks at does not wait for a full pass, a scan does. */
    async enter(scan: boolean, beat: () => void): Promise<void> {
      if (timer) return
      for (const last = performance.now() + LONGEST_MS; ;) {
        mark()
        // Both sides say so first and look then, so that one of them sees the other.
        if (!scan || !fullPassRuns() || performance.now() >= last) break
        unmark()
        await until(() => !fullPassRuns(), undefined, beat)
      }
      timer = setInterval(() => {
        if (Date.now() - touched >= TOUCH_MS) mark()
        if (idle() && fullPassRuns()) leave()
      }, LOOK_MS).unref()
    },
    end() {
      if (timer) unmark()
      clearInterval(timer)
    },
  }
}
