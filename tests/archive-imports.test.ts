import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { getCodeburnCacheDir } from '../src/cache-dir.js'
import { DAILY_CACHE_VERSION, currentTzKey, dailyCachePath, toDateString } from '../src/daily-cache.js'
import { rescueRoot } from '../src/history-rescue.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { daysWithImported, importSaved, toolStats } from '../src/archive/imports.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function slice(calls: number, cost: number) {
  return { calls, cost, savingsUSD: 0, sessions: 1, inputTokens: 10 * calls, outputTokens: calls, cacheReadTokens: 0, cacheWriteTokens: 0 }
}
function day(date: string, providers: Record<string, ReturnType<typeof slice>>, carried = false) {
  return { date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers, ...(carried ? { carried: true } : {}) }
}
function saveDays(days: unknown[]) {
  writeFileSync(dailyCachePath(), JSON.stringify({ version: DAILY_CACHE_VERSION, savingsConfigHash: '', lastComputedDate: null, days }))
  const later = new Date(statSync(dailyCachePath()).mtimeMs + 5000)
  utimesSync(dailyCachePath(), later, later)
}

it('overlays saved day slices by the report rule and keeps slices that disappear', async () => {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  yesterday.setHours(12, 0, 0, 0)
  const recent = toDateString(yesterday)
  writeFileSync(file(), jsonl(prompt('p'), reply('m1', 10), reply('m2', 20, '2026-04-11T09:00:00Z'),
    prompt('q', yesterday.toISOString()), reply('m3', 30, yesterday.toISOString())))
  await buildArchive()
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  saveDays([
    day('2026-04-09', { claude: slice(2, 0.2), codex: slice(1, 0.1) }, true),
    day('2026-04-10', { claude: slice(5, 0.5) }),
    day('2026-04-11', { claude: slice(1, 0.01) }),
    day(recent, { claude: slice(9, 0.9) }),
  ])
  const before = readFileSync(dailyCachePath())
  expect(importSaved(archivePath())).toMatchObject({ files: 1, daySlices: 5 })
  expect(readFileSync(dailyCachePath())).toEqual(before)
  expect(importSaved(archivePath())).toMatchObject({ files: 0 })

  const { days, totals } = daysWithImported(archivePath(), '2026-01-01', '9999-12-31', 'claude')
  expect(days.map(d => [d.date, d.calls, d.source])).toEqual([
    ['2026-04-09', 2, 'imported'], ['2026-04-10', 5, 'imported'], ['2026-04-11', 1, 'archive'], [recent, 1, 'archive'],
  ])
  expect(days.find(d => d.date === '2026-04-10')).toMatchObject({ cost: 0.5, carried: true })
  expect(totals.importedDays).toBe(2)

  saveDays([day('2026-04-10', { claude: slice(5, 0.5) })])
  expect(importSaved(archivePath())).toMatchObject({ files: 1, daySlices: 1 })
  expect(daysWithImported(archivePath(), '2026-01-01', '2026-04-10', 'claude').days.map(d => d.date)).toEqual(['2026-04-10'])
  readSnapshot(archivePath(), db => {
    expect(db.prepare('SELECT count(*) AS n, sum(stale) AS stale FROM imported_days').get()).toEqual({ n: 5, stale: 4 })
  })
  expect(toolStats(archivePath()).codex).toMatchObject({ sources: 0, imported: { days: 0, staleDays: 1 } })
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('imports rescued calls as detail that never counts toward days', async () => {
  const entries = join(rescueRoot(getCodeburnCacheDir()), 'entries')
  mkdirSync(entries, { recursive: true })
  const call = (key: string) => ({ provider: 'codex', model: 'gpt-5', deduplicationKey: key, timestamp: '2026-03-01T10:00:00Z',
    usage: { inputTokens: 5 }, bashCommands: [`export GITHUB_TOKEN=ghp_${'Zq7Lm2Xv9Rt4'.repeat(3)}`] })
  writeFileSync(join(entries, 'batch.jsonl'), jsonl(
    { id: 'e1', tool: 'codex', family: 'codex-results', version: 1, path: 'x', reason: 'gone', at: '', entry: { calls: [call('k1'), call('k2')] } },
    { id: 'e2', tool: 'kimicode', family: 'session-cache', version: 1, path: 'y', reason: 'gone', at: '', entry: { turns: [{ calls: [call('k3')] }] } },
  ) + 'not json\n')
  expect(importSaved(archivePath())).toMatchObject({ files: 1, calls: 3 })
  expect(toolStats(archivePath())).toMatchObject({ codex: { imported: { calls: 2 } }, kimicode: { imported: { calls: 1 }, edits: 'not captured' } })
  readSnapshot(archivePath(), db => {
    const rows = db.prepare('SELECT date, call FROM imported_calls ORDER BY deduplication_key').all()
    expect(rows.map(row => row.date)).toEqual(['2026-03-01', '2026-03-01', '2026-03-01'])
    expect(String(rows[0]!.call)).not.toContain('Zq7Lm2Xv9Rt4')
  })
  expect(daysWithImported(archivePath(), '2000-01-01', '9999-12-31', 'codex').days).toEqual([])
})

function savedCache(extra: Record<string, unknown>) {
  mkdirSync(getCodeburnCacheDir(), { recursive: true })
  writeFileSync(dailyCachePath(), JSON.stringify({ version: DAILY_CACHE_VERSION, savingsConfigHash: '', lastComputedDate: null,
    days: [day('2026-04-09', { claude: slice(2, 0.2) })], ...extra }))
}

it('does not import a saved daily cache written in another time zone', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m1', 10)))
  await buildArchive()
  savedCache({ tzKey: 'Pacific/Kiritimati-not-this-one' })
  expect(importSaved(archivePath())).toMatchObject({ daySlices: 0 })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT count(*) AS n FROM imported_days WHERE stale=0').get()!.n)).toBe(0)
  savedCache({ tzKey: currentTzKey() })
  expect(importSaved(archivePath())).toMatchObject({ daySlices: 1 })
})

it.each([['half-written', '{"version":'], ['not a cache', '{"hello":1}'], ['an array', '[1,2]'], ['null', 'null']])(
  'a damaged saved daily cache (%s) is skipped without failing and keeps earlier history', async (_, text) => {
    writeFileSync(file(), jsonl(prompt('p'), reply('m1', 10)))
    await buildArchive()
    savedCache({})
    expect(importSaved(archivePath())).toMatchObject({ daySlices: 1 })
    writeFileSync(dailyCachePath(), text)
    expect(() => importSaved(archivePath())).not.toThrow()
    expect(readSnapshot(archivePath(), db => db.prepare('SELECT count(*) AS n FROM imported_days WHERE stale=0').get()!.n)).toBe(1)
  })
