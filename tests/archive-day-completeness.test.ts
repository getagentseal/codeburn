import { appendFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { archiveDays } from '../src/archive/shadow.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, readSnapshot } from '../src/archive/database.js'
import { archive, archiveFixture, dropDetail, dropOrigin, jsonl, prompt, reply } from './fixtures/archive.js'
import { defaultAdapter } from '../src/archive/adapter.js'
import { compareStatus } from '../src/shadow/compare.js'
import { flushComparisons, readShadowStatus } from '../src/shadow/stats.js'

const file = archiveFixture()

it('keeps a settled day comparable when an existing source has an unread tail from today', async () => {
  writeFileSync(file(), jsonl(prompt('p1', '2026-04-10T09:00:00Z'), reply('m1', 4, '2026-04-10T09:01:00Z'),
    prompt('p2', '2026-04-11T09:00:00Z'), reply('m2', 4, '2026-04-11T09:01:00Z')))
  const adapter = { ...defaultAdapter, discover: async () => [file()] }
  expect((await buildArchive(Infinity, adapter)).complete).toBe(true)
  appendFileSync(file(), JSON.stringify(reply('m2', 4, '2026-04-11T09:01:00Z')))
  expect((await buildArchive(Infinity, adapter)).complete).toBe(true)
  const result = archiveDays('2026-04-10', '2026-04-11')
  expect(result.days.find(day => day.date === '2026-04-10')).toMatchObject({ comparable: true })
  expect(result.days.find(day => day.date === '2026-04-11')).toMatchObject({ comparable: false, skipReason: 'unread' })
  const cli = archive('days', '--provider', 'claude', '--from', '2026-04-10', '--to', '2026-04-11')
  expect(cli.days).toMatchObject(result.days)
  compareStatus({ from: '2026-04-10', to: '2026-04-11', productDays: [] })
  flushComparisons()
  expect(readShadowStatus()).toMatchObject({ daysCompared: 1, daysSkippedByReason: { unread: 1 } })
})

it('keeps the committed prefix when a source grows during its read', async () => {
  writeFileSync(file(), jsonl(
    prompt('p1', '2026-04-10T09:00:00Z'), reply('m1', 4, '2026-04-10T09:01:00Z'),
    prompt('p2', '2026-04-11T09:00:00Z'),
  ))
  let appended = false
  const base = { ...defaultAdapter, discover: async () => [file()] }
  const mutating = { ...base, extract(parsed: unknown) {
    const line = base.extract(parsed) as { timestamp?: string; calls?: unknown[] }
    if (!appended && line.timestamp === '2026-04-11T09:00:00Z' && !line.calls?.length) {
      appended = true
      appendFileSync(file(), jsonl(reply('m2', 4, '2026-04-11T09:01:00Z')))
    }
    return line
  } }
  const first = await buildArchive(Infinity, mutating)
  expect(first.complete).toBe(false)
  const before = archiveDays('2026-04-10', '2026-04-11')
  expect(before.days.find(day => day.date === '2026-04-10')).toMatchObject({ comparable: true })
  expect(before.days.find(day => day.date === '2026-04-11')).toBeUndefined()
  compareStatus({ from: '2026-04-10', to: '2026-04-11', productDays: [{
    date: '2026-04-11', calls: 1, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  }] })
  flushComparisons()
  expect(readShadowStatus()).toMatchObject({ daysCompared: 1, daysSkippedByReason: { changed: 1 } })
  const recovered = await buildArchive(Infinity, base)
  expect(recovered.complete).toBe(true)
  expect(archiveDays('2026-04-11', '2026-04-11').days[0]).toMatchObject({ comparable: true })
})

it('bounds a never-read old source by its modification day', async () => {
  writeFileSync(file(), jsonl(prompt('p1', '2026-04-11T09:00:00Z'), reply('m1', 4, '2026-04-11T09:01:00Z')))
  const adapter = { ...defaultAdapter, discover: async () => [file()] }
  await buildArchive(Infinity, adapter)
  const old = file('old')
  writeFileSync(old, jsonl(prompt('old', '2026-04-09T09:00:00Z')))
  const stamp = new Date('2026-04-09T12:00:00Z')
  utimesSync(old, stamp, stamp)
  await buildArchive(0, { ...adapter, discover: async () => [file(), old] })
  const result = archiveDays('2026-04-09', '2026-04-11')
  expect(result.days.find(day => day.date === '2026-04-11')).toMatchObject({ comparable: true })
  expect(result.oldestAffectedDay).toBe('2026-04-09')
  expect(archiveDays('2026-04-10', '2026-04-11').oldestAffectedDay).toBeNull()
})

it('keeps the newest day comparable when an older source stops mid-file', async () => {
  writeFileSync(file(), jsonl(reply('new', 4, '2026-04-11T09:01:00Z')))
  const old = file('old')
  writeFileSync(old, jsonl(
    prompt('old', '2026-04-09T09:00:00Z'),
    ...Array.from({ length: 10_000 }, (_, index) => reply(`old-${index}`, 1, '2026-04-09T09:01:00Z')),
  ))
  const stamp = new Date(2026, 3, 9, 12)
  utimesSync(old, stamp, stamp)
  let stopped = false
  let oldLines = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => stopped ? 1_000 : 0)
  const adapter = { ...defaultAdapter, newestFirst: true, discover: async () => [file(), old], extract(parsed: unknown) {
    const line = defaultAdapter.extract(parsed) as { timestamp?: string }
    if (!stopped && line.timestamp?.startsWith('2026-04-09') && ++oldLines === 9_000) stopped = true
    return line
  } }
  try {
    expect((await buildArchive(1, adapter)).complete).toBe(false)
    const cursor = readSnapshot(archivePath(), db => db.prepare('SELECT json_extract(cursor, \'$.offset\') AS offset FROM sources WHERE path=$path').get({ path: old })) as { offset: number }
    expect(cursor.offset).toBeGreaterThan(0)
    expect(cursor.offset).toBeLessThan(statSync(old).size)
    expect(archiveDays('2026-04-11', '2026-04-11').days[0]).toMatchObject({ comparable: true })
  } finally {
    clock.mockRestore()
  }
})

