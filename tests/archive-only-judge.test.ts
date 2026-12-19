import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('never judges or sets the notebook aside from a process while another holds the writer lock', async () => {
  writeFileSync(file('a'), jsonl(prompt('a1', at(1, 9)), reply('a1', 30, at(1, 10))))
  expect((await buildArchive()).complete).toBe(true)
  const path = archivePath()
  // A build that committed a step (its first page now read from the WAL) and holds its next transaction open, and
  // the file's header a checkpoint writes before it grows the file to match.
  const holder = openSqlite(path, false)
  holder.exec('PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; CREATE TABLE step_probe (x); DROP TABLE step_probe; COMMIT; BEGIN IMMEDIATE')
  const fd = openSync(path, 'r+')
  const header = Buffer.alloc(100)
  readSync(fd, header, 0, 100, 0)
  const ahead = Buffer.from(header)
  ahead.writeUInt32BE(header.readUInt32BE(28) + 1000, 28)
  ahead.writeUInt32BE(header.readUInt32BE(24), 92)
  writeSync(fd, ahead, 0, 100, 0)
  let child
  try {
    // A second process stepping the notebook the way a build does.
    child = spawnSync(process.execPath, ['--import', 'tsx', '-e',
      "import('./src/archive/build.ts').then(m => m.buildArchive()).then(() => console.log('built'), error => console.log(error.message))"],
    { encoding: 'utf8', env: process.env, timeout: 60_000 })
  } finally {
    writeSync(fd, header, 0, 100, 0)
    closeSync(fd)
    holder.exec('ROLLBACK')
    holder.close()
  }
  expect(child.stdout.trim(), child.stderr).toBe('Another archive build is already running')
  expect(readdirSync(dirname(path)).filter(name => name.startsWith('broken-'))).toEqual([])
  expect(Object.entries(verify(path)).filter(([, value]) => value !== 0)).toEqual([])
}, 120_000)
