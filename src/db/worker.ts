import { accessSync, constants, existsSync, statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { getHeapStatistics, setFlagsFromString } from 'node:v8'

import { getConfigFilePath, readConfig } from '../config.js'
import { collectGarbage, localDateKey } from '../serve.js'
import { onceLetIn } from '../held-places.js'
import { clearSessionCache } from '../parser.js'
import { closeDbWriter, database, isDamaged, refuseNewerOwner, withPublication } from './connection.js'
import { count, flushCounts } from './counts.js'
import { RecentLogs } from './file-pass.js'
import { CacheLockLostError, ENDS, type End } from './ends.js'
import { fullPassElsewhere, KEEPS_PAGES, PassDiedError } from './full-pass.js'
import { filled } from './first-fill.js'
import { hearing } from './hearing.js'
import { logsServerGone } from './heavy.js'
import { databasePath } from './home.js'
import { lookAtPlaces, type Inputs } from './inputs.js'
import { onNetworkDrive, UNKNOWN } from './network-drive.js'
import { NewerOwnerError } from './owner.js'
import { changedSettings, OutOfStepError, refreshUsageDatabase, snapshotKey, type WorkerBaseline } from './refresh.js'
import { watchInputs } from './watch.js'
import { fullPassPause, linePacing } from './refresh-pacing.js'
import { rescueKept } from './rescue.js'
import { ALL, askedToGo, workerNote } from './route-note.js'
import { databaseOff, ENDS_WITHIN_MS, noteWorker, setAsideDamaged } from './switch.js'
import { askAgain } from './unanswered.js'
import { acquireWorkerLock } from './worker-lock.js'

function watchOptions(tokens: string[]) {
  let once = false
  let safetyMs = 60_000
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === '--once') once = true
    else if (token === '--safety-ms') {
      safetyMs = Number(tokens[++i])
      if (!Number.isSafeInteger(safetyMs) || safetyMs < 250 || safetyMs > 86_400_000) {
        throw new Error('Expected --safety-ms between 250 and 86400000')
      }
    } else throw new Error('Expected db watch [--once] [--safety-ms N]')
  }
  return { once, safetyMs }
}

// Looking at every file leaves up to 0.4 GB of garbage in a process that only waits then, and nothing collects it while it
// waits. The pages of a collection go back with the next one.
const GARBAGE = 64 * 1024 * 1024
const heapSize = () => getHeapStatistics().total_heap_size
let giving: NodeJS.Timeout | undefined
/** What the heap takes when everything in it is in use. */
let inUse = 0
function giveBack(times = 5) {
  if (KEEPS_PAGES) setFlagsFromString('--memory-pool-timeout=0')
  clearInterval(giving)
  const timer = giving = setInterval(() => {
    if (!--times) {
      clearInterval(timer)
      giving = undefined
    }
    void collectGarbage().then(() => { inUse = heapSize() })
  }, 1000)
  timer.unref()
}

type Configure = () => Promise<string>
type Stop = { end: End; event: string; fields?: Record<string, unknown> }

/** This share of the logs' size has to be free before a first fill starts. The filled file takes up to 6%, and until it is written
 * out its log of writes holds as much again. */
const FREE_SHARE = 0.13
const LIVED_MS = 10 * 60_000
/** This many failures in a row it takes for something that passes: they are waited out for 5 seconds, a minute and an hour. */
const PATIENT = 3

function noSpace(error: unknown): boolean {
  const { errcode, code } = error as { errcode?: number; code?: string }
  return errcode !== undefined && (errcode & 0xff) === 13 || code === 'ENOSPC' || code === 'EDQUOT'
}

function mayNotWrite(error: unknown): boolean {
  const { errcode, code } = error as { errcode?: number; code?: string }
  if (!(errcode !== undefined && [8, 14].includes(errcode & 0xff)) && !['EACCES', 'EPERM', 'EROFS'].includes(code ?? '')) return false
  const file = databasePath()
  try {
    // The nearest folder that is there: the one of the database is made in it.
    let folder = dirname(file)
    while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder)
    accessSync(folder, constants.W_OK)
    if (existsSync(file)) accessSync(file, constants.W_OK)
    return false
  } catch { return true }
}

