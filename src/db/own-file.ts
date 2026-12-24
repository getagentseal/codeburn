import { lstatSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'

/** Writes a small file beside the database anew. Never into one that is there: it can be a link, and then what it leads to would be
 * overwritten. `time` comes with it, so that no reader takes the moment of writing for it. */
export function writeOwn(file: string, text: string, time?: Date): void {
  const next = `${file}.${process.pid}`
  const put = (to: string, flag: 'w' | 'wx') => {
    writeFileSync(to, text, { mode: 0o600, flag })
    if (time) utimesSync(to, time, time)
  }
  rmSync(next, { force: true })
  put(next, 'wx')
  try { renameSync(next, file) } catch (error) {
    rmSync(next, { force: true })
    // Windows can refuse this while another program reads the file.
    const there = lstatSync(file)
    if (!there.isFile() || there.nlink !== 1) throw error
    put(file, 'w')
  }
}
