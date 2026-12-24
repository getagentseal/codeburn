import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

/** Every file opened while `run` works, by any of the ways the readers open one. */
export async function opened(run: () => Promise<unknown>): Promise<string[]> {
  const files: string[] = []
  const plain = { ...fs }
  const promises = { ...fs.promises }
  const note = <F extends (...args: never[]) => unknown>(fn: F) => ((...args: Parameters<F>) => { files.push(String(args[0])); return fn(...args) }) as F
  for (const name of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream'] as const) Object.assign(fs, { [name]: note(plain[name] as never) })
  for (const name of ['open', 'readFile'] as const) Object.assign(fs.promises, { [name]: note(promises[name] as never) })
  syncBuiltinESMExports()
  try { await run() } finally {
    for (const name of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream'] as const) Object.assign(fs, { [name]: plain[name] })
    for (const name of ['open', 'readFile'] as const) Object.assign(fs.promises, { [name]: promises[name] })
    syncBuiltinESMExports()
  }
  return files
}
