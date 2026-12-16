import { expect, vi } from 'vitest'
import { buildArchive } from '../../src/archive/build.js'
import { getDateRange, parseDayFlag, parseDaysFlag } from '../../src/cli-date.js'
import { loadPricing } from '../../src/models.js'
import { sameNumber } from '../../src/payload-equality.js'
import { clearSessionCache, withArchiveRead } from '../../src/parser.js'
import { claudeConfigSourceId } from '../../src/providers/claude.js'
import { turnlessShape } from '../../src/serve.js'
import { buildMenubarPayloadForRange, type AggregateOpts } from '../../src/usage-aggregator.js'
import { carryDay, menubarSessions } from '../fixtures/archive.js'

export const periods = ['today', 'week', '30days', 'month', 'all', 'lifetime'] as const
export type Period = typeof periods[number]

const menubar = ['--no-optimize', '--no-timeline']
/// The argv the menu bar and the desktop send (PLAN section 1), without `--period`.
export const shapes = {
  all: ['--provider', 'all', ...menubar],
  claude: ['--provider', 'claude', ...menubar],
  combined: ['--scope', 'combined', ...menubar],
  desktop: ['--no-timeline', '--no-optimize', '--no-pull-requests'],
  desktopClaude: ['--no-timeline', '--no-optimize', '--no-pull-requests', '--provider', 'claude'],
} satisfies Record<string, string[]>

export const configShape = (configDir: string) => ['--provider', 'all', '--claude-config-source', claudeConfigSourceId(configDir), ...menubar]
export const dayShape = (day: string) => ['--provider', 'all', '--day', day, ...menubar]
export const daysShape = (days: string[]) => ['--provider', 'all', '--days', days.join(','), ...menubar]

function flag(argv: string[], name: string) {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

/// The range and options main.ts's status command builds from this argv.
export function statusRequest(argv: string[], period: Period = 'today') {
  const daysSelection = parseDaysFlag(flag(argv, '--days'))
  const periodInfo = daysSelection
    ? { range: daysSelection.range, label: daysSelection.label }
    : parseDayFlag(flag(argv, '--day')) ?? getDateRange(flag(argv, '--period') ?? period)
  const opts: AggregateOpts = {
    provider: flag(argv, '--scope') === 'combined' ? 'all' : flag(argv, '--provider') ?? 'all',
    project: [], exclude: [],
    optimize: !argv.includes('--no-optimize'),
    timeline: !argv.includes('--no-timeline'),
    claudeConfigSourceId: flag(argv, '--claude-config-source') ?? null,
    ...(argv.includes('--no-pull-requests') ? { pullRequests: false } : {}),
    daysSelection,
  }
  return { periodInfo, opts }
}

/// Drops what differs between two runs at the same instant.
export function rounded(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rounded)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generated' && key !== 'liveSessions')
      .map(([key, inner]) => [key, rounded(inner)]))
  }
  return value
}

/// `actual` with every number that agrees with `expected` under the payload
/// rule replaced by the expected one, so `toEqual` applies that rule.
export function alignNumbers(expected: unknown, actual: unknown): unknown {
  if (typeof expected === 'number' && typeof actual === 'number') return sameNumber(expected, actual) ? expected : actual
  if (Array.isArray(expected) && Array.isArray(actual)) return actual.map((inner, i) => alignNumbers(expected[i], inner))
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object' && !Array.isArray(expected) && !Array.isArray(actual)) {
    const base = expected as Record<string, unknown>
    return Object.fromEntries(Object.entries(actual).map(([key, inner]) => [key, alignNumbers(base[key], inner)]))
  }
  return actual
}

/// Whether the status command sums this argv from day facts, as main.ts and serve.ts decide.
export const turnless = (argv: string[]) => turnlessShape(['status', '--format', 'menubar-json', ...argv])

/// The normal payload and the archive payload for one request, both at the same frozen instant.
export async function payloadPair(argv: string[], period: Period = 'today', now = Date.now()) {
  vi.useFakeTimers({ now, toFake: ['Date'] })
  try {
    const { periodInfo, opts } = statusRequest(argv, period)
    // A fresh process answers each menu bar poll; a parse memo from an earlier request would hide an append.
    clearSessionCache()
    const expected = await buildMenubarPayloadForRange(periodInfo, opts)
    const actual = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv))
    if ('reason' in actual) throw new Error(`archive read declined: ${actual.reason}`)
    const normal = rounded(expected)
    return { expected: normal, actual: alignNumbers(normal, rounded(actual.value)) }
  } finally {
    vi.useRealTimers()
  }
}

export async function equalPayloads(argv: string[], period: Period = 'today', now?: number) {
  const pair = await payloadPair(argv, period, now)
  expect(pair.actual, `${argv.join(' ')} --period ${period}`).toEqual(pair.expected)
  return pair
}

/// Writes the menu bar fixture, builds the archive, and adds a carried day to
/// the daily cache. Call inside a test using `archiveFixture()`.
export async function menubarFixture(file: (name?: string) => string) {
  await loadPricing()
  const configs = menubarSessions(file)
  expect((await buildArchive()).complete).toBe(true)
  await buildMenubarPayloadForRange(getDateRange('all'), statusRequest(shapes.all).opts)
  const carried = await carryDay(20)
  return { configs, carried }
}
