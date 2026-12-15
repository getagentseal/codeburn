import { buildArchive } from '../archive/build.js'
import { defaultAdapter, type JsonlAdapter } from '../archive/adapter.js'
import type { ArchiveProgress } from '../archive/plan.js'
import { readConfig } from '../config.js'
import { availableParallelism, constants, setPriority } from 'node:os'
import {
  loadPricing, setFlatRateModels, setFlatRateRemoved, setLocalModelSavings, setModelAliases,
  setPriceDiscounts, setPriceOverrides, setProxyPaths,
} from '../models.js'
import { isSqliteBusyError } from '../sqlite.js'
import { shadowSettings } from './capture.js'
import { BUILD_INTERVAL_MS } from './build.js'
import { readShadowStatus, recordBuild, tryStartBuild, type ShadowBuild } from './stats.js'

const recent = new Error('Already built recently')

function shouldCatchUp(last: ShadowBuild | null): boolean {
  if (last?.progress) return last.progress.mode === 'catching-up'
  return !last || (last.complete === false && !last.error)
}

function inCooldown(last: ShadowBuild | null): boolean {
  return !!last && !shouldCatchUp(last) && Date.now() - Date.parse(last.time) < BUILD_INTERVAL_MS
}

const adapter: JsonlAdapter = {
  ...defaultAdapter,
  newestFirst: true,
  plan(sources) {
    // Recheck under the archive writer lock in case another helper won the race.
    const last = readShadowStatus().lastBuild
    const interval = shouldCatchUp(last) ? 0 : BUILD_INTERVAL_MS
    if (!tryStartBuild(new Date().toISOString(), interval)) throw recent
    return defaultAdapter.plan(sources, {
      newestFirst: true,
      maxWorkers: Math.min(3, Math.floor(availableParallelism() / 2)),
    })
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
  if (!shadowSettings(config).enabled) return
  const last = readShadowStatus().lastBuild
  if (inCooldown(last)) return
  const catchingUp = shouldCatchUp(last)
  if (process.env.CODEBURN_TZ) {
    Intl.DateTimeFormat(undefined, { timeZone: process.env.CODEBURN_TZ })
    process.env.TZ = process.env.CODEBURN_TZ
  }
  await loadPricing({ localOnly: true })
  setModelAliases(config.modelAliases ?? {})
  setPriceOverrides(config.priceOverrides ?? {})
  setPriceDiscounts(config.discounts ?? {})
  setLocalModelSavings(config.localModelSavings ?? {})
  setFlatRateModels(config.flatRateModels ?? [])
  setFlatRateRemoved(config.flatRateModelsRemoved ?? [])
  setProxyPaths(config.proxyPaths ?? [])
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
  })
  if (shouldContinue) signal('catching-up')
}

main().catch(error => {
  if (error === recent) return
  if (isSqliteBusyError(error) || error?.message === 'Another archive build is already running') {
    signal('busy')
    return
  }
  recordBuild({
    time: new Date().toISOString(), seconds: (performance.now() - started) / 1000,
    filesRead: 0, complete: false, error: 'archive background build failed',
  })
})
