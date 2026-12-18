import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, chmodSync, closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { framePath } from '../src/archive/frame-file.js'
import { loadPricing } from '../src/models.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { isSqliteBusyError } from '../src/sqlite.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'
import { expectClean } from './helpers/archive-checks.js'
import { configure, menubarArgs, startServe } from './helpers/serve-client.js'
import { buildTrace, buildTraceEnv } from './helpers/build-trace.js'

const file = archiveFixture()

const half = (path: string) => truncateSync(path, Math.floor(statSync(path).size / 2))
const overwrite = (path: string, at: number, bytes: Buffer) => {
  const fd = openSync(path, 'r+')
  try { writeSync(fd, bytes, 0, bytes.length, at) } finally { closeSync(fd) }
}
const frames = () => framePath(archivePath())

/// How each file breaks, and the reason the repair gives for it.
const breaks: Record<string, [() => void, string]> = {
  'a truncated database': [() => half(archivePath()), 'truncated-database'],
  'a database with a wrong header': [() => overwrite(archivePath(), 0, Buffer.from('not an archive!!')), 'not-a-database'],
  'a zero-byte database': [() => truncateSync(archivePath(), 0), 'empty-database'],
  'a truncated frames file': [() => half(frames()), 'frames-truncated'],
  'a zero-byte frames file': [() => truncateSync(frames(), 0), 'frames-truncated'],
  'a missing frames file': [() => unlinkSync(frames()), 'frames-missing'],
  'a garbled frames file': [() => overwrite(frames(), 0, Buffer.alloc(Math.min(4096, statSync(frames()).size), 0x5a)), 'frames-unreadable'],
}

function writeLogs() {
  const when = (daysAgo: number, minute: number) => new Date(Date.now() - daysAgo * 86400_000 - minute * 60_000).toISOString()
  for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
    const lines = []
    for (let turn = 0; turn < 12; turn++) {
      const time = when(index % 3, 200 - turn * 10)
      lines.push({ ...prompt(`${name}${turn}`, time), message: { role: 'user', content: `step ${turn} of ${name}: ${'detail '.repeat(40)}` } })
      lines.push(reply(`${name}r${turn}`, 20 + turn, time, [{ type: 'text', text: 'done '.repeat(60) }]))
    }
    writeFileSync(file(name), jsonl(...lines))
  }
}

const archiveFiles = () => readdirSync(dirname(archivePath())).filter(name => /^archive\.sqlite(-wal|\.frames.*)?$/.test(name))
const hashes = (folder: string, names: string[]) => Object.fromEntries(names.filter(name => existsSync(join(folder, name)))
  .map(name => [name, createHash('sha256').update(readFileSync(join(folder, name))).digest('hex')]))
const asideFolders = () => readdirSync(dirname(archivePath())).filter(name => name.startsWith('broken-'))

/// Whether no process holds the archive's write lock or a live repair lock. A closed
/// helper's step can finish a moment of work before it stops, holding the lock meanwhile.
function writerFree(): boolean {
  const lock = join(dirname(archivePath()), 'repair.lock')
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'))
    if (pid > 0) {
      try { process.kill(pid, 0); return false } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false }
    }
  }
  if (!existsSync(archivePath())) return true
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(archivePath())
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK')
    return true
  } catch (error) {
    return !isSqliteBusyError(error)
  } finally { db?.close() }
}

/// Calls and cost as the old path gives them; the archive may sum the same costs in another order.
const same = (current: Record<string, unknown>, expected: { calls: number; cost: number }, label: string) => {
  expect(current.calls, label).toBe(expected.calls)
  expect(current.cost as number, label).toBeCloseTo(expected.cost, 9)
}

const normal = (period: string) => {
  const run = cli(...menubarArgs(period))
  expect(run.status, run.stderr).toBe(0)
  return JSON.parse(run.stdout).current
}

