// How the database stands on this machine, for `codeburn doctor` and for the daily report of people who agreed to one. Nothing is written.
import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import pkg from '../../package.json' with { type: 'json' }
import { readConfig } from '../config.js'
import { localDateKey } from '../serve.js'
import { isSqliteAvailable } from '../sqlite.js'
import { openReadDatabase } from './connection.js'
import { countsNow, readCounts, shaped, type Difference, type Shaped } from './counts.js'
import { databasePath } from './home.js'
import { sha } from './inputs.js'
import { surelyOnNetworkDrive } from './network-drive.js'
import { NewerOwnerError, ownerOf } from './owner.js'
import { snapshotKey } from './refresh.js'
import { readWorkerNote } from './route-note.js'
import { checksAnswers } from './sample.js'
import { storeReady } from './store.js'
import { databaseOff, workerDeaths, workerGivenUp } from './switch.js'

export const STATES = {
  ready: 'ready. The desktop app reads Models, Audit, Compare and Plans from it',
  behind: 'not up to date. The desktop app brings it up to date while it runs, and reads the logs until then',
  filling: 'being filled for the first time. Everything is read from the logs until then',
  missing: 'not there yet. The desktop app makes it',
  off: 'switched off. Everything is read from the logs. Switch it on with: codeburn database on',
  stopped: 'stopped, because its worker failed three times in a row. Everything is read from the logs. Try again with: codeburn database on',
  newer: 'left alone, because it belongs to a newer CodeBurn. This one reads everything from the logs',
  closed: 'not to be opened. Everything is read from the logs',
  network: 'not used, because it would lie on a network drive, where several machines could write to it at once. Everything is read from the logs',
  absent: 'not used, because this Node has no SQLite. Everything is read from the logs',
} as const
export type StateWord = keyof typeof STATES

export type Standing = {
  state: StateWord
  file: string
  /** With what SQLite keeps beside it. */
  bytes: number | null
  /** The CodeBurn that writes to it. */
  owner: string | null
  /** The end of the last update. */
  updated: string | null
  /** Whether a program keeps it up to date at this moment. */
  running: boolean
  /** The system tells the program that does so of no changed file. */
  deaf: boolean
  sessions: number | null
  /** Those of them with usage from a log that is gone or can no longer be read. With another log of the session still there it is one of them too. */
  kept: number | null
  /** Files that could not be used any more. CodeBurn never deletes one. */
  setAside: Array<{ file: string; bytes: number }>
}

const size = (path: string) => statSync(path, { throwIfNoEntry: false })?.size

function setAsideFiles(file: string): Standing['setAside'] {
  let names: string[]
  try { names = readdirSync(dirname(file)) } catch { return [] }
  const start = basename(file) + '.damaged-'
  return names.filter(name => name.startsWith(start) && !/-(wal|shm)$/.test(name)).sort()
    .map(name => join(dirname(file), name)).map(path => ({ file: path, bytes: (size(path) ?? 0) + (size(path + '-wal') ?? 0) }))
}

/** With the settings and prices of this moment loaded, because the state depends on them. */
export async function databaseStanding(): Promise<Standing> {
  const file = databasePath()
  const bytes = size(file)
  const note = readWorkerNote()
  const standing: Standing = {
    state: 'missing', file, bytes: bytes === undefined ? null : bytes + (size(file + '-wal') ?? 0), owner: null, updated: null,
    running: note !== undefined, deaf: note?.deaf ?? false, sessions: null, kept: null, setAside: setAsideFiles(file),
  }
  const stands = (state: StateWord) => ({ ...standing, state })
  const config = await readConfig()
  if (!isSqliteAvailable()) return stands('absent')
  if (surelyOnNetworkDrive(file)) return stands('network')
  if (bytes !== undefined) {
    let db: DatabaseSync | undefined
    try {
      db = openReadDatabase(undefined, 200)
      db.exec('BEGIN')
      const state = (key: string) => db!.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value'] as string | undefined
      const { sessions, kept } = db.prepare('SELECT count(*) AS sessions, count(retained_since) AS kept FROM sessions').get() as { sessions: number; kept: number }
      const ready = state('snapshot:ready')
      Object.assign(standing, { owner: ownerOf(db) ?? null, updated: state('snapshot:asOf') ?? null, sessions, kept })
      // As src/db/route.ts asks before it answers.
      const current = () => ready === snapshotKey(db!) && state('snapshot:day') === localDateKey() && state('input-fact:config') === sha(JSON.stringify(config)) && storeReady(db!)
      standing.state = ready === undefined ? 'filling' : current() ? 'ready' : 'behind'
    } catch (error) {
      standing.state = error instanceof NewerOwnerError ? 'newer' : /has not been initialized/.test(String(error)) ? 'filling' : 'closed'
      if (error instanceof NewerOwnerError) standing.owner = error.owner ?? null
    } finally { db?.close() }
  }
  if (databaseOff(config)) return stands('off')
  return workerGivenUp() ? stands('stopped') : standing
}

export type DatabaseReport = Standing & {
  build: string
  /** Of this build. Null when it has not counted anything. */
  since: string | null
  deathsInARow: number
  checkOn: boolean
  differences: Difference[]
  earlierBuilds: Record<string, Shaped & { since: string }>
} & Shaped

