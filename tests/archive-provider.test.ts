import { DatabaseSync } from 'node:sqlite'
import { unlinkSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import * as adapterModule from '../src/archive/adapter.js'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { days, show } from '../src/archive/queries.js'
import { translateLine } from '../src/archive/translate.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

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

it.each(['translatorVersion', 'filterVersion'] as const)('replays unchanged frames when %s changes', async version => {
  writeFileSync(file(), jsonl(reply('m')))
  await buildArchive()
  const result = await buildArchive(Infinity, { ...defaultAdapter, [version]: defaultAdapter[version] + 1 })
  expect(result).toMatchObject({ bytesRead: 0, rowsWritten: { calls: 1, state: 1 } })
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
