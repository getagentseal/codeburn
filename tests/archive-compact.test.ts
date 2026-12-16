import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs, { chmodSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { compactArchive } from '../src/archive/compact.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { FrameReader, frameGeneration, framePath } from '../src/archive/frame-file.js'
import { show } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveChangeNumber } from '../src/shadow/memo.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { menubarFixture, payloadPair, periods, shapes } from './helpers/menubar-equality.js'

const file = archiveFixture()
const force = { minReclaimBytes: 0, minFreeBytes: 0, minFreeShare: 0, reserveBytes: 0 }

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
  const before = { stored: stored(), payloads: await payloads(), size: statSync(framePath(path)).size }

  const result = compactArchive(path, force)!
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

it('leaves the archive untouched when the disk fills during compaction', async () => {
  writeFileSync(file(), jsonl(first, next))
  await buildArchive()
  await reread()
  const before = stored()
  await failingWrites(path => /\.frames\.\d+$/.test(path), () => {
    expect(() => compactArchive(archivePath(), force)).toThrow(/ENOSPC/)
  })
  expect(frameFiles()).toEqual(['archive.sqlite.frames'])
  expect(stored()).toEqual(before)
  healthy()
  expect(compactArchive(archivePath(), force)!.framesReclaimed).toBe(1)
  healthy()
})

it('keeps committed frames when the disk fills during a build and finishes on the next one', async () => {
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
  healthy()
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'refuses to write into a read-only archive folder without damaging it', async () => {
    writeFileSync(file(), jsonl(first, next))
    await buildArchive()
    await reread()
    const before = stored()
    const folder = dirname(archivePath())
    const files = readdirSync(folder)
    for (const name of files) chmodSync(`${folder}/${name}`, 0o400)
    chmodSync(folder, 0o500)
    try {
      writeFileSync(file('later'), jsonl({ ...prompt('later'), sessionId: 'other' }))
      await expect(buildArchive()).rejects.toThrow()
      expect(() => compactArchive(archivePath(), force)).toThrow()
    } finally {
      chmodSync(folder, 0o700)
      for (const name of files) chmodSync(`${folder}/${name}`, 0o600)
    }
    expect(stored()).toEqual(before)
    healthy()
    expect(existsSync(framePath(archivePath(), 1))).toBe(false)
    expect((await buildArchive()).complete).toBe(true)
    healthy()
  },
)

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

it('vacuums the pages superseded frames held and stops cleanly when the disk fills', async () => {
  writeFileSync(file(), jsonl(...many(400, 'a')))
  await buildArchive()
  await reread()
  const before = stored()
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })
    return exec.call(this, sql)
  }
  let full
  try {
    full = compactArchive(archivePath(), force)!
  } finally {
    DatabaseSync.prototype.exec = exec
  }
  expect(full.framesReclaimed).toBe(1)
  expect(full.vacuumed).toBe(false)
  expect(full.skipped).toEqual(['vacuum stopped: disk full'])
  expect(stored()).toEqual(before)
  healthy()
  const free = () => readSnapshot(archivePath(), db => Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count))
  expect(free()).toBeGreaterThan(0)
  const vacuumed = compactArchive(archivePath(), force)!
  expect(vacuumed).toMatchObject({ framesReclaimed: 0, vacuumed: true, skipped: [] })
  expect(vacuumed.after.sqlite).toBeLessThan(vacuumed.before.sqlite)
  expect(free()).toBe(0)
  expect(stored()).toEqual(before)
  healthy()
})

it('keeps committed rows when the database file cannot grow during a build', async () => {
  writeFileSync(file(), jsonl(first, next))
  await buildArchive()
  writeFileSync(file(), jsonl(first, next, ...many(400, 'b')))
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = exec.call(this, sql)
    if (sql.endsWith('BEGIN IMMEDIATE')) {
      const pages = Number(this.prepare('PRAGMA page_count').get()!.page_count)
      exec.call(this, `PRAGMA max_page_count = ${pages}`)
    }
    return result
  }
  try {
    await expect(buildArchive()).rejects.toThrow(/full/)
  } finally {
    DatabaseSync.prototype.exec = exec
  }
  expect([...show(archivePath(), 'session')]).toEqual([first, next])
  healthy()
  expect((await buildArchive()).complete).toBe(true)
  expect([...show(archivePath(), 'session')]).toHaveLength(802)
  healthy()
})

it('leaves the archive files alone when a background step has nothing to do', async () => {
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
  expect(statSync(framePath(archivePath(), 1)).mode & 0o777).toBe(0o600)
  healthy()
})
