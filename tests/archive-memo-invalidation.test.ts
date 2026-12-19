import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { releaseArchiveSums } from '../src/archive/status.js'
import { identityLogPath } from '../src/claude-identity.js'
import { setIncludeGatewayInTotals } from '../src/config.js'
import { getCurrency, switchCurrency } from '../src/currency.js'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { __resetGitOriginCache } from '../src/git-origin.js'
import { setPriceOverrides } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, configShape, menubarFixture, payloadPair, rounded, shapes, statusRequest, turnless, type Period } from './helpers/menubar-equality.js'

const file = archiveFixture()
afterEach(() => {
  releaseArchiveSums()
  setIncludeGatewayInTotals(false)
  setPriceOverrides({})
  __resetGitOriginCache()
})

/// The settled memos stay warm between the two pairs; each change must move
/// the archive payload exactly as it moves the session path.
async function changes(change: () => unknown, argv = shapes.all, period: Period = 'week', after?: { argv?: string[]; now?: number }) {
  const before = await payloadPair(argv, period)
  await payloadPair(argv, period)
  await change()
  const pair = await payloadPair(after?.argv ?? argv, period, after?.now)
  expect(pair.expected, 'the change moves the session path').not.toEqual(before.expected)
  expect(pair.actual).toEqual(pair.expected)
}

it('follows a display currency switch', async () => {
  await menubarFixture(file)
  writeFileSync(join(getCodeburnCacheDir(), 'exchange-rate.json'), JSON.stringify({ timestamp: Date.now(), code: 'EUR', rate: 0.9 }))
  try {
    await changes(() => switchCurrency('EUR'))
  } finally { await switchCurrency('USD') }
  expect(getCurrency().code).toBe('USD')
})

it('follows the gateway totals setting', async () => {
  await menubarFixture(file)
  await changes(() => setIncludeGatewayInTotals(true))
})

it('follows a price override and the archive step it starts', async () => {
  await menubarFixture(file)
  await changes(async () => {
    setPriceOverrides({ 'claude-sonnet-4-5': { input: 30, output: 150 } })
    expect((await buildArchive()).complete).toBe(true)
  })
})

it('follows a time zone change and the archive step it starts', async () => {
  await menubarFixture(file)
  const zone = new Date().getTimezoneOffset() > -300 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago'
  await changes(async () => {
    vi.stubEnv('TZ', zone)
    expect((await buildArchive()).complete).toBe(true)
  })
})

it('follows the picked config source', async () => {
  const { configs } = await menubarFixture(file)
  await changes(() => {}, configShape(configs[0]!), 'week', { argv: configShape(configs[1]!) })
})

it('follows an identity label edit', async () => {
  await menubarFixture(file)
  await changes(() => {
    const log = JSON.parse(readFileSync(identityLogPath(), 'utf8'))
    for (const entry of log.entries) if (entry.label === 'Work') entry.label = 'Office'
    writeFileSync(identityLogPath(), JSON.stringify(log))
  }, shapes.all, 'month')
})

it('follows an identity mark added to the log', async () => {
  await menubarFixture(file)
  await changes(() => {
    const log = JSON.parse(readFileSync(identityLogPath(), 'utf8'))
    const first = log.entries[0]
    log.entries.push({ ...first, accountHash: 'ffff', label: 'Late', observedAt: at(2, 0) })
    writeFileSync(identityLogPath(), JSON.stringify(log))
  }, shapes.all, 'month')
})

/// A session in a checkout that later works in its `app` subfolder.
async function repoSession() {
  await menubarFixture(file)
  const repo = join(process.env.HOME!, 'repo')
  mkdirSync(join(repo, 'app'), { recursive: true })
  mkdirSync(join(repo, '.git'))
  const inRepo = (entry: Record<string, unknown>, cwd = repo) => ({ ...entry, sessionId: 'nested', cwd })
  writeFileSync(file('nested'), jsonl(
    inRepo(prompt('n', at(2, 9))), inRepo(reply('n1', 50, at(2, 9, 1))),
    inRepo(prompt('m', at(2, 11)), join(repo, 'app')), inRepo(reply('m1', 70, at(2, 11, 1)), join(repo, 'app')),
  ))
  // Untouched since, so its slices are kept between reads and the folder check has to move them.
  utimesSync(file('nested'), new Date(at(2, 12)), new Date(at(2, 12)))
  expect((await buildArchive()).complete).toBe(true)
  return repo
}

it('follows a git origin set on a checkout', async () => {
  const repo = await repoSession()
  await changes(() => {
    writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = https://example.com/acme/fixture.git\n')
    __resetGitOriginCache()
  })
})

it('rolls over at midnight once the step moved to the new day', async () => {
  await menubarFixture(file)
  const midnight = new Date()
  midnight.setHours(24, 30, 0, 0)
  await changes(async () => {
    vi.useFakeTimers({ now: midnight, toFake: ['Date'] })
    try { expect((await buildArchive()).complete).toBe(true) } finally { vi.useRealTimers() }
  }, shapes.all, 'today', { now: midnight.getTime() })
})

it('moves runs when a subfolder becomes its own checkout between two reads (T-folder-disk)', async () => {
  const repo = await repoSession()
  const { periodInfo, opts } = statusRequest(shapes.all, 'week')
  const archive = async () => {
    const read = await withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(shapes.all))
    if ('reason' in read) throw new Error(read.reason)
    return rounded(read.value)
  }
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  try {
    const before = await archive()
    mkdirSync(join(repo, 'app', '.git'))
    const actual = await archive()
    clearSessionCache()
    const expected = rounded(await buildMenubarPayloadForRange(periodInfo, opts))
    expect(expected, 'the new checkout moves the session path').not.toEqual(alignNumbers(expected, before))
    expect(alignNumbers(expected, actual)).toEqual(expected)
  } finally { vi.useRealTimers() }
})
