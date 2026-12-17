import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Notes each archive step child a serve helper starts: its launch, what it tells the
// helper, and how it ends. A failure message carries the notes, so a slow runner's
// step that never records says why.
const preload = `
import cp from 'node:child_process'
import fs from 'node:fs'
import { isMainThread } from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
const trace = process.env.CODEBURN_TEST_BUILD_TRACE
const note = line => { try { fs.appendFileSync(trace, Date.now() + ' ' + process.pid + ' ' + line + '\\n') } catch {} }
if (trace && isMainThread) {
  if (process.argv[1]?.includes('build-child')) {
    note('child start')
    const send = process.send?.bind(process)
    if (send) process.send = (message, ...rest) => { note('child send ' + JSON.stringify(message)); return send(message, ...rest) }
    process.on('exit', code => note('child exit ' + code))
  } else {
    const spawn = cp.spawn
    cp.spawn = function (...args) {
      const child = spawn.apply(this, args)
      if (String(args[1] ?? '').includes('build-child')) {
        note('launch')
        child.on('message', message => note('message ' + JSON.stringify(message)))
        child.once('error', error => note('error ' + error.message))
        child.once('close', (code, signal) => note('close ' + code + ' ' + signal))
      }
      return child
    }
    syncBuiltinESMExports()
  }
}`

export const buildTraceImport = 'data:text/javascript,' + encodeURIComponent(preload)

/// The environment that turns the notes on, for a helper and the children it starts.
export function buildTraceEnv(): NodeJS.ProcessEnv {
  const path = join(process.env.HOME!, 'build-trace.log')
  if (!existsSync(path)) writeFileSync(path, '')
  return {
    CODEBURN_TEST_BUILD_TRACE: path,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import', buildTraceImport].filter(Boolean).join(' '),
  }
}

export function buildTrace(): string {
  const path = join(process.env.HOME!, 'build-trace.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : '(no trace)'
}
