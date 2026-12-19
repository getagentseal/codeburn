import { spawnSync } from 'node:child_process'
import { hash, randomBytes } from 'node:crypto'
import fs, { chmodSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { FrameReader, frameGeneration, framePath } from '../src/archive/frame-file.js'
import { show } from '../src/archive/queries.js'
import type { FrameRow } from '../src/archive/schema.js'
import { verify } from '../src/archive/verify.js'
import { archiveChangeNumber } from '../src/shadow/memo.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { menubarFixture, payloadPair, periods, shapes } from './helpers/menubar-equality.js'

const file = archiveFixture()
const force = { minReclaimBytes: 0, minFreeBytes: 0, minFreeShare: 0 }

function edit(sql: string) {
  const db = new DatabaseSync(archivePath())
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

/** Every stored line of every frame queries can reach, and every row outside the frame file's own bookkeeping. */
function stored() {
  const path = archivePath()
  return readSnapshot(path, db => {
    const reader = new FrameReader(path, frameGeneration(db))
    try {
      const frames = db.prepare(`SELECT f.*, s.path FROM frames f JOIN sources s ON s.id=f.source_id
        WHERE superseded=0 ORDER BY s.path, f.start`).all()
      const lines = frames.map(frame => [frame.path, frame.start, reader.lines(frame as never)])
      const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('frames', 'frame_file') AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
      const rows = Object.fromEntries(tables.map(({ name }) => [name,
        db.prepare(`SELECT * FROM ${String(name)}`).all().map(row => JSON.stringify(row)).sort()]))
      rows.frames = frames.map(({ file_offset: _, ...frame }) => JSON.stringify(frame))
      return { lines, rows }
    } finally {
      reader.close()
    }
  })
}

/** Rows in every table, and one hash per source over the lines of its live frames in order. */
function counts() {
  const path = archivePath()
  return readSnapshot(path, db => {
    const reader = new FrameReader(path, frameGeneration(db))
    try {
      const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
      const rows = Object.fromEntries(tables.map(({ name }) => [name, Number(db.prepare(`SELECT count(*) AS n FROM ${String(name)}`).get()!.n)]))
      const sources: Record<string, string> = {}
      for (const source of db.prepare('SELECT id, path FROM sources ORDER BY path').all()) {
        const frames = db.prepare('SELECT * FROM frames WHERE source_id=$id AND superseded=0 ORDER BY start').all({ id: source.id })
        sources[String(source.path)] = hash('sha256', frames.flatMap(frame => reader.lines(frame as never)).join('\n'))
      }
      return { rows, sources }
    } finally {
      reader.close()
    }
  })
}

async function payloads() {
  const result: Record<string, unknown> = {}
  for (const [name, argv] of Object.entries(shapes)) {
    for (const period of periods) result[`${name} ${period}`] = (await payloadPair(argv, period)).actual
  }
  return result
}

function healthy() {
  expect(Object.entries(verify(archivePath())).filter(([, n]) => n !== 0)).toEqual([])
}

function frameFiles() {
  const path = archivePath()
  return readdirSync(dirname(path)).filter(name => name.includes('.frames')).sort()
}

// A build compacts right after a filter version bump; most tests hold that back to compact by hand.
const hold = vi.hoisted(() => ({ compaction: false }))
vi.mock('../src/archive/compact.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/archive/compact.js')>()
  return { ...actual, compactArchive: (...args: Parameters<typeof actual.compactArchive>) => hold.compaction ? null : actual.compactArchive(...args) }
})

const { compactArchive } = await vi.importActual<typeof import('../src/archive/compact.js')>('../src/archive/compact.js')

beforeEach(() => {
  hold.compaction = true
})

async function reread() {
  edit('UPDATE frames SET filter_version=filter_version-1')
  const built = await buildArchive()
  expect(built.complete).toBe(true)
  expect(built.sourcesReread).toBeGreaterThan(0)
}

