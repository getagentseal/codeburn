import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { archivePath } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { sessionCacheDir } from '../src/session-cache.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'
import { expectClean } from './helpers/archive-checks.js'
import { menubarArgs, startServe } from './helpers/serve-client.js'

const file = archiveFixture()

function configure(settings: Record<string, unknown>) {
  const path = getConfigFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(settings))
}

/// Everything under the archive folder a process touches, and every helper it starts.
function tracer(trace: string) {
  return `
    import fs from 'node:fs'
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const folder = ${JSON.stringify(dirname(archivePath()))}
    const log = line => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n')
    const touches = path => { try { return String(path instanceof URL ? path.pathname : path).startsWith(folder) } catch { return false } }
    for (const name of ['openSync', 'statSync', 'lstatSync', 'existsSync', 'mkdirSync', 'readdirSync', 'readFileSync', 'writeFileSync', 'accessSync', 'rmSync', 'unlinkSync', 'renameSync']) {
      const real = fs[name]
      fs[name] = function (path, ...rest) { if (touches(path)) log('fs ' + name + ' ' + (new Error().stack.split('\\n').find(line => /src\\//.test(line)) ?? '').trim()); return real.call(this, path, ...rest) }
    }
    for (const name of ['open', 'stat', 'lstat', 'readFile', 'readdir', 'mkdir', 'access', 'rm', 'unlink', 'writeFile']) {
      const real = fs.promises[name]
      fs.promises[name] = function (path, ...rest) { if (touches(path)) log('fs promises.' + name); return real.call(this, path, ...rest) }
    }
    for (const name of ['spawn', 'execFile', 'fork']) {
      const real = childProcess[name]
      childProcess[name] = function (command, args, ...rest) {
        if (name === 'fork' || command === process.execPath) log('child ' + name + ' ' + (Array.isArray(args) ? args.filter(arg => !String(arg).startsWith('--')).slice(-3).join(' ') : ''))
        return real.call(this, command, args, ...rest)
      }
    }
    syncBuiltinESMExports()
    const sqlite = process.getBuiltinModule('node:sqlite')
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(path, ...rest) { if (touches(path)) log('sqlite open'); super(path, ...rest) }
    }
    const threads = process.getBuiltinModule('node:worker_threads')
    const Worker = threads.Worker
    threads.Worker = class extends Worker {
      constructor(source, options) {
        if (/sample-worker|archive\\/worker|build-child/.test(String(source))) log('worker ' + String(source).match(/sample-worker|archive\\/worker|build-child/)[0])
        super(source, options)
      }
    }
  `
}

const shapes = [
  ['--provider', 'all', '--no-optimize', '--no-timeline'],
  ['--provider', 'claude', '--no-optimize', '--no-timeline'],
  ['--no-timeline', '--no-optimize', '--no-pull-requests'],
  ['--provider', 'all', '--no-optimize'],
]
const periods = ['today', 'week', '30days', 'month', 'all', 'lifetime']

