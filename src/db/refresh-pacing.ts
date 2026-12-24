// The worker is busy a tenth of the time at most, however long its updates take and however often a file changes.

/** The first updates after a quiet minute follow each other at once. While a session goes on, the lines of ten seconds are
 * collected, counted from the start of the last update. */
const AT_ONCE = 3
const COLLECT_MS = 10_000
const QUIET_MS = 60_000

/** How long to leave new events alone after an update that read single logs (`changed`) or found nothing. */
export function linePacing(safetyMs: number): (elapsedMs: number, changed: boolean, now?: number) => number {
  let updates = 0
  let last = -Infinity
  return (elapsedMs, changed, now = performance.now()) => {
    if (changed) {
      updates = now - last > QUIET_MS ? 1 : updates + 1
      last = now
    }
    return Math.min(safetyMs, Math.max(9 * elapsedMs, changed && updates >= AT_ONCE ? COLLECT_MS - elapsedMs : 0))
  }
}

/** How long after a pass over every log the next one waits. Single logs are read meanwhile, which is why this is longer. */
export function fullPassPause(elapsedMs: number, safetyMs: number): number {
  return Math.min(10 * safetyMs, 12 * elapsedMs)
}
