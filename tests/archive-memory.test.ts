import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { MAX_RECORD_BYTES, readFrame } from '../src/archive/read.js'
import { show, stats } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readSync(fd: number, buf: Buffer, offset: number, length: number, position: number) {
      return fs.readSync(fd, buf, offset, position === 3 ? 1 : length, position)
    },
  }
})

const file = archiveFixture()

it('assembles the entire record after a short read at the window boundary', () => {
  const first = jsonl({ id: 1 })
  const path = file()
  writeFileSync(path, first + jsonl({ id: 2 }))
  const { size, dev, ino } = statSync(path)
  const source = { path, size, ordinal: 0, reset: false, offset: 0, inode: `${dev}:${ino}` }
  expect(readFrame({ source, start: 0, end: 3 })).toMatchObject({ frame: { end: first.length } })
})

it('retains a multi-window line once and resumes at the start of an unfinished dump', async () => {
  const first = prompt('p1')
  const long = { ...first, uuid: 'p2', message: { role: 'user', content: '東京'.repeat(250_000) } }
  writeFileSync(file(), jsonl(first, long) + '{"type":"api-request","data":"')
  const block = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 16; i++) appendFileSync(file(), block)
  expect(await buildArchive()).toMatchObject({ complete: true, bytesDropped: { 'drop-request-dumps': 0 } })
  expect([...show(archivePath(), 'session')]).toEqual([first, long])

  appendFileSync(file(), '"}\n' + jsonl(reply('m1')))
  const dumpSize = 16 * block.length + '{"type":"api-request","data":""}\n'.length
  expect(await buildArchive()).toMatchObject({
    complete: true, bytesRead: dumpSize + jsonl(reply('m1')).length, bytesDropped: { 'drop-request-dumps': dumpSize },
  })
  expect([...show(archivePath(), 'session')]).toEqual([first, long, reply('m1')])
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('skips an oversized complete line while retaining its prefix and suffix', async () => {
  const first = prompt('before')
  const last = reply('after')
  const oversized = JSON.stringify({ type: 'user', uuid: 'huge', message: { role: 'user', content: 'x'.repeat(MAX_RECORD_BYTES + 1024) } })
  writeFileSync(file(), jsonl(first) + oversized + '\n' + jsonl(last))
  const result = await buildArchive()
  expect(result.complete).toBe(true)
  expect(result.bytesSkipped).toBe(Buffer.byteLength(oversized) + 1)
  expect(result.oversizedLines).toEqual([{ path: file(), offset: Buffer.byteLength(jsonl(first)), bytes: Buffer.byteLength(oversized) + 1 }])
  const path = archivePath()
  expect([...show(path, 'session')]).toEqual([first, last])
  expect(stats(path).totals.bytesIn).toBe(Buffer.byteLength(jsonl(first) + oversized + '\n' + jsonl(last)))
  expect(stats(path).kinds.oversized.bytesIn).toBe(Buffer.byteLength(oversized) + 1)
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
})

it('rolls back a source when a later window is malformed', async () => {
  const old = prompt('old')
  writeFileSync(file(), jsonl(old))
  await buildArchive()
  const valid = jsonl(prompt('new')).repeat(30_000)
  appendFileSync(file(), valid + '{"type":"user"\n')
  const result = await buildArchive()
  expect(result.complete).toBe(false)
  expect(result.errors.some(error => error.includes('invalid JSON'))).toBe(true)
  expect([...show(archivePath(), 'session')]).toEqual([old])
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})
