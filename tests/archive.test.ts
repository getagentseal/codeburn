import fs, { appendFileSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { days, show } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, openSync: vi.fn(actual.openSync) }
})

function check() {
  const checks = verify(archivePath())
  expect(checks).toMatchObject({ invalidJson: 0, invalidPointers: 0 })
  expect(Object.values(checks).every(n => n === 0), JSON.stringify(checks)).toBe(true)
}

async function build(seconds?: number) {
  const result = await buildArchive(seconds)
  check()
  return result
}

it('counts and flags every id-less occurrence and leaves missing usage null', async () => {
  const anonymous = reply(undefined, 20, undefined, [{ type: 'tool_use', name: 'Read', input: { file_path: 'x' } }])
  const { cache_creation_input_tokens, ...usage } = anonymous.message.usage
  writeFileSync(file(), jsonl(prompt(), { ...anonymous, message: { ...anonymous.message, usage } }).repeat(2))
  await build()
  readSnapshot(archivePath(), db => {
    for (const table of ['turns', 'calls', 'tool_uses']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE counted AND missing_id`).get()).toEqual({ n: 2 })
    }
    expect(db.prepare('SELECT cache_write_tokens FROM calls').get()?.cache_write_tokens).toBeNull()
  })
})

it('resumes an appended partial line at its next complete newline', async () => {
  const original = jsonl(prompt('p1'), reply('m1'))
  writeFileSync(file(), original)
  expect(await build(0)).toMatchObject({ complete: false, filesRead: 0 })
  expect(days(archivePath()).complete).toBe(false)
  expect(await build()).toMatchObject({ filesRead: 1, bytesRead: Buffer.byteLength(original), complete: true })

  const tail = jsonl(reply('m2', 20))
  appendFileSync(file(), tail.slice(0, -1))
  expect(await build()).toMatchObject({ bytesRead: tail.length - 1, bytesKept: 0 })
  expect(days(archivePath()).totals.calls).toBe(1)
  vi.mocked(openSync).mockClear()
  expect(await build()).toMatchObject({ filesSkipped: 1, bytesRead: 0 })
  expect(openSync).not.toHaveBeenCalledWith(file(), 'r')
  appendFileSync(file(), '\n')
  expect(await build()).toMatchObject({ filesRead: 1, bytesRead: tail.length })
  expect(days(archivePath()).totals.calls).toBe(2)
})

it('supersedes shrink and replacement and preserves vanished logs', async () => {
  const original = jsonl(prompt('p1'), reply('m1'))
  writeFileSync(file(), original + jsonl(reply('extra')))
  await build()
  writeFileSync(file(), original)
  expect(await build()).toMatchObject({ filesRead: 1, bytesRead: original.length })
  expect(days(archivePath()).totals.calls).toBe(1)
  const replacement = jsonl(prompt('p3'), reply('m3', 51))
  writeFileSync(file() + '.new', replacement)
  renameSync(file() + '.new', file())
  expect(await build()).toMatchObject({ filesRead: 1, bytesRead: replacement.length })
  expect(days(archivePath()).totals.outputTokens).toBe(51)

  unlinkSync(file())
  expect(await build()).toMatchObject({ filesGone: 1, complete: true })
  expect(Array.from(show(archivePath(), 'session'))).toEqual([prompt('p3'), reply('m3', 51)])
})

it('retries malformed records without disclosing their text and preserves valid JSON values', async () => {
  const original = jsonl(prompt('p1'))
  const values = [['日本語', { type: 'invalid' }], 12, false, null, 'text']
  const valid = jsonl(...values)
  writeFileSync(file(), original)
  await build()
  appendFileSync(file(), valid + '{"password":"private"\n')
  const failed = await build()
  expect(failed.complete).toBe(false)
  expect(failed.errors).toEqual([`${file()}: invalid JSON at byte ${Buffer.byteLength(original + valid)}`])
  expect(Array.from(show(archivePath(), 'session'))).toEqual([prompt('p1')])
  writeFileSync(file(), original + valid + jsonl(reply('repaired')))
  expect(await build()).toMatchObject({
    complete: true, bytesRead: Buffer.byteLength(valid + jsonl(reply('repaired'))),
  })
  expect(Array.from(show(archivePath(), 'session', 1))).toEqual([prompt('p1'), ...values, reply('repaired')])
})

it('keeps prior rows if a replacement becomes unreadable between frames', async () => {
  writeFileSync(file(), jsonl(prompt('p1'), reply('m1')))
  await build()
  const dump = { type: 'api-request', content: 'x'.repeat(1024 * 1024) }
  writeFileSync(file() + '.new', jsonl(prompt('p2'), reply('m2', 75), ...Array(5).fill(dump)))
  renameSync(file() + '.new', file())
  let opens = 0
  vi.mocked(openSync).mockImplementation((path, flags, mode) => {
    if (path === file() && ++opens === 2) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    return fs.openSync(path, flags, mode)
  })
  try {
    const failed = await build()
    expect(failed).toMatchObject({
      complete: false, filesRead: 0, bytesRead: 0, bytesKept: 0, bytesSkipped: 0,
      bytesWrittenCompressed: 0, oversizedLines: [],
    })
    expect(Object.values(failed.bytesDropped).every(bytes => bytes === 0)).toBe(true)
    expect(failed.errors).toEqual([expect.stringContaining('EACCES')])
    expect(failed.rowsWritten).toMatchObject({ calls: 0, sessions: 0, sources: 0, frames: 0, state: 1 })
    expect(Array.from(show(archivePath(), 'session'))).toEqual([prompt('p1'), reply('m1')])
  } finally {
    vi.mocked(openSync).mockReset()
  }
  expect((await build()).complete).toBe(true)
  expect(Array.from(show(archivePath(), 'session'))).toEqual([prompt('p2'), reply('m2', 75)])
})

it('continues a time-limited build from the committed newline even without a file change', async () => {
  const dump = { type: 'api-request', content: 'x'.repeat(1024 * 1024) }
  const raw = jsonl(prompt('p1'), reply('m1'), ...Array(5).fill(dump), reply('m2'))
  writeFileSync(file(), raw)
  let time = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
  const open = vi.mocked(openSync).mockImplementation((path, flags, mode) => {
    if (path === file()) time += 600
    return fs.openSync(path, flags, mode)
  })
  try {
    expect(await build(1)).toMatchObject({ complete: false, rowsWritten: { frames: 1 } })
    expect(days(archivePath()).totals.calls).toBe(1)
  } finally {
    clock.mockRestore()
    open.mockReset()
  }
  const row = readSnapshot(archivePath(), db => db.prepare("SELECT json_extract(cursor, '$.offset') AS offset FROM sources").get()!)
  expect(await build()).toMatchObject({ complete: true, bytesRead: raw.length - Number(row.offset) })
  expect(days(archivePath()).totals.calls).toBe(2)
})

it('stubs reads split across workers and later builds even when a dump spans several windows', async () => {
  const read = { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'source.ts' } }
  const result = {
    type: 'user', sessionId: 'session',
    message: { content: [{ type: 'tool_result', tool_use_id: read.id, content: 'first\nsecond' }] },
  }
  const dump = { type: 'api-request', content: 'x'.repeat(17 * 1024 * 1024) }
  writeFileSync(file(), jsonl(prompt('p1'), reply('m1', 30, undefined, [read]), dump, result))
  const initial = await build()
  expect(initial.bytesDropped['drop-request-dumps']).toBe(Buffer.byteLength(jsonl(dump)))
  appendFileSync(file(), jsonl(result))
  expect((await build()).bytesRead).toBe(Buffer.byteLength(jsonl(result)))
  const lines = Array.from(show(archivePath(), 'session', 1))
  expect(lines).toHaveLength(4)
  for (const line of lines.slice(2)) {
    expect(line).toMatchObject({ message: { content: [{ content: { type: 'file_read_stub', path: 'source.ts', lines: 2 } }] } })
  }
})
