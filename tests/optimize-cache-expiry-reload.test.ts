import { describe, it, expect } from 'vitest'

import { detectCacheExpiryReload } from '../src/optimize-cache-expiry-reload.js'
import { detectOneHourCacheUnused } from '../src/optimize-one-hour-cache.js'
import type { ParsedApiCall, ProjectSummary } from '../src/types.js'

const START = Date.parse('2026-05-01T10:00:00Z')
const MIN = 60_000

function call(
  atMs: number,
  writeTokens: number,
  options: {
    oneHour?: number
    model?: string
    readTokens?: number
    supplementaryAccounting?: boolean
    inputTokens?: number
  } = {},
): ParsedApiCall {
  const {
    oneHour = 0,
    model = 'claude-sonnet-4-6',
    readTokens = 0,
    supplementaryAccounting,
    inputTokens = 10,
  } = options
  return {
    provider: 'claude',
    model,
    usage: {
      inputTokens,
      outputTokens: 100,
      cacheCreationInputTokens: writeTokens,
      cacheReadInputTokens: readTokens,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: 0,
    },
    costUSD: 0,
    tools: [],
    mcpTools: [],
    skills: [],
    subagentTypes: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard',
    timestamp: new Date(START + atMs).toISOString(),
    bashCommands: [],
    deduplicationKey: `c${atMs}-${model}-${writeTokens}`,
    ...(oneHour > 0 ? { cacheCreationOneHourTokens: oneHour } : {}),
    ...(supplementaryAccounting ? { supplementaryAccounting: true } : {}),
  }
}

function project(calls: ParsedApiCall[], sessionId = 's1'): ProjectSummary {
  return {
    project: 'app',
    projectPath: '/tmp/app',
    sessions: [{ sessionId, turns: [{ assistantCalls: calls }] }],
  } as unknown as ProjectSummary
}

