import { appendFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { compress } from '../src/archive/codec.js'
import { ArchiveWriter } from '../src/archive/writer.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { days, show, stats } from '../src/archive/queries.js'
import { tables } from '../src/archive/schema.js'
import { translateLine } from '../src/archive/translate.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function advisor(output: number, timestamp?: string) {
  const entry = reply('m', output, timestamp)
  const iterations = [{ type: 'advisor_message', model: 'claude-opus-4-5', output_tokens: 7 }]
  return { ...entry, message: { ...entry.message, usage: { ...entry.message.usage, iterations } } }
}

it('reports surviving rows when streams overwrite calls within and across frames', async () => {
  const dump = { type: 'api-request', content: 'x'.repeat(2 * 1024 * 1024) }
  writeFileSync(file(), jsonl(prompt('p'), advisor(1), advisor(2), dump, reply('m', 3), reply('other')))
  const first = await buildArchive()
  expect(first.rowsWritten).toMatchObject({ calls: 2, sessions: 1, sources: 1, frames: 2 })
  readSnapshot(archivePath(), db => {
    for (const table of tables) {
      expect(first.rowsWritten[table], table).toBe(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)
    }
  })

  appendFileSync(file(), jsonl(advisor(4), dump, advisor(5)))
  const appended = await buildArchive()
  expect(appended.rowsWritten).toMatchObject({ calls: 2, sessions: 1, sources: 1, frames: 2, state: 0 })
  expect(days(archivePath()).totals.calls).toBe(3)
  expect(Object.values((await buildArchive()).rowsWritten).every(n => n === 0)).toBe(true)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('keeps prompt, tool, call and result identities independent', () => {
  expect(translateLine(prompt('p')).promptId).toBe('p')
  const call = translateLine(reply('m', 10, undefined, [
    { type: 'tool_use', name: 'Write', id: 'tool', input: { file_path: 'file.ts' } },
    { type: 'tool_use', name: 'Bash' },
  ]))
  expect(call.calls?.[0]).toMatchObject({ event_id: 'm', output_tokens: 10 })
  expect(call.tools).toEqual([
    { name: 'Write', event_id: 'tool', path: 'file.ts' },
    { name: 'Bash', event_id: null, path: null },
  ])
  const result = translateLine({
    type: 'user', uuid: 'result',
    message: { role: 'user', content: [{ type: 'tool_result', is_error: true, tool_use_id: 'tool' }] },
  })
  expect(result.promptId).toBeUndefined()
  expect(result.errors).toEqual([{ event_id: 'tool', kind: 'tool_result' }])
})

it('counts advisor iterations only from the winning stream and retains its first date across builds', async () => {
  writeFileSync(file('second'), jsonl(advisor(20)))
  await buildArchive()
  writeFileSync(file(), jsonl(reply('m', 10)))
  await buildArchive()
  const path = archivePath()
  const initial = days(path)
  expect(initial.totals).toMatchObject({ calls: 1, outputTokens: 10 })
  appendFileSync(file(), jsonl(advisor(30, '2026-04-15T12:15:00Z')))
  await buildArchive()
  expect(days(path).days).toMatchObject([{ date: initial.days[0].date, calls: 2, outputTokens: 37 }])
  appendFileSync(file(), jsonl(reply('m', 40, '2026-04-16T12:15:00Z')))
  await buildArchive()
  unlinkSync(file())
  await buildArchive()
  expect(days(path).days).toMatchObject([{ date: initial.days[0].date, calls: 1, outputTokens: 40 }])
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
})

it('replays a read-only snapshot while a writer is active, then detects corrupted pointers and facts', async () => {
  const path = archivePath()
  expect(() => verify(path)).toThrow()
  expect(existsSync(path)).toBe(false)
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  await buildArchive()
  const writer = new ArchiveWriter(path)
  try {
    expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
    writer.finish(true)
  } finally {
    writer.close()
  }
  const corrupt = new DatabaseSync(path)
  corrupt.exec('UPDATE turns SET position=999; UPDATE calls SET cost=cost+1')
  corrupt.close()
  const checks = verify(path)
  expect(checks.invalidPointers).toBe(1)
  expect(checks.turns).toBeGreaterThan(0)
  expect(checks.calls).toBeGreaterThan(0)
})

it('checks JSON in superseded frames as well as compressed data in active frames', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  await buildArchive()
  writeFileSync(file(), jsonl(prompt('new')))
  await buildArchive()
  const path = archivePath()
  const writer = new ArchiveWriter(path)
  writer.finish(true)
  writer.close()
  const corrupt = new DatabaseSync(path)
  const invalid = compress(Buffer.from('{}\nbad\n'))
  writeFileSync(path + '.frames', Buffer.concat([invalid, Buffer.from([255])]))
  corrupt.prepare('UPDATE frames SET file_bytes=? WHERE superseded').run(invalid.length)
  corrupt.prepare('UPDATE frames SET file_offset=?, file_bytes=1 WHERE NOT superseded').run(invalid.length)
  corrupt.close()
  expect(verify(path)).toMatchObject({ invalidJson: 1, invalidFrames: 1 })
})

it('shares only redacted bytes across builds and detects changed and missing blob targets', async () => {
  const content = 'password=synthetic-value\n' + 'Long instructions. '.repeat(400)
  const attachment = { type: 'attachment', sessionId: 'session', attachment: { type: 'instructions', content } }
  writeFileSync(file(), jsonl(prompt('p'), attachment))
  await buildArchive()
  appendFileSync(file(), jsonl(attachment))
  expect((await buildArchive()).rowsWritten.blobs).toBe(0)
  const path = archivePath()
  const blob = readSnapshot(path, db => db.prepare('SELECT * FROM blobs').get()!)
  expect(blob.data).toContain('[redacted:assignment]')
  expect(blob.data).not.toContain('synthetic-value')
  const bytes = Buffer.byteLength(String(blob.data))
  const link = { type: 'archive_blob', sha256: blob.hash, bytes }
  expect(Array.from(show(path, 'session', 1)).slice(1)).toMatchObject([
    { attachment: { content: link } }, { attachment: { content: link } },
  ])
  const summary = stats(path)
  const frameBytes = readSnapshot(path, db => db.prepare('SELECT sum(end-start) AS bytesIn, sum(file_bytes) AS compressedBytes FROM frames').get()!)
  expect(summary.totals).toMatchObject(frameBytes)
  expect(summary.compressionRatio).toBe(summary.totals.bytesIn / summary.totals.compressedBytes)
  expect(summary).toMatchObject({
    blobs: { count: 1, bytes }, redactions: { assignment: 2 },
    rules: { 'share-boilerplate': { lines: 2 } }, tables: { blobs: { rows: 1, bytes: expect.any(Number) } },
  })
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
  const corrupt = new DatabaseSync(path)
  corrupt.exec("UPDATE blobs SET data = 'null'")
  corrupt.close()
  expect(verify(path).invalidBlobs).toBe(1)
  const remove = new DatabaseSync(path)
  remove.exec('DELETE FROM blobs')
  remove.close()
  expect(verify(path).missingBlobs).toBe(2)
})
