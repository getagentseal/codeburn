// Who starts the worker: the resident server of the desktop app, the Mac menu bar and VS Code. Each looks every few seconds whether one
// runs, so that another takes over when the program that had it is closed. A server without a worker reads all the same.
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import pkg from '../../package.json' with { type: 'json' }
import { readConfig } from '../config.js'
import { getVercelGatewayApiKey } from '../providers/vercel-gateway.js'
import { isColdCacheOnDisk } from '../session-cache.js'
import { isSqliteAvailable } from '../sqlite.js'
import { DB_VERSION, openReadDatabase } from './connection.js'
import { ENDS } from './ends.js'
import { fullPassRuns } from './heavy.js'
import { databasePath } from './home.js'
import { logFolders } from './log-folders.js'
import { onNetworkDrive } from './network-drive.js'
import { compareAppVersions } from './owner.js'
import { changedSettings } from './refresh.js'
import { ALL, askForDay, askForPlace, readWorkerNote, runningWorker } from './route-note.js'
import { databaseOff, noteWorker, workerGivenUp } from './switch.js'

const LOOK_MS = 5000
/** In looks. A worker that ran for ten minutes starts the waits over. */
const LIVED = 120
/** In looks, how long to wait after an end, twice as long after each of its kind in a row, and never longer than the second: 5 seconds to a
 * minute, a minute to an hour, half a minute to an hour. */
const WAITS = { busy: [1, 12], later: [12, 720], died: [6, 720] } as const
const WORKER_HEAP_MB = 2048
const EARLY_LOOK_MS = 50
const DAY_MS = 86_400_000

type Told = { filled: boolean; ours: boolean; other: boolean }

/** What the file says of itself. One that cannot be opened is the worker's to look at. `other`: this CodeBurn counts or prices in
 * another way than the one that made it, so its answers do not come from there. */
function told(): Told {
  let db: ReturnType<typeof openReadDatabase> | undefined
  try {
    db = openReadDatabase(undefined, 200)
    const state = (key: string) => db!.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']
    const folders = state('snapshot:folders')
    // A program started with other folders in its environment would put its logs in place of these. When the user has really moved
    // them, no program comes with the old ones any more, and after a day this one takes over.
    const ours = folders === undefined || folders === logFolders() || Date.now() - Date.parse(String(state('snapshot:asOf'))) > DAY_MS
    const other = db.prepare('PRAGMA user_version').get()!['user_version'] !== DB_VERSION || changedSettings(db).some(name => name === 'version' || name === 'price')
    return { filled: state('snapshot:counts') !== undefined, ours, other }
  } catch { return { filled: false, ours: true, other: false } } finally { db?.close() }
}

async function mayStart(launcher: string): Promise<Told | undefined> {
  const running = runningWorker()
  if (running && !(running.version && compareAppVersions(pkg.version, running.version) > 0)) return undefined
  // The Gateway reader needs the days of each question. One database of all days cannot answer like it.
  if (!existsSync(launcher) || !isSqliteAvailable() || getVercelGatewayApiKey()) return undefined
  if (databaseOff(await readConfig()) || workerGivenUp() || onNetworkDrive(databasePath())) return undefined
  const file = told()
  if (!file.ours) return undefined
  if (!running) return file
  // The older one goes, and the next look finds the place free. What it keeps up to date can do as well for this one: then it stays,
  // because its own program would read the logs from then on.
  if (file.other) askForPlace()
  return undefined
}

export type WorkerHost = {
  /** When this program starts. The worker of a database that is filled takes little, so it begins at once, and the first question finds a database that is up to
   * date in place of reading the logs. Done when a worker has looked at them, or can not, or after `limitMs`. One that has to read all logs for the first
   * time begins at once too, and nobody waits here for it. */
  early(limitMs: number): Promise<void>
  /** The first full answer is given. `makeRoom`: called before the first fill, which needs the memory this process holds. */
  begin(makeRoom: () => Promise<void>): void
  /** `due`: everything has to be read once before the database answers, and that is to come or runs. `filled`: it can be asked. */
  standing(): Promise<'due' | 'filled' | undefined>
  /** Everything is read at this moment, for the first time or anew. */
  readsAll(): boolean
  /** The first fill runs or is about to, and nothing of the logs was read before it. The database has the figures sooner than this program would. */
  fills(): boolean
  /** Somebody waits for this day, YYYY-MM-DD. Said again while that is so. */
  wants(day: string): void
  end(): void
}