describe('detectCacheExpiryReload', () => {
  it('returns null when requests stay inside the 5-minute cache lifetime', () => {
    const calls = Array.from({ length: 6 }, (_, i) => call(i * 4 * MIN, 100_000))
    expect(detectCacheExpiryReload([project(calls)])).toBeNull()
  })

  it('prices re-writes after pauses longer than the 5-minute lifetime', () => {
    const calls = [
      call(0, 100_000),
      call(10 * MIN, 100_000),
      call(20 * MIN, 100_000),
      call(30 * MIN, 100_000),
    ]
    const finding = detectCacheExpiryReload([project(calls)])
    expect(finding).not.toBeNull()
    expect(finding!.id).toBe('cache-expiry-reload')
    expect(finding!.tokensSaved).toBe(300_000)
    // claude-sonnet-4-6: 5-min cache write is $3.75/M -> 3 * 100k = $1.125.
    expect(finding!.savingsUSD).toBeCloseTo(1.125, 10)
    expect(finding!.impact).toBe('low')
    expect(finding!.explanation).toContain('3 reloads across 1 session')
    expect(finding!.explanation).toContain('typical gap 10.0 min')
  })

  it('respects the 1-hour lifetime after a one-hour cache write and catches pauses past 1 hour', () => {
    const withinHour = [
      call(0, 100_000, { oneHour: 100_000 }),
      call(40 * MIN, 100_000, { oneHour: 100_000 }),
      call(80 * MIN, 100_000, { oneHour: 100_000 }),
    ]
    expect(detectCacheExpiryReload([project(withinHour)])).toBeNull()

    const pastHour = [
      call(0, 100_000, { oneHour: 100_000 }),
      call(120 * MIN, 200_000, { oneHour: 200_000 }),
    ]
    const finding = detectCacheExpiryReload([project(pastHour)])
    expect(finding).not.toBeNull()
    expect(finding!.tokensSaved).toBe(200_000)
    // claude-sonnet-4-6: 1-hour cache write is $6.00/M -> 200k = $1.20.
    expect(finding!.savingsUSD).toBeCloseTo(1.2, 10)
    expect(finding!.explanation).toContain('after 2.0 h')
  })

  it('updates the active lifetime from a 1-hour write down to a 5-minute write', () => {
    const calls = [
      call(0, 100_000, { oneHour: 100_000 }),
      // Still within the 1-hour TTL, switches active lifetime to 5 min.
      call(30 * MIN, 100_000),
      // 10 min > 5 min: counts as a reload.
      call(40 * MIN, 300_000),
    ]
    const finding = detectCacheExpiryReload([project(calls)])
    expect(finding).not.toBeNull()
    expect(finding!.tokensSaved).toBe(300_000)
    expect(finding!.savingsUSD).toBeCloseTo(1.125, 10)
  })

  it('ignores writes at or below the 20K token threshold', () => {
    const calls = [
      call(0, 100_000),
      ...Array.from({ length: 20 }, (_, i) => call((i + 1) * 10 * MIN, 20_000)),
    ]
    expect(detectCacheExpiryReload([project(calls)])).toBeNull()
  })

  it('skips supplementaryAccounting calls when computing gaps and costs', () => {
    const calls = [
      call(0, 100_000),
      call(5 * MIN, 300_000, { supplementaryAccounting: true }),
      call(10 * MIN, 300_000),
    ]
    const finding = detectCacheExpiryReload([project(calls)])
    expect(finding).not.toBeNull()
    // Supplementary call is ignored, so the gap from 0 to 10 min triggers one 300K reload.
    expect(finding!.tokensSaved).toBe(300_000)
    expect(finding!.savingsUSD).toBeCloseTo(1.125, 10)
    expect(finding!.explanation).toContain('typical gap 10.0 min')
  })

  it('tracks separate timelines per model', () => {
    const calls = [
      call(0, 100_000, { model: 'claude-sonnet-4-6' }),
      // Different model keeps the wall clock busy but does not refresh sonnet's cache.
      call(3 * MIN, 100_000, { model: 'claude-opus-4-6' }),
      call(6 * MIN, 100_000, { model: 'claude-opus-4-6' }),
      call(10 * MIN, 300_000, { model: 'claude-sonnet-4-6' }),
    ]
    const finding = detectCacheExpiryReload([project(calls)])
    expect(finding).not.toBeNull()
    expect(finding!.tokensSaved).toBe(300_000)
    expect(finding!.savingsUSD).toBeCloseTo(1.125, 10)
  })

  it('ignores models with no cache-write price', () => {
    const calls = [
      call(0, 100_000, { model: 'codeburn-test-unpriced-model' }),
      call(20 * MIN, 500_000, { model: 'codeburn-test-unpriced-model' }),
    ]
    expect(detectCacheExpiryReload([project(calls)])).toBeNull()
  })

  it('prices reloads and independent premiums at the full prompt tier', () => {
    const writes = (gap: number, count: number, readTokens: number) =>
      project(Array.from({ length: count }, (_, i) => call(i * gap, 90_000, {
        model: 'claude-haiku-5-5', oneHour: 90_000, readTokens,
      })))

    // With 10 input tokens, 9,990 reads reach the 100k threshold exactly.
    expect(detectCacheExpiryReload([writes(90 * MIN, 21, 9_990)])).toBeNull()
    // Above it, 20 full writes at $1/M and 50 premiums at $0.375/M.
    expect(detectCacheExpiryReload([writes(90 * MIN, 21, 20_000)])?.savingsUSD).toBeCloseTo(1.8, 10)
    expect(detectOneHourCacheUnused([writes(2 * MIN, 50, 20_000)])?.savingsUSD).toBeCloseTo(1.6875, 10)
  })

  it('uses the five-minute boundary for a read before any visible write', () => {
    const read = call(0, 0, { readTokens: 30_000 })
    const atExpiry = call(5 * MIN, 300_000)
    expect(detectCacheExpiryReload([project([read, atExpiry])])).toBeNull()

    const afterExpiry = call(5 * MIN + 1, 300_000)
    const invalid = { ...call(4 * MIN, 0), timestamp: 'invalid' }
    const finding = detectCacheExpiryReload([project([afterExpiry, invalid, read])])
    expect(finding?.tokensSaved).toBe(300_000)
    expect(finding?.savingsUSD).toBeCloseTo(1.125, 10)
  })

  it('does not trigger on a cold-start call when no prior cache existed', () => {
    const calls = [
      call(0, 0),
      call(20 * MIN, 300_000),
    ]
    expect(detectCacheExpiryReload([project(calls)])).toBeNull()
  })
})
