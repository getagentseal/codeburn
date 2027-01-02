import { formatTokens } from './format.js'
import { calculateCost, promptTokensOf } from './models.js'
import { cacheTimelines } from './optimize-one-hour-cache.js'
import type { ParsedApiCall, ProjectSummary } from './types.js'
import type { Impact, WasteFinding } from './optimize.js'

const FIVE_MINUTE_TTL_MS = 5 * 60_000
const ONE_HOUR_TTL_MS = 60 * 60_000
const MIN_RELOAD_TOKENS = 20_000
const CACHE_EXPIRY_MIN_USD = 1
const CACHE_EXPIRY_MEDIUM_USD = 5
const CACHE_EXPIRY_HIGH_USD = 20

export type CacheExpiryReload = {
  sessionId: string
  tokens: number
  costUSD: number
  gapMs: number
}

function cacheWriteTokens(call: ParsedApiCall): number {
  return Math.max(call.usage.cacheCreationInputTokens, call.cacheCreationOneHourTokens ?? 0)
}

function cacheWriteCostUSD(call: ParsedApiCall, writeTokens: number): number {
  const u = call.usage
  const oneHour = call.cacheCreationOneHourTokens ?? 0
  const tierPromptTokens = promptTokensOf(u.inputTokens, u.cacheCreationInputTokens, u.cacheReadInputTokens, oneHour)
  return calculateCost(
    call.model, 0, 0, writeTokens, 0, 0, call.speed, oneHour, call.provider, false, tierPromptTokens,
  )
}

export function cacheExpiryReloads(
  projects: ProjectSummary[],
  oneHourReloads?: Set<ParsedApiCall>,
  shares?: WasteFinding['sessions'],
): CacheExpiryReload[] {
  const reloads: CacheExpiryReload[] = []
  const largeWrite = (c: ParsedApiCall) => !c.supplementaryAccounting && cacheWriteTokens(c) > MIN_RELOAD_TOKENS
  for (const project of projects) {
    const projectKey = project.projectPath ?? project.project
    for (const session of project.sessions) {
      let usd = 0
      for (const timeline of cacheTimelines(session, largeWrite)) {
        let activeTtlMs: number | undefined
        for (let i = 0; i < timeline.length; i++) {
          const { call, ts } = timeline[i]!
          const oneHour = call.cacheCreationOneHourTokens ?? 0
          const writeTokens = cacheWriteTokens(call)
          if (i > 0 && activeTtlMs !== undefined && writeTokens > MIN_RELOAD_TOKENS) {
            const gapMs = ts - timeline[i - 1]!.ts
            if (gapMs > activeTtlMs) {
              const costUSD = cacheWriteCostUSD(call, writeTokens)
              if (costUSD > 0) {
                usd += costUSD
                if (oneHour > 0) oneHourReloads?.add(call)
                reloads.push({
                  sessionId: `${projectKey}\0${session.sessionId}`,
                  tokens: writeTokens,
                  costUSD,
                  gapMs,
                })
              }
            }
          }
          if (writeTokens > 0) {
            activeTtlMs = oneHour > 0 ? ONE_HOUR_TTL_MS : FIVE_MINUTE_TTL_MS
          } else if (activeTtlMs === undefined && call.usage.cacheReadInputTokens > 0) {
            activeTtlMs = FIVE_MINUTE_TTL_MS
          }
        }
      }
      if (usd > 0) shares?.push({ project: project.project, sessionId: session.sessionId, usd })
    }
  }
  return reloads
}

function formatGap(ms: number): string {
  if (ms < ONE_HOUR_TTL_MS) return `${(ms / 60_000).toFixed(1)} min`
  return `${(ms / ONE_HOUR_TTL_MS).toFixed(1)} h`
}

export function detectCacheExpiryReload(projects: ProjectSummary[], oneHourReloads?: Set<ParsedApiCall>): WasteFinding | null {
  const shares: WasteFinding['sessions'] = []
  const reloads = cacheExpiryReloads(projects, oneHourReloads, shares)
  const savingsUSD = reloads.reduce((sum, r) => sum + r.costUSD, 0)
  if (savingsUSD < CACHE_EXPIRY_MIN_USD) return null

  const tokensSaved = reloads.reduce((sum, r) => sum + r.tokens, 0)
  const sessions = shares.length
  const gaps = reloads.map(r => r.gapMs).sort((a, b) => a - b)
  const medianGap = gaps[Math.floor(gaps.length / 2)]!
  const largest = reloads.reduce((best, r) => (r.tokens > best.tokens ? r : best), reloads[0]!)
  const impact: Impact = savingsUSD > CACHE_EXPIRY_HIGH_USD ? 'high' : savingsUSD > CACHE_EXPIRY_MEDIUM_USD ? 'medium' : 'low'

  return {
    id: 'cache-expiry-reload',
    title: `${reloads.length} cache-expiry reload${reloads.length === 1 ? '' : 's'} re-wrote ${formatTokens(tokensSaved)} tokens`,
    explanation: `After an idle pause longer than the prompt cache lifetime (5 min, or 1 h for one-hour cache writes), the next request re-wrote the conversation as cache-creation tokens. ${reloads.length} reload${reloads.length === 1 ? '' : 's'} across ${sessions} session${sessions === 1 ? '' : 's'} re-wrote ${formatTokens(tokensSaved)} tokens (typical gap ${formatGap(medianGap)}, largest ${formatTokens(largest.tokens)} tokens after ${formatGap(largest.gapMs)}). The dollar figure prices only the cache write itself as an upper bound on what /compact before the break would save. The one-hour cache estimate excludes premiums already included here.`,
    impact,
    tokensSaved,
    savingsUSD,
    sessions: shares,
    fix: {
      type: 'paste',
      destination: 'manual',
      label: 'Shrink or clear context before stepping away:',
      text: 'Run /compact before taking a break longer than the prompt cache lifetime (5 min for standard writes, 1 h for one-hour writes), or start a fresh session when switching tasks.',
    },
  }
}
