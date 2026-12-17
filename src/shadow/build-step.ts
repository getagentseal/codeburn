import { buildArchive, buildArchivedTools } from '../archive/build.js'
import { defaultAdapter, type JsonlAdapter } from '../archive/adapter.js'
import type { ArchiveProgress } from '../archive/plan.js'
import { readConfig } from '../config.js'
import { availableParallelism, constants, setPriority } from 'node:os'
import { applyPricingConfig, loadPricing } from '../models.js'
import { isSqliteBusyError } from '../sqlite.js'
import { shadowSettings } from './capture.js'
import { PROMPT_FLAG, shouldCatchUp, stepCooldown } from './build.js'
import { readShadowStatus, recordBuild, tryStartBuild, type ShadowBuild } from './stats.js'

const recent = new Error('Already built recently')
let warmed: Promise<unknown> = Promise.resolve()
const prompt = process.argv.includes(PROMPT_FLAG)
let intervalMs = 0
const cooldown = (last: ShadowBuild | null) => stepCooldown(last, intervalMs, prompt)

function inCooldown(last: ShadowBuild | null): boolean {
  return Date.now() - Date.parse(last?.time ?? '') < cooldown(last)
}

const adapter: JsonlAdapter = {
  ...defaultAdapter,
  newestFirst: true,
  async plan(sources) {
    // Recheck under the archive writer lock in case another helper won the race.
    if (!tryStartBuild(new Date().toISOString(), cooldown(readShadowStatus().lastBuild))) throw recent
    const planned = await defaultAdapter.plan(sources, {
      newestFirst: true,
      maxWorkers: Math.min(3, Math.floor(availableParallelism() / 2)),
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
  const last = readShadowStatus().lastBuild
  if (inCooldown(last)) return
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
  if (shouldContinue) signal('catching-up')
}

/** Runs one step; `warm` is the pass over the archive the entry started, stopped by `stop` when the step ends. */
export function runStep(warm: Promise<unknown>, stop: AbortController): void {
  warmed = warm
  main().catch(onError).finally(() => stop.abort())
}

function onError(error: unknown) {
  if (error === recent) return
  if (isSqliteBusyError(error) || (error as Error | undefined)?.message === 'Another archive build is already running') {
    signal('busy')
    return
  }
  recordBuild({
    time: new Date().toISOString(), seconds: (performance.now() - started) / 1000,
    filesRead: 0, complete: false, error: 'archive background build failed',
  })
}
