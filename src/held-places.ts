import { spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'

const WAIT_MS = 3000
/** Opens a file or a folder and closes it. A small program, because one that waits for macOS can only be left or killed. */
const OPENS = ['-c', 'exec < "$1"', 'sh']

/** By place: whether an open there is held back at the moment. */
const places = new Map<string, boolean>()
const listeners = new Set<() => void>()
let refusals = 0

/** On a Mac these can be opened only once the user has allowed it, a drive or the data of another app as a whole. Until the answer
 * open() does not return, and nothing can call it off. Group containers, of which only Warp's is read, have a look of their own (`isPathBlocked`). */
function placeOf(path: string): string | undefined {
  const parts = path.split('/')
  if (parts[1] === 'Volumes' && parts[2]) return parts.slice(0, 3).join('/')
  const home = homedir()
  if (!path.startsWith(home + '/')) return undefined
  const [first, second, third] = path.slice(home.length + 1).split('/')
  if (['Desktop', 'Documents', 'Downloads'].includes(first!)) return `${home}/${first}`
  return first === 'Library' && second === 'Containers' && third ? `${home}/Library/Containers/${third}` : undefined
}

function realPlaceOf(path: string): string | undefined {
  const place = placeOf(path)
  if (place) return place
  try { return placeOf(realpathSync(path)) } catch { return undefined }
}

/** Stays until macOS lets it go on, so the end of it is the answer of the user. Asks nothing a second time meanwhile. */
function awaitAnswer(place: string, path: string): void {
  const child = spawn('/bin/sh', [...OPENS, path], { stdio: 'ignore' })
  const stop = () => { child.kill('SIGKILL') }
  const over = () => {
    process.off('exit', stop)
    if (!places.delete(place)) return
    for (const listener of listeners) listener()
  }
  process.once('exit', stop)
  child.once('exit', over)
  child.once('error', over)
  child.unref()
}

/** To be asked before a file or folder is opened whose path was found in a log: true while macOS holds back what is opened there. The first
 * question about a place waits up to three seconds, the ones after it not at all. A path that is not there, and one that may not be opened,
 * fails at once and holds up nobody. */
export function isHeldBack(path: string): boolean {
  if (process.platform !== 'darwin') return false
  const place = realPlaceOf(path)
  if (!place) return false
  let held = places.get(place)
  if (held === undefined) {
    if (!existsSync(path)) return false
    held = spawnSync('/bin/sh', [...OPENS, path], { stdio: 'ignore', timeout: WAIT_MS, killSignal: 'SIGKILL' }).signal === 'SIGKILL'
    places.set(place, held)
    if (held) awaitAnswer(place, path)
  }
  if (held) refusals++
  return held
}

/** How often something was left out for that. What was made while it went up is not complete. */
export const heldBackSoFar = (): number => refusals

export const holdsBackNow = (): boolean => [...places.values()].includes(true)

/** `listener` hears when a place that was held back can be opened, or is refused for good. */
export function onceLetIn(listener: () => void): void {
  listeners.add(listener)
}

export function __forgetPlaces(): void {
  places.clear()
}
