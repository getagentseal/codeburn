import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { opened } from './db-opened.js'
import { buildHome } from './db-provider-samples.js'
import { isolated } from './fixtures/served/index.js'

test('mixed refresh keeps combined and provider reports aligned through edits and removal', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-db-mixed-'))
  const path = join(home, 'usage.sqlite')
  const tools = ['claude', 'codex', 'hermes', 'amp']
  let dispose: (() => void) | undefined
  try {
    for (const [name, value] of Object.entries(isolated(home))) vi.stubEnv(name, value)
    vi.stubEnv('CODEBURN_ARCHIVE', 'off')
    vi.stubEnv('CODEBURN_TELEMETRY', '0')
    vi.stubEnv('CODEBURN_DB_PATH', undefined)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Fixture is offline')))
    for (const tool of tools) {
      for (const [name, value] of Object.entries(await buildHome(tool, home))) vi.stubEnv(name, value)
    }
    // Give the file that will disappear its own day. This distinguishes a
    // retained historical charge from a charge reconstructed from another file.
    const prunedFile = join(home, 'amp', 'threads', 'T-b.json')
    const prunedDate = '2026-09-19'
    writeFileSync(prunedFile, readFileSync(prunedFile, 'utf8').replace('2026-09-21', prunedDate))

    // Some tools capture roots on import. Do not initialize any reader until
    // all directories have been set, then limit discovery to these fixtures.
    const { getAllProviders } = await import('../src/providers/index.js')
    const discoveries = (await getAllProviders()).map(provider => {
      const spy = vi.spyOn(provider, 'discoverSessions')
      return tools.includes(provider.name) ? spy : spy.mockResolvedValue([])
    })
    const { refreshUsageDatabase } = await import('../src/db/refresh.js')
    const { previewReport } = await import('../src/db/snapshot.js')
    const { closeDbWriter } = await import('../src/db/connection.js')
    const { loadDailyCache } = await import('../src/daily-cache.js')
    const { parseAllSessions, clearSessionCache } = await import('../src/parser.js')
    const { report } = await import('./db-provider-roundtrip.js')
    dispose = () => {
      closeDbWriter()
      clearSessionCache()
    }

    async function readReports() {
      const cache = await loadDailyCache()
      const reports: Record<string, unknown> = {}
      for (const provider of ['all', ...tools]) {
        const projects = await parseAllSessions(undefined, provider)
        expect(projects.length).toBeGreaterThan(0)
        reports[provider] = report(projects, cache)
      }
      return JSON.parse(JSON.stringify({ reports, cache }))
    }

    const logs = (files: string[]) => files.filter(path => path.startsWith(home) && /\.jsonl$|[\\/]threads[\\/]/.test(path))
    async function refreshAndCompare(before?: unknown) {
      vi.stubEnv('CODEBURN_DB_PATH', path)
      let counts!: Awaited<ReturnType<typeof refreshUsageDatabase>>
      // The update opens logs, and the count sees it.
      expect(logs(await opened(async () => { counts = await refreshUsageDatabase() })).length).toBeGreaterThan(0)
      clearSessionCache()
      for (const discovery of discoveries) discovery.mockClear()
      let actual: unknown
      expect(logs(await opened(async () => { actual = await previewReport(readReports) }))).toEqual([])
      for (const discovery of discoveries) expect(discovery).not.toHaveBeenCalled()

      vi.stubEnv('CODEBURN_DB_PATH', undefined)
      clearSessionCache()
      expect(actual).toEqual(before ?? await readReports())
      const retained = (await loadDailyCache()).days.find(day => day.date === prunedDate)?.providers.amp
      return { ...counts, retained, actual }
    }

    const initial = await refreshAndCompare()
    const file = join(home, 'amp', 'threads', 'T-a.json')
    const thread = JSON.parse(readFileSync(file, 'utf8'))
    const last = thread.messages.at(-1)
    thread.messages.push(thread.messages[0], { ...last, messageId: 3, usage: { ...last.usage, timestamp: '2026-09-21T16:00:00Z' } })
    writeFileSync(file, JSON.stringify(thread))
    const edited = await refreshAndCompare()
    expect(edited.calls).toBe(initial.calls + 1)

    expect(initial.retained?.cost).toBeGreaterThan(0)
    unlinkSync(prunedFile)
    // The old way knows only the logs that are left. The database goes on with the reports from before.
    const removed = await refreshAndCompare(edited.actual)
    expect(removed.sessions).toBe(edited.sessions)
    expect(removed.calls).toBe(edited.calls)
    expect(removed.retained).toEqual(initial.retained)
  } finally {
    dispose?.()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)

test('publishes the combined registry and replays every provider against a separate legacy reader', async () => {
  const { replayRegistry } = await import('./db-provider-fixture.js')
  const { allProviderNames } = await import('../src/providers/index.js')
  const localProviders = allProviderNames().filter(name => name !== 'vercel-gateway')
  expect(await replayRegistry()).toEqual(localProviders)
}, 250_000)

test('reconciles an older daily total after an in-place correction with the same call count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-old-day-'))
  let close: (() => void) | undefined
  try {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    for (const [k, v] of Object.entries(isolated(root, await buildHome('gemini', root)))) vi.stubEnv(k, v)
    vi.stubEnv('CODEBURN_ARCHIVE', 'off')
    vi.stubEnv('CODEBURN_FX_NO_FETCH', '1')
    vi.stubEnv('CODEBURN_DB_PATH', join(root, 'usage.sqlite'))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline provider fixture')))
    const { allowWriting } = await import('../src/db/home.js')
    allowWriting(() => true)
    const { refreshUsageDatabase } = await import('../src/db/refresh.js')
    const { database, closeDbWriter } = await import('../src/db/connection.js')
    const { readHistory } = await import('../src/db/history.js')
    close = closeDbWriter
    const worker: import('../src/db/refresh.js').WorkerBaseline = {}
    await refreshUsageDatabase(undefined, worker)
    const day = () => readHistory(database()).days.find(entry => entry.date === '2026-05-16')!.providers.gemini!
    const before = day()
    expect(before.calls).toBe(2)
    // Migrate an existing reader cache whose sealed cost has a different
    // rounding history. A new database and an unchanged restart must retain it.
    const { loadDailyCache, saveDailyCache } = await import('../src/daily-cache.js')
    const cache = await loadDailyCache()
    const saved = cache.days.find(entry => entry.date === '2026-05-16')!
    const carriedCost = before.cost + 1e-12
    saved.cost += carriedCost - before.cost
    saved.providers.gemini!.cost = carriedCost
    const untouched = cache.days.find(entry => entry.date === '2026-05-17')!
    untouched.cost += 1e-12
    untouched.providers.gemini!.cost += 1e-12
    await saveDailyCache(cache)
    closeDbWriter()
    vi.stubEnv('CODEBURN_DB_PATH', join(root, 'migrated.sqlite'))
    await refreshUsageDatabase(undefined, {})
    expect(day().cost).toBe(carriedCost)
    await refreshUsageDatabase()
    expect(day().cost).toBe(carriedCost)
    await refreshUsageDatabase(undefined, worker)
    expect(day().cost).toBe(carriedCost)
    const file = join(root, '.gemini', 'tmp', 'proj1', 'chats', 'session-a.json')
    const source = JSON.parse(readFileSync(file, 'utf8'))
    source.messages[1].tokens.output -= 100
    writeFileSync(file, JSON.stringify(source))
    await refreshUsageDatabase(undefined, worker)
    expect(day().outputTokens).toBe(before.outputTokens! - 100)
    expect(day().calls).toBe(before.calls)
    expect(readHistory(database()).days.find(entry => entry.date === untouched.date)?.providers.gemini?.cost)
      .toBe(untouched.providers.gemini!.cost)
    const corrected = day()
    await refreshUsageDatabase(undefined, {})
    expect(day()).toEqual(corrected)
  } finally {
    close?.()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30_000)
