import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, rows } from '../src/archive/database.js'
import { FrameReader } from '../src/archive/frame-file.js'
import type { FrameRow } from '../src/archive/schema.js'
import { getConfigFilePath } from '../src/config.js'
import { recordBuild } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, menubarSessions, prompt, reply } from './fixtures/archive.js'
import { loadPricing } from '../src/models.js'

const file = archiveFixture()
let umask: number
beforeEach(() => { umask = process.umask(0o022) })
afterEach(() => { process.umask(umask) })

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8)

function archiveFiles() {
  const folder = dirname(archivePath())
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

it('keeps the archive folder 0700 and every database, WAL, shared-memory and frames file 0600, tightening older ones', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  const folder = dirname(archivePath())
  const check = async () => {
    expect((await buildArchive()).complete).toBe(true)
    recordBuild({ time: now, seconds: 0, filesRead: 1, complete: true })
    // A reader keeps the WAL and shared memory on disk; SQLite creates them with the database's mode.
    const db = openSqlite(archivePath(), false)
    try {
      db.exec('BEGIN')
      db.prepare('SELECT count(*) FROM frames').get()
      const names = archiveFiles().map(path => path.slice(folder.length + 1)).sort()
      expect(names).toEqual(expect.arrayContaining(['archive.sqlite', 'archive.sqlite-wal', 'archive.sqlite-shm', 'archive.sqlite.frames', 'shadow.sqlite']))
      const modes = Object.fromEntries([['folder', mode(folder)], ...names.map(name => [name, mode(join(folder, name))])])
      expect(modes).toEqual(Object.fromEntries([['folder', '700'], ...names.map(name => [name, '600'])]))
      db.exec('COMMIT')
    } finally { db.close() }
  }
  await check()
  // An archive written by an earlier version, under a looser umask.
  chmodSync(folder, 0o755)
  for (const path of archiveFiles()) chmodSync(path, 0o644)
  writeFileSync(file('b'), jsonl(prompt('b', now), reply('b', 12, now)))
  await check()
})

const secrets = ['FIXTURESECRETKEY0123456789', 'Hunter2CorrectHorse77', 'fixture.person@example.org']

/// Every text the archive keeps: each column of each table, compressed blobs opened, and each frame decoded.
function storedTexts() {
  const texts: { where: string; text: string }[] = []
  const open = (value: Uint8Array) => {
    const data = Buffer.from(value)
    try {
      if (data[0] === 0x1f && data[1] === 0x8b) return gunzipSync(data).toString('utf8')
      if (data.readUInt32LE(0) === 0xfd2fb528) return zstdDecompressSync(data).toString('utf8')
    } catch { /* stored raw */ }
    return data.toString('utf8')
  }
  const db = openSqlite(archivePath(), true)
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => String(row.name))
    for (const table of tables) {
      for (const row of rows(db.prepare(`SELECT * FROM ${table}`))) {
        for (const [column, value] of Object.entries(row)) {
          if (typeof value === 'string') texts.push({ where: `${table}.${column}`, text: value })
          else if (value instanceof Uint8Array) texts.push({ where: `${table}.${column}`, text: open(value) })
        }
      }
    }
    const reader = new FrameReader(archivePath())
    try {
      for (const frame of rows(db.prepare('SELECT * FROM frames'))) {
        for (const line of reader.lines(frame as unknown as FrameRow)) texts.push({ where: 'frames file', text: line })
      }
    } finally { reader.close() }
  } finally { db.close() }
  // Whatever SQLite or the frames file hold outside a row, uncompressed.
  for (const path of archiveFiles()) texts.push({ where: path.slice(dirname(archivePath()).length + 1) + ' bytes', text: readFileSync(path).toString('latin1') })
  return texts
}

function secretSession(name: string, time: string) {
  const command = { type: 'tool_use', id: `${name}-t`, name: 'Bash', input: { command: `export API_KEY=sk-${secrets[0]} && export DB_PASSWORD=${secrets[1]} && echo ok` } }
  return jsonl(
    { ...prompt(`${name}-p`, time), cwd: join(process.env.HOME!, 'work', 'app'), message: { role: 'user', content: `use sk-${secrets[0]}\npassword: ${secrets[1]}\nmail ${secrets[2]}` } },
    { ...reply(`${name}-r`, 20, time, [{ type: 'text', text: `password=${secrets[1]}` }, command]), cwd: join(process.env.HOME!, 'work', 'app') },
    { type: 'user', sessionId: 'session', timestamp: time, uuid: `${name}-o`, cwd: join(process.env.HOME!, 'work', 'app'), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: `${name}-t`, content: `DB_PASSWORD=${secrets[1]}\ntoken: sk-${secrets[0]}` },
    ] } },
  )
}

it('keeps no fixture secret or prompt email anywhere in the archive after redaction', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), secretSession('a', now))
  expect((await buildArchive()).complete).toBe(true)
  const texts = storedTexts()
  const where = new Set(texts.map(entry => entry.where))
  for (const table of ['frames file', 'status_turns.data', 'status_sessions.facts', 'status_sources.metadata']) expect(where, table).toContain(table)
  for (const secret of secrets) {
    expect(texts.filter(entry => entry.text.includes(secret)).map(entry => entry.where), secret).toEqual([])
  }
  expect(texts.some(entry => entry.where === 'frames file' && entry.text.includes('[redacted:'))).toBe(true)
})

