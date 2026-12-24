import type { Command } from 'commander'
import type { DatabaseSync } from 'node:sqlite'
import { readConfig, setIncludeGatewayInTotals } from '../config.js'
import { setProjectLinks } from '../git-origin.js'
import { applyPricingConfig, loadPricing, SAVED_PRICES } from '../models.js'
import { closeDbWriter, database, openReadDatabase, refuseNewerOwner, withPublication } from './connection.js'
import { databasePath, useDatabase } from './home.js'
import { surelyOnNetworkDrive } from './network-drive.js'
import { NewerOwnerError, ownerOf } from './owner.js'
import { setAsideSessions, unknownValues } from '../db-writer.js'
import { CACHE_HELD, CacheLockLostError } from './ends.js'
import { refreshUsageDatabase, snapshotKey } from './refresh.js'
import { fillInPieces } from './first-fill.js'
import { OF_WORKER, writeForWorker } from './full-pass.js'
import { rescueKept } from './rescue.js'
import { CHECK, checkOneAnswer } from './sample.js'
import { previewReport } from './snapshot.js'

const reports = new Set([
  'report',
  'overview',
  'status',
  'today',
  'month',
  'export',
  'models',
  'sessions',
  'compare',
  'compare-periods',
  'audit',
  'spend',
])

/** The user's settings and the saved prices. Nothing is fetched. */
export async function configureSqliteUsage() {
  const config = await readConfig()
  applyPricingConfig(config)
  setProjectLinks(config.projectLinks)
  setIncludeGatewayInTotals(config.includeGatewayInTotals === true)
  await loadPricing({ localOnly: true })
  return JSON.stringify(config)
}

/// What the last refresh could not take in, and values it stored without knowing them. Absent when there is none.
function leftOut(db: DatabaseSync) {
  const sessions = [...setAsideSessions(db)].map(([key, note]) => {
    const [tool, session] = key.split('\0')
    return { tool, session, reason: note.reason, source: note.source, since: note.at ? new Date(note.at).toISOString() : null }
  })
  const files = db.prepare(`SELECT p.name AS tool, s.path FROM sources s JOIN providers p ON p.id=s.provider_id
    WHERE s.state='failed' ORDER BY p.name, s.path`).all()
  const unknown = unknownValues(db)
  return {
    ...(sessions.length ? { setAside: sessions.length, setAsideSessions: sessions.slice(0, 50) } : {}),
    ...(files.length ? { unreadFiles: files.length, unreadFilePaths: files.slice(0, 50) } : {}),
    ...(unknown.length ? { unknownValues: unknown.length, unknownValueRows: unknown.slice(0, 50) } : {}),
  }
}

/** Local verification only. The normal CLI never selects a reader based on the
 * database. Manual and background refresh share the same publisher. */
export async function databaseCommand(args: string[], buildProgram: () => Command) {
  const [action, ...options] = args
  const check = action === CHECK && !options.length
  // It reads the logs as a server without the database does.
  if (!check) useDatabase()
  process.env.CODEBURN_ARCHIVE = 'off'
  process.env.CODEBURN_PRICING_SNAPSHOT_ONLY ||= SAVED_PRICES
  process.env.CODEBURN_CURSOR_SYNC = '0'
  process.env.CODEBURN_FX_NO_FETCH = '1'
  process.env.CODEBURN_TELEMETRY = '0'
  if (process.env.CODEBURN_TZ) process.env.TZ = process.env.CODEBURN_TZ
  const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
  function buildReport() {
    const program = buildProgram()
    // Inspect the parsed flags, including defaults and repeated --format
    // options. Interactive handlers would outlive the read transaction.
    program.hook('preAction', (_, command) => {
      const { format, optimize, pager, scope } = command.opts()
      if (scope !== undefined && scope !== 'local') throw new Error('SQLite reports require local scope')
      if (format === 'tui' || (command.name() === 'sessions' && format === 'table' && pager)) {
        throw new Error('Use --format json for one-shot preview')
      }
      if (format === 'menubar-json' && optimize !== false) {
        throw new Error('Use --no-optimize for preview. Optimize requires live files.')
      }
    })
    return program
  }
  if (action === 'watch') {
    const { watchDatabase } = await import('./worker.js')
    return watchDatabase(options, configureSqliteUsage)
  }
  if (check) return checkOneAnswer(buildProgram)
  const configuration = await configureSqliteUsage()

  if (action === 'serve' && options.length === 1 && options[0] === '--stdio') {
    const { serveReports } = await import('./prepared.js')
    await serveReports(buildReport, configuration)
  } else if (action === 'refresh' && (!options.length || options.join() === OF_WORKER)) {
    const { acquireWorkerLock } = await import('./worker-lock.js')
    const drive = surelyOnNetworkDrive(databasePath())
    if (drive) throw new Error(`The usage database is not used on a network drive (${drive})`)
    refuseNewerOwner()
    const lock = options.length ? undefined : acquireWorkerLock(databasePath())
    if (lock === null) throw new Error('A SQLite refresh worker is already running')
    if (!lock) writeForWorker()
    try {
      // As the worker does before its first fill. Its own pass comes after that.
      if (lock) rescueKept(database(), true)
      const result = await fillInPieces(piece => withPublication(undefined, () => refreshUsageDatabase(configuration, undefined, undefined, piece))).catch((error: unknown) => {
        if (lock || !(error instanceof CacheLockLostError)) throw error
        process.exitCode = CACHE_HELD
      })
      if (!result) return
      if (!lock) await new Promise(resolve => process.send!(result.pass, resolve))
      print(result)
    } finally {
      closeDbWriter()
      lock?.release()
    }
  } else if (action === 'inspect' && !options.length) {
    const file = databasePath()
    let db: DatabaseSync
    try { db = openReadDatabase() } catch (error) {
      if (!(error instanceof NewerOwnerError)) throw error
      print({ ready: false, file, owner: error.owner ?? null, message: error.message })
      return
    }
    try {
      db.exec('BEGIN')
      const state = db.prepare('SELECT value FROM state WHERE key=?')
      print({
        file,
        owner: ownerOf(db) ?? null,
        ready: state.get('snapshot:ready')?.value === snapshotKey(db),
        asOf: state.get('snapshot:asOf')?.value ?? null,
        providers: db
          .prepare(
            `SELECT p.name, count(s.id) sessions FROM providers p
          LEFT JOIN sessions s ON p.id=s.provider_id GROUP BY p.id ORDER BY p.name`,
          )
          .all(),
        integrity: db.prepare('PRAGMA quick_check').all(),
        foreignKeyErrors: db.prepare('PRAGMA foreign_key_check').all().length,
        ...leftOut(db),
      })
    } finally {
      db.close()
    }
  } else if (action === 'preview' && reports.has(options[0])) {
    if (options.some(arg => /^--(timezone|id|watch|interactive)(=|$)/.test(arg))) {
      throw new Error('Preview only supports local, one-shot usage reports in the snapshot time zone')
    }
    const program = buildReport()
    await previewReport(() => program.parseAsync(options, { from: 'user' }))
  } else {
    throw new Error('Expected db watch, refresh, inspect, preview or serve --stdio')
  }
}