it('reclaims frames a reread replaced and keeps every stored line, row and menu bar payload', async () => {
  await menubarFixture(file)
  await reread()
  const path = archivePath()
  const superseded = readSnapshot(path, db => db.prepare('SELECT count(*) AS n, sum(file_bytes) AS bytes FROM frames WHERE superseded<>0').get()!)
  expect(Number(superseded.n)).toBeGreaterThan(0)
  const before = { stored: stored(), counts: counts(), payloads: await payloads(), size: statSync(framePath(path)).size }

  const result = compactArchive(path, force)!
  // The only rows that go are the superseded frames' own: dead copies of lines the live frames hold.
  const after = counts()
  expect(after.rows).toEqual({ ...before.counts.rows, frames: before.counts.rows.frames! - Number(superseded.n) })
  expect(after.sources).toEqual(before.counts.sources)
  expect(result.framesReclaimed).toBe(Number(superseded.n))
  expect(result.bytesReclaimed).toBe(Number(superseded.bytes))
  expect(result.framesKept).toBe(0)
  expect(frameFiles()).toEqual(['archive.sqlite.frames.1'])
  expect(statSync(framePath(path, 1)).size).toBe(before.size - Number(superseded.bytes))
  expect(result.after.wal).toBe(0)
  expect(stored()).toEqual(before.stored)
  expect(await payloads()).toEqual(before.payloads)
  healthy()

  // The next build appends to the new generation and reports nothing to reclaim.
  writeFileSync(file('later'), jsonl(prompt('later-1'), reply('later-2')))
  const next = await buildArchive()
  expect(next.complete).toBe(true)
  expect('compaction' in next).toBe(false)
  expect(frameFiles()).toEqual(['archive.sqlite.frames.1'])
  healthy()
}, 600_000)

it('keeps superseded frames whose lines the log no longer has', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('m1')))
  await buildArchive()
  // A shorter rewrite of the log resets the source; the old lines exist only in the old frame.
  writeFileSync(file(), jsonl(prompt('b')))
  await buildArchive()
  const result = compactArchive(archivePath(), force)!
  expect(result).toMatchObject({ framesReclaimed: 0, framesKept: 1 })
  expect(frameFiles()).toEqual(['archive.sqlite.frames'])
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT superseded FROM frames ORDER BY id').all().map(row => row.superseded))).toEqual([2, 0])
  healthy()
})

it.each([
  ['an older filter wrote it', 'filter_version-1', 0],
  ['the log itself changed', 'filter_version', 1],
])('matches a changed line by its record only when %s', async (_, version, kept) => {
  const line = { ...prompt('same-uuid'), message: { role: 'user', content: 'first wording' } }
  writeFileSync(file(), jsonl(line))
  await buildArchive()
  edit(`UPDATE frames SET filter_version=${version}`)
  writeFileSync(file(), jsonl({ ...line, message: { role: 'user', content: 'other words' } }))
  await buildArchive()
  const result = compactArchive(archivePath(), force)!
  expect(result).toMatchObject({ framesReclaimed: 1 - kept, framesKept: kept })
  healthy()
})