/// Polls a serve helper the way the menu bar does: the badge every interval, a period switch now and then.
/// At least `least` polls, so the ones after the append at poll 5 run on a slow machine too. With `until`,
/// the helper stays up after its polls until that holds: its build child ends with it.
async function poll(seconds: number, env: NodeJS.ProcessEnv = {}, least = 0, until?: () => boolean, extra: (id: number) => object = () => ({})) {
  const trace = join(process.env.HOME!, 'trace.log')
  writeFileSync(trace, '')
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(tracer(trace)),
    'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, ...env } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  const calls: number[] = []
  const outputs: string[] = []
  try {
    expect(await next()).toMatchObject({ ready: true })
    const started = Date.now()
    for (let id = 1; Date.now() - started < seconds * 1000 || id <= least; id++) {
      const args = ['status', '--format', 'menubar-json', '--period', periods[id % periods.length]!, ...shapes[id % shapes.length]!]
      child.stdin.write(jsonl({ id, args, ...extra(id) }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id })
      if (id === 5) appendFileSync(file(), jsonl(reply('later', 12, new Date().toISOString())))
      calls.push(JSON.parse(frame.output).current.calls)
      outputs.push(frame.output)
      // Long enough for the period-switch warmer and the startup timers to fire between polls.
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
    if (until) await vi.waitFor(() => expect(until()).toBe(true), { timeout: 60_000, interval: 200 })
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return { calls, outputs, trace: readFileSync(trace, 'utf8').split('\n').filter(Boolean) }
}

it('never opens, creates or reads the archive and starts no helper over 60 s of polls with the setting off', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  configure({ experimentalArchiveRead: false, experimentalArchiveShadow: false })
  const { calls, trace } = await poll(60)
  expect(calls.length).toBeGreaterThan(20)
  expect(calls).toContain(2)
  expect(trace).toEqual([])
  expect(existsSync(dirname(archivePath()))).toBe(false)
}, 120_000)

it('keeps no notebook file, block or archive read for clients that send their telemetry consent with the setting off', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  configure({ experimentalArchiveRead: false, experimentalArchiveShadow: false })
  const store = join(process.env.CODEBURN_CACHE_DIR!, 'notebook-telemetry.json')
  // A desktop app sends its consent with every request; the editor extension sends none. Both share one helper.
  const { outputs, trace } = await poll(6, {}, 6, () => true, id => id % 3 === 2 ? {} : { telemetry: true })
  expect(trace).toEqual([])
  // With consent and the notebook off the file keeps the mode and the old way's answer times only (README, the usage
  // snapshot's `notebook` block): nothing the notebook did, since it did nothing.
  const oldWayOnly = () => {
    if (!existsSync(store)) return
    const kept = JSON.parse(readFileSync(store, 'utf8'))
    expect(kept).toMatchObject({ mode: 'off', on: false, current: { answered: 0, declined: {}, sampled: 0, mismatches: 0 } })
    expect(kept.current.fallbacks ?? {}).toEqual({})
    expect(kept.current.switchedBack).toBeUndefined()
  }
  oldWayOnly()
  expect(existsSync(dirname(archivePath()))).toBe(false)
  for (const output of outputs) expect(output).not.toContain('"notebook"')
  // The same holds for a one-shot run, the menu bar's spawn fallback.
  const run = cli('status', '--format', 'menubar-json', '--no-optimize', '--period', 'today')
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).not.toContain('"notebook"')
  oldWayOnly()
  expect(existsSync(dirname(archivePath()))).toBe(false)
}, 60_000)

function files(folder: string): string[] {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(folder.length + 1)).sort()
}

