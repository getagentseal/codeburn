/** On a new day the saved days are made from the calls of the last nine (day-pass.ts). They lie all over the file, and
 * when it is not in memory one reader after the other waits longer for the disk than the whole rest of that update takes. So
 * a few threads ask for them, and for what every update compares first, while this one is still looking at the logs. */
import { Worker } from 'node:worker_threads'
import { localDateKey } from '../serve.js'
import { openReadDatabase } from './connection.js'
import { databasePath } from './home.js'
import { dayKey } from './reader/range.js'

/** The nine days, by how long ago they are. */
const PARTS = [[9, 7], [6, 4], [3, 0]] as const
const COMPARED = [
  'SELECT total(length(working_directory)) FROM sessions', "SELECT count(*) FROM sources WHERE state = 'failed'",
  "SELECT total(length(value)) FROM state WHERE key >= 'input:' AND key < 'input;'",
  'SELECT total(length(path)) FROM saved_day_projects', 'SELECT total(length(path)) FROM saved_whole_day_projects',
]
const CALLS = `SELECT total(c.cost_usd + t.retries) FROM calls c INDEXED BY calls_day CROSS JOIN turns t ON t.id = c.turn_id WHERE c.counted = 1 AND c.day BETWEEN `

const READ = `const { workerData: { file, sql } } = require('node:worker_threads')
const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true })
try {
  db.exec('PRAGMA busy_timeout = 1000')
  for (const text of sql) db.prepare(text).get()
} finally { db.close() }`

/** Ends when the rows were read, or right away when it is still the day of the last pass. Never fails: it only saves time. */
export async function readAhead(today: Date): Promise<void> {
  try {
    const db = openReadDatabase()
    try {
      const day = db.prepare("SELECT value FROM state WHERE key = 'snapshot:day'").get()?.['value']
      if (!day || day === localDateKey(today)) return
    } finally { db.close() }
    const ago = (days: number) => dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - days))
    await Promise.all([COMPARED, ...PARTS.map(([from, to]) => [`${CALLS}${ago(from)} AND ${ago(to)}`])].map(sql => new Promise<void>(done => {
      // `stderr`: it says nothing on the terminal, also not that SQLite is new in Node.
      new Worker(READ, { eval: true, execArgv: [], env: {}, stderr: true, workerData: { file: databasePath(), sql } }).once('error', () => done()).once('exit', () => done())
    })))
  } catch { /* The rows are read when they are needed. */ }
}
