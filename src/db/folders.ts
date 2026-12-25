import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { isHeldBack } from '../held-places.js'

/** What was last seen of every folder a session ran in: whether it is there, and the first .git above it. */
export type Folders = ReadonlyMap<string, readonly unknown[]>

/** Looks at folders one after the other, at each .git once. */
export function folderLook(): (cwd: string) => readonly unknown[] {
  const marks = new Map<string, string>()
  const mark = (dir: string): string => {
    const known = marks.get(dir)
    if (known !== undefined) return known
    const entry = join(dir, '.git')
    const parent = dirname(dir)
    let value: string | undefined
    try {
      const info = lstatSync(entry, { throwIfNoEntry: false })
      // One that macOS holds back has no words yet, so that it is a change once it has.
      if (info) value = info.isFile() ? `${dir}\0${isHeldBack(entry) ? '' : readFileSync(entry, 'utf8')}` : dir
    } catch { /* A folder that may not be looked into holds none, as for the parser. */ }
    value ??= parent === dir ? '' : mark(parent)
    marks.set(dir, value)
    return value
  }
  return cwd => isAbsolute(cwd) ? [cwd, existsSync(cwd), mark(cwd)] : [cwd]
}

let asked: { look: ReturnType<typeof folderLook>; seen: Map<string, readonly unknown[]> } | undefined

/** For the parser, before it looks where a folder belongs. An update that stored how the folder is at its end would take a
 * change in between for known. */
export function noteFolder(cwd: string): void {
  if (asked && !asked.seen.has(cwd)) asked.seen.set(cwd, asked.look(cwd))
}

/** From here on every folder the parser asks about is noted. */
export function noteFolders(on: boolean): void {
  asked = on ? { look: folderLook(), seen: new Map() } : undefined
}

export const notedFolders = (): Folders | undefined => asked?.seen
