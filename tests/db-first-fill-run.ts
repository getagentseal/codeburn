// One way of filling a database, in a process of its own: the readers take their folders when they are loaded. Prints the calls of each tool after
// every piece. `copies`: also leaves the file of every piece, as if the worker it was read for were the program that started this one.
import { utimesSync, writeFileSync } from 'node:fs'
import { closeDbWriter, database, withPublication } from '../src/db/connection.js'
import { fillInPieces, fillOf } from '../src/db/first-fill.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import type { Piece } from '../src/parser.js'

const file = process.env['CODEBURN_DB_PATH']!
if (!acquireWorkerLock(file)) throw new Error('Another writer')
const calls: Array<Record<string, number>> = []
const copies: string[] = []
const update = async (piece?: Piece) => {
  const result = await withPublication(undefined, () => refreshUsageDatabase('{}', undefined, undefined, piece))
  const db = database()
  calls.push(Object.fromEntries(db.prepare('SELECT p.name, count(*) AS n FROM calls c JOIN providers p ON p.id = c.provider_id GROUP BY 1 ORDER BY 1').all().map(row => [String(row['name']), Number(row['n'])])))
  const fill = fillOf(db)
  if (process.argv[3] === 'copies' && fill) {
    const copy = `${file}.${fill.from}`
    db.prepare('VACUUM INTO ?').run(copy)
    const { DatabaseSync } = await import('node:sqlite')
    const own = new DatabaseSync(copy)
    own.prepare("UPDATE state SET value = json_set(value, '$.by', ?) WHERE key = 'snapshot:fill'").run(process.ppid)
    own.close()
    writeFileSync(`${copy}.worker.json`, JSON.stringify({ pid: process.ppid, waiting: { '*': Date.now() }, pass: true }))
    utimesSync(`${copy}.worker.json`, 0, 0)
    copies.push(fill.from)
  }
  return result
}
await (process.argv[2] === 'pieces' ? fillInPieces(update) : update())
closeDbWriter()
process.stdout.write(JSON.stringify({ calls, copies }) + '\n')
