import { buildArchive, buildArchivedTools } from '../archive/build.js'
import { defaultAdapter, type JsonlAdapter } from '../archive/adapter.js'
import type { ArchiveProgress } from '../archive/plan.js'
import { readConfig, type CodeburnConfig } from '../config.js'
import { availableParallelism, constants, setPriority } from 'node:os'
import { applyPricingConfig, loadPricing } from '../models.js'
import { isSqliteBusyError } from '../sqlite.js'
import { shadowSettings } from './capture.js'
import { PROMPT_FLAG, shouldCatchUp, stepCooldown } from './build.js'
import { readShadowStatus, recordBuild, tryStartBuild, type ShadowBuild } from './stats.js'
import { trace, traceError } from '../archive/trace.js'

const recent = new Error('Already built recently')
let warmed: Promise<unknown> = Promise.resolve()
const prompt = process.argv.includes(PROMPT_FLAG)
let intervalMs = 0
const cooldown = (last: ShadowBuild | null) => stepCooldown(last, intervalMs, prompt)

function inCooldown(last: ShadowBuild | null): boolean {
  return Date.now() - Date.parse(last?.time ?? '') < cooldown(last)
}

/// Workers a background build reads with, in its read pipeline and its status pool alike: it shares the machine.
const BACKGROUND_WORKERS = Math.min(3, Math.floor(availableParallelism() / 2))

const adapter: JsonlAdapter = {
  ...defaultAdapter,
  newestFirst: true,
  async plan(sources) {
    // Recheck under the archive writer lock in case another helper won the race.
    if (!tryStartBuild(new Date().toISOString(), cooldown(readShadowStatus().lastBuild))) throw recent
    const planned = await defaultAdapter.plan(sources, {
      newestFirst: true,
      maxWorkers: BACKGROUND_WORKERS,
    })
    await warmed
    return planned
  },
}

const started = performance.now()
function signal(value: string): void {
  if (process.connected) process.send?.(value)
}

process.on('disconnect', () => process.exit(0))
process.channel?.unref()

async function main() {
  const config = await readConfig()
  const settings = shadowSettings(config)
  if (!settings.enabled) return
  intervalMs = settings.stepMs
  // The local day decides whether the last build still covers today.
  if (process.env.CODEBURN_TZ) {
    Intl.DateTimeFormat(undefined, { timeZone: process.env.CODEBURN_TZ })
    process.env.TZ = process.env.CODEBURN_TZ
  }
  process.env.CODEBURN_ARCHIVE_STATUS_WORKERS ??= String(BACKGROUND_WORKERS)
  if (settings.auto) return autoBuild(config)
  const last = readShadowStatus().lastBuild
  if (inCooldown(last)) {
    trace('builder', { mode: 'shadow', outcome: 'cooldown' })
    return
  }
  const catchingUp = shouldCatchUp(last)
  await loadPricing({ localOnly: true })
  applyPricingConfig(config)
  try { setPriority(constants.priority.PRIORITY_LOW) } catch { /* not supported on every platform */ }
  let progressSnapshot: ArchiveProgress | undefined
  let workRemained = false
  const result = await buildArchive(catchingUp ? 5 : 2, adapter, (progress, remained) => {
    progressSnapshot = progress
    workRemained = remained
  })
  const progressResult = progressSnapshot!
  const bytesRate = result.seconds > 0 ? result.bytesRead / result.seconds : 0
  const shouldContinue = workRemained && progressResult.filesRemaining > 0
  const progress: NonNullable<ShadowBuild['progress']> = {
    mode: shouldContinue ? 'catching-up' : 'keeping-up',
    ...progressResult,
    estimatedSecondsRemaining: progressResult.bytesRemaining === 0 ? 0
      : bytesRate > 0 ? progressResult.bytesRemaining / bytesRate : null,
  }
  recordBuild({
    time: new Date().toISOString(),
    seconds: result.seconds,
    filesRead: result.filesRead,
    complete: result.complete,
    error: result.errors.length ? 'archive build incomplete' : undefined,
    progress,
    ...'setAside' in result ? { setAside: result.setAside } : {},
  })
  // The other tools read from the archive step after Claude's build is recorded, so a helper
  // that checks the cooldown meanwhile sees it, from their stored sessions.
  await buildArchivedTools(2, true).catch(() => undefined)
  trace('builder', { mode: 'shadow', outcome: shouldContinue ? 'catching-up' : 'keeping-up', filesRead: result.filesRead, complete: result.complete })
  if (shouldContinue) signal('catching-up')
}

/// Auto mode: builds as notebook-only's step does (Claude newest first in whole logs, then every other tool fed and
/// copied, prices and rules redone), but quietly: low priority, the shadow step's worker cap, two-second steps with a
/// pause between them, each recorded. It stops when nothing is left, when there is no room, or at once when another
/// CodeBurn holds the notebook's writer lock (that one is the builder). It prices as answers do.
async function autoBuild(config: CodeburnConfig) {
  await warmed
  await loadPricing()
  applyPricingConfig(config)
  try { setPriority(constants.priority.PRIORITY_LOW) } catch { /* not supported on every platform */ }
  const { autoBuild: step } = await import('../archive/only.js')
  let filesRead = 0
  let complete = false
  const record = () => recordBuild({ time: new Date().toISOString(), seconds: (performance.now() - started) / 1000, filesRead, complete })
  const outcome = await step({
    workers: BACKGROUND_WORKERS, seconds: 2, pauseMs: AUTO_PAUSE_MS,
    onStep: step => {
      filesRead += step.filesRead
      complete = step.complete
      record()
    },
  })
  trace('builder', { mode: 'auto', outcome, filesRead, complete })
  if (outcome === 'busy') return signal('busy')
  record()
}

const AUTO_PAUSE_MS = 250

/** Runs one step; `warm` is the pass over the archive the entry started, stopped by `stop` when the step ends. */
export function runStep(warm: Promise<unknown>, stop: AbortController): void {
  warmed = warm
  main().catch(onError).finally(() => stop.abort())
}

function onError(error: unknown) {
  if (error === recent) {
    trace('builder', { outcome: 'recent' })
    return
  }
  if (isSqliteBusyError(error) || (error as Error | undefined)?.message === 'Another archive build is already running') {
    trace('builder', { outcome: 'busy' })
    signal('busy')
    return
  }
  traceError('builder', error)
  recordBuild({
    time: new Date().toISOString(), seconds: (performance.now() - started) / 1000,
    filesRead: 0, complete: false, error: 'archive background build failed',
  })
}
