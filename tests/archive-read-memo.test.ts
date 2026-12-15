import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { archiveChangeNumber } from '../src/shadow/memo.js'
import { readShadowStatus } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('reuses the resident answer without archive queries until an append or derive', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 1, now)))
  const old = new Date(Date.now() - 3 * 86400_000)
  writeFileSync(file('old'), jsonl(reply('old', 1, old.toISOString())))
  utimesSync(file('old'), old, old)
  for (let i = 0; i < 128; i++) {
    writeFileSync(file(String(i)), jsonl(prompt(String(i), old.toISOString())))
    utimesSync(file(String(i)), old, old)
  }
  await buildArchive()
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
  const trace = join(process.env.HOME!, 'queries')
  writeFileSync(trace, '')
  const probe = `
    import sqlite from 'node:sqlite'
    import fs, { appendFileSync } from 'node:fs'
    import { EventEmitter } from 'node:events'
    import { syncBuiltinESMExports } from 'node:module'
    fs.watch = () => {
      const watcher = Object.assign(new EventEmitter(), { close() {} })
      queueMicrotask(() => watcher.emit('error', new Error('watch unavailable')))
      return watcher
    }
    syncBuiltinESMExports()
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk, ...rest) => {
      if (typeof rest[0] !== 'function' || !String(chunk).includes('"ok":true')) return write(chunk, ...rest)
      return write(chunk, error => setTimeout(() => rest[0](error), 250))
    }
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
    'src/cli.ts', 'serve', '--stdio'])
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
  async function request() {
    writeFileSync(trace, '')
    child.stdin.write(jsonl({ id: ++id, args: ['status', '--provider', 'all', '--format', 'menubar-json', '--no-optimize'] }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    expect(frame).toMatchObject({ ok: true, id })
    return { generation: frame.generation.n, calls: JSON.parse(frame.output).current.calls, queries: readFileSync(trace).length }
  }
  try {
    expect(await next()).toMatchObject({ ready: true })
    const first = await request()
    expect(first.queries).toBeGreaterThan(0)
    expect(readFileSync(trace, 'utf8')).toContain('s')
    await vi.waitFor(() => expect(readShadowStatus().lastBuild?.complete, log).toBe(true), { timeout: 10_000 })
    await new Promise(resolve => setTimeout(resolve, 5100))
    expect(await request()).toEqual({ generation: first.generation, calls: 1, queries: 0 })
    appendFileSync(file(), jsonl(reply('second', 2, now)))
    const second = await request()
    expect(second.calls).toBe(2)
    expect(second.queries).toBeGreaterThan(0)
    expect(readFileSync(trace, 'utf8')).not.toContain('s')
    appendFileSync(file(), jsonl(reply('third', 3, now)))
    expect((await request()).calls).toBe(3)
    await buildArchive()
    const committed = await request()
    expect(committed.calls).toBe(3)
    expect(readFileSync(trace, 'utf8')).toContain('s')
    expect(await request()).toEqual({ ...committed, queries: 0 })
    const db = openSqlite(archivePath(), false)
    try { db.exec("UPDATE state SET derivation_key='stale'") } finally { db.close() }
    expect((await buildArchive()).rowsWritten.days).toBeGreaterThan(0)
    const derived = await request()
    expect(derived.queries).toBeGreaterThan(0)
    expect(derived.generation).toBeGreaterThan(committed.generation)
    expect(derived.calls).toBe(3)
    await vi.waitFor(() => expect(readShadowStatus().read.sampled).toBe(1), { timeout: 10_000 })
    appendFileSync(file('old'), jsonl(reply('resumed', 4, now)))
    await new Promise(resolve => setTimeout(resolve, 5100))
    expect((await request()).calls).toBe(4)
  } finally {
    child.stdin.end()
    await exit
  }
  expect(readShadowStatus().read.answered).toBe(id)
})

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
