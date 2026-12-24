import { database } from '../src/db/connection.js'

/** An update stops at once when no file has changed since the last one. This makes the next one go through every
 * log again, for the cases that look at what such a pass does with rows it already holds. */
export function forgetInputs() {
  database().exec("DELETE FROM state WHERE key GLOB 'input*'")
}
