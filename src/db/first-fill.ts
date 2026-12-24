// The first fill of the database: one loop that reads the logs in pieces, those that changed last first, and saves each piece before the
// next. A log only grows, so once every log that changed on or after a day is read, that day and all days after it are complete.
import type { DatabaseSync } from 'node:sqlite'
import { getDateRange } from '../cli-date.js'
import { toDateString } from '../daily-cache.js'
import type { Piece } from '../parser.js'
import { isStoredCacheComplete } from '../session-cache.js'
import { database, openReadDatabase } from './connection.js'
import { writer } from './full-pass.js'
import { askedDay } from './route-note.js'

/** Each piece reaches back as far as one of these questions. What is older is the last one. */
const PERIODS = ['today', 'week', '30days']
const DAY_MS = 86_400_000
const FILL = 'snapshot:fill'

/** What the database holds between two pieces. `from`: the first day that is complete, YYYY-MM-DD. `since` and `at`: when the first and the
 * last piece began. `by`: the worker it was read for. `ready`: the settings, as `snapshot:ready` says them of a filled one. */
export type Fill = { from: string; since: number; at: number; by: number; ready: string; left: number }

const value = (db: DatabaseSync, key: string) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']

export const isFilled = (db: DatabaseSync): boolean => value(db, 'snapshot:counts') !== undefined

/** For whoever does not write. A file that cannot be opened is not. */
export function filled(): boolean {
  let db: DatabaseSync | undefined
  try {
    db = openReadDatabase(undefined, 200)
    return isFilled(db)
  } catch { return false } finally { db?.close() }
}

export function fillOf(db: DatabaseSync): Fill | undefined {
  const text = value(db, FILL)
  return text === undefined ? undefined : JSON.parse(String(text)) as Fill
}

/** In the transaction of the piece. Nothing with the last one. */
export function noteFill(db: DatabaseSync, piece?: { from: Date; since?: number; at: Date; ready: string; left: number }): void {
  if (!piece) return void db.prepare('DELETE FROM state WHERE key = ?').run(FILL)
  const { from, at, since = +at, ready, left } = piece
  const fill: Fill = { from: toDateString(from), since, at: +at, by: writer(), ready, left }
  db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?,?)').run(FILL, JSON.stringify(fill))
}

/** Undefined when everything is read at once: the database is filled, or the session cache holds every log already. */
async function nextPiece(goesOn: boolean): Promise<Piece | undefined> {
  const db = database()
  if (isFilled(db)) return undefined
  const fill = fillOf(db)
  if (!fill && await isStoredCacheComplete()) return undefined
  let steps = PERIODS.map(period => getDateRange(period).range.start)
  // At a new start what came since the last piece is read first. After some days that can be a lot, and it begins again with today.
  if (fill && (goesOn || Date.now() - fill.at < DAY_MS)) {
    steps = steps.filter(step => toDateString(step) < fill.from)
    if (!goesOn) steps.unshift(new Date(`${fill.from}T00:00:00`))
  }
  // Before anything is read the figures of today are the first anybody sees, whatever was on the screen when the app was closed.
  const asked = fill && askedDay()
  return { from: steps.find(step => asked === undefined || toDateString(step) <= asked), since: fill?.since }
}

/** `update` reads one piece and saves it, and says how many logs it left. */
export async function fillInPieces<T extends object>(update: (piece?: Piece) => Promise<T>): Promise<T> {
  for (let goesOn = false; ; goesOn = true) {
    const result = await update(await nextPiece(goesOn))
    if (!('left' in result)) return result
  }
}