/** Why this worker cannot go on. Undefined for what another try can mend. */
function stopFor(error: unknown): Stop | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof NewerOwnerError) return { end: ENDS.never, event: 'newer-owner', fields: { owner: error.owner ?? null, message } }
  if (/Not a CodeBurn usage database|Refusing a link/.test(message)) return { end: ENDS.never, event: 'not-ours', fields: { message } }
  if (mayNotWrite(error)) return { end: ENDS.never, event: 'read-only', fields: { message } }
  // Not a failure that goes away. Whoever started this worker starts a new one, which sees what is now.
  if (error instanceof OutOfStepError) return { end: ENDS.later, event: 'out-of-step', fields: { message } }
  return undefined
}

/** The space a first fill needs and does not have. */
function missingSpace(inputs: Inputs | undefined): Stop | undefined {
  let bytes = 0
  for (const { files } of inputs?.values() ?? []) for (const stamp of files.values()) bytes += Number(stamp.split(' ')[0]!.split(':')[4]) || 0
  const needed = Math.ceil(bytes * FREE_SHARE)
  const { bavail, bsize } = statfsSync(dirname(databasePath()))
  return bavail * bsize < needed ? { end: ENDS.later, event: 'no-space', fields: { free: bavail * bsize, needed } } : undefined
}

/**
 * The watcher stays armed during a refresh. Events set a single dirty bit.
 * They cannot start overlapping parses or get lost between the end of one
 * refresh and the next wait. Only the elected process writes.
 */
