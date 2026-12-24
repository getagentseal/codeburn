// A system can stop telling of changed files and say nothing of it. macOS has one service for all programs, and when that is stuck a
// program hears what it hears on a quiet machine. The worker writes its note every five seconds, so it listens at that place, too.
import { watch, type FSWatcher } from 'node:fs'

/** So many times in a row its own writing has to go unheard, and as many times be heard again. Notices that are only late come one after
 * the other: each of them is one of an earlier writing. */
const IN_A_ROW = 3

/** `tell`: it hears nothing any more, or again. Where nobody can listen, nothing is said. */
export function hearing(folder: string, tell: (deaf: boolean) => void) {
  let deaf = false
  let heard = false
  let row = 0
  let known: number | undefined
  let watcher: FSWatcher | undefined
  try {
    watcher = watch(folder, { persistent: false }, () => { heard = true })
    watcher.on('error', () => { watcher?.close(); watcher = undefined })
  } catch { /* As above. */ }
  return {
    /** `writes`: how often something was written there up to now. A process that was held up has written nothing it could miss. */
    round(writes: number) {
      const wrote = known !== undefined && writes > known
      known = writes
      if (!watcher || !wrote) return
      row = heard === deaf ? row + 1 : 0
      heard = false
      if (row < IN_A_ROW) return
      row = 0
      deaf = !deaf
      tell(deaf)
    },
    close() { watcher?.close() },
  }
}