/// The columns the privacy page names. Session text is redacted before it is stored.
const documented = {
  text: ['frames.status', 'blobs.data', 'status_turns.data', 'status_sessions.facts', 'status_sources.resume'],
  paths: ['sources.path', 'sources.translator_state', 'calls.cwd', 'edits.path', 'tool_uses.path', 'bash_edits.path', 'status_days.name', 'status_days.facts', 'status_sources.metadata'],
  names: ['local_names.name', 'git_ops.host', 'git_ops.repository', 'git_ops.branch', 'hook_runs.hook', 'api_errors.error', 'api_errors.api_error'],
  emails: ['accounts.email'],
}

it('keeps session text, paths and emails only in the columns the privacy page lists', async () => {
  await loadPricing()
  menubarSessions(file)
  const home = process.env.HOME!
  const now = new Date().toISOString()
  const cwd = join(home, 'work', 'app')
  writeFileSync(file('marked'), jsonl(
    { type: 'user', sessionId: 'marked', timestamp: now, uuid: 'm1', cwd, gitBranch: 'feature-MARK', message: { role: 'user', content: 'MARKPROMPT for person@example.org' } },
    { type: 'assistant', sessionId: 'marked', timestamp: now, uuid: 'm2', cwd, gitBranch: 'feature-MARK', message: { id: 'mm', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'MARKREPLY' }, { type: 'tool_use', id: 'tu', name: 'Bash', input: { command: 'MARKCOMMAND ls' } }], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'user', sessionId: 'marked', timestamp: now, uuid: 'm3', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'MARKOUTPUT' }] } },
  ) + secretSession('s', now))
  expect((await buildArchive()).complete).toBe(true)
  const holding = new Set<string>()
  for (const { where, text } of storedTexts()) {
    if (where === 'frames file' || where.endsWith(' bytes')) continue
    if (text.includes(home) || /MARK|start the work|look around|@example\.org/.test(text)) holding.add(where)
  }
  expect(holding.size).toBeGreaterThan(10)
  expect([...holding].filter(column => !Object.values(documented).flat().includes(column)).sort()).toEqual([])
}, 120_000)

it('never opens the archive from export, share, telemetry or sync push, with read mode on and an archive built', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true, experimentalArchiveShadow: true }))
  expect((await buildArchive()).complete).toBe(true)
  const trace = join(process.env.HOME!, 'trace.log')
  writeFileSync(trace, '')
  const tracer = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const folder = ${JSON.stringify(dirname(archivePath()))}
    const touches = path => { try { return String(path instanceof URL ? path.pathname : path).startsWith(folder) } catch { return false } }
    const log = line => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n')
    for (const name of ['openSync', 'statSync', 'existsSync', 'readFileSync', 'mkdirSync', 'readdirSync']) {
      const real = fs[name]
      fs[name] = function (path, ...rest) { if (touches(path)) log(name); return real.call(this, path, ...rest) }
    }
    for (const name of ['open', 'stat', 'readFile', 'readdir']) {
      const real = fs.promises[name]
      fs.promises[name] = function (path, ...rest) { if (touches(path)) log(name); return real.call(this, path, ...rest) }
    }
    syncBuiltinESMExports()
    const sqlite = process.getBuiltinModule('node:sqlite')
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(path, ...rest) { if (touches(path)) log('sqlite'); super(path, ...rest) }
    }
  `
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(tracer), ...args], {
      encoding: 'utf8', timeout: 60_000,
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  const out = join(process.env.HOME!, 'export.json')
  run(['src/cli.ts', 'export', '-f', 'json', '-o', out])
  expect(existsSync(out)).toBe(true)
  // What the share server answers a peer, the telemetry snapshot inside it, and what sync push reads.
  const script = join(process.env.HOME!, 'paths.mts')
  writeFileSync(script, `
    const src = (path: string) => import(${JSON.stringify(join(process.cwd(), 'src'))} + '/' + path)
    const { loadPricing } = await src('models.ts')
    await loadPricing({ localOnly: true })
    const { buildMenubarPayloadForRange } = await src('usage-aggregator.ts')
    const { sanitizeForSharing } = await src('sharing/sanitize.ts')
    const { periodInfoFromQuery } = await src('cli-date.ts')
    const shared = sanitizeForSharing(await buildMenubarPayloadForRange(periodInfoFromQuery({ period: 'month' }), { provider: 'all', optimize: false }))
    if (!shared.telemetrySnapshot && !JSON.stringify(shared).includes('current')) throw new Error('empty share payload')
    const { parseAllSessions } = await src('parser.ts')
    const { getDateRange } = await src('cli-date.ts')
    const { loadDailyCache } = await src('daily-cache.ts')
    const projects = await parseAllSessions(getDateRange('month').range)
    await loadDailyCache()
    if (!projects.length) throw new Error('no sessions')
    process.exit(0)
  `)
  run([script])
  expect(readFileSync(trace, 'utf8')).toBe('')
  for (const folder of ['src/sync', 'src/sharing']) {
    for (const name of readdirSync(folder)) {
      expect(readFileSync(join(folder, name), 'utf8'), `${folder}/${name}`).not.toMatch(/from ['"][^'"]*\/(archive|shadow)\/|import\(['"][^'"]*\/(archive|shadow)\//)
    }
  }
  for (const path of ['src/export.ts', 'src/telemetry-snapshot.ts']) {
    expect(readFileSync(path, 'utf8'), path).not.toMatch(/from ['"][^'"]*\/(archive|shadow)\/|import\(['"][^'"]*\/(archive|shadow)\//)
  }
}, 120_000)