it('backfills the last stored timestamp when upgrading a v5 archive', async () => {
  writeFileSync(file(), jsonl(
    prompt('p1', '2026-04-10T09:00:00Z'), reply('m1', 4, '2026-04-10T09:01:00Z'),
    prompt('p2', '2026-04-11T09:00:00Z'),
  ))
  const adapter = { ...defaultAdapter, discover: async () => [file()] }
  await buildArchive(Infinity, adapter)
  const db = openSqlite(archivePath(), false)
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE frames DROP COLUMN status; ALTER TABLE state DROP COLUMN step_started_at;
    ALTER TABLE state DROP COLUMN step_completed_at;
    DROP TABLE source_coverage;
    ALTER TABLE calls DROP COLUMN weight; ${dropDetail} ${dropOrigin}
    UPDATE sources SET cursor=json_remove(cursor, '$.lastStoredAt');
    PRAGMA user_version=5;
    COMMIT`)
  db.close()
  appendFileSync(file(), JSON.stringify(reply('m2', 4, '2026-04-11T09:01:00Z')))
  await buildArchive(0, adapter)
  expect(archiveDays('2026-04-10', '2026-04-11').days.find(day => day.date === '2026-04-10'))
    .toMatchObject({ comparable: true })
})

it('marks days affected by a source that failed to read', async () => {
  writeFileSync(file(), jsonl(prompt('p1', '2026-04-10T09:00:00Z'), reply('m1', 4, '2026-04-10T09:01:00Z')))
  const adapter = { ...defaultAdapter, discover: async () => [file()] }
  await buildArchive(Infinity, adapter)
  const broken = file('broken')
  writeFileSync(broken, '{not-json}\n')
  await buildArchive(Infinity, { ...adapter, discover: async () => [file(), broken] })
  const result = archiveDays('2026-04-10', '2026-04-10')
  expect(result.days[0]).toMatchObject({ comparable: false, skipReason: 'failed' })
})
