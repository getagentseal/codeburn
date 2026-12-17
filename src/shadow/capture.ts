import type { CodeburnConfig } from '../config.js'
import type { DailyEntry } from '../daily-cache.js'
import type { AggregateOpts } from '../usage-aggregator.js'
import type { ArchiveInputs } from '../parser.js'
import type { ShadowDay, ShadowSample } from './compare.js'
import { readsArchive } from '../archive/tools.js'
import { archiveOnlyWanted, setArchiveOnly } from '../archive/only.js'

export type ShadowCapture = {
  enabled: boolean
  sample?: ShadowSample
  readEnabled?: boolean
  /// Notebook-only: no answer comes from the old path.
  only?: boolean
  readFallback?: string
  stepMs?: number
  // This helper already has its own normal answer for the request's period.
  normal?: boolean
  read?: ArchiveInputs & { version: string } | { reason: string }
}

export const DEFAULT_STEP_MINUTES = 5

export function stepIntervalMs(config?: CodeburnConfig): number {
  const minutes = config?.archiveStepIntervalMinutes
  const valid = typeof minutes === 'number' && Number.isFinite(minutes)
  return (valid ? Math.min(360, Math.max(1, minutes)) : DEFAULT_STEP_MINUTES) * 60_000
}

/// CODEBURN_ARCHIVE=off is the rollback switch: every reader, builder and
/// sampler stays on the old path whatever config.json says. Notebook-only
/// (`experimentalArchiveOnly`, or CODEBURN_ARCHIVE=only) turns reads and
/// steps on and answers nothing from the old path (src/archive/only.ts).
export function shadowSettings(config: CodeburnConfig) {
  const only = archiveOnlyWanted(config)
  setArchiveOnly(only)
  if (process.env.CODEBURN_ARCHIVE?.trim().toLowerCase() === 'off') return { enabled: false, readEnabled: false, stepMs: stepIntervalMs(config), only }
  const readEnabled = only || config?.experimentalArchiveRead === true
  return { enabled: readEnabled || config?.experimentalArchiveShadow === true, readEnabled, stepMs: stepIntervalMs(config), only }
}

export function captureDays(
  days: readonly DailyEntry[], from: string, to: string, opts: AggregateOpts, complete: boolean,
): ShadowSample {
  let skipReason: string | undefined
  if (opts.claudeConfigSourceId) skipReason = 'source-filter'
  else if (!readsArchive(opts.provider)) skipReason = 'unsupported-provider'
  // The archive's days compared here are Claude's; a read of another tool holds none of them.
  else if (opts.provider && opts.provider !== 'all' && opts.provider !== 'claude') skipReason = 'tool-provider'
  else if (opts.project?.length || opts.exclude?.length) skipReason = 'project-filter'
  else if (!complete) skipReason = 'product-incomplete'

  const productDays: ShadowDay[] = []
  for (const { date, providers, carried } of days) {
    if (!providers.claude) continue
    const { calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = providers.claude
    productDays.push({ date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...(carried ? { carried } : {}) })
  }
  return { productDays, from, to, selected: opts.daysSelection?.days, skipReason }
}
