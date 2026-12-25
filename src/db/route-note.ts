// What the worker tells the resident servers: which changes it knows of that are not in the database yet, and when it last looked. It
// stands in a small file beside the database, because in it every word would need the write lock and a commit.
import { readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import pkg from '../../package.json' with { type: 'json' }
import { holdsBackNow } from '../held-places.js'
import { databasePath } from './home.js'
import { compareAppVersions } from './owner.js'
import { writeOwn } from './own-file.js'
import type { InputChange } from './watch.js'

const noteFile = () => databasePath() + '.worker.json'
const newerFile = () => databasePath() + '.worker.newer'
const askedFile = () => databasePath() + '.worker.asked'
const ALIVE_MS = 60_000
/** Everything waits: a setting changed, a folder could not be listed, or the first update is not done. */
export const ALL = '*'
/** Where a session belongs changed, not what it used. */
export const PLACES = ['folders', 'repositories']
/** A question that waits is asked again every two seconds. One of a screen the user has left must not count when the next piece begins. */
const ASKED_MS = 5000
/** How often a worker that cannot say that it heard of every change touches the file, so that it still counts as running. */
const TOUCH_MS = 5000

/** Kept by the worker. The time of the file is the time of its last look. `allTold`: the worker has heard of every change up to now.
 * `seenUpTo`: the system tells it of nothing, and this is when it last began to look at every file by itself. */
export function workerNote(allTold: () => boolean, seenUpTo: () => number | undefined = () => undefined) {
  const file = noteFile()
  let waiting = new Map([[ALL, Date.now()]])
  let fresh = new Map<string, number>()
  let looked = 0
  // An update can keep this process from hearing anything. What comes then or right after it may be as old as its beginning.
  let updating = false
  let begun: number | undefined
  let written = ''
  let touched = 0
  let again: NodeJS.Timeout | undefined
  let ended = false
  let writes = 0
  let pass = false
  function save() {
    if (ended) return
    const text = JSON.stringify({ pid: process.pid, version: pkg.version, waiting: Object.fromEntries(waiting), ...(seenUpTo() !== undefined && { deaf: true }), ...(pass && { pass }), ...(holdsBackNow() && { held: true }) })
    try {
      if (text === written) utimesSync(file, new Date(looked), new Date(looked))
      else writeOwn(file, text, new Date(looked))
      written = text
      touched = Date.now()
      writes++
    } catch {
      // It grows old, and the logs answer. The next time it is written whole.
      written = ''
    }
  }
  save()
  try { rmSync(newerFile(), { force: true }) } catch { /* It grows old. */ }
  return {
    changed({ providers, full }: InputChange) {
      for (const name of full ? [...providers, ALL] : providers) this.waits(name)
    },
    waits(name: string) {
      // What is found by looking can have come at any time since the look before.
      const since = seenUpTo() !== undefined ? looked : begun ?? Date.now()
      if (!fresh.has(name)) fresh.set(name, since)
      if (waiting.has(name)) return
      waiting.set(name, since)
      save()
    },
    /** An update begins. What is told from here on may not be in it. */
    begins() {
      fresh = new Map()
      updating = true
      begun = Date.now()
    },
    /** It is in the database, but for what it left (`left`). */
    updated(left: readonly string[]) {
      const before = waiting
      updating = false
      waiting = new Map([...fresh, ...left.map(name => [name, before.get(name) ?? Date.now()] as const)])
      save()
      this.look()
    },
    /** A moment later, so that what came while this process was busy is heard first. */
    look(inMs = 250) {
      clearTimeout(again)
      again = setTimeout(() => {
        const seen = seenUpTo()
        if (seen === undefined && !allTold()) {
          if (Date.now() - touched >= TOUCH_MS) save()
          return this.look(1000)
        }
        looked = seen ?? Date.now()
        begun = updating ? looked : undefined
        save()
      }, inMs)
      again.unref()
    },
    /** A full pass is due or runs. */
    passes(now: boolean) {
      pass = now
      save()
    },
    /** How often the file was written or touched. */
    writes: () => writes,
    end() {
      ended = true
      clearTimeout(again)
      try { rmSync(file, { force: true }) } catch { /* It grows old. */ }
    },
  }
}

/** `deaf`: the system tells the worker of no change, so it looks by itself, at least once a minute. `pass`: a full pass is due or runs. `held`: macOS
 * holds back a folder until the user has answered. */
export type WorkerNote = { pid: number; looked: number; waiting: Record<string, number>; deaf?: true; pass?: true; held?: true }

function lives(pid: number): boolean {
  try { process.kill(pid, 0) } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
  return true
}

/** The worker at work, with the version of its program. Its first update can take minutes, and until then the time of its last look is
 * 0: this goes by when the file was last touched. A number of a program can be given to another one later. */
export function runningWorker(): { version?: string } | undefined {
  try {
    if (Date.now() - statSync(noteFile()).ctimeMs >= ALIVE_MS) return undefined
    const { pid, version } = JSON.parse(readFileSync(noteFile(), 'utf8')) as { pid: number; version?: string }
    return lives(pid) ? { version } : undefined
  } catch { return undefined }
}
export const workerRuns = (): boolean => runningWorker() !== undefined

/** Said by the program of a newer CodeBurn at every look, while the worker of an older one has the place. A program that was not started
 * anew since the update keeps that worker for weeks, and what it writes is not what the newer one reads. */
export const askForPlace = (): void => writeOwn(newerFile(), pkg.version)

/** The version of the CodeBurn that asks this worker for its place. */
export function askedToGo(): string | undefined {
  try {
    const version = readFileSync(newerFile(), 'utf8')
    return Date.now() - statSync(newerFile()).ctimeMs < ALIVE_MS && compareAppVersions(version, pkg.version) > 0 ? version : undefined
  } catch { return undefined }
}

/** While the first fill has not read as far back as somebody asks, said at every look: that piece is read next. */
export const askForDay = (day: string): void => writeOwn(askedFile(), day, new Date())

/** YYYY-MM-DD, undefined when nobody waits any more. */
export function askedDay(): string | undefined {
  try { return Date.now() - statSync(askedFile()).mtimeMs < ASKED_MS ? readFileSync(askedFile(), 'utf8') : undefined } catch { return undefined }
}

/** Undefined when no worker runs. Read before the database: what the note no longer names is then in what is read after it. */
export function readWorkerNote(): WorkerNote | undefined {
  try {
    const looked = statSync(noteFile()).mtimeMs
    const { pid, waiting, deaf, pass, held } = JSON.parse(readFileSync(noteFile(), 'utf8')) as WorkerNote
    return lives(pid) ? { pid, looked, waiting, ...(deaf && { deaf }), ...(pass && { pass }), ...(held && { held }) } : undefined
  } catch { return undefined }
}
