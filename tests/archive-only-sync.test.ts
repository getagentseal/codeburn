import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetTripwire, tripwireCounts } from '../src/archive/only.js'
import { redact, redactEmails } from '../src/archive/secrets.js'
import { getDateRange } from '../src/cli-date.js'
import { loadDailyCache } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import { buildAttributionOtlpPayload, buildOtlpPayload, deriveSpanId, wireProjectName } from '../src/sync/otlp.js'
import { collectUnsentAttribution, collectUnsentCalls } from '../src/sync/push.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { computeAttributionRecords } from '../src/yield.js'
import { archiveFixture, at, menubarSessions } from './fixtures/archive.js'
import { statusRequest } from './helpers/menubar-equality.js'

// What `sync push` (with and without --attribution), `sync auto` and `share` send, built the way sync/cli.ts and
// sharing/share-run.ts build it. Teams names a call by the sha256 of its dedup key, so a key or field that moves
// between the old way and notebook-only counts the call twice for good.

const file = archiveFixture()

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  execFileSync('git', ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', ...args], { cwd, env: { ...process.env, ...env } })
}

/// The fixture's app folder as a real repository with commits inside its sessions, so attribution has work to send.
function appRepo() {
  const app = join(process.env.HOME!, 'work', 'app')
  git(app, ['init', '-q', '-b', 'main'])
  git(app, ['remote', 'add', 'origin', 'https://github.com/example/demo.git'])
  for (const [name, time] of [['one.ts', at(8, 23, 56)], ['three.ts', at(3, 9, 2)], ['five.ts', at(4, 11, 2)], ['four.ts', at(1, 15, 2)]] as const) {
    writeFileSync(join(app, name), name)
    git(app, ['add', '.'])
    git(app, ['commit', '-q', '-m', name], { GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time })
  }
}

const PERIODS = ['today', 'week', '30days', 'month', 'all'] as const

/// The notebook keeps a call's command text redacted, as it keeps every transcript line: secrets and addresses are
/// masked, so the old way's calls are compared under the same masking. Nothing here is in the sent payload.
function redacted(calls: Awaited<ReturnType<typeof wire>>['calls']) {
  const mask = (command: string) => redactEmails(redact(command, 'command', {}), {})
  return calls.map(entry => entry.call.toolSequence ? { ...entry, call: { ...entry.call,
    toolSequence: entry.call.toolSequence.map(step => step.map(tool => typeof tool.command === 'string' ? { ...tool, command: mask(tool.command) } : tool)) } } : entry)
}

/// Every byte sync and share would send for one period, and the parts Teams keys on.
async function wire(period: string) {
  clearSessionCache()
  const { range } = getDateRange(period)
  const projects = (await parseAllSessions(range)).map(p => ({ ...p, project: wireProjectName(p.projectPath, p.project) }))
  const daily = await loadDailyCache()
  const coverageThrough = daily.complete === true && daily.watermarkTrusted === true && daily.lastComputedDate ? daily.lastComputedDate : undefined
  const { allCalls, unsent, held, frozen } = collectUnsentCalls(projects, Date.now(), { plans: {} })
  const attribution = collectUnsentAttribution(computeAttributionRecords(projects, range))
  return {
    keys: allCalls.map(c => c.call.deduplicationKey),
    spanIds: allCalls.map(c => deriveSpanId(c.call.deduplicationKey)),
    calls: allCalls,
    split: { unsent: unsent.length, held: held.length, frozen: frozen.length },
    usage: JSON.stringify(buildOtlpPayload(unsent, coverageThrough ? { coverageThrough } : undefined)),
    attribution: JSON.stringify(buildAttributionOtlpPayload(attribution.unsent)),
    attributionKeys: attribution.allItems.map(item => item.dedupKey),
  }
}

/// The share payload without its build time, the one field that differs between any two builds.
async function share(period: string) {
  clearSessionCache()
  const { periodInfo } = statusRequest(['--provider', 'all', '--no-optimize'], period as never)
  return JSON.stringify({ ...sanitizeForSharing(await buildMenubarPayloadForRange(periodInfo, { provider: 'all', optimize: false })), generated: '' })
}

describe('sync and share from notebook-only', () => {
  it('send the same bytes, dedup keys and span ids as the old way, with --attribution', async () => {
    await loadPricing()
    menubarSessions(file)
    appRepo()
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected: Record<string, Awaited<ReturnType<typeof wire>>> = {}
    for (const period of PERIODS) expected[period] = await wire(period)
    // Sync auto reads the week after a manual push; a second read must not move anything either.
    const again = await wire('week')
    expect(again.usage).toBe(expected.week!.usage)
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    process.env.CODEBURN_ARCHIVE = 'only'
    resetTripwire()
    for (const period of PERIODS) {
      const actual = await wire(period)
      const want = expected[period]!
      expect(actual.keys, `${period} dedup keys`).toEqual(want.keys)
      expect(actual.spanIds, `${period} span ids`).toEqual(want.spanIds)
      expect(actual.calls, `${period} call fields`).toEqual(redacted(want.calls))
      expect(actual.split, `${period} held and frozen`).toEqual(want.split)
      expect(actual.usage, `${period} usage payload`).toBe(want.usage)
      expect(actual.attributionKeys, `${period} attribution keys`).toEqual(want.attributionKeys)
      expect(actual.attribution, `${period} attribution payload`).toBe(want.attribution)
    }
    expect(tripwireCounts().oldParse.answer).toBe(0)
    expect(expected.all!.keys.length).toBeGreaterThan(10)
    expect(expected.all!.attributionKeys.some(key => key.startsWith('attr:c:'))).toBe(true)
  }, 180_000)

  it('share sends the same sanitized payload', async () => {
    await loadPricing()
    menubarSessions(file)
    const cache = process.env.CODEBURN_CACHE_DIR!
    vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
    const expected = { month: await share('month'), week: await share('week') }
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    process.env.CODEBURN_ARCHIVE = 'only'
    expect(await share('month')).toBe(expected.month)
    expect(await share('week')).toBe(expected.week)
  }, 180_000)
})