it('removes every archive file and nothing else, refuses during a build, and a rebuild from logs gives the same days', async () => {
  const day = new Date(Date.now() - 2 * 86400_000).toISOString()
  const now = new Date().toISOString()
  writeFileSync(file('a'), jsonl(prompt('a', day), reply('a', 31, day), prompt('b', now), reply('b', 12, now)))
  writeFileSync(file('b'), jsonl(prompt('c', now), reply('c', 40, now)))
  configure({ experimentalArchiveRead: false })
  expect(cli('status', '--format', 'menubar-json', '--no-optimize').status).toBe(0)
  archive('build', '--provider', 'claude')
  recordBuild({ time: now, seconds: 0, filesRead: 2, complete: true })
  const before = archive('days', '--provider', 'claude', '--period', 'all')
  expect(before.totals.calls).toBe(3)
  const folder = dirname(archivePath())
  expect(files(folder)).toEqual(expect.arrayContaining(['archive.sqlite', 'archive.sqlite.frames', 'shadow.sqlite']))
  const cache = sessionCacheDir()
  const kept = files(cache).map(name => [name, statSync(join(cache, name)).mtimeMs])
  expect(kept.length).toBeGreaterThan(0)
  const logs = [file('a'), file('b')].map(path => readFileSync(path, 'utf8'))

  // A running build holds the write lock; removing under it would leave that build writing into deleted files.
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(${JSON.stringify(archivePath())})
    db.exec('BEGIN IMMEDIATE')
    process.stdout.write('held\\n')
    process.stdin.once('data', () => { db.exec('ROLLBACK'); db.close(); process.exit(0) })
  `])
  await once(holder.stdout, 'data')
  const refused = cli('archive', 'remove', '--format', 'json')
  holder.stdin.write('go\n')
  await once(holder, 'exit')
  expect(refused.status).toBe(1)
  expect(refused.stderr).toMatch(/build is running/)
  expect(files(folder)).toEqual(expect.arrayContaining(['archive.sqlite', 'archive.sqlite.frames']))

  const removed = archive('remove')
  expect(removed).toMatchObject({ removed: true, enabled: false })
  expect(removed.files).toBeGreaterThanOrEqual(3)
  expect(existsSync(folder)).toBe(false)
  expect(files(cache).map(name => [name, statSync(join(cache, name)).mtimeMs])).toEqual(kept)
  expect([file('a'), file('b')].map(path => readFileSync(path, 'utf8'))).toEqual(logs)
  expect(archive('remove')).toMatchObject({ removed: false, files: 0 })

  configure({ experimentalArchiveRead: true })
  const { calls, trace } = await poll(1, {}, 0, () => readShadowStatus().lastBuild?.complete === true)
  expect([2, 3]).toContain(calls[0])
  expect(trace.some(line => line.startsWith('child spawn'))).toBe(true)
  expect(readShadowStatus().lastBuild?.complete).toBe(true)
  expect(archive('days', '--provider', 'claude', '--period', 'all')).toEqual(before)
  expectClean(dirname(dirname(file())))
}, 120_000)

it('stays on the old path under CODEBURN_ARCHIVE=off with read mode on and a built archive', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  configure({ experimentalArchiveRead: true, experimentalArchiveShadow: true })
  archive('build', '--provider', 'claude')
  const folder = dirname(archivePath())
  const stamps = () => files(folder).map(name => `${name} ${statSync(join(folder, name)).mtimeMs}`)
  const before = stamps()
  const { calls, trace } = await poll(8, { CODEBURN_ARCHIVE: 'off' }, 7)
  expect(calls).toContain(2)
  expect(trace).toEqual([])
  expect(stamps()).toEqual(before)
}, 60_000)

it('catches up cleanly when the setting comes back on after the logs grew while it was off', async () => {
  const day = new Date(Date.now() - 86400_000).toISOString()
  const now = () => new Date().toISOString()
  writeFileSync(file('a'), jsonl(prompt('a', day), reply('a', 31, day), prompt('b', now()), reply('b', 12, now())))
  const normal = () => {
    const run = cli(...menubarArgs('week'))
    expect(run.status, run.stderr).toBe(0)
    return JSON.parse(run.stdout).current
  }
  const settle = async () => {
    const since = new Date().toISOString()
    const serve = await startServe()
    try {
      expect((await serve.request(menubarArgs('week'))).output.current).toMatchObject({ calls: normal().calls, cost: normal().cost })
      await vi.waitFor(async () => {
        const last = readShadowStatus().lastBuild
        expect(last && last.time > since && last.complete && !last.progress?.filesRemaining).toBe(true)
        expect((await serve.request(menubarArgs('week'))).output.current).toMatchObject({ calls: normal().calls, cost: normal().cost })
      }, { timeout: 20_000 })
    } finally { await serve.close() }
  }
  configure({ experimentalArchiveRead: true })
  await settle()
  expect(readShadowStatus().read.answered).toBeGreaterThan(0)
  const folder = dirname(archivePath())
  const stamps = () => files(folder).filter(name => name.startsWith('archive.sqlite')).map(name => `${name} ${statSync(join(folder, name)).mtimeMs}`)

  configure({ experimentalArchiveRead: false })
  const before = stamps()
  appendFileSync(file('a'), jsonl(prompt('c', now()), reply('c', 7, now())))
  writeFileSync(file('b'), jsonl(prompt('d', day), reply('d', 40, day), prompt('e', now()), reply('e', 5, now())))
  const off = await startServe()
  try {
    expect((await off.request(menubarArgs('week'))).output.current).toMatchObject({ calls: 5 })
  } finally { await off.close() }
  expect(stamps()).toEqual(before)

  const answered = readShadowStatus().read.answered
  // The setting stayed off for a while: the last build is not recent.
  recordBuild({ time: new Date(Date.now() - 2 * 3600_000).toISOString(), seconds: 0, filesRead: 0, complete: true })
  configure({ experimentalArchiveRead: true })
  await settle()
  expect(readShadowStatus().read.answered).toBeGreaterThan(answered)
  expectClean(dirname(dirname(file())))
  expect(archive('days', '--provider', 'claude', '--period', 'week').totals.calls).toBe(5)
}, 120_000)
