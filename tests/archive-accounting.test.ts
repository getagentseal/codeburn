import { writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { filterLine } from '../src/archive/filter.js'
import { show, stats } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

it('attributes compressed bytes by kind and rule while preserving source order and pointers', async () => {
  const first = prompt('p1')
  const last = prompt('p2')
  const shared = { ...reply('m1'), encrypted_content: 'opaque', password: 'a'.repeat(1000) }
  const filtered = { ...reply('m1'), password: '[redacted:assignment]' }
  const plain = reply('m2')
  const dump = { type: 'api-request' }
  writeFileSync(file(), jsonl(first, shared, dump, plain, last))
  const build = await buildArchive()
  const path = archivePath()
  const { totals, kinds, rules, unattributedCompressedBytes } = stats(path)
  expect(unattributedCompressedBytes).toBe(0)
  expect(kinds.user.compressedBytes + kinds.assistant.compressedBytes).toBe(totals.compressedBytes)
  expect(kinds['api-request'].compressedBytes).toBe(0)
  expect(rules['drop-signatures'].compressedBytes).toBe(0)
  expect(rules['redact-secrets'].compressedBytes).toBeGreaterThan(0)
  expect(totals.compressedBytes).toBe(build.bytesWrittenCompressed)
  expect(stats(path).compressedByteAttribution).toContain('estimate')
  expect([...show(path, 'session')]).toEqual([first, filtered, plain, last])
  expect([...show(path, 'session', 2)]).toEqual([last])
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)

  writeFileSync(path + '.frames', Buffer.from([255]))
  expect(verify(path).invalidFrames).toBe(1)
})

it('counts JSON escapes in changed fields and URL replacements', () => {
  const password = 'secret with "quotes"\n'.repeat(10)
  const url = 'prefix "data:image/png;base64,' + 'YWJj'.repeat(100) + '"'
  const line = filterLine(Buffer.from(JSON.stringify({ password, url })), new Map())
  const stored = JSON.parse(line.serialized!)
  for (const [rule, input, result] of [
    ['redact-secrets', password, stored.password],
    ['stub-images', url, stored.url],
  ] as const) {
    expect(line.ruleDeltas[rule]).toEqual({
      lines: 1, bytesIn: size(input), bytesKept: size(result), bytesDropped: size(input) - size(result),
    })
  }
})

it('estimates compressed bytes by kept-byte ratios', async () => {
  const first = prompt('p')
  const second = reply('m')
  writeFileSync(file(), jsonl(first, second))
  await buildArchive()
  const path = archivePath()
  const frame = readSnapshot(path, db => db.prepare('SELECT metrics, file_bytes AS bytes FROM frames').get() as { metrics: string; bytes: number })
  const metrics = JSON.parse(frame.metrics)
  const summary = stats(path)
  const kept = Object.values(metrics.kinds).reduce((total: number, delta: { bytesKept: number }) => total + delta.bytesKept, 0)
  expect(summary.totals.compressedBytes).toBe(frame.bytes)
  for (const [kind, delta] of Object.entries(metrics.kinds)) {
    expect(summary.kinds[kind].compressedBytes).toBe(Math.round(frame.bytes * delta.bytesKept / kept))
  }
  for (const [rule, delta] of Object.entries(metrics.rules)) {
    expect(summary.rules[rule].compressedBytes).toBe(Math.round(frame.bytes * delta.bytesKept / kept))
  }
  expect(summary.unattributedCompressedBytes).toBe(0)
  expect([...show(path, 'session')]).toEqual([first, second])
})

it('reports stored codecs for empty, single and mixed archives', async () => {
  await buildArchive()
  const path = archivePath()
  expect(stats(path).compression).toBeNull()
  writeFileSync(file(), jsonl(prompt('p')))
  writeFileSync(file('second'), jsonl(reply('m')))
  await buildArchive()
  const db = new DatabaseSync(path)
  try {
    db.exec("UPDATE frames SET compression='gzip'")
    expect(stats(path).compression).toBe('gzip')
    db.exec("UPDATE frames SET compression='zstd' WHERE id=(SELECT max(id) FROM frames)")
    expect(stats(path).compression).toBe('mixed')
  } finally {
    db.close()
  }
})

it('sizes the whole database and reports table sizes as unavailable without dbstat', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  await buildArchive()
  const path = archivePath()
  const exact = stats(path)
  expect(exact.databaseBytes).toBeGreaterThan(0)
  // Node 22.15's bundled SQLite has no dbstat, so only the forced case below is portable.
  if (exact.tableSizes.includes('exact')) expect(exact.tables.frames.bytes).toBeGreaterThan(0)
  else expect(exact.tables.frames).toEqual({ rows: 1, bytes: null })
  const prepare = DatabaseSync.prototype.prepare
  vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql.includes('dbstat')) throw new Error('no such table: dbstat')
    return prepare.call(this, sql)
  })
  try {
    const approximate = stats(path)
    expect(approximate.tables.frames).toEqual({ rows: 1, bytes: null })
    expect(approximate.tableSizes).toContain('unavailable')
    expect({ ...approximate, tables: undefined, tableSizes: undefined }).toEqual({ ...exact, tables: undefined, tableSizes: undefined })
  } finally {
    vi.restoreAllMocks()
  }
})

it('counts arbitrary stored metric names without inheriting object properties', async () => {
  writeFileSync(file(), jsonl(prompt('p')))
  await buildArchive()
  const path = archivePath()
  const delta = { lines: 1, bytesIn: 12, bytesKept: 4, bytesDropped: 8 }
  const metrics = Object.fromEntries(['constructor', '__proto__', 'future-rule'].map(name => [name, delta]))
  const db = new DatabaseSync(path)
  db.prepare('UPDATE frames SET metrics=?').run(JSON.stringify({ rules: metrics, kinds: metrics, redactions: {} }))
  db.close()
  const { rules, kinds } = stats(path)
  for (const name of Object.keys(metrics)) {
    expect(rules[name]).toMatchObject(delta)
    expect(kinds[name]).toMatchObject(delta)
  }
})

it('stores no compressed bytes for a frame consisting entirely of dumps', async () => {
  writeFileSync(file(), jsonl({ type: 'api-request' }))
  await buildArchive()
  const path = archivePath()
  expect(readSnapshot(path, db => db.prepare('SELECT file_bytes AS bytes FROM frames').get()?.bytes)).toBe(0)
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
})
