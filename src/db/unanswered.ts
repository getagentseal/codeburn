// What an older conversation of Antigravity used stands in no file: its own service tells it, as long as it runs. A conversation read
// while the service was off is empty, and nothing in its file changes when the service comes back. The old way asks with every report.
import type { DatabaseSync } from 'node:sqlite'
import { antigravityAnswers } from '../providers/antigravity.js'
import { writeTransaction } from './connection.js'
import { NOT_SEEN } from './input-check.js'
import { sha, toolKey } from './inputs.js'

let asked = ''

/** Makes the next update ask again when there is such a conversation and the service runs. The same ones are asked for once: they can be
 * empty for good. `free`: no update is at work, asked again after the wait for the service. */
export async function askAgain(db: DatabaseSync, free: () => boolean): Promise<boolean> {
  const tool = db.prepare("SELECT id FROM providers WHERE name = 'antigravity'").get()?.['id']
  if (tool === undefined) return false
  const paths = db.prepare(`SELECT path FROM sources WHERE provider_id = ? AND path LIKE '%.pb' AND id NOT IN (SELECT source_id FROM calls WHERE provider_id = ?) ORDER BY path`)
    .all(tool, tool).map(row => String(row['path']))
  const these = sha(paths)
  if (!paths.length || these === asked || !await antigravityAnswers(paths) || !free()) return false
  writeTransaction(db, () => { db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)').run(toolKey('antigravity'), NOT_SEEN) })
  // Only now: a full disk leaves no mark, and the next hour tries again.
  asked = these
  return true
}
