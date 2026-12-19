import { constants } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { compress, compression } from '../src/archive/codec.js'
import { ArchiveWriter } from '../src/archive/writer.js'
import { archivePath } from '../src/archive/database.js'
import { archive, archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const provider = ['--provider', 'claude']


it('keeps archive hidden and avoids archive state on the existing CLI', () => {
  const help = cli('--help')
  expect(help.status).toBe(0)
  // history-archive is the user's on/off switch; the archive command itself stays unlisted.
  expect(help.stdout).not.toMatch(/^\s+archive\b/m)
  expect(help.stdout).toContain('history-archive')
  expect(cli('--version').status).toBe(0)
  expect(existsSync(join(process.env.CODEBURN_CACHE_DIR!, 'archive'))).toBe(false)
})

it('rejects invalid archive requests with a single experimental error line', () => {
  for (const args of [
    ['days', ...provider, '--from', '2026-01-01'],
    ['build', '--provider', 'other'],
    ['show', '--turn', '0', '--session', 'session'],
  ]) {
    const cmd = cli('archive', ...args)
    expect(cmd.status).toBe(1)
    expect(cmd.stdout).toBe('')
    expect(cmd.stderr.trim()).toMatch(/^[^\n]*experimental[^\n]*$/)
  }
})

it.each(['exit0', 'exit1', 'throw'] as const)('rolls back a real worker %s during CLI build', async mode => {
  const old = prompt('old')
  writeFileSync(file(), jsonl(old))
  archive('build', ...provider)
  appendFileSync(file(), jsonl(prompt('new')).repeat(220_000))
  const script = `
    import os from 'node:os'
    import wt from 'node:worker_threads'
    import { syncBuiltinESMExports } from 'node:module'
    process.availableMemory = () => 2 * 1024 * 1024 * 1024
    os.availableParallelism = () => 4
    const mode = process.env.ARCHIVE_WORKER_MODE
    const RealWorker = wt.Worker
    wt.Worker = class extends RealWorker {
      constructor() {
        super(mode === 'throw' ? 'setTimeout(() => { throw new Error("synthetic worker failure") }, 25)' : 'process.exit(' + (mode === 'exit0' ? '0' : '1') + ')', { eval: true })
      }
    }
    syncBuiltinESMExports()
    process.argv = [process.argv[0], 'src/cli.ts', 'archive', 'build', '--provider', 'claude', '--format', 'json']
    await import('./src/cli.ts')
  `
  const cmd = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, ARCHIVE_WORKER_MODE: mode }, encoding: 'utf8', timeout: 15_000,
  })
  expect(cmd.status).toBe(1)
  if (mode === 'throw') expect(cmd.stderr).toContain('synthetic worker failure')
  else expect(cmd.stderr.trim().split(/\r?\n/)).toHaveLength(1)
  expect([...archive('show', '--session', 'session')]).toEqual([old])
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
}, 30_000)

it('keeps readers live, excludes another writer and recovers after a kill inside a write transaction', async () => {
  writeFileSync(file(), jsonl(prompt('p1'), reply('m1')))
  archive('build', ...provider)
  const before = archive('days', ...provider, '--from', '2026-04-01', '--to', '2026-04-30')
  appendFileSync(file(), jsonl(prompt('p2'), reply('m2')))
  writeFileSync(file('second'), jsonl(prompt('p3'), reply('m3')))

  // Hold the writer transaction through a real SQLite lock, without racing a fast build or sleeping.
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { writeSync } from 'node:fs'
    const original = fs.openSync.bind(fs)
    let paused = false
    fs.openSync = function(path, ...args) {
      const fd = original(path, ...args)
      if (!paused && String(path).endsWith('second.jsonl')) {
        paused = true
        writeSync(1, 'ready')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      }
      return fd
    }
    syncBuiltinESMExports()
    const { buildArchive } = await import('./src/archive/build.ts')
    await buildArchive()
  `])
  let failure = ''
  child.stderr.on('data', data => { failure += data })
  const exit = once(child, 'exit')
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), exit])
    expect(String(ready[0]), failure).toBe('ready')
    expect(archive('stats').totals.bytesIn).toBeGreaterThan(0)
    expect(archive('show', '--session', 'session')).toEqual([prompt('p1'), reply('m1')])
    expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
    const loser = cli('archive', 'build', ...provider)
    expect(loser.status).toBe(1)
    expect(loser.stderr.trim()).toMatch(/^[^\n]*already running[^\n]*$/)
    expect(loser.stdout).toBe('')
    expect(archive('days', ...provider, '--from', '2026-04-01', '--to', '2026-04-30')).toEqual(before)
  } finally {
    child.kill('SIGKILL')
    await exit
  }

  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
  function rebuild() {
    expect(archive('build', ...provider).complete).toBe(true)
    expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
    return {
      result: archive('days', ...provider, '--from', '2026-04-01', '--to', '2026-04-30'),
      lines: archive('show', '--session', 'session'),
    }
  }
  const recovered = rebuild()
  expect(recovered.result.totals.calls).toBe(3)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'clean'))
  expect(rebuild()).toEqual(recovered)
}, 60_000)

it('streams a session larger than one JavaScript string as a single JSON array', async () => {
  const line = JSON.stringify({ sessionId: 'session', text: 'x'.repeat(1024 * 1024) })
  const raw = Buffer.from(line + '\n')
  const data = compress(raw)
  const count = Math.floor(constants.MAX_STRING_LENGTH / line.length) + 1
  const source = { path: file(), ordinal: 0 }
  const expected = createHash('sha256')
  const writer = new ArchiveWriter(archivePath())
  try {
    const translator = writer.adapter.createTranslator(source.path)
    for (let i = 0; i < count; i++) {
      const cursor = JSON.stringify({ inode: '1', size: raw.length * count, offset: (i + 1) * raw.length })
      const frame = {
        start: i * raw.length, end: (i + 1) * raw.length, compression, data,
        metrics: { kinds: {}, rules: {}, redactions: {} }, blobs: new Map(),
        lines: [{ sessionId: 'session', timestamp: null }],
      }
      writer.commit({ ...source, cursor, frame, translator, first: true, last: true, reset: false, bytes: raw.length })
      expected.update(i ? ',' : '[').update(line)
    }
    writer.finish(true)
  } finally {
    writer.close()
  }
  expected.update(']\n')
  expect(archive('show', '--session', 'missing')).toEqual([])

  const child = spawn(process.execPath, [
    '--max-old-space-size=96', '--import', 'tsx', 'src/cli.ts', 'archive', 'show', '--session', 'session', '--format', 'json',
  ])
  let stderr = ''
  const actual = createHash('sha256')
  child.stdout.on('data', chunk => actual.update(chunk))
  child.stderr.on('data', chunk => { stderr += chunk })
  const [status] = await once(child, 'close')
  expect(status, stderr).toBe(0)
  expect(stderr.trim()).toMatch(/^[^\n]*experimental[^\n]*$/)
  expect(actual.digest('hex')).toBe(expected.digest('hex'))
}, 60_000)
