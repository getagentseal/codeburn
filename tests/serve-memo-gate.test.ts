// What a resident helper's whole-payload memo is keyed on, how requests are
// routed, and when idle memory is handed back. Pure pieces of serve.ts.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

let pricingKey = 'p1'
vi.mock('../src/models.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/models.js')>(),
  getPricingGenerationKey: () => pricingKey,
}))

const { getConfigFingerprint, idleRecycleDue, outputMemoKey, rewarmed, serveRoute, widensWorkingSet, withPeriod } = await import('../src/serve.js')
const { getConfigFilePath } = await import('../src/config.js')
const { identityLogPath } = await import('../src/claude-identity.js')

describe('config fingerprint', () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-serve-memo-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    pricingKey = 'p1'
    return () => vi.unstubAllEnvs()
  })

  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }

  it('is stable while nothing it reads changed', async () => {
    expect(await getConfigFingerprint()).not.toBeNull()
    expect(await getConfigFingerprint()).toBe(await getConfigFingerprint())
  })

  it.each([
    ['config.json', () => write(getConfigFilePath(), '{"currency":"EUR"}')],
    ['the identity log', () => write(identityLogPath(), '{"version":1,"entries":[],"labels":{"a":"Work"}}')],
    ['git origins', () => write(join(process.env.CODEBURN_CACHE_DIR!, 'git-origins.json'), '{"version":1,"paths":{}}')],
    ['the pricing generation', () => { pricingKey = 'p2' }],
  ])('changes when %s changes', async (_name, change) => {
    const before = await getConfigFingerprint()
    change()
    const after = await getConfigFingerprint()
    expect(after).not.toBeNull()
    expect(after).not.toBe(before)
  })
})

describe('output memo key', () => {
  it('differs by local time zone at the same instant', () => {
    const args = ['status', '--format', 'menubar-json', '--period', 'today']
    const now = new Date('2026-12-16T12:00:00Z')
    vi.stubEnv('TZ', 'Europe/Berlin')
    const berlin = outputMemoKey(args, now)
    vi.stubEnv('TZ', 'Asia/Kolkata')
    const kolkata = outputMemoKey(args, now)
    vi.unstubAllEnvs()
    expect(berlin).not.toBe(kolkata)
  })

  it('is the same for `--period=x` and `--period x`', () => {
    const now = new Date('2026-12-16T12:00:00Z')
    expect(outputMemoKey(['status', '--format=menubar-json', '--period=week'], now))
      .toBe(outputMemoKey(['status', '--format', 'menubar-json', '--period', 'week'], now))
  })
})

describe('withPeriod', () => {
  it('swaps the value of either form and appends a missing one', () => {
    expect(withPeriod(['status', '--period', 'today', '--no-timeline'], 'lifetime')).toEqual(['status', '--period', 'lifetime', '--no-timeline'])
    expect(withPeriod(['status', '--period=today', '--no-timeline'], 'week')).toEqual(['status', '--period=week', '--no-timeline'])
    expect(withPeriod(['status', '--no-timeline'], 'month')).toEqual(['status', '--no-timeline', '--period', 'month'])
  })
})

describe('serveRoute', () => {
  const menubar = ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline']
  it.each([
    [[...menubar, '--provider', 'all', '--period', 'week']],
    [[...menubar, '--provider', 'claude', '--period=lifetime']],
    [[...menubar, '--provider', 'all', '--period', '30days', '--no-pull-requests']],
    [[...menubar, '--scope', 'combined', '--period', 'week']],
    [['status', '--format', 'menubar-json', '--period', 'month', '--no-timeline', '--no-optimize', '--no-pull-requests']],
  ])('answers the covered shape %j in this process from the archive', args => {
    expect(serveRoute(args)).toBe('archive-in-process')
  })

  it('sends an old app\'s timeline-on menu bar request straight to the normal path', () => {
    expect(serveRoute(['status', '--format', 'menubar-json', '--provider', 'all', '--period', 'today', '--no-optimize'])).toBe('normal')
  })

  it('sends a provider the archive does not hold straight to the normal path', () => {
    expect(serveRoute([...menubar, '--provider', 'not-a-tool', '--period', 'week', '--no-pull-requests'])).toBe('normal')
  })

  it('reads turns in the archive child for the config and day-list shapes', () => {
    expect(serveRoute([...menubar, '--provider', 'all', '--days', '2026-12-01,2026-12-03'])).toBe('archive-child')
    expect(serveRoute([...menubar, '--provider', 'all', '--claude-config-source', 'abc', '--period', 'all'])).toBe('archive-child')
  })

  it('leaves other commands alone', () => {
    expect(serveRoute(['models', '--format', 'json'])).toBe('other')
  })
})

describe('idle recycle', () => {
  const opts = { idleMs: 300_000, rssBytes: 1024 ** 3 }
  it('widens the working set only for an argv not asked for within the idle window', () => {
    expect(widensWorkingSet(undefined, 1_000_000, opts.idleMs)).toBe(true)
    expect(widensWorkingSet(1_000_000 - 120_000, 1_000_000, opts.idleMs)).toBe(false)
    expect(widensWorkingSet(1_000_000 - 300_000, 1_000_000, opts.idleMs)).toBe(true)
  })

  it('is due once the working set stayed the same for the idle window and memory is high', () => {
    const now = 10_000_000
    const state = { lastWideAt: now - 300_000, lastRecycleAt: 0, rss: 1.5 * 1024 ** 3, pending: 0 }
    expect(idleRecycleDue(now, state, opts)).toBe(true)
    expect(idleRecycleDue(now, { ...state, lastWideAt: now - 299_000 }, opts)).toBe(false)
    expect(idleRecycleDue(now, { ...state, rss: 900 * 1024 ** 2 }, opts)).toBe(false)
    expect(idleRecycleDue(now, { ...state, pending: 1 }, opts)).toBe(false)
    expect(idleRecycleDue(now, { ...state, lastRecycleAt: now - 60_000 }, opts)).toBe(false)
  })

  it('answers again only the status argv still polled, not the last tabs of a finished burst', () => {
    const now = 10_000_000
    const status = (period: string, provider = 'all') => ['status', '--format', 'menubar-json', '--period', period, '--provider', provider]
    const asked: [string[], number][] = [
      [status('week'), now - 500_000],
      [status('lifetime', 'claude'), now - 400_000],
      [['report', '--period', 'today'], now - 250_000],
      [status('today'), now - 10_000],
    ]
    const polled = new Map(asked.map(([args]) => [args.join(' '), args]))
    const polledAt = new Map(asked.map(([args, at]) => [args.join(' '), at]))
    expect(rewarmed(polled, polledAt, now, opts.idleMs)).toEqual([status('today')])
    polled.set(status('today', 'claude').join(' '), status('today', 'claude'))
    polledAt.set(status('today', 'claude').join(' '), now - 5_000)
    expect(rewarmed(polled, polledAt, now, opts.idleMs)).toEqual([status('today'), status('today', 'claude')])
  })
})
