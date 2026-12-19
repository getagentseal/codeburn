import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dateOf } from '../archive/coverage.js'
import { archiveAuto } from '../archive/only.js'
import { trace } from '../archive/trace.js'
import { stepIntervalMs, type ShadowCapture } from './capture.js'
import { flushComparisons, recordBuild, type ShadowBuild } from './stats.js'

// A read the archive declined waits at most this long for the step that lets it answer again.
export const PROMPT_STEP_MS = 60_000
export const PROMPT_FLAG = '--prompt'
export const CATCH_UP_PAUSE_MS = 250
// A fresh read declines these again whatever a step stores, so they wait for the interval.
const STEP_CANNOT_FIX = new Set(['oversized-source'])
const BUSY_RETRY_LIMIT = 4
type Enqueue = (run: () => void) => void
let enqueueLaunch: Enqueue | undefined
let child: ChildProcess | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let pending = false
let nextStep = 0
let lastLaunch = 0
let timerDue = 0
let promptWanted = false
let settings: Pick<ShadowCapture, 'stepMs'> | undefined
let disabled = false
let checked = false
let entries: { child: URL; worker: URL } | undefined
let busyRetries = 0
type StepResult = 'done' | 'catching-up' | 'busy' | 'failed'

export function shouldCatchUp(last: ShadowBuild | null): boolean {
  if (last?.progress) return last.progress.mode === 'catching-up'
  return !last || (last.complete === false && !last.error)
}

/// How long after the last build a child waits. A build started on an earlier
/// local day left the archive on that day, so the first step of a new day never waits.
export function stepCooldown(last: ShadowBuild | null, intervalMs: number, prompt: boolean, now = Date.now()): number {
  if (!last || shouldCatchUp(last)) return 0
  if (dateOf(Date.parse(last.time) - last.seconds * 1000) !== dateOf(now)) return 0
  return prompt ? Math.min(PROMPT_STEP_MS, intervalMs) : intervalMs
}

function nextMidnight(time: number) {
  const day = new Date(time)
  day.setHours(24, 0, 0, 0)
  return day.getTime()
}

function disable(reason: string) {
  if (disabled) return
  disabled = true
  // Auto mode says nothing: the old way answers while no builder runs.
  if (!archiveAuto()) process.stderr.write(`codeburn: archive shadow disabled: ${reason.replace(/[\r\n]+/g, ' ')}\n`)
}

function runtimeEntries() {
  if (!entries) {
    const source = import.meta.url.endsWith('.ts')
    entries = {
      child: new URL(source ? './build-child.ts' : './shadow/build-child.js', import.meta.url),
      worker: new URL(source ? '../archive/worker.ts' : './archive/worker.js', import.meta.url),
    }
  }
  return entries
}

function checkEntries(): boolean {
  if (checked) return !disabled
  checked = true
  const paths = [
    { label: 'shadow child', path: runtimeEntries().child },
    { label: 'archive worker', path: runtimeEntries().worker },
  ]
  const missing = paths.find(entry => !existsSync(fileURLToPath(entry.path)))
  if (missing) {
    disable(`missing ${missing.label} entry`)
    return false
  }
  return true
}

function finish(result: StepResult) {
  child = undefined
  trace('builder.child', { state: 'finished', result })
  const retry = result === 'busy' && busyRetries < BUSY_RETRY_LIMIT
  if (retry) busyRetries++
  else if (result !== 'busy') busyRetries = 0
  const now = Date.now()
  nextStep = result === 'catching-up' || retry ? now + CATCH_UP_PAUSE_MS
    : Math.min(now + (settings?.stepMs ?? stepIntervalMs()), nextMidnight(lastLaunch))
  if (result === 'failed') recordBuild({ time: new Date().toISOString(), seconds: 0, filesRead: 0, complete: false, error: 'archive child failed' })
  if (result === 'catching-up' || retry || pending) scheduleBuild()
}

