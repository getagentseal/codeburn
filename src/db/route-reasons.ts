/** Why the logs answered a question the database takes. The word stands in the reply of the resident server, the app has a sentence for each.
 * A new reason gets a new word, and no word ever gets another meaning. */
export const ROUTE_REASONS = [
  'off', // switched off, by CODEBURN_DB=off or `codeburn database off`
  'absent', // this Node has no SQLite
  'filling', // no file yet, or its first fill is not done
  'closed', // the file cannot be opened: damaged, not ours, held, not to be read or on a network drive
  'newer', // the file belongs to a newer CodeBurn
  'stopped', // no worker looks after the file, or it has not looked for too long
  'waiting', // a change in a log is known that is not in the file yet
  'updating', // other prices, settings or another day than the file was made under, or the first update of this worker is not done
  'folders', // the file was filled from other log folders than this process reads
  'session', // a session of an asked tool could not be taken in
  'gateway', // with a Vercel AI Gateway key
  'filter', // a project filter
  'days', // a range that ends or begins within a day
  'question', // the stored sums cannot tell the answer for certain
  'fault', // the reader failed
] as const

export type RouteReason = (typeof ROUTE_REASONS)[number]
