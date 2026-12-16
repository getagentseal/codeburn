import { spawnSync } from 'node:child_process'
import fs, { appendFileSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter, readSnapshot } from '../src/archive/database.js'
import { show } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, downgradeFrames, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const first = prompt('first')
const next = reply('next')

function killAt(point: string) {
  const script = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { DatabaseSync } from 'node:sqlite'
    const point = process.argv[1]
    const { openSync, writeSync, fsyncSync, ftruncateSync } = fs
    const kill = () => {
      writeSync(1, 'killed')
      process.kill(process.pid, 'SIGKILL')
    }
    let payload
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args)
      if (String(path).endsWith('.frames')) payload = fd
      return fd
    }
    fs.writeSync = (fd, ...args) => {
      if (fd !== payload) return writeSync(fd, ...args)
      if (point === 'partial') {
        writeSync(fd, args[0], 0, 1, args[3])
        kill()
      }
      const n = writeSync(fd, ...args)
      if (point === 'append') kill()
      return n
    }
    fs.fsyncSync = fd => {
      if (fd === payload && point === 'before flush') kill()
      fsyncSync(fd)
      if (fd === payload && point === 'flush') kill()
    }
    fs.ftruncateSync = (fd, end) => {
      ftruncateSync(fd, end)
      if (fd === payload && point === 'truncate') kill()
    }
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && point === 'before commit') kill()
      const result = exec.call(this, sql)
      if (sql === 'COMMIT' && point === 'commit') kill()
      return result
    }
    syncBuiltinESMExports()
    const { buildArchive } = await import('./src/archive/build.ts')
    await buildArchive()
  `
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, point], {
    encoding: 'utf8', timeout: 15_000,
  })
  // Windows reports a self-kill as exit code 1 without a signal.
  expect(child.error).toBeUndefined()
  expect(child.stdout, child.stderr).toBe('killed')
  expect(child.status).not.toBe(0)
}

function withAppendHandlesUntruncatable(run: () => Promise<unknown>) {
  const { openSync, ftruncateSync } = fs
  const appending = new Set<number>()
  fs.openSync = (path, flags, mode) => {
    const fd = openSync(path, flags, mode)
    if (typeof flags === 'string' ? flags.includes('a') : Number(flags) & fs.constants.O_APPEND) appending.add(fd)
    return fd
  }
  fs.ftruncateSync = (fd, end) => {
    if (appending.has(fd)) throw Object.assign(new Error('EPERM: operation not permitted, ftruncate'), { code: 'EPERM' })
    ftruncateSync(fd, end)
  }
  syncBuiltinESMExports()
  return run().finally(() => {
    Object.assign(fs, { openSync, ftruncateSync })
    syncBuiltinESMExports()
  })
}

function expectHealthy(lines: unknown[]) {
  const path = archivePath()
  expect([...show(path, 'session')]).toEqual(lines)
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
}

function expectNoTail() {
  const path = archivePath()
  const bytes = readSnapshot(path, db => db.prepare('SELECT sum(file_bytes) AS bytes FROM frames').get()!.bytes)
  expect(statSync(path + '.frames').size).toBe(bytes)
}

it.each(['partial', 'append', 'before flush', 'flush', 'before commit', 'commit', 'truncate'])(
  'recovers committed frames after SIGKILL at %s', async point => {
    writeFileSync(file(), jsonl(first))
    await buildArchive()
    appendFileSync(file(), jsonl(next))
    if (point === 'truncate') killAt('partial')
    killAt(point)
    const payload = archivePath() + '.frames'
    const size = statSync(payload).size
    expectHealthy(point === 'commit' ? [first, next] : [first])
    expect(statSync(payload).size).toBe(size)
    await buildArchive()
    expectHealthy([first, next])
    expectNoTail()
  },
)

it('truncates a partial first frame where append handles cannot be truncated', async () => {
  await buildArchive()
  appendFileSync(archivePath() + '.frames', 'partial')
  writeFileSync(file(), jsonl(first))
  await withAppendHandlesUntruncatable(() => buildArchive())
  expectHealthy([first])
  expectNoTail()
})

it('cannot truncate an active writer’s uncommitted bytes', async () => {
  writeFileSync(file(), jsonl(first))
  await buildArchive()
  const path = archivePath()
  const { db } = openWriter(path)
  try {
    appendFileSync(path + '.frames', 'pending')
    const size = statSync(path + '.frames').size
    await expect(buildArchive()).rejects.toThrow(/already running/)
    expectHealthy([first])
    expect(statSync(path + '.frames').size).toBe(size)
  } finally {
    db.close()
  }
  await buildArchive()
  expectNoTail()
})

it('moves short or missing committed data aside, rebuilds from the logs and releases the database lock', async () => {
  writeFileSync(file(), jsonl(first))
  await buildArchive()
  const payload = archivePath() + '.frames'
  truncateSync(payload, 1)
  expect(verify(archivePath()).invalidFrames).toBe(1)
  expect(await buildArchive()).toMatchObject({ complete: true, setAside: { reason: 'frames-truncated' } })
  expectHealthy([first])
  unlinkSync(payload)
  expect(await buildArchive()).toMatchObject({ complete: true, setAside: { reason: 'frames-missing' } })
  expectHealthy([first])
})

it.each(['partial', 'flush'])('retries interrupted v4 migration at %s', async point => {
  writeFileSync(file(), jsonl(first))
  await buildArchive()
  const path = archivePath()
  const db = new DatabaseSync(path)
  downgradeFrames(db, path)
  db.close()
  killAt(point)
  const recovered = new DatabaseSync(path)
  expect(recovered.prepare('PRAGMA user_version').get()!.user_version).toBe(4)
  recovered.close()
  await withAppendHandlesUntruncatable(() => buildArchive())
  expectHealthy([first])
  expectNoTail()
})

it.each([first, { type: 'api-request' }])('refuses to truncate at a corrupt last offset for $type', async entry => {
  writeFileSync(file(), jsonl(first))
  await buildArchive()
  appendFileSync(file(), jsonl(entry))
  await buildArchive()
  const path = archivePath()
  const db = new DatabaseSync(path)
  db.exec('UPDATE frames SET file_offset=0 WHERE id=(SELECT max(id) FROM frames)')
  db.close()
  const original = readFileSync(path + '.frames')
  expect(verify(path).invalidFileOffsets).toBe(1)
  await expect(buildArchive()).rejects.toThrow('Invalid archive file offsets')
  expect(readFileSync(path + '.frames')).toEqual(original)
})
