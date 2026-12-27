/** How far back the tool has read, newest days first (src/held-history.ts). It
 *  keeps what it read in memory and answers from there. */
export type HistoryState = {
  /** Everything since then is read, in milliseconds. Null until the newest part is. */
  from: number | null
  /** Another number whenever what is held has changed. */
  version: number
  /** What is being read from the session files, and how many bytes of it are done. Null while it only looks for what is new. */
  reading: { from: number; done: number; total: number } | null
  /** Nothing was saved from an earlier start, so this is the long first reading. */
  isFirstTime: boolean
  /** The last reading failed: a question about days that are missing gets the reason, it does not wait for them. */
  hasFailed?: true
}

/** From when on a question needs the sessions, in milliseconds. Null for the
 *  times every reader has first: today, this month and the last 30 days. */
export function beginOf(args: readonly string[], now = new Date()): number | null {
  // Two periods that are compared have a first day each.
  const days = args.filter((_, at) => ['--from', '--from-a', '--from-b'].includes(args[at - 1] ?? '')).sort()
  if (days.length > 0) return new Date(`${days[0]}T00:00:00`).getTime()
  const period = args[args.indexOf('--period') + 1]
  // The same two starts as in src/cli-date.ts.
  if (period === 'all') return new Date(now.getFullYear(), now.getMonth() - 6, 1).getTime()
  return period === 'lifetime' ? new Date(1970, 0, 1).getTime() : null
}

export const isRead = (args: readonly string[], history: HistoryState): boolean => {
  const begin = beginOf(args)
  return begin === null || history.hasFailed === true || (history.from !== null && begin >= history.from)
}