function launch() {
  timer = undefined
  pending = false
  const prompt = promptWanted
  promptWanted = false
  lastLaunch = Date.now()
  try {
    // tsup bundles this module into main.js, keeping the child in shadow/.
    const entryPath = fileURLToPath(runtimeEntries().child)
    const execArgv = [`--max-old-space-size=${archiveAuto() ? AUTO_HEAP_MB : 256}`]
    if (import.meta.url.endsWith('.ts')) execArgv.push('--import', 'tsx')
    const running = spawn(process.execPath, [...execArgv, entryPath, ...prompt ? [PROMPT_FLAG] : []], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }) as ChildProcess
    child = running
    trace('builder.child', { state: 'launched', childPid: running.pid, prompt })
    let result: StepResult = 'done'
    running.on('message', (message: unknown) => {
      if (message === 'catching-up' || message === 'busy') result = message
    })
    running.unref()
    running.once('error', () => {
      if (running !== child) return
      disable('unable to start shadow child')
      finish('failed')
    })
    running.once('close', (code: number | null) => {
      if (running !== child) return
      if (code !== 0) disable('shadow child exited unexpectedly')
      finish(code === 0 ? result : 'failed')
    })
  } catch {
    disable('unable to start shadow child')
    finish('failed')
  }
}

/// Auto mode's builder steps whole logs and feeds every other tool, as notebook-only's does: a shadow step's heap is too small.
const AUTO_HEAP_MB = 4096

/// Between two detached builders a one-shot process starts: a builder records each step, so one running is seen.
const DETACHED_GAP_MS = 60_000
let detachedStarted = false

/// Auto mode in a one-shot process (a terminal run, a spawned status): starts the quiet builder detached, so it goes
/// on after this process exits, unless one recorded a step in the last minute. `tz` is the zone the process started
/// in: a `--timezone` given to one command must not redo the notebook in that zone.
export async function startDetachedBuilder(tz: string | undefined): Promise<void> {
  if (detachedStarted || process.env.VITEST || !checkEntries()) return
  detachedStarted = true
  const { readShadowStatus } = await import('./stats.js')
  const last = readShadowStatus().lastBuild
  if (last && Date.now() - Date.parse(last.time) < DETACHED_GAP_MS) {
    trace('builder.child', { state: 'not-started', why: 'recent-step', detached: true })
    return
  }
  const execArgv = [`--max-old-space-size=${AUTO_HEAP_MB}`]
  if (import.meta.url.endsWith('.ts')) execArgv.push('--import', 'tsx')
  const env = { ...process.env }
  if (tz === undefined) delete env.TZ
  else env.TZ = tz
  const child = spawn(process.execPath, [...execArgv, fileURLToPath(runtimeEntries().child)], { detached: true, stdio: 'ignore', env })
  trace('builder.child', { state: 'launched', childPid: child.pid, detached: true })
  child.once('error', () => undefined)
  child.unref()
}

export function buildingArchive(): boolean {
  return !!child
}

export function scheduleBuild(betweenRequests = false, prompt = false): boolean {
  if (!checkEntries()) return false
  pending = true
  promptWanted ||= prompt
  const due = prompt ? Math.min(nextStep, lastLaunch + PROMPT_STEP_MS) : nextStep
  if (timer && due < timerDue) {
    clearTimeout(timer)
    timer = undefined
  }
  if (!child && !timer) {
    const delay = Math.max(0, due - Date.now())
    if (betweenRequests && !delay) launch()
    else {
      timerDue = due
      const scheduled = setTimeout(() => {
        if (!enqueueLaunch) return launch()
        enqueueLaunch(() => {
          if (timer === scheduled) launch()
        })
      }, delay).unref()
      timer = scheduled
    }
  }
  return true
}

export function fallbackMaintenance(shadow: ShadowCapture, enqueue: Enqueue) {
  let timeout: ReturnType<typeof setTimeout> | undefined
  // This helper's settings, reloaded in place when its config changes, set the step interval.
  settings = shadow
  return {
    schedule() {
      if (shadow.readFallback) enqueueLaunch = enqueue
      if (timeout) return
      // The next panel can still be parsing when the burst delay expires.
      timeout = setTimeout(() => enqueue(() => {
        if (!timeout) return
        timeout = undefined
        flushComparisons()
        const reason = shadow.readFallback
        if (shadow.enabled && reason) shadow.enabled = scheduleBuild(true, !STEP_CANNOT_FIX.has(reason))
      }), CATCH_UP_PAUSE_MS).unref()
    },
    stop() {
      clearTimeout(timeout)
      timeout = undefined
    },
  }
}

export function stopBuild(): void {
  enqueueLaunch = undefined
  pending = false
  clearTimeout(timer)
  timer = undefined
  nextStep = 0
  timerDue = 0
  promptWanted = false
  busyRetries = 0
  const running = child
  child = undefined
  running?.kill()
}
