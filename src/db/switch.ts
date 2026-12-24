import { closeSync, constants, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { changeConfig, readConfig, type CodeburnConfig } from '../config.js'
import { count, flushCounts } from './counts.js'
import { databasePath } from './home.js'
import { surelyOnNetworkDrive } from './network-drive.js'
import { writeOwn } from './own-file.js'
import { workerRuns } from './route-note.js'

/** Whether this build uses the usage database without being told to. */
const ON_BY_DEFAULT = true

const said = () => process.env['CODEBURN_DB']?.trim().toLowerCase()

/** False while this build does not use the database at all, and with CODEBURN_DB=off, as in the Windows Store build: then no answer says
 * where it came from. CODEBURN_DB=on stands in for the default, for tests and measurements. */
export const databaseUsed = (byDefault: boolean = ON_BY_DEFAULT) => said() !== 'off' && (byDefault || said() === 'on')

/** CODEBURN_DB=off wins over everything. */
export const databaseOff = (config: CodeburnConfig) => said() === 'off' || config.usageDatabase === false

/** Beside the database, not in it: a file nobody can open is one of the reasons a worker dies. */
const healthFile = () => databasePath() + '.health.json'
const DEATHS = 3
/** A worker that is told to end has done so after this time, or is ended. */
export const ENDS_WITHIN_MS = 10_000

type Health = { deaths: number; passes: number }

/** A new build starts fresh. */
function health(): Health {
  try {
    const { version, deaths, passes } = JSON.parse(readFileSync(healthFile(), 'utf8')) as Partial<Health> & { version?: string }
    const number = (value: unknown) => version === pkg.version && Number.isInteger(value) ? value as number : 0
    return { deaths: number(deaths), passes: number(passes) }
  } catch { return { deaths: 0, passes: 0 } }
}

/** How often the worker of this build, or the process it starts for a pass over every log, died one time after the other. */
export function workerDeaths(): number {
  const { deaths, passes } = health()
  return Math.max(deaths, passes)
}

/** No worker is started again until the build changes or `codeburn database on` is run. */
export const workerGivenUp = () => workerDeaths() >= DEATHS

/** Counts a death, and forgets them once there was none for a while. Returns whether another worker may start.
 * `lived`: the worker ran for some time after an update. That says nothing about a pass over every log.
 * `worked`: such a pass is done, or the user wants another try. */
export function noteWorker(event: 'died' | 'pass died' | 'lived' | 'worked'): boolean {
  const before = health()
  const died = event === 'died' || event === 'pass died'
  const now: Health = event === 'died' ? { ...before, deaths: before.deaths + 1 } : event === 'pass died' ? { ...before, passes: before.passes + 1 }
    : event === 'lived' ? { ...before, deaths: 0 } : { deaths: 0, passes: 0 }
  try {
    if (now.deaths || now.passes) {
      mkdirSync(dirname(healthFile()), { recursive: true, mode: 0o700 })
      writeOwn(healthFile(), JSON.stringify({ version: pkg.version, ...now }))
    } else rmSync(healthFile(), { force: true })
  } catch { /* The next program finds out by itself. */ }
  const inARow = Math.max(now.deaths, now.passes)
  if (died) {
    count('deaths')
    if (inARow === DEATHS) count('stops')
    flushCounts(true)
  }
  return inARow < DEATHS
}

/** A damaged file is of no use to a reader. It is kept under a dated name, with what stands beside it, and never deleted. Returns the name.
 * A file that is held, not to be read or of a newer CodeBurn is not damaged. */
export function setAsideDamaged(error: unknown, now = new Date()): string | undefined {
  if (!/malformed|not a database|Unrecognized or incomplete/i.test(String(error))) return undefined
  const file = databasePath()
  const aside = `${file}.damaged-${now.toISOString().replace(/[:.]/g, '-')}`
  const there = (suffix: string) => statSync(file + suffix, { throwIfNoEntry: false }) !== undefined
  // Killed at any point this leaves the file whole, under the one name or the other: its log of writes stands beside both until it has
  // moved. One that is left beside no file SQLite throws away with the next one made there.
  const log = there('-wal')
  const shared = there('-shm')
  try {
    if (log) {
      copyFileSync(file + '-wal', aside + '-wal', constants.COPYFILE_FICLONE)
      const handle = openSync(aside + '-wal', 'r+')
      try { fsyncSync(handle) } finally { closeSync(handle) }
    }
    // Made anew by whoever opens the file. A new file must not find that of the old one.
    if (shared) renameSync(file + '-shm', aside + '-shm')
    renameSync(file, aside)
  } catch {
    if (shared && !there('-shm')) try { renameSync(aside + '-shm', file + '-shm') } catch { /* It is made anew. */ }
    try { rmSync(aside + '-wal', { force: true }) } catch { /* A copy too many. */ }
    return undefined
  }
  try { rmSync(file + '-wal', { force: true }) } catch { /* As above. */ }
  return aside
}

export type DatabaseState = { state: 'on' | 'off' | 'stopped' | 'network' | 'unused'; file: string; bytes: number | null }

/** Turns the database off or on again, or says how it stands. The file is left as it is either way. On forgets the deaths of the worker. */
export async function databaseSetting(mode?: 'on' | 'off'): Promise<DatabaseState> {
  const config = mode ? await changeConfig(config => {
    if ((config.usageDatabase === false) === (mode === 'off')) return false
    config.usageDatabase = mode === 'off' ? false : undefined
    return true
  }) : await readConfig()
  if (mode === 'on') noteWorker('worked')
  const file = databasePath()
  // The worker hears of the change at once. What it closes belongs to the size.
  if (databaseOff(config)) for (const until = Date.now() + ENDS_WITHIN_MS; workerRuns() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50))
  const size = (path: string) => statSync(path, { throwIfNoEntry: false })?.size
  const bytes = size(file)
  const state = !databaseUsed() && said() !== 'off' ? 'unused' : databaseOff(config) ? 'off' : surelyOnNetworkDrive(file) ? 'network' : workerGivenUp() ? 'stopped' : 'on'
  return { state, file, bytes: bytes === undefined ? null : bytes + (size(file + '-wal') ?? 0) }
}

const SAYS = {
  on: 'on. The desktop app reads from it what it can, and everything else from the logs',
  off: 'off. Everything is read from the logs',
  stopped: 'stopped, because its worker failed three times. Everything is read from the logs. Try again with: codeburn database on',
  network: 'not used, because it would lie on a network drive, where several machines could write to it at once. Everything is read from the logs',
  unused: 'not used by this version. Everything is read from the logs',
}

export function describeDatabase({ state, file, bytes }: DatabaseState): string {
  const size = bytes === null ? 'not there yet' : bytes < 1e6 ? `${Math.ceil(bytes / 1000)} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`
  return `Usage database: ${SAYS[state]}.\nFile: ${file} (${size})`
}