export async function databaseReport(): Promise<DatabaseReport> {
  const { [pkg.version]: mine, ...earlier } = readCounts()
  return {
    ...await databaseStanding(), build: pkg.version, since: mine?.since ?? null, ...shaped(mine?.counts ?? {}), deathsInARow: workerDeaths(), checkOn: checksAnswers(),
    differences: mine?.differences ?? [],
    earlierBuilds: Object.fromEntries(Object.entries(earlier).map(([build, { since, counts }]) => [build, { since, ...shaped(counts) }])),
  }
}

/** Exact, for the program that started this one. It makes ranges of them before anything leaves the machine. */
export type Figures = Pick<Standing, 'state' | 'bytes' | 'sessions' | 'kept'> & { setAside: number } & Shaped

const FIGURES_MS = 10 * 60_000
let stood: { at: number; standing: Standing } | undefined

/** Looks into the database only every ten minutes. */
export async function databaseFigures(): Promise<Figures | undefined> {
  try {
    if (!stood || Date.now() - stood.at > FIGURES_MS) stood = { at: Date.now(), standing: await databaseStanding() }
    const { state, bytes, sessions, kept, setAside } = stood.standing
    return { state, bytes, sessions, kept, setAside: setAside.length, ...shaped(countsNow()) }
  } catch { return undefined }
}

const n = (value: number, one: string, more = one + 's') => `${value.toLocaleString('en-US')} ${value === 1 ? one : more}`
const sizeText = (bytes: number) => bytes < 1e6 ? `${Math.ceil(bytes / 1000)} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`
const when = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC'

/** What a person reads: a word in front, and a sentence without a term of ours. */
export function describeReport(r: DatabaseReport): Array<[string, string]> {
  const reasons = Object.entries(r.reasons).sort(([, a], [, b]) => b - a).map(([reason, times]) => `${reason} ${times.toLocaleString('en-US')}`)
  const { compared, different, skipped } = r.check
  const lines: Array<[string, string]> = [
    ['State', STATES[r.state]],
    ['File', `${r.file} (${r.bytes === null ? 'not there yet' : sizeText(r.bytes)})`],
  ]
  if (r.owner) lines.push(['Owner', `CodeBurn ${r.owner}`])
  if (r.updated) lines.push(['Last update', `${when(r.updated)}${r.running ? '. A program keeps it up to date now' : '. No program looks after it at this moment'}`])
  if (r.deaf) lines.push(['Late', 'this system does not tell CodeBurn of changed files at the moment. So CodeBurn looks for them itself, at least once a minute, and what is new can be missing that long. On a Mac a restart of the computer helps'])
  if (r.sessions !== null) lines.push(['Sessions', `${n(r.sessions, 'session')}. ${r.kept!.toLocaleString('en-US')} of them hold usage from a log that is gone`])
  lines.push(
    ['Counted', r.since ? `since ${when(r.since)}, by CodeBurn ${r.build}` : `nothing yet by CodeBurn ${r.build}`],
    ['Answers', `${r.answers.database.toLocaleString('en-US')} from the database, ${r.answers.logs.toLocaleString('en-US')} from the logs${reasons.length ? ` (${reasons.join(', ')})` : ''}`],
    ['Worker', `failed ${n(r.worker.deaths, 'time')}, given up ${n(r.worker.stops, 'time')}${r.deathsInARow ? `. Failed ${n(r.deathsInARow, 'time')} in a row now` : ''}`],
    ['Made anew', `${r.rebuilds.price} for new prices, ${r.rebuilds.zone} for another time zone, ${r.rebuilds.settings} for other settings, ${r.rebuilds.version} for a new version`],
    ['Check', `${r.checkOn ? 'on. Every answer of the database is worked out from the logs too' : 'off in this build'}`],
    ['', `${compared.toLocaleString('en-US')} compared, ${different.toLocaleString('en-US')} different`],
    ['', `skipped: ${skipped.logs.toLocaleString('en-US')} because a log changed meanwhile, ${skipped.kept.toLocaleString('en-US')} with a log that is gone, ${skipped.other.toLocaleString('en-US')} for another reason`],
  )
  for (const d of r.differences) lines.push(['Different', `${when(d.at)}  ${d.args.join(' ')}  at ${d.where}: ${d.logs} in the logs, ${d.database} in the database`])
  if (!r.setAside.length) lines.push(['Set aside', 'no file'])
  for (const { file, bytes } of r.setAside) lines.push(['Set aside', `${file} (${sizeText(bytes)}). It could not be used any more and is not deleted`])
  for (const [build, b] of Object.entries(r.earlierBuilds)) {
    lines.push(['Before', `CodeBurn ${build}, since ${when(b.since)}: ${b.answers.database.toLocaleString('en-US')} from the database, ${b.answers.logs.toLocaleString('en-US')} from the logs, worker failed ${n(b.worker.deaths, 'time')}, ${b.check.compared.toLocaleString('en-US')} compared, ${b.check.different.toLocaleString('en-US')} different`])
  }
  return lines
}
