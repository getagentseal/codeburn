import { spawnSync } from 'node:child_process'
import { totalmem } from 'node:os'

/// Node alone stops at 4 GB, on a small computer at 2, and the whole history of a very busy person needs more.
/// A container has less than its computer, and a limit that somebody set stays.
export const MOST_MEMORY = /max.(old.space|heap)/.test(`${process.env['NODE_OPTIONS']} ${process.execArgv}`) ? []
  : [`--max-old-space-size=${Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 2 / 1024 ** 2)}`]

/// The limit only counts from the start of a program, so this starts the same command once more, with it.
/// Not in the desktop app: Electron never takes more than 4 GB.
export function useMostMemory(): void {
  if (!MOST_MEMORY.length || process.versions['electron']) return
  const args = [...MOST_MEMORY, ...process.execArgv, ...process.argv.slice(1)]
  // Windows cannot put one program in the place of another. Node 23 before 23.11 cannot either, and keeps its 4 GB.
  if (process.platform === 'win32') process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1)
  process.execve?.(process.execPath, [process.execPath, ...args], process.env)
}
