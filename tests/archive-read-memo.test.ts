import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { CACHE_SCHEMA_VERSION } from '../src/models.js'
import { archiveChangeNumber } from '../src/shadow/memo.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

const shape = ['status', '--provider', 'all', '--format', 'menubar-json', '--no-timeline', '--no-optimize']
/// The menu bar's covered shape, answered from day facts in the helper itself. Today alone stays on the normal path.
const covered = [...shape, '--period', 'week']
/// A proven shape that reads turns (a day list), so the archive answers it in a child, as it does every proven shape.
const turns = [...shape, '--days', [1, 0].map(back => new Date(Date.now() - back * 86400_000).toLocaleDateString('sv')).join(',')]

function startHelper(preload: string, options: string[] = [], args = covered, env: NodeJS.ProcessEnv = {}) {
  const trace = join(process.env.HOME!, 'queries')
  writeFileSync(trace, '')
  const probe = `
    import sqlite from 'node:sqlite'
    import fs, { appendFileSync } from 'node:fs'
    import { EventEmitter } from 'node:events'
    import { syncBuiltinESMExports } from 'node:module'
    ${preload}
    syncBuiltinESMExports()
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(path, options) {
        super(path, options)
        if (path !== ${JSON.stringify(archivePath())}) return
        for (const method of ['prepare', 'exec']) {
          const run = this[method].bind(this)
          this[method] = (...args) => {
            appendFileSync(${JSON.stringify(trace)}, args[0].includes('FROM sources') ? 's' : 'q')
            return run(...args)
          }
        }
      }
    }
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probe),
    'src/cli.ts', 'serve', '--stdio', ...options], { env: { ...process.env, ...env } })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  let id = 0
  const queries = () => readFileSync(trace, 'utf8')
  async function request() {
    const before = queries().length
    child.stdin.write(jsonl({ id: ++id, args }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    expect(frame, log).toMatchObject({ ok: true, id })
    return { generation: frame.generation.n, calls: JSON.parse(frame.output).current.calls, queries: queries().slice(before) }
  }
  async function close() {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return { request, queries, close, next, get id() { return id } }
}

it('reuses the resident answer without archive queries until an append or derive', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  const old = new Date(Date.now() - 10 * 86400_000)
  writeFileSync(file('old'), jsonl(reply('old', 1, old.toISOString())))
  utimesSync(file('old'), old, old)
  for (let i = 0; i < 128; i++) {
    writeFileSync(file(String(i)), jsonl(prompt(String(i), old.toISOString())))
    utimesSync(file(String(i)), old, old)
  }
  await buildArchive()
  // A build of the helper's own would land beside the first answer and have it derived again; this test builds itself.
  recordBuild({ time: now, seconds: 0, filesRead: 130, complete: true })
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const reads = join(process.env.HOME!, 'reads')
  const helper = startHelper(`
    // The sample's one-shot parse warms the session cache; this test keeps the archive answering.
    const readFile = fs.promises.readFile
    fs.promises.readFile = (path, ...rest) => String(path).endsWith('envelope.json')
      ? Promise.reject(Object.assign(new Error('cold'), { code: 'ENOENT' })) : readFile(path, ...rest)
    const stream = fs.createReadStream
    const open = fs.promises.open
    fs.createReadStream = (path, opts) => {
      if (path === ${JSON.stringify(file())}) appendFileSync(${JSON.stringify(reads)}, String(opts?.start ?? 0))
      return stream(path, opts)
    }
    fs.promises.open = (path, ...args) => {
      if (path === ${JSON.stringify(file())}) appendFileSync(${JSON.stringify(reads)}, 'open')
      return open(path, ...args)
    }
    fs.watch = () => {
      const watcher = Object.assign(new EventEmitter(), { close() {} })
      queueMicrotask(() => watcher.emit('error', new Error('watch unavailable')))
      return watcher
    }
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk, ...rest) => {
      if (typeof rest[0] !== 'function' || !String(chunk).includes('"ok":true')) return write(chunk, ...rest)
      return write(chunk, error => setTimeout(() => rest[0](error), 250))
    }
  `, ['--takeover-delay', '600000'], covered, { CODEBURN_SAMPLE_BUDGET: 'off' })
  const { request, next } = helper
  try {
    expect(await next()).toMatchObject({ ready: true })
    const first = await request()
    expect(first.queries).toContain('s')
    await new Promise(resolve => setTimeout(resolve, 5100))
    expect(await request()).toEqual({ generation: first.generation, calls: 1, queries: '' })
    expect(readFileSync(reads, 'utf8')).toBe('open')
    // Only the first derived answer is sampled, and the next derive takes the turn back from its comparison, which a
    // loaded Windows runner can still be running; let it finish first.
    await vi.waitFor(() => expect(readShadowStatus().read.sampled).toBe(1), { timeout: 30_000 })
    writeFileSync(reads, '')
    const offset = readFileSync(file()).length
    appendFileSync(file(), jsonl(reply('second', 2, now)))
    const second = await request()
    expect(second.calls).toBe(2)
    expect(second.queries.length).toBeGreaterThan(0)
    expect(second.queries).not.toContain('s')
    expect(readFileSync(reads, 'utf8')).toBe(String(offset))
    appendFileSync(file(), jsonl(reply('third', 3, now)))
    expect((await request()).calls).toBe(3)
    // What the helper's change number reads, before and after the commit, for a failure message.
    const stamp = () => ['', '-wal'].map(suffix => {
      const stat = statSync(archivePath() + suffix, { bigint: true, throwIfNoEntry: false })
      return stat ? `${suffix || 'db'} ${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}` : `${suffix} none`
    }).join(' ')
    const stampBefore = stamp()
    await buildArchive()
    // A readiness check that meets the build's last moment, as a Windows reader can while the WAL is removed, sends one
    // answer down the old path until the next check clears it.
    let committed = await request()
    for (let tries = 0; !committed.queries.includes('s') && tries < 20; tries++) {
      await new Promise(resolve => setTimeout(resolve, 300))
      committed = await request()
    }
    expect(committed.calls).toBe(3)
    expect(committed.queries, `before ${stampBefore}\nafter  ${stamp()}\nlog reads ${readFileSync(reads, 'utf8')}\nread ${JSON.stringify(readShadowStatus().read)}`).toContain('s')
    expect(await request()).toEqual({ ...committed, queries: '' })
    const db = openSqlite(archivePath(), false)
    try { db.exec("UPDATE state SET derivation_key='stale'") } finally { db.close() }
    expect((await buildArchive()).rowsWritten.days).toBeGreaterThan(0)
    const derived = await request()
    expect(derived.queries.length).toBeGreaterThan(0)
    expect(derived.generation).toBeGreaterThan(committed.generation)
    expect(derived.calls).toBe(3)
    expect(readShadowStatus().read.sampled).toBe(1)
    appendFileSync(file('old'), jsonl(reply('resumed', 4, now)))
    await new Promise(resolve => setTimeout(resolve, 5100))
    expect((await request()).calls).toBe(4)
  } finally {
    await helper.close()
  }
  expect(readShadowStatus().read.answered).toBe(helper.id)
}, 90_000)

it.each(['off', 'old schema', 'stale key', 'new prices'])(
  'uses ordinary request caching without querying or sampling before the next build (%s)',
  async mode => {
    const now = new Date().toISOString()
    writeFileSync(file(), jsonl(prompt('p', now), reply('first', 10, now)))
    const config = getConfigFilePath()
    mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, JSON.stringify({ experimentalArchiveRead: mode !== 'off' }))
    const build = () => expect(archive('build', '--provider', 'claude').complete).toBe(true)
    build()
    if (mode === 'new prices') {
      // A fetched list that changed the fixture model's price; the same prices fetched again change nothing.
      writeFileSync(join(process.env.CODEBURN_CACHE_DIR!, 'litellm-pricing.json'), JSON.stringify({
        version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { 'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5,
          cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7, webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true } },
      }))
    } else if (mode !== 'off') {
      const db = openSqlite(archivePath(), false)
      try {
        db.exec(mode === 'old schema' ? 'PRAGMA user_version=9' : "UPDATE state SET derivation_key='stale'")
      } finally { db.close() }
    }
    // Hold off automatic builds so the repair happens precisely between requests.
    recordBuild({ time: now, seconds: 0, filesRead: 1, complete: true })
    const helper = startHelper(`
      const file = ${JSON.stringify(file())}
      fs.watch = (root, options, changed) => {
        const emit = () => changed('change', null)
        fs.watchFile(file, { interval: 20 }, emit)
        return Object.assign(new EventEmitter(), { close: () => fs.unwatchFile(file, emit) })
      }
    `, [], turns)
    const { request, queries, next } = helper
    try {
      expect(await next()).toMatchObject({ ready: true })
      const before = queries().length
      if (mode === 'off') expect(before).toBe(0)
      else expect(before).toBeGreaterThan(0)
      await new Promise(resolve => setTimeout(resolve, 600))
      const first = await request()
      expect(first.calls).toBe(1)
      // Loading prices can move the pricing generation the helper started with; it then checks readiness once more,
      // which a slow runner can take more than half a second to reach.
      let settled = -1
      for (let quiet = 0; quiet < 3; quiet = settled === queries().length ? quiet + 1 : 0) {
        settled = queries().length
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      if (mode === 'off') expect(settled).toBe(0)
      expect(await request()).toEqual({ ...first, queries: '' })
      appendFileSync(file(), jsonl(reply('second', 11, now)))
      await vi.waitFor(async () => expect((await request()).calls).toBe(2), { timeout: 3000 })
      expect(queries().length).toBe(settled)
      if (mode === 'off') return
      const reason = mode === 'old schema' ? 'archive-unavailable' : 'stale-derivation'
      await vi.waitFor(() => expect(readShadowStatus().read.fallbacksByReason[reason]).toBeGreaterThan(0))
      expect(readShadowStatus().read).toMatchObject({ answered: 0, sampled: 0, failed: 0 })
      build()
      // The repaired archive answers again, though the fallback left a warm session cache.
      await vi.waitFor(async () => {
        expect((await request()).calls).toBe(2)
        expect(readShadowStatus().read.answered).toBeGreaterThan(0)
      }, { timeout: 10_000 })
      expect(readShadowStatus().read.fallbacksByReason['normal-path'] ?? 0).toBe(0)
    } finally {
      await helper.close()
    }
  },
)

it('advances the archive change number when an idle background scan crosses midnight', async () => {
  vi.setSystemTime(new Date('2026-04-10T23:59:00Z'))
  try {
    writeFileSync(file(), jsonl(reply('m')))
    const adapter = { ...defaultAdapter, newestFirst: true }
    await buildArchive(Infinity, adapter)
    const change = archiveChangeNumber()
    const first = change()
    await buildArchive(Infinity, adapter)
    expect(change()).toBe(first)
    vi.setSystemTime(new Date('2026-04-11T00:01:00Z'))
    await buildArchive(Infinity, adapter)
    expect(change()).toBeGreaterThan(first!)
  } finally { vi.useRealTimers() }
})

it('keeps the archive change number while a live session holds a partial line', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 8, now)) + '{"type":"assistant"')
  const adapter = { ...defaultAdapter, newestFirst: true }
  await buildArchive(Infinity, adapter)
  const change = archiveChangeNumber()
  const first = change()
  await buildArchive(Infinity, adapter)
  expect(change()).toBe(first)
})

it('reuses the converged background fill during fallback and counts only delivered replies', async () => {
  vi.stubEnv('CODEBURN_SERVE_PROGRESSIVE', '1')
  vi.stubEnv('CODEBURN_SERVE_FILL_DELAY_MS', '10')
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const now = new Date().toISOString()
  const old = new Date(Date.now() - 200 * 86400_000)
  writeFileSync(file('old'), jsonl(reply('old', 5, old.toISOString())))
  utimesSync(file('old'), old, old)
  writeFileSync(file(), jsonl(reply('today', 10, now)))
  recordBuild({ time: now, seconds: 0, filesRead: 0, complete: true })
  const renders = join(process.env.HOME!, 'renders')
  const helper = startHelper(`
    fs.watch = () => ({ on() {}, close() {} })
    const log = console.log
    console.log = value => {
      appendFileSync(${JSON.stringify(renders)}, JSON.parse(value).hydration ? 'partial ' : 'complete ')
      log(value)
    }
  `)
  try {
    expect(await helper.next()).toMatchObject({ ready: true })
    expect((await helper.request()).calls).toBe(1)
    await vi.waitFor(() => expect(readFileSync(renders, 'utf8').trim()).toBe('partial complete'), { timeout: 5000 })
    expect((await helper.request()).calls).toBe(1)
    expect(readFileSync(renders, 'utf8').trim()).toBe('partial complete')
    expect(helper.queries()).toBe('')
  } finally { await helper.close() }
  expect(readShadowStatus().read).toMatchObject({ answered: 0, sampled: 0, fallbacksByReason: { 'archive-missing': 2 } })
})

// The real-data matrix proves day lists and config sources equal, so like the other proven shapes they stay on the
// archive: no normal-path child takes them over and a second copy of the history is never loaded beside it.
it('keeps answering a turn-reading period from the archive, never handing it to the normal path', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  await buildArchive()
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const helper = startHelper('', ['--takeover-delay', '10'], turns)
  const { request, next } = helper
  try {
    expect(await next()).toMatchObject({ ready: true })
    expect((await request()).calls).toBe(1)
    for (let tries = 0; tries < 6; tries++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      expect((await request()).calls).toBe(1)
    }
    appendFileSync(file(), jsonl(reply('second', 2, now)))
    await buildArchive()
    let after = await request()
    for (let tries = 0; tries < 50 && after.calls !== 2; tries++) {
      await new Promise(resolve => setTimeout(resolve, 200))
      after = await request()
    }
    expect(after.calls).toBe(2)
  } finally {
    await helper.close()
  }
  expect(archive('shadow').read.answered).toBeGreaterThan(1)
  expect(archive('shadow').read.fallbacksByReason?.['normal-path'] ?? 0).toBe(0)
})

it('reads answers that need turns in a child process, never in the helper', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  await buildArchive()
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const readers = join(process.env.HOME!, 'readers')
  writeFileSync(readers, '')
  const helper = startHelper(`
    const prepare = sqlite.DatabaseSync.prototype.prepare
    sqlite.DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (sql.includes('status_days') && !sql.includes('INSERT')) {
        appendFileSync(${JSON.stringify(readers)}, process.argv.includes('--archive-answers') ? 'child ' : 'helper ')
      }
      return prepare.call(this, sql, ...rest)
    }
  `, ['--takeover-delay', '600000'], turns)
  try {
    expect(await helper.next()).toMatchObject({ ready: true })
    expect((await helper.request()).calls).toBe(1)
  } finally {
    await helper.close()
  }
  expect(readFileSync(readers, 'utf8')).toMatch(/^(child )+$/)
})

it('answers a turn-reading request from the archive even when the session cache is warm', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  await buildArchive()
  const warm = cli(...turns)
  expect(warm.status, warm.stderr).toBe(0)
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const helper = startHelper('', ['--takeover-delay', '10'], turns)
  try {
    expect(await helper.next()).toMatchObject({ ready: true })
    expect((await helper.request()).calls).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 500))
    expect((await helper.request()).calls).toBe(1)
  } finally {
    await helper.close()
  }
  expect(archive('shadow').read.answered).toBe(2)
  expect(archive('shadow').read.fallbacksByReason?.['normal-path'] ?? 0).toBe(0)
})

const today = [...shape, '--period', 'today']

// Today stays on the normal path, except when the old path has nothing loaded for it yet: then the archive
// answers while the normal path loads today in the background, and today goes back to it once that is done.
it('answers today from the archive only while the old path is cold, and hands today back once it has loaded', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  await buildArchive()
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const helper = startHelper('', [], today)
  const normal = () => archive('shadow').read?.fallbacksByReason?.['normal-path'] ?? 0
  try {
    expect(await helper.next()).toMatchObject({ ready: true })
    const first = await helper.request()
    expect(first.calls).toBe(1)
    expect(first.queries).not.toBe('')
    expect(archive('shadow').read.answered).toBe(1)
    expect(normal()).toBe(0)
    await vi.waitFor(async () => {
      expect((await helper.request()).calls).toBe(1)
      expect(normal()).toBeGreaterThan(0)
    }, { timeout: 20_000, interval: 300 })
    const answered = archive('shadow').read.answered
    expect((await helper.request()).queries).toBe('')
    expect(archive('shadow').read.answered).toBe(answered)
  } finally {
    await helper.close()
  }
}, 60_000)

it('answers today on the normal path when the old path is already warm', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  await buildArchive()
  const warm = cli(...today)
  expect(warm.status, warm.stderr).toBe(0)
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const helper = startHelper('', [], today)
  try {
    expect(await helper.next()).toMatchObject({ ready: true })
    expect((await helper.request()).calls).toBe(1)
    expect((await helper.request()).calls).toBe(1)
  } finally {
    await helper.close()
  }
  expect(archive('shadow').read).toMatchObject({ answered: 0, fallbacksByReason: { 'normal-path': 2 } })
})
