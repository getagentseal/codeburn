import { DatabaseSync } from 'node:sqlite'
import { rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as adapterModule from '../src/archive/adapter.js'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { days, show, stats } from '../src/archive/queries.js'
import { translateLine } from '../src/archive/translate.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('replays one provider without changing another provider state', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m', 10)))
  await buildArchive()
  writeFileSync(file(), jsonl(prompt('p'), reply('m', 20)))
  const other = { ...defaultAdapter, provider: 'other' }
  await buildArchive(Infinity, other)
  const db = new DatabaseSync(archivePath())
  db.prepare("UPDATE state SET derivation_key='changed' WHERE provider='claude'").run()
  db.close()
  unlinkSync(file())
  await buildArchive()
  const lookup = vi.spyOn(adapterModule, 'getAdapter').mockImplementation(provider => provider === 'other' ? other : defaultAdapter)
  try {
    expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
  } finally {
    lookup.mockRestore()
  }
  expect(days(archivePath(), '', '9999-12-31', 'claude').totals).toMatchObject({ calls: 1, outputTokens: 10 })
  expect(days(archivePath(), '', '9999-12-31', 'other').totals).toMatchObject({ calls: 1, outputTokens: 20 })
  expect(days(archivePath()).days).toMatchObject([{ calls: 2, outputTokens: 30 }])
  expect([...show(archivePath(), 'session')]).toHaveLength(4)
  expect([...show(archivePath(), 'session', undefined, 'claude')]).toHaveLength(2)
  expect([...show(archivePath(), 'session', undefined, 'other')]).toHaveLength(2)
})

it('uses an adapter-owned drop rule for oversized fast drops', async () => {
  const other = {
    ...defaultAdapter,
    provider: 'other',
    droppedKind: (raw: Buffer) => raw.subarray(0, 40).includes(Buffer.from('api-request'))
      ? { kind: 'api-request', rule: 'drop-other' } : undefined,
  }
  writeFileSync(file(), JSON.stringify({ type: 'api-request', payload: 'x'.repeat(2_100_000) }) + '\n')
  const result = await buildArchive(Infinity, other)
  expect(result.bytesDropped['drop-other']).toBe(result.bytesRead)
  const metrics = readSnapshot(archivePath(), db => JSON.parse(String(db.prepare('SELECT metrics FROM frames').get()?.metrics)))
  expect(metrics.rules['drop-other']).toMatchObject({ lines: 1, bytesDropped: expect.any(Number) })
})

it('translates each line once on a second provider’s first build', async () => {
  writeFileSync(file(), jsonl(reply('m')))
  await buildArchive()
  const extract = vi.fn(defaultAdapter.extract)
  await buildArchive(Infinity, { ...defaultAdapter, provider: 'other', extract })
  expect(extract).toHaveBeenCalledTimes(1)
})

it('replays unchanged frames when translatorVersion changes', async () => {
  writeFileSync(file(), jsonl(reply('m')))
  await buildArchive()
  const result = await buildArchive(Infinity, { ...defaultAdapter, translatorVersion: defaultAdapter.translatorVersion + 1 })
  expect(result).toMatchObject({ bytesRead: 0, rowsWritten: { calls: 1, state: 1 } })
})

it('reads sources written by an older filter again and reports those whose logs are gone', async () => {
  const later = '2026-04-11T09:30:00Z'
  writeFileSync(file(), jsonl(prompt('p1'), reply('m1', 40)))
  writeFileSync(file('second'), jsonl(prompt('p2', later), reply('m2', 70, later)))
  await buildArchive(Infinity, { ...defaultAdapter, filterVersion: defaultAdapter.filterVersion - 1 })
  expect(verify(archivePath()).olderFramesWithLogs).toBe(2)
  expect(stats(archivePath()).olderFormat).toEqual({ sources: 2, frames: 2 })
  unlinkSync(file('second'))

  const result = await buildArchive()
  expect(result).toMatchObject({ complete: true, filesRead: 1, sourcesReread: 1, olderFormat: { sources: 1, frames: 1 } })
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
  expect(stats(archivePath()).olderFormat).toEqual({ sources: 1, frames: 1 })
  const { days: stored, totals } = days(archivePath(), '', '9999-12-31', 'claude')
  expect(stored.map(day => [day.date, day.calls, day.olderFormat])).toEqual([['2026-04-10', 1, false], ['2026-04-11', 1, true]])
  expect(totals.olderFormatDays).toBe(1)
  expect(await buildArchive()).toMatchObject({ filesRead: 0, sourcesReread: 0 })

  const report = cli('report', '--provider', 'claude', '--from', '2026-04-10', '--to', '2026-04-11', '--format', 'json')
  expect(report.status, report.stderr).toBe(0)
  const [expected] = JSON.parse(report.stdout).daily
  rmSync(dirname(archivePath()), { recursive: true })
  await buildArchive()
  const [fresh] = days(archivePath(), '', '9999-12-31', 'claude').days
  for (const day of [fresh, expected]) {
    expect(day.date).toBe(stored[0].date)
    expect(day.calls).toBe(stored[0].calls)
    expect(Math.abs(day.cost - stored[0].cost)).toBeLessThan(1e-9)
  }
})

it('detects a stale derivation key even with unchanged facts', async () => {
  writeFileSync(file(), jsonl(reply('m')))
  await buildArchive()
  const db = new DatabaseSync(archivePath())
  db.exec("UPDATE state SET derivation_key='stale'")
  db.close()
  expect(verify(archivePath()).staleDerivationKeys).toBe(1)
})

it('matches sparse advisor iterations to the corresponding token fields', () => {
  const entry = reply('m')
  Object.assign(entry.message.usage, { iterations: [
    null, { type: 'advisor_message', input_tokens: 0 }, { type: 'message' },
    { type: 'advisor_message', output_tokens: 9, model: 'advisor' },
  ] })
  expect(translateLine(entry).calls?.slice(1)).toMatchObject([
    { input_tokens: 0, output_tokens: null, model: entry.message.model },
    { input_tokens: null, output_tokens: 9, model: 'advisor' },
  ])
})
