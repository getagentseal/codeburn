import { expect, it, vi } from 'vitest'
import { getDateRange, parseDateRangeFlags } from '../src/cli-date.js'
import { toDateString } from '../src/daily-cache.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildDurablePeriod, buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, rounded, statusRequest, turnless } from './helpers/menubar-equality.js'

const file = archiveFixture()
const overview = ['--no-timeline', '--no-optimize', '--no-pull-requests']
const day = (n: number) => toDateString(new Date(at(n, 12)))

function option(argv: string[], name: string) {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

/// Desktop overview shapes the menu bar matrix does not send: custom ranges, project
/// filters, the pull request page, and `status --format json` (the plans page).
/// A past Claude range is answered by the session path (main.ts `past-range`).
it('answers the desktop range, project, pull request and plan requests from the archive like the session path', async () => {
  await menubarFixture(file)
  const shapes: [string, string[]][] = [
    ['range', [...overview, '--from', day(30), '--to', day(1)]],
    ['range-short', [...overview, '--from', day(5), '--to', day(1)]],
    ['range-claude-today', [...overview, '--provider', 'claude', '--from', day(30), '--to', toDateString(new Date())]],
    ['day', [...overview, '--day', day(1)]],
    ['project', [...overview, '--project', 'app']],
    ['project-claude', [...overview, '--provider', 'claude', '--project', 'app']],
    ['exclude', [...overview, '--exclude', 'nothing-matches']],
    ['exclude-claude', [...overview, '--provider', 'claude', '--exclude', 'nothing-matches']],
    ['pull-requests', ['--no-timeline', '--no-optimize']],
    ['pull-requests-claude', ['--no-timeline', '--no-optimize', '--provider', 'claude']],
  ]
  expect(turnless(shapes[0]![1])).toBe(true)
  expect(turnless(shapes[4]![1])).toBe(false)
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  try {
    for (const [name, argv] of shapes) {
      const { periodInfo, opts } = statusRequest(argv, 'month')
      const from = option(argv, '--from')
      const range = from ? parseDateRangeFlags(from, option(argv, '--to')) : null
      const info = range ? { range, label: 'custom' } : periodInfo
      const project = option(argv, '--project')
      const exclude = option(argv, '--exclude')
      const options = { ...opts, project: project ? [project] : [], exclude: exclude ? [exclude] : [] }
      clearSessionCache()
      const expected = rounded(await buildMenubarPayloadForRange(info, options))
      const actual = await withArchiveRead(() => buildMenubarPayloadForRange(info, options), turnless(argv))
      if ('reason' in actual) throw new Error(`${name}: archive read declined: ${actual.reason}`)
      expect(alignNumbers(expected, rounded(actual.value)), name).toEqual(expected)
    }
    for (const provider of ['all', 'claude']) {
      for (const period of ['today', 'month'] as const) {
        const durable = () => buildDurablePeriod(getDateRange(period), { provider, project: [], exclude: [] })
        const totals = ({ data }: Awaited<ReturnType<typeof buildDurablePeriod>>) => ({ cost: data.cost, calls: data.calls, savingsUSD: data.savingsUSD })
        clearSessionCache()
        const expected = totals(await durable())
        const actual = await withArchiveRead(durable)
        if ('reason' in actual) throw new Error(`plans ${provider} ${period}: archive read declined: ${actual.reason}`)
        expect(alignNumbers(expected, totals(actual.value)), `plans ${provider} ${period}`).toEqual(expected)
        if (period === 'month') expect(expected.calls).toBeGreaterThan(0)
      }
    }
  } finally {
    vi.useRealTimers()
  }
}, 600_000)
