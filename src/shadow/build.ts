import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dateOf } from '../archive/coverage.js'
import { stepIntervalMs, type ShadowCapture } from './capture.js'
import { flushComparisons, recordBuild, type ShadowBuild } from './stats.js'

// A read the archive declined waits at most this long for the step that lets it answer again.
export const PROMPT_STEP_MS = 60_000
export const PROMPT_FLAG = '--prompt'
export const CATCH_UP_PAUSE_MS = 250
// A fresh read declines these again whatever a step stores, so they wait for the interval.
const STEP_CANNOT_FIX = new Set(['oversized-source'])
// A step another process turned away (its write lock, a repair) tries again with a growing pause for this
// long, then every BUSY_PAUSE_MS: a lock held past a few quick retries must not cost a whole step interval.
const BUSY_WINDOW_MS = 10_000
const BUSY_PAUSE_MS = 30_000
const BUSY_DELAY_MAX_MS = 4_000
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
let busySince: number | undefined
let busyDelay = CATCH_UP_PAUSE_MS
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
  process.stderr.write(`codeburn: archive shadow disabled: ${reason.replace(/[\r\n]+/g, ' ')}\n`)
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
  const now = Date.now()
  let busyAt: number | undefined
  if (result === 'busy') {
    busySince ??= now
    if (now - busySince < BUSY_WINDOW_MS) {
      busyAt = now + busyDelay
      busyDelay = Math.min(busyDelay * 2, BUSY_DELAY_MAX_MS)
    } else {
      busyAt = now + BUSY_PAUSE_MS
      resetBusy()
    }
  } else resetBusy()
  nextStep = busyAt ?? (result === 'catching-up' ? now + CATCH_UP_PAUSE_MS
    : Math.min(now + (settings?.stepMs ?? stepIntervalMs()), nextMidnight(lastLaunch)))
  if (result === 'failed') recordBuild({ time: new Date().toISOString(), seconds: 0, filesRead: 0, complete: false, error: 'archive child failed' })
  if (result === 'catching-up' || result === 'busy' || pending) scheduleBuild()
}

function resetBusy() {
  busySince = undefined
  busyDelay = CATCH_UP_PAUSE_MS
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
    const execArgv = ['--max-old-space-size=256']
    if (import.meta.url.endsWith('.ts')) execArgv.push('--import', 'tsx')
    const running = spawn(process.execPath, [...execArgv, entryPath, ...prompt ? [PROMPT_FLAG] : []], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }) as ChildProcess
    child = running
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
  resetBusy()
  const running = child
  child = undefined
  running?.kill()
}
