// How the database does on this machine: how often it answered, how often the logs did and why, how the worker fared, and what the check of
// its answers found. `codeburn doctor` shows it. It stands in a small file beside the database, because a server never writes to the
// database, and each build counts for itself.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { databasePath } from './home.js'
import { writeOwn } from './own-file.js'
import type { RouteReason } from './route-reasons.js'

/** Why a pass over every log was made although no log asked for it. */
export type Rebuild = 'price' | 'zone' | 'settings' | 'version'
export type Counter =
  | 'database' // answers from the database
  | `logs.${RouteReason}` // answers from the logs to a question the database takes, by reason
  | 'deaths' // the worker ended without being told to
  | 'stops' // it did so three times in a row and was not started again
  | `rebuild.${Rebuild}`
  | 'check.compared'
  | 'check.different' // of those compared
  | 'check.logs' // not compared: a log in the range changed meanwhile
  | 'check.kept' // not compared: the range has a session with usage from a log that is gone
  | 'check.other' // not compared for another reason

/** What a check found. It can name a model or a tool and stays on this machine. */
export type Difference = { at: string; args: string[]; where: string; logs: string; database: string }
export type Counts = { since: string; counts: Partial<Record<Counter, number>>; differences?: Difference[] }

const FLUSH_MS = 10_000
const BUILDS = 6
const DIFFERENCES = 5

const countsFile = () => databasePath() + '.counts.json'

/** Not in the file yet. */
let fresh = new Map<Counter, number>()
let found: Difference[] = []
let timer: NodeJS.Timeout | undefined

export function count(counter: Counter, times = 1): void {
  fresh.set(counter, (fresh.get(counter) ?? 0) + times)
  timer ??= setTimeout(flushCounts, FLUSH_MS).unref()
}

export function noteDifference(difference: Difference): void {
  found.push(difference)
  count('check.different')
}

/** Of every build that counted here, the last ones first. */
export function readCounts(): Record<string, Counts> {
  try {
    const all = JSON.parse(readFileSync(countsFile(), 'utf8')) as Record<string, Counts>
    return Object.fromEntries(Object.entries(all).filter(([, c]) => typeof c?.since === 'string' && c.counts).sort(([, a], [, b]) => a.since < b.since ? 1 : -1))
  } catch { return {} }
}

/** Several programs count into one file. Whoever finds it taken keeps what it has for the next time. */
function alone(work: () => void): boolean {
  const lock = countsFile() + '.lock'
  try {
    const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
    if (age > 60_000) rmSync(lock, { force: true })
    closeSync(openSync(lock, 'wx'))
  } catch { return false }
  try { work() } catch { return false } finally { rmSync(lock, { force: true }) }
  return true
}

/** Writes what was counted. `create`: also where no database was made yet. A server makes no folder, only the worker's side does. */
export function flushCounts(create = false): void {
  clearTimeout(timer)
  timer = undefined
  if (!fresh.size) return
  const folder = dirname(countsFile())
  try { if (create) mkdirSync(folder, { recursive: true, mode: 0o700 }) } catch { return }
  const written = existsSync(folder) && alone(() => {
    const all = readCounts()
    const mine = all[pkg.version] ?? { since: new Date().toISOString(), counts: {} }
    for (const [counter, times] of fresh) mine.counts[counter] = (mine.counts[counter] ?? 0) + times
    if (found.length) mine.differences = [...mine.differences ?? [], ...found].slice(-DIFFERENCES)
    const { [pkg.version]: _, ...others } = all
    writeOwn(countsFile(), JSON.stringify(Object.fromEntries([[pkg.version, mine], ...Object.entries(others)].slice(0, BUILDS))))
  })
  if (!written) {
    timer = setTimeout(flushCounts, FLUSH_MS).unref()
    return
  }
  fresh = new Map()
  found = []
}

/** This build's counts, with what is not in the file yet. */
export function countsNow(): Partial<Record<Counter, number>> {
  const counts = { ...readCounts()[pkg.version]?.counts }
  for (const [counter, times] of fresh) counts[counter] = (counts[counter] ?? 0) + times
  return counts
}

const NAMES = { rebuild: ['price', 'zone', 'settings', 'version'] } as const

/** The counts by what they are about. */
export function shaped(counts: Partial<Record<Counter, number>>) {
  const of = (counter: Counter) => counts[counter] ?? 0
  const reasons = Object.fromEntries(Object.entries(counts).filter(([name]) => name.startsWith('logs.')).map(([name, n]) => [name.slice(5), n])) as Partial<Record<RouteReason, number>>
  return {
    answers: { database: of('database'), logs: Object.values(reasons).reduce((sum, n) => sum + n, 0) },
    reasons,
    worker: { deaths: of('deaths'), stops: of('stops') },
    rebuilds: Object.fromEntries(NAMES.rebuild.map(name => [name, of(`rebuild.${name}`)])) as Record<Rebuild, number>,
    check: { compared: of('check.compared'), different: of('check.different'), skipped: { logs: of('check.logs'), kept: of('check.kept'), other: of('check.other') } },
  }
}
export type Shaped = ReturnType<typeof shaped>