function killAt(point: string) {
  const script = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
    const point = process.argv[1]
    const { openSync, writeSync, fsyncSync, unlinkSync } = fs
    const kill = () => {
      writeSync(1, 'killed')
      process.kill(process.pid, 'SIGKILL')
    }
    let target
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args)
      if (/\\.frames\\.\\d+$/.test(String(path))) target = fd
      return fd
    }
    fs.writeSync = (fd, ...args) => {
      if (fd === target && point === 'partial') {
        writeSync(fd, args[0], 0, 1, args[3])
        kill()
      }
      return writeSync(fd, ...args)
    }
    fs.fsyncSync = fd => {
      fsyncSync(fd)
      if (fd === target && point === 'flush') kill()
    }
    fs.unlinkSync = path => {
      if (point === 'unlink') kill()
      unlinkSync(path)
    }
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && point === 'before commit' && target !== undefined) kill()
      const result = exec.call(this, sql)
      if (sql === 'COMMIT' && point === 'commit' && target !== undefined) kill()
      if (sql === 'VACUUM' && point === 'vacuum') kill()
      return result
    }
    syncBuiltinESMExports()
    const { compactArchive } = await import('./src/archive/compact.ts')
    compactArchive(process.env.CODEBURN_CACHE_DIR + '/archive/archive.sqlite', ${JSON.stringify(force)})
  `
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, point], {
    encoding: 'utf8', timeout: 30_000,
  })
  expect(child.error).toBeUndefined()
  expect(child.stdout, child.stderr).toBe('killed')
}

const first = prompt('first')
const next = reply('next')

it.each(['partial', 'flush', 'before commit', 'commit', 'unlink'])(
  'leaves a readable archive after SIGKILL during compaction at %s', async point => {
    writeFileSync(file(), jsonl(first, next))
    await buildArchive()
    await reread()
    const before = stored()
    killAt(point)
    expect([...show(archivePath(), 'session')]).toEqual([first, next])
    healthy()
    const committed = point === 'commit' || point === 'unlink'
    expect(readSnapshot(archivePath(), db => frameGeneration(db))).toBe(committed ? 1 : 0)
    expect(stored()).toEqual(before)
    // The next writer removes the file the interrupted run left behind.
    writeFileSync(file('later'), jsonl({ ...prompt('later'), sessionId: 'other' }))
    await buildArchive()
    expect(frameFiles()).toEqual([committed ? 'archive.sqlite.frames.1' : 'archive.sqlite.frames'])
    if (!committed) expect(compactArchive(archivePath(), force)!.framesReclaimed).toBe(1)
    expect([...show(archivePath(), 'session')]).toEqual([first, next])
    healthy()
  },
)

function failingWrites(match: (path: string) => boolean, run: () => Promise<unknown> | unknown) {
  const { openSync, writeSync } = fs
  const failing = new Set<number>()
  fs.openSync = ((path: fs.PathLike, ...args: never[]) => {
    const fd = (openSync as (...values: unknown[]) => number)(path, ...args)
    if (match(String(path))) failing.add(fd)
    return fd
  }) as typeof fs.openSync
  fs.writeSync = ((fd: number, ...args: never[]) => {
    if (failing.has(fd)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    return (writeSync as (...values: unknown[]) => number)(fd, ...args)
  }) as typeof fs.writeSync
  syncBuiltinESMExports()
  return Promise.resolve().then(run).finally(() => {
    Object.assign(fs, { openSync, writeSync })
    syncBuiltinESMExports()
  })
}

it('keeps what was saved readable when a write fails, and the next step picks up from there', async () => {
  writeFileSync(file(), jsonl(first))
  await buildArchive()
  writeFileSync(file(), jsonl(first, next))
  await failingWrites(path => path.endsWith('.frames'), async () => {
    await expect(buildArchive()).rejects.toThrow(/ENOSPC/)
  })
  expect([...show(archivePath(), 'session')]).toEqual([first])
  healthy()
  expect((await buildArchive()).complete).toBe(true)
  expect([...show(archivePath(), 'session')]).toEqual([first, next])

  await reread()
  const before = stored()
  await failingWrites(path => /\.frames\.\d+$/.test(path), () => {
    expect(() => compactArchive(archivePath(), force)).toThrow(/ENOSPC/)
  })
  expect(frameFiles()).toEqual(['archive.sqlite.frames'])
  expect(stored()).toEqual(before)
  healthy()
  expect(compactArchive(archivePath(), force)!.framesReclaimed).toBeGreaterThan(0)
  expect([...show(archivePath(), 'session')]).toEqual([first, next])
  healthy()
})

it('refuses to drop a superseded frame that facts still point to', async () => {
  writeFileSync(file(), jsonl(first, next))
  await buildArchive()
  await reread()
  edit('UPDATE calls SET frame_id=(SELECT min(id) FROM frames WHERE superseded<>0)')
  const before = stored()
  expect(() => compactArchive(archivePath(), force)).toThrow(/still has calls rows/)
  expect(frameFiles()).toEqual(['archive.sqlite.frames'])
  expect(stored()).toEqual(before)
})

function many(count: number, prefix: string) {
  // Distinct redacted prompts keep their own status records, too large for a single page.
  return Array.from({ length: count }, (_, index) => [
    { ...prompt(`${prefix}-p${index}`), message: { role: 'user', content: `${randomBytes(300).toString('hex')} someone@example.org` } },
    reply(`${prefix}-r${index}`),
  ]).flat()
}

it('vacuums the pages superseded frames held', async () => {
  writeFileSync(file(), jsonl(...many(400, 'a')))
  await buildArchive()
  await reread()
  const before = stored()
  const free = () => readSnapshot(archivePath(), db => Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count))
  expect(compactArchive(archivePath(), { ...force, minFreeBytes: Infinity })).toMatchObject({ framesReclaimed: 1, vacuumed: false })
  expect(free()).toBeGreaterThan(0)
  const vacuumed = compactArchive(archivePath(), force)!
  expect(vacuumed).toMatchObject({ framesReclaimed: 0, vacuumed: true, skipped: [] })
  expect(vacuumed.after.sqlite).toBeLessThan(vacuumed.before.sqlite)
  expect(free()).toBe(0)
  expect(stored()).toEqual(before)
  healthy()
})

it('leaves the archive files alone when a background step has nothing to do', async () => {
  hold.compaction = false
  const step = { ...defaultAdapter, newestFirst: true }
  writeFileSync(file(), jsonl(first, next))
  await buildArchive(Infinity, step)
  // An open reader keeps the write-ahead log, as the menu bar helper does between reads.
  const reader = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    reader.prepare('SELECT count(*) FROM frames').get()
    const change = archiveChangeNumber()
    const before = change()
    expect(before).toBeDefined()
    expect((await buildArchive(Infinity, step)).complete).toBe(true)
    expect(change()).toBe(before)
  } finally {
    reader.close()
  }
})

it('drops frames a reread of the same file replaced for a newer filter, even where a line has no record id', async () => {
  const title = (text: string) => ({ type: 'ai-title', sessionId: 'session', aiTitle: text })
  writeFileSync(file(), jsonl(prompt('a'), title('first title')))
  await buildArchive()
  edit('UPDATE frames SET filter_version=filter_version-1')
  // A newer filter stores the same logged line differently; a file that only grew stands in for that here.
  writeFileSync(file(), jsonl(prompt('a'), title('first title, longer')))
  expect((await buildArchive()).sourcesReread).toBe(1)
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT superseded FROM frames ORDER BY id').all().map(row => row.superseded))).toEqual([3, 0])
  expect(compactArchive(archivePath(), force)).toMatchObject({ framesReclaimed: 1, framesKept: 0 })
  healthy()
})

it('leaves no readable trace of a dropped frame, and writes the new frame file private', async () => {
  const marker = 'wordingmarker'.repeat(4)
  const line = { ...prompt('same-uuid'), message: { role: 'user', content: marker } }
  writeFileSync(file(), jsonl(line))
  await buildArchive()
  const raw = () => readdirSync(dirname(archivePath())).filter(name => name.startsWith('archive.sqlite') && !name.includes('.frames'))
    .some(name => fs.readFileSync(dirname(archivePath()) + '/' + name).includes(marker))
  expect(raw()).toBe(true)
  edit('UPDATE frames SET filter_version=filter_version-1')
  writeFileSync(file(), jsonl({ ...line, message: { role: 'user', content: 'other words' } }))
  await buildArchive()
  expect(compactArchive(archivePath(), { ...force, minFreeBytes: Infinity })).toMatchObject({ framesReclaimed: 1, vacuumed: false })
  expect(raw()).toBe(false)
  // Windows keeps no POSIX mode bits; the profile folder's access list keeps the archive private there.
  if (process.platform !== 'win32') expect(statSync(framePath(archivePath(), 1)).mode & 0o777).toBe(0o600)
  healthy()
})

const token = 'ghp_' + 'b'.repeat(36)

/** Stands in for a frame an older redactor wrote: the last frame's lines and status hold the token again. */
function unredactLastFrame() {
  const path = archivePath()
  const db = new DatabaseSync(path)
  try {
    const frame = db.prepare('SELECT * FROM frames ORDER BY id DESC LIMIT 1').get() as never as FrameRow & { id: number; status: string }
    const reader = new FrameReader(path, frameGeneration(db))
    const lines = reader.lines(frame).map(line => line.replaceAll('[redacted:github]', token))
    reader.close()
    const data = zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n'))
    const fd = fs.openSync(framePath(path, frameGeneration(db)), 'r+')
    fs.ftruncateSync(fd, frame.file_offset)
    fs.writeSync(fd, data, 0, data.length, frame.file_offset)
    fs.closeSync(fd)
    db.prepare(`UPDATE frames SET file_bytes=$bytes, compression='zstd', filter_version=filter_version-1, status=$status WHERE id=$id`)
      .run({ id: frame.id, bytes: data.length, status: JSON.stringify([{ entry: { type: 'user', text: token } }]) })
    return lines.length
  } finally {
    db.close()
  }
}

it('stores a kept frame an older redactor wrote under the current one, line for line', async () => {
  writeFileSync(file('gone'), jsonl({ ...prompt('secret'), sessionId: 'other', message: { role: 'user', content: `use ${token} here` } }))
  await buildArchive()
  const count = unredactLastFrame()
  hold.compaction = false
  // The log was replaced and no longer has the line, so its frame is kept. Renamed
  // over the old one, since Linux gives a log written after a delete the freed inode.
  writeFileSync(file('gone') + '.new', jsonl({ ...prompt('later'), sessionId: 'other' }, reply('more')))
  fs.renameSync(file('gone') + '.new', file('gone'))
  await buildArchive(Infinity)
  const kept = () => readSnapshot(archivePath(), db => {
    const frame = db.prepare('SELECT * FROM frames WHERE superseded=2').get() as never as FrameRow & { status: string }
    const reader = new FrameReader(archivePath(), frameGeneration(db))
    try {
      return { lines: reader.lines(frame), status: String(frame.status) }
    } finally {
      reader.close()
    }
  })
  expect(kept().lines).toHaveLength(count)
  expect(kept().lines.join('')).not.toContain(token)
  expect(kept().lines.join('')).toContain('[redacted:github]')
  expect(kept().status).not.toContain(token)
  healthy()
})

it('compacts right after a filter version bump, however few bytes it frees', async () => {
  hold.compaction = false
  writeFileSync(file(), jsonl(first, next))
  await buildArchive()
  edit('UPDATE frames SET filter_version=filter_version-1')
  expect((await buildArchive()).compaction).toMatchObject({ framesReclaimed: 1 })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT count(*) AS n FROM frames WHERE superseded<>0').get()!.n)).toBe(0)
})

it('keeps every frame file of the archive private', async () => {
  writeFileSync(file(), jsonl(first, next))
  await buildArchive()
  await reread()
  compactArchive(archivePath(), force)
  chmodSync(framePath(archivePath(), 1), 0o644)
  writeFileSync(file('later'), jsonl({ ...prompt('later'), sessionId: 'other' }))
  await buildArchive()
  // Windows keeps no POSIX mode bits; the profile folder's access list keeps the archive private there.
  if (process.platform !== 'win32') expect(statSync(framePath(archivePath(), 1)).mode & 0o777).toBe(0o600)
})