it.each(Object.keys(breaks))('answers from the old path over %s, then sets it aside and rebuilds', async name => {
  const [breakIt, reason] = breaks[name]!
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  configure({ experimentalArchiveRead: true })
  breakIt()
  const broken = hashes(dirname(archivePath()), archiveFiles())
  const periods = ['today', 'week', 'month', '30days']
  const expected = Object.fromEntries(periods.map(period => [period, normal(period)]))

  // What the same requests cost with the archive switched off.
  const timed = async (env: NodeJS.ProcessEnv) => {
    const serve = await startServe(env)
    const times: number[] = []
    try {
      for (const period of periods) {
        const { output, ms } = await serve.request(menubarArgs(period))
        same(output.current, expected[period], `${name} ${period}`)
        times.push(ms)
      }
    } finally { await serve.close() }
    return times
  }
  const off = [await timed({ CODEBURN_ARCHIVE: 'off' })]
  // The last build is not recent, so the helper starts the next step at once.
  recordBuild({ time: new Date(Date.now() - 3600_000).toISOString(), seconds: 0, filesRead: 0, complete: true })
  const since = new Date().toISOString()
  const reading = [await timed({})]
  // A repeat inside one helper is answered from memory, so each round starts fresh helpers, taking turns. These start
  // no step: a closed helper stops its step midway, and one that had set the archive aside would leave no record of it.
  recordBuild({ time: new Date().toISOString(), seconds: 0, filesRead: 0, complete: true })
  for (let round = 1; round < 3; round++) {
    off.push(await timed({ CODEBURN_ARCHIVE: 'off' }))
    reading.push(await timed({}))
  }
  recordBuild({ time: new Date(Date.now() - 3600_000).toISOString(), seconds: 0, filesRead: 0, complete: true })
  // One slow read on a busy runner says nothing; the median of each request over the rounds does.
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
  const typical = (rounds: number[][]) => periods.reduce((sum, _, index) => sum + median(rounds.map(times => times[index]!)), 0)
  // A Windows runner starts the background step's child several times slower, and the requests share its cores.
  expect(typical(reading), JSON.stringify({ off, reading })).toBeLessThan(typical(off) * 1.5 + (process.platform === 'win32' ? 1500 : 300))

  // The logs grow, as they do between steps.
  appendFileSync(file('a'), jsonl(prompt('late', new Date().toISOString()), reply('late', 9, new Date().toISOString())))
  // The next helper's step would be turned away as busy and wait a whole step interval.
  let free = 0
  await vi.waitFor(() => {
    free = writerFree() ? free + 1 : 0
    expect(free, 'a closed helper\'s step still holds the archive').toBeGreaterThanOrEqual(5)
  }, { timeout: 30_000, interval: 100 })
  const serve = await startServe(buildTraceEnv())
  try {
    // The step runs in a child through tsx, which a loaded Windows runner can take most of a minute to start and finish.
    await vi.waitFor(async () => {
      const last = readShadowStatus().lastBuild
      expect(last && last.time > since && last.complete && !last.progress?.filesRemaining,
        `${JSON.stringify(last)}\nsteps:\n${buildTrace()}\nhelper stderr:\n${serve.log()}`).toBe(true)
    }, { timeout: 75_000, interval: 200 })
    expect(readShadowStatus().lastBuild).toMatchObject({ setAside: { reason } })
    for (const period of periods) {
      same((await serve.request(menubarArgs(period))).output.current, normal(period), `${name} rebuilt ${period}`)
    }
  } finally { await serve.close() }
  expect(readShadowStatus().read.answered).toBeGreaterThan(0)
  expectClean(dirname(file()))

  // Nothing of the broken archive is lost: every file sits unchanged in the folder it was moved to.
  const [aside] = asideFolders()
  expect(asideFolders()).toHaveLength(1)
  expect(readFileSync(join(dirname(archivePath()), aside!, 'reason.txt'), 'utf8').trim()).toBe(reason)
  expect(hashes(join(dirname(archivePath()), aside!), Object.keys(broken))).toEqual(broken)

  // A build run by hand says why, without paths.
  breakIt()
  const command = cli('archive', 'build', '--provider', 'claude', '--format', 'json')
  expect(command.status, command.stderr).toBe(0)
  expect(command.stderr).toContain(reason)
  expect(command.stderr + command.stdout).not.toContain(process.env.HOME!)
  // Only the newest copy is kept.
  expect(asideFolders()).toHaveLength(1)
  expect(asideFolders()).not.toContain(aside)
  expectClean(dirname(file()))
}, 200_000)

it('leaves a whole archive alone and sets nothing aside', async () => {
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  const again = await buildArchive()
  expect(again).not.toHaveProperty('setAside')
  expect(asideFolders()).toEqual([])
  expectClean(dirname(file()))
})

it.each(['a truncated database', 'a database with a wrong header'])('removes %s on request', async name => {
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  breaks[name]![0]()
  const removed = cli('archive', 'remove', '--format', 'json')
  expect(removed.status, removed.stderr).toBe(0)
  expect(JSON.parse(removed.stdout)).toMatchObject({ removed: true })
  expect(existsSync(dirname(archivePath()))).toBe(false)
})

/// Keeps the archive's files where they are until the returned release runs. Windows
/// will not move or delete a file SQLite holds open, and has no folder modes; a
/// folder that refuses changes stands in for that elsewhere.
function pinned(folder: string): () => void {
  if (process.platform === 'win32') {
    const db = new DatabaseSync(archivePath())
    return () => db.close()
  }
  chmodSync(folder, 0o500)
  return () => chmodSync(folder, 0o700)
}

it('leaves a broken archive in place while its files cannot be moved, and moves it on the next step', async () => {
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  breaks['a database with a wrong header']![0]()
  const folder = dirname(archivePath())
  const before = hashes(folder, archiveFiles())
  const release = pinned(folder)
  try {
    await expect(buildArchive()).rejects.toThrow(/not a database/)
  } finally { release() }
  expect(asideFolders()).toEqual([])
  expect(hashes(folder, archiveFiles())).toEqual(before)
  expect(await buildArchive()).toMatchObject({ complete: true, setAside: { reason: 'not-a-database' } })
  expectClean(dirname(file()))
})

it('removes nothing while the archive folder cannot be moved away, then removes all of it', async () => {
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  const folder = dirname(archivePath())
  const before = hashes(folder, readdirSync(folder))
  const release = process.platform === 'win32' ? pinned(folder) : pinned(dirname(folder))
  let refused
  try {
    refused = cli('archive', 'remove', '--format', 'json')
  } finally { release() }
  expect(refused.status).toBe(1)
  expect(refused.stderr).toMatch(/in use/)
  expect(hashes(folder, readdirSync(folder))).toEqual(before)
  expect(cli('archive', 'remove', '--format', 'json').status).toBe(0)
  expect(existsSync(folder)).toBe(false)
})

it('repairs past a lock that a repair which stopped midway left behind, and turns away while a live one holds it', async () => {
  await loadPricing()
  writeLogs()
  expect((await buildArchive()).complete).toBe(true)
  breaks['a zero-byte frames file']![0]()
  const lock = join(dirname(archivePath()), 'repair.lock')
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'])
  try {
    writeFileSync(lock, String(holder.pid))
    await expect(buildArchive()).rejects.toThrow('Another archive build is already running')
    expect(asideFolders()).toEqual([])
  } finally {
    holder.kill()
    await once(holder, 'exit')
  }
  expect(await buildArchive()).toMatchObject({ complete: true, setAside: { reason: 'frames-truncated' } })
  expect(existsSync(lock)).toBe(false)
  expectClean(dirname(file()))
})
