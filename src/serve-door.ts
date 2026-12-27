/// What an app starts as `codeburn serve --stdio`. It loads nothing of CodeBurn itself: when the app wants the whole
/// history, this passes its lines on to the one process that holds it, and starts that process when there is none.
/// Where that is not possible this becomes the reader, just for the one app.

import { spawn } from 'node:child_process'
import type { Socket } from 'node:net'
import { totalmem } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

import { GOODBYE, joinSharedReader, readerPlace, sharedAddress, type SharedAddress, SILENT_MS } from './shared-reader.js'

/// A slow computer needs seconds to load CodeBurn.
const START_MS = 15_000
const LOOK_AGAIN_MS = 20
/// Node alone stops at 4 GB, on a small computer at 2, and the whole history of a very busy person needs more.
/// A container has less than its computer, and a limit that somebody set stays.
const MOST_MEMORY = /max.old.space/.test(process.env['NODE_OPTIONS'] ?? '') ? []
  : [`--max-old-space-size=${Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 2 / 1024 ** 2)}`]

/// `--start` starts the reader and ends. Windows ends an app together with everything that was started from it, but it
/// follows the way down only through programs that still run.
const START = '--start', SHARED = '--shared'

type Start = { state: 'running' | 'ended' | 'failed' }

/// The same program with the same settings. It outlives this one, so it belongs to no window and to no folder.
function startReader(name: string, how = process.platform === 'win32' ? START : SHARED): Start {
  const { CODEBURN_SERVE_PROGRESSIVE: _, ...env } = process.env
  const reader = spawn(process.execPath, [...MOST_MEMORY, ...process.execArgv, process.argv[1]!, 'serve', how, name], {
    stdio: 'ignore', detached: true, windowsHide: true, cwd: readerPlace(),
    // Texts are the same whoever started it.
    env: { ...env, LC_ALL: 'en_US.UTF-8' },
  })
  const start: Start = { state: 'running' }
  reader.on('error', () => { start.state = 'failed' })
  // It ends well when another one was faster, or was just taking a place of its own.
  reader.on('exit', code => { if (code !== 0) start.state = 'failed'; else if (how === SHARED) start.state = 'ended' })
  reader.unref()
  return start
}

async function findReader(address: SharedAddress): Promise<Socket | null> {
  let start: Start | undefined, until = Date.now() + START_MS
  while (Date.now() < until && start?.state !== 'failed') {
    const joined = await joinSharedReader(address, true)
    if (typeof joined !== 'string') return joined
    if (joined === 'stranger') return null
    if (joined === 'nobody' && start?.state !== 'running') {
      if (!start) until = Date.now() + START_MS
      start = startReader(address.name)
    }
    await sleep(LOOK_AGAIN_MS)
  }
  return null
}

const [, , , how, name] = process.argv
if (how === START && name) {
  startReader(name, SHARED)
  process.exit(0)
}
const address = process.env['CODEBURN_SERVE_HOLD'] === '1' && how === '--stdio' ? await sharedAddress() : null
const reader = address && await findReader(address)
if (reader) {
  const lastLine = Buffer.from(`${GOODBYE}\n`)
  let isDone = false, tail = Buffer.alloc(0)
  const end = (): void => {
    if (isDone) return
    isDone = true
    reader.write(`\n${GOODBYE}\n`)
    // The app does not watch over this one any longer.
    reader.setTimeout(SILENT_MS, () => process.exit(1))
  }
  process.stdin.on('end', end).on('error', end).pipe(reader, { end: false })
  // Nobody listens any more.
  process.stdout.on('error', () => process.exit(0))
  reader.on('data', chunk => { tail = Buffer.concat([tail, chunk.subarray(-lastLine.length)]).subarray(-lastLine.length) }).pipe(process.stdout, { end: false })
  // For the app it is as if this one had ended. Without a last line something it asked for is missing.
  reader.on('close', () => process.stdout.write('', () => process.exit(tail.equals(lastLine) ? 0 : 1)))
} else {
  // From a variable, so that the bundler leaves it a file of its own.
  const main = './main.js'
  await import(main)
}
