import { writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { decompress } from '../src/archive/codec.js'
import { compactArchive } from '../src/archive/compact.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { FrameReader, frameGeneration } from '../src/archive/frame-file.js'
import { encodeStatus, storedRecord } from '../src/archive/projection.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { menubarFixture, payloadPair, periods, shapes } from './helpers/menubar-equality.js'

const file = archiveFixture()
const force = { minReclaimBytes: 0, minFreeBytes: 0, minFreeShare: 0, reserveBytes: 0 }

type Status = { id: number; records: unknown[]; lines: string[] }

function statuses(): Status[] {
  const path = archivePath()
  return readSnapshot(path, db => {
    const reader = new FrameReader(path, frameGeneration(db))
    try {
      return db.prepare('SELECT * FROM frames WHERE status IS NOT NULL ORDER BY id').all().map(frame => {
        const data = frame.status as string | Uint8Array
        const text = typeof data === 'string' ? data : decompress(data, frame.compression as 'zstd').toString()
        return { id: Number(frame.id), records: JSON.parse(text), lines: reader.lines(frame as never) }
      })
    } finally {
      reader.close()
    }
  })
}

function statusRows() {
  return readSnapshot(archivePath(), db => Object.fromEntries(['status_sources', 'status_days', 'status_turns', 'status_sessions']
    .map(table => [table, db.prepare(`SELECT * FROM ${table}`).all().map(row => JSON.stringify(row, (_, value) =>
      value instanceof Uint8Array ? decompress(value, value[0] === 31 ? 'gzip' : 'zstd').toString() : value)).sort()])))
}

function edit(run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(archivePath())
  try {
    run(db)
  } finally {
    db.close()
  }
}

/** Writes every status the way archives did before records could point at stored lines. */
function copyStatus() {
  const copies = statuses()
  edit(db => {
    const update = db.prepare('UPDATE frames SET status=$status WHERE id=$id')
    for (const { id, records, lines } of copies) {
      update.run({ id, status: encodeStatus(records.map(record => typeof record === 'number' ? storedRecord(lines[record]!) : record) as never) })
    }
    db.exec('UPDATE frame_file SET status_copies_through=(SELECT max(id) FROM frames)')
  })
}

async function replay() {
  edit(db => db.exec('UPDATE state SET derivation_key=NULL'))
  const built = await buildArchive()
  expect(built.complete).toBe(true)
  return built
}

function healthy() {
  expect(Object.entries(verify(archivePath())).filter(([, n]) => n !== 0)).toEqual([])
}

it('stores a status record as the position of an unchanged stored line and keeps a changed line’s record', async () => {
  const secret = 'password=secret-example-1234'
  writeFileSync(file(), jsonl(prompt('a'), reply('a'), { ...prompt('b'), message: { role: 'user', content: secret } }))
  await buildArchive()
  const [frame] = statuses()
  expect(frame!.records.slice(0, 2)).toEqual([0, 1])
  expect(frame!.records[2]).toEqual(expect.objectContaining({ entry: expect.any(Object) }))
  expect(JSON.stringify(frame!.records)).not.toContain('secret-example')
  healthy()
})

it('derives the same status rows and menu bar payloads from positions as from copies, and shares old copies once', async () => {
  await menubarFixture(file)
  const shared = statuses()
  expect(shared.some(({ records }) => records.some(record => typeof record === 'number'))).toBe(true)
  const rows = statusRows()
  const payloads: Record<string, unknown> = {}
  for (const [name, argv] of Object.entries(shapes)) {
    for (const period of periods) payloads[`${name} ${period}`] = (await payloadPair(argv, period)).actual
  }

  copyStatus()
  expect(statuses().every(({ records }) => records.every(record => typeof record !== 'number'))).toBe(true)
  // The replay derives from the copies; the compaction after it shares them.
  const rebuilt = await replay()
  expect(statusRows()).toEqual(rows)
  const result = (rebuilt as { compaction?: { statusFramesShared: number; statusBytesSaved: number } }).compaction!
  expect(result.statusFramesShared).toBe(shared.filter(({ records }) => records.some(record => typeof record === 'number')).length)
  expect(result.statusBytesSaved).toBeGreaterThan(0)
  expect(statuses().map(({ records }) => records)).toEqual(shared.map(({ records }) => records))
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT status_copies_through AS n FROM frame_file').get()!.n)).toBe(0)
  expect(compactArchive(archivePath(), force)!.statusFramesShared).toBe(0)
  await replay()
  expect(statusRows()).toEqual(rows)
  for (const [name, argv] of Object.entries(shapes)) {
    for (const period of periods) expect((await payloadPair(argv, period)).actual, `${name} ${period}`).toEqual(payloads[`${name} ${period}`])
  }
  healthy()
}, 600_000)

it('points at a filtered line whose projection filtering left as logged', async () => {
  const signed = reply('s', 10, undefined, [{ type: 'thinking', thinking: 'plan', signature: 'c2ln'.repeat(500) }, { type: 'text', text: 'done' }])
  writeFileSync(file(), jsonl(prompt('a'), signed))
  await buildArchive()
  const [frame] = statuses()
  expect(frame!.lines[1]).not.toContain('c2ln'.repeat(500))
  expect(frame!.records).toEqual([0, 1])
  healthy()
})

it('counts a status record that points past its frame’s lines', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  await buildArchive()
  edit(db => db.exec(`UPDATE frames SET status='[0,7]'`))
  expect(verify(archivePath()).invalidStatusRecords).toBe(1)
})