export async function watchDatabase(tokens: string[], configure: Configure) {
  // A forked host can close its IPC channel while the CLI is still loading.
  // Standalone processes have no channel and leave connected undefined.
  const alone = () => process.connected === false
  if (alone()) return
  const { once, safetyMs } = watchOptions(tokens)
  const write = process.stdout.write.bind(process.stdout)
  const emit = (event: string, fields: Record<string, unknown> = {}) =>
    write(JSON.stringify({ event, ...fields }) + '\n')
  // One line, and to the program that started this one the reason in the exit code.
  const say = ({ end, event, fields }: Stop) => {
    emit(event, fields)
    if (process.send) process.exitCode = end
    else if (event === 'out-of-step') process.exitCode = 1
  }
  if (!once && databaseOff(await readConfig())) return say({ end: ENDS.switched, event: 'switched-off' })
  const drive = onNetworkDrive(databasePath())
  if (drive) return say({ end: drive === UNKNOWN ? ENDS.later : ENDS.never, event: 'network-drive', fields: { drive } })
  let lock: ReturnType<typeof acquireWorkerLock>
  try {
    // Before the lock, which the worker of the newer CodeBurn may be asking for.
    refuseNewerOwner()
    lock = acquireWorkerLock(databasePath())
  } catch (error) {
    const stop = stopFor(error) ?? (noSpace(error) ? { end: ENDS.later, event: 'no-space' } : undefined)
    if (!stop || once) throw error
    return say(stop)
  }
  if (!lock) return say({ end: ENDS.busy, event: 'busy' })
  let active = false
  let placesDue = false
  onceLetIn(() => { placesDue = true })
  let updated = false
  let stopped = false
  let ending: Stop | undefined
  let dirty = true
  let wake: (() => void) | undefined
  let watcher: Awaited<ReturnType<typeof watchInputs>> | undefined
  let monitor: NodeJS.Timeout | undefined
  let ear: ReturnType<typeof hearing> | undefined
  const pace = linePacing(safetyMs)
  let pause: NodeJS.Timeout | undefined
  let later: NodeJS.Timeout | undefined
  function defer(ms: number) {
    pause = setTimeout(() => { pause = undefined; wake?.() }, ms)
  }
  const stopping = new AbortController()
  const note = once ? undefined : workerNote(() => watcher?.allTold() ?? false, () => watcher?.seenUpTo())
  note?.passes(!filled())
  const recent = new RecentLogs()
  /** For the process of a full pass. */
  let waits = false
  const baseline: WorkerBaseline = { recent, elsewhere: async () => {
    giveBack()
    waits = true
    note?.passes(true)
    try {
      await logsServerGone(() => stopped)
      return await fullPassElsewhere(stopping.signal, !filled())
    } finally {
      waits = false
      // The servers wait for the first update to be over, not only for the pass in it.
      note?.passes(!updated)
    }
  } }
  const request = () => {
    dirty = true
    if (!pause) wake?.()
  }
  let late: NodeJS.Timeout | undefined
  const stop = () => {
    if (process.send) process.exitCode = ENDS.later
    stopped = true
    stopping.abort()
    wake?.()
    // A drive that does not answer holds this process up, and with it the lock every other worker needs. The ordinary end of a
    // process waits for such a drive too.
    if (process.send) late ??= setTimeout(() => process.kill(process.pid, 'SIGKILL'), ENDS_WITHIN_MS).unref()
  }
  const giveUp = (reason: Stop) => {
    if (stopped) return
    ending = reason
    stop()
  }
  let settings: string | undefined
  /** `codeburn database off` leaves the worker no time to write anything more. */
  const lookAtSwitch = async () => {
    const info = statSync(getConfigFilePath(), { bigint: true, throwIfNoEntry: false })
    const now = info ? `${info.mtimeNs} ${info.ino} ${info.size}` : ''
    if (now === settings) return
    settings = now
    if (databaseOff(await readConfig())) giveUp({ end: ENDS.switched, event: 'switched-off' })
  }
  let ready = false
  let failures = 0
  /** It ends without an error, which would be lost otherwise. */
  let well = false
  /** Before the first update of this worker. */
  const prepare = (db: ReturnType<typeof database>) => {
    if (ready) return
    // After an hour it goes on without a file that still cannot be read.
    const kept = rescueKept(db, once || failures < PATIENT)
    if (kept) emit('kept-sessions', kept)
    const missing = once || db.prepare("SELECT 1 FROM state WHERE key = 'snapshot:counts'").get() ? undefined : missingSpace(watcher?.inputs())
    if (missing) giveUp(missing)
    ready = !missing
  }
  let replaced = false
  /** A file that is damaged, or was made by other table text, is put aside once and a new one takes its place. Returns whether it did. */
  const replace = (error: unknown): boolean => {
    if (replaced || once || !/malformed|not a database|Unrecognized or incomplete/i.test(String(error)) || !isDamaged()) return false
    closeDbWriter()
    const file = setAsideDamaged(error)
    if (!file) return false
    replaced = true
    ready = false
    emit('set-aside', { file })
    return true
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.once('disconnect', stop)
  // It ended while this process was not listening yet.
  if (alone()) stop()
  try {
    emit('started')
    if (!once) {
      // Watch limits are common on large machines. A lost watch is not
      // itself a data change. Keep the independent safety scan running.
      let warned = false
      watcher = await watchInputs(change => {
        note?.changed(change)
        if (change.full) void lookAtSwitch().catch(() => {})
        request()
      }, {
        safetyMs,
        onError() {
          if (!warned) emit('watch-warning')
          warned = true
        },
      })
      // A CodeBurn from before there was one writer can clear readiness
      // without a new filesystem event. Repair that case and advance
      // date-relative reports across midnight without scanning logs.
      let day = localDateKey()
      const began = performance.now()
      let listened = began
      ear = hearing(dirname(databasePath()), deaf => {
        emit(deaf ? 'hears-nothing' : 'hears-again')
        watcher?.setDeaf(deaf)
      })
      let looked = began
      let asked = began
      let lived = false
      let gone = 0
      monitor = setInterval(() => {
        // The note is written at most this often while nothing changes.
        if (performance.now() - listened > 4500) {
          listened = performance.now()
          ear!.round(note!.writes())
        }
        note?.look()
        void lookAtSwitch().catch(() => {})
        // An update or an uninstall took the program away. A new one starts what belongs to it.
        gone = existsSync(process.argv[1]!) ? 0 : gone + 1
        if (gone > 1) giveUp({ end: ENDS.later, event: 'program-gone' })
        // The folder was deleted, or a program that copies files put another one there. A second worker would not know of this one.
        if (!lock.stands()) giveUp({ end: ENDS.later, event: 'lock-gone' })
        const newer = askedToGo()
        if (newer) giveUp({ end: ENDS.later, event: 'newer-asks', fields: { version: newer } })
        if (!lived && updated && performance.now() - began > LIVED_MS) {
          lived = true
          noteWorker('lived')
        }
        // So that nothing is held a minute after a change.
        recent.drop(50_000)
        if (!giving && (waits || !active) && heapSize() > inUse + GARBAGE) giveBack(3)
        if (active || dirty || stopped) return
        try {
          const today = localDateKey()
          const db = database()
          const made = db.prepare("SELECT value FROM state WHERE key='snapshot:ready'").get()?.value
          // No event tells of a new remote or a folder that is gone.
          if (placesDue || performance.now() - looked >= safetyMs) {
            placesDue = false
            looked = performance.now()
            baseline.folders = lookAtPlaces(db)
            if (!baseline.folders) {
              note?.waits('folders')
              request()
            }
          }
          if (today !== day || made !== snapshotKey(db)) request()
          day = today
          if (performance.now() - asked >= 60 * safetyMs) {
            asked = performance.now()
            void askAgain(db, () => !active && !dirty && !stopped).then(again => {
              if (!again) return
              // It wrote its mark over the connection of the worker, whose own writes `data_version` does not tell.
              baseline.stored = undefined
              request()
            }).catch(() => {})
          }
        } catch { request() }
      }, Math.min(safetyMs, 5000))
    }
    // After the third failure in a row an hour.
    const delays = [safetyMs / 12, safetyMs]
    while (!stopped) {
      while (!stopped && (!dirty || pause)) await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
      if (stopped) break
      dirty = false
      active = true
      const start = performance.now()
      note?.begins()
      if (failures && !updated) note?.passes(!filled())
      emit('refreshing')
      try {
        const config = await configure()
        prepare(database())
        if (stopped) break
        const other = changedSettings(database())
        const result = await withPublication(database(), async () => {
          const result = await refreshUsageDatabase(config, once ? undefined : baseline, watcher?.inputs())
          clearSessionCache()
          if (stopped) throw new Error('Stopped before SQLite publication')
          return result
        })
        if (stopped) break
        const elapsedMs = Math.round(performance.now() - start)
        // Single logs are read right after a full pass. Only the next full pass waits.
        if (result.pass === 'all') baseline.fullPass = { why: result.why, next: performance.now() + fullPassPause(elapsedMs, safetyMs) }
        const pauseMs = result.pass === 'all' ? 0 : pace(elapsedMs, result.pass !== 'none')
        const waitMs = 'waitMs' in result && result.waitMs || 0
        emit('ready', { pauseMs, ...result, elapsedMs, pending: dirty || waitMs > 0 })
        if (!updated) note?.passes(false)
        note?.updated(waitMs <= 0 ? [] : result.pass !== 'all' && 'why' in result && result.why || [ALL])
        failures = 0
        updated = true
        if (result.pass === 'all') {
          // Another program read the logs, and only a look of this one tells the servers that macOS holds back a folder.
          placesDue = true
          noteWorker('worked')
          for (const setting of other) count(`rebuild.${setting}`)
        }
        if (once) break
        // No database lock is held during the pause. The watcher still
        // unions every pending provider, and shutdown wakes immediately.
        if (pauseMs) defer(pauseMs)
        clearTimeout(later)
        if (waitMs) later = setTimeout(request, waitMs)
      } catch (error) {
        if (once) throw error
        if (stopped) break
        // A newer CodeBurn took the file while this worker ran, or it may not be written any more.
        const reason = stopFor(error)
        if (reason) {
          giveUp(reason)
          break
        }
        if (error instanceof PassDiedError && !noteWorker('pass died')) {
          giveUp({ end: ENDS.switched, event: 'given-up', fields: { message: error.message } })
          break
        }
        // Never announce a partial generation as ready. The next complete
        // discovery repairs interrupted work using the writer's checkpoints.
        recent.drop()
        closeDbWriter()
        clearSessionCache()
        dirty = true
        // Of a new file nothing may be there yet, not even the kept sessions.
        ready = false
        if (replace(error)) continue
        note?.passes(false)
        // Another program had the session cache. That is no failure of this one.
        const held = error instanceof CacheLockLostError
        const delayMs = Math.round(held ? delays[0]! : delays[failures++] ?? 60 * safetyMs)
        emit('retry', { delayMs, ...(held ? { held } : {}), message: error instanceof Error ? error.message : String(error) })
        defer(delayMs)
      } finally {
        active = false
      }
    }
    well = true
  } finally {
    clearTimeout(late)
    if (monitor) clearInterval(monitor)
    clearTimeout(pause)
    clearTimeout(later)
    flushCounts(true)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    process.off('disconnect', stop)
    closeDbWriter()
    // Whoever waits for the end of this worker looks for the note. The next worker writes its own.
    note?.end()
    lock.release()
    if (ending) say(ending)
    emit('stopped')
    // Everything is closed but the watches of folders. While many files change, macOS takes seconds for each of these, and
    // nothing for them at the end of a process.
    if (process.send && well) process.exit()
    ear?.close()
    watcher?.close()
  }
}