/** Its worker lives as long as this process, even if this one is killed: the channel between them ends with it. */
export function workerHost(launcher = process.argv[1]!, lookMs = LOOK_MS): WorkerHost {
  let timer: NodeJS.Timeout | undefined
  let child: ChildProcess | undefined
  let ended = false
  let looking = false
  let next = 0
  let last: keyof typeof WAITS | undefined
  let inARow = 0
  let cold = false

  function wait(kind: keyof typeof WAITS) {
    inARow = last === kind ? inARow + 1 : 0
    last = kind
    const [first, most] = WAITS[kind]
    next = performance.now() + (Math.min(most, first * 2 ** Math.min(inARow, 20)) - 0.5) * lookMs
  }

  function start() {
    const began = performance.now()
    let over = false
    const ends = (code: number | null) => {
      if (over) return
      over = true
      child = undefined
      if (ended) return
      if (performance.now() - began > LIVED * lookMs) last = undefined
      if (code === ENDS.never) return clearInterval(timer)
      if (code === ENDS.switched) return
      if (code !== ENDS.busy && code !== ENDS.later) noteWorker('died')
      wait(code === ENDS.busy ? 'busy' : code === ENDS.later ? 'later' : 'died')
    }
    try {
      child = fork(launcher, ['db', 'watch'], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [...process.execArgv, `--max-old-space-size=${WORKER_HEAP_MB}`],
        // The last one is for macOS, as for the process of a full pass (`full-pass.ts`).
        env: { ...process.env, CODEBURN_DB_BACKGROUND: '0', CODEBURN_SERVE_PROGRESSIVE: undefined, CODEBURN_SERVE_HYDRATION: undefined, MallocSpaceEfficient: '1' },
      })
      child.unref()
      child.channel?.unref()
      child.once('error', () => ends(null))
      child.once('exit', ends)
    } catch { ends(null) }
  }

  async function look(makeRoom: () => Promise<void>) {
    if (looking || child || ended || performance.now() < next) return
    looking = true
    try {
      const file = await mayStart(launcher)
      if (file && !file.filled) await makeRoom()
      if (file && !ended) start()
    } catch { /* The next look finds out. */ } finally { looking = false }
  }

  return {
    async early(limitMs) {
      const until = performance.now() + limitMs
      if (!runningWorker()) {
        looking = true
        try {
          const file = await mayStart(launcher)
          cold = file?.filled === false && await isColdCacheOnDisk()
          if (!file || ended || !cold && (!file.filled || file.other)) return
          start()
        } catch { return } finally { looking = false }
      } else cold = !told().filled && await isColdCacheOnDisk()
      if (cold) return
      while (!ended && performance.now() < until && (child || runningWorker())) {
        const note = readWorkerNote()
        if (note?.looked && !(ALL in note.waiting)) return
        await new Promise(resolve => setTimeout(resolve, EARLY_LOOK_MS))
      }
    },
    begin(makeRoom) {
      if (timer || ended) return
      timer = setInterval(() => void look(makeRoom), lookMs)
      timer.unref()
      void look(makeRoom)
    },
    async standing() {
      if (databaseOff(await readConfig())) return undefined
      const file = told()
      if (!file.ours) return undefined
      if (file.filled && !file.other) return fullPassRuns() ? 'due' : 'filled'
      return child || runningWorker() || await mayStart(launcher) ? 'due' : undefined
    },
    readsAll: () => fullPassRuns() || child !== undefined && !told().filled,
    wants(day) {
      try { askForDay(day) } catch { /* It is read in its turn. */ }
    },
    fills() {
      if (!cold || ended) return false
      const note = readWorkerNote()
      if (!note || child && note.pid !== child.pid) return child !== undefined
      if (note.pass) return true
      // Then only its first look is still to come.
      return told().filled && (cold = !note.looked || ALL in note.waiting)
    },
    end() {
      ended = true
      clearInterval(timer)
      if (child?.connected) child.disconnect()
    },
  }
}
