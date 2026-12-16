import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { buildArchive } from '../src/archive/build.js'
import { defaultAdapter, type JsonlAdapter } from '../src/archive/adapter.js'
import { FILTER_VERSION, filterLine } from '../src/archive/filter.js'
import { StatusProjection } from '../src/archive/projection.js'
import { ClaudeTranslator } from '../src/archive/translate.js'
import { verify } from '../src/archive/verify.js'
import { readArchiveStatus } from '../src/archive/status.js'
import { archivePath, openSqlite, openWriter, rows } from '../src/archive/database.js'
import { FrameReader, frameGeneration } from '../src/archive/frame-file.js'
import type { FrameRow } from '../src/archive/schema.js'
import { getConfigFilePath } from '../src/config.js'
import { recordBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, menubarSessions, prompt, reply } from './fixtures/archive.js'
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
      // Windows keeps no POSIX mode bits; the profile folder's access list keeps the archive private there.
      if (process.platform !== 'win32') expect(modes).toEqual(Object.fromEntries([['folder', '700'], ...names.map(name => [name, '600'])]))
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
    const reader = new FrameReader(archivePath(), frameGeneration(db))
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
  // A Windows home has backslashes, which JSON columns store escaped and some keys store as slashes.
  const homes = [...new Set([home, JSON.stringify(home).slice(1, -1), home.replaceAll('\\', '/')])]
  for (const { where, text } of storedTexts()) {
    if (where === 'frames file' || where.endsWith(' bytes')) continue
    if (homes.some(spelling => text.includes(spelling)) || /MARK|start the work|look around|@example\.org/.test(text)) holding.add(where)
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
    const src = (path: string) => import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'src')).href)} + '/' + path)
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

/// A filter standing in for the one before command-line auth flags were redacted: it puts
/// the flag values back into the stored line, its blobs and the status projection.
/** A filter before flag redaction: the flag's value stays as logged (`logged`, the secret by default). */
function flagsAsLogged(secret: string, logged = secret): JsonlAdapter {
  const marker = '[redacted:flag-credentials]'
  return {
    ...defaultAdapter,
    createFilter(translator) {
      const reads = new Map((translator as ClaudeTranslator | undefined)?.reads)
      const dependencies: string[] = []
      const projection = new StatusProjection()
      return {
        dependencies,
        status: dropped => projection.finish(dropped),
        filter(raw) {
          const line = filterLine(raw, reads)
          if (line.serialized?.includes(marker) || line.blobs.some(blob => blob.data.includes(marker))) {
            let serialized = line.serialized!.replaceAll(marker, logged)
            line.blobs = line.blobs.map(blob => {
              const data = blob.data.replaceAll(marker, logged)
              const hash = createHash('sha256').update(data).digest('hex')
              serialized = serialized.replaceAll(blob.hash, hash)
              return { hash, data }
            })
            line.serialized = serialized
            line.parsed = JSON.parse(serialized)
            delete line.redactions['flag-credentials']
          }
          projection.add(raw, line)
          for (const [id, value] of line.reads) reads.set(id, value)
          if (line.unresolved) dependencies.push(...line.unresolved)
          return line
        },
      }
    },
  }
}

it('re-filters an archive written before command-line auth flags were redacted, with no old copy left readable', async () => {
  const secret = 'FlagFixture0Secret77'
  const now = new Date().toISOString()
  const command = `curl -u admin:${secret} https://api.example.test && mysql -uroot -p${secret} shop && cli deploy --token ${secret}`
  const cwd = join(process.env.HOME!, 'work', 'app')
  writeFileSync(file(), jsonl(
    { ...prompt('f-p', now), cwd, message: { role: 'user', content: `run ${command}` } },
    { ...reply('f-r', 20, now, [{ type: 'text', text: `running ${command}` }, { type: 'tool_use', id: 'f-t', name: 'Bash', input: { command } }]), cwd },
    { type: 'user', sessionId: 'session', timestamp: now, uuid: 'f-o', cwd, message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'f-t', content: `$ ${command}\nok` },
    ] } },
    { type: 'attachment', sessionId: 'session', timestamp: now, uuid: 'f-a', cwd,
      attachment: { type: 'hook_output', content: `${command}\n` + 'hook output line\n'.repeat(200) } },
  ))
  const holding = () => [...new Set(storedTexts().filter(entry => entry.text.includes(secret)).map(entry => entry.where))].sort()

  expect((await buildArchive(Infinity, flagsAsLogged(secret))).complete).toBe(true)
  // Status is derived only from frames of the running filter version, as it was when that filter shipped.
  const old = openSqlite(archivePath(), false)
  try { old.prepare('UPDATE frames SET filter_version=$version').run({ version: FILTER_VERSION - 1 }) } finally { old.close() }
  expect(holding()).toEqual(expect.arrayContaining(['frames file', 'blobs.data', 'status_turns.data', 'frames.status']))

  const result = await buildArchive()
  expect(result).toMatchObject({ complete: true, sourcesReread: 1, olderFormat: { sources: 0, frames: 0 }, compaction: { framesReclaimed: 1 } })
  // After a filter version bump the build compacts at once: the frames file holds no superseded bytes either.
  expect(holding().filter(where => !where.endsWith(' bytes'))).toEqual([])
  const db = openSqlite(archivePath(), true)
  try {
    const frames = db.prepare('SELECT id, superseded, filter_version FROM frames').all()
    expect(frames.every(frame => frame.superseded === 0 && frame.filter_version === FILTER_VERSION)).toBe(true)
    const reader = new FrameReader(archivePath(), frameGeneration(db))
    try {
      const active = db.prepare('SELECT * FROM frames WHERE superseded=0').all().flatMap(frame => reader.lines(frame as unknown as FrameRow))
      expect(active.some(line => line.includes('[redacted:flag-credentials]'))).toBe(true)
      expect(active.filter(line => line.includes(secret))).toEqual([])
    } finally { reader.close() }
    expect(db.prepare(`SELECT count(*) AS n FROM line_ranges r JOIN frames f ON f.id=r.frame_id WHERE f.superseded<>0`).get()!.n).toBe(0)
  } finally { db.close() }

  // Every read path: the transcript, the status read, day totals and the stored-copy check.
  const shown = JSON.stringify(archive('show', '--session', 'session'))
  expect(shown).toContain('[redacted:flag-credentials]')
  expect(shown).not.toContain(secret)
  const status = await readArchiveStatus([file()])
  expect(status).toHaveProperty('version')
  expect(JSON.stringify(status)).not.toContain(secret)
  expect(JSON.stringify(archive('days', '--provider', 'claude', '--period', 'today'))).not.toContain(secret)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
}, 120_000)

it('stores a vanished log\'s frames again under a newer filter, line for line, with no old copy left readable', async () => {
  const secret = 'FlagFixture1Secret88'
  const now = new Date().toISOString()
  const command = `curl -u admin:${secret} https://api.example.test && cli deploy --token ${secret}`
  const cwd = join(process.env.HOME!, 'work', 'app')
  writeFileSync(file(), jsonl(
    { ...prompt('v-p', now), cwd, message: { role: 'user', content: `run ${command}` } },
    { ...reply('v-r', 20, now, [{ type: 'text', text: `running ${command}` }, { type: 'tool_use', id: 'v-t', name: 'Bash', input: { command } }]), cwd },
    { type: 'attachment', sessionId: 'session', timestamp: now, uuid: 'v-a', cwd,
      attachment: { type: 'hook_output', content: `${command}\n` + 'hook output line\n'.repeat(200) } },
  ))
  const holding = () => [...new Set(storedTexts().filter(entry => entry.text.includes(secret)).map(entry => entry.where))].sort()
  const lines = () => {
    const db = openSqlite(archivePath(), true)
    try { return Number(db.prepare('SELECT sum(line_count) AS n FROM frames WHERE superseded=0').get()!.n) } finally { db.close() }
  }
  expect((await buildArchive(Infinity, flagsAsLogged(secret, `admin:${secret}`))).complete).toBe(true)
  // Written by the filter before this one, as a build of that version left it.
  const old = openSqlite(archivePath(), false)
  try { old.exec(`UPDATE frames SET filter_version=${FILTER_VERSION - 1}; UPDATE state SET derivation_key=NULL`) } finally { old.close() }
  expect(holding()).toEqual(expect.arrayContaining(['blobs.data', 'frames file', 'frames.status']))
  const count = lines()
  const before = (archive('show', '--session', 'session') as unknown[]).length

  // The log is gone, so no build reads it again.
  rmSync(file())
  const result = await buildArchive()
  // Its frames stay in the older format for every rule but redaction, and say so.
  expect(result).toMatchObject({ complete: true, sourcesReread: 0, olderFormat: { sources: 1, frames: 1 }, redaction: { framesRedacted: 1 } })
  expect(holding().filter(where => !where.endsWith(' bytes'))).toEqual([])
  expect(lines()).toBe(count)
  const shown = archive('show', '--session', 'session') as unknown[]
  expect(shown).toHaveLength(before)
  expect(JSON.stringify(shown)).toContain('[redacted:flag-credentials]')
  expect(JSON.stringify(shown)).not.toContain(secret)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
}, 120_000)

it('keeps a blob another source still references when one source is read again, listing references of older frames once', async () => {
  const now = new Date().toISOString()
  const shared = { type: 'attachment', sessionId: 'session', timestamp: now, attachment: { type: 'hook_output', content: 'shared hook output\n'.repeat(200) } }
  writeFileSync(file('a'), jsonl(prompt('a', now), { ...shared, uuid: 'a-h' }, reply('a', 10, now)))
  writeFileSync(file('b'), jsonl(prompt('b', now), { ...shared, uuid: 'b-h' }, reply('b', 10, now)))
  expect((await buildArchive()).complete).toBe(true)
  const db = () => openSqlite(archivePath(), false)
  let handle = db()
  let blobs: unknown[]
  try {
    blobs = handle.prepare('SELECT hash FROM blobs').all().map(row => row.hash)
    expect(blobs).toHaveLength(1)
    // Frames written before frames listed their blob references.
    handle.exec("UPDATE frames SET metrics=json_remove(metrics, '$.blobs')")
  } finally { handle.close() }

  writeFileSync(file('a'), jsonl(prompt('a2', now), reply('a2', 12, now)))
  expect((await buildArchive()).complete).toBe(true)
  handle = db()
  try {
    expect(handle.prepare('SELECT hash FROM blobs').all().map(row => row.hash)).toEqual(blobs)
    expect(handle.prepare(`SELECT superseded, metrics->>'$.blobs' AS blobs FROM frames ORDER BY id`).all().map(row => [row.superseded, row.blobs]))
      .toEqual([[1, null], [0, JSON.stringify(blobs)], [0, '[]']])
  } finally { handle.close() }
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)

  writeFileSync(file('b'), jsonl(prompt('b2', now), reply('b2', 12, now)))
  expect((await buildArchive()).complete).toBe(true)
  handle = db()
  try { expect(handle.prepare('SELECT count(*) AS n FROM blobs').get()!.n).toBe(0) } finally { handle.close() }
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
}, 120_000)

it('leaves no text of a deleted fact row in the database file, in the row page or in overflow pages', async () => {
  writeFileSync(file(), jsonl(prompt('hello'), reply('hi')))
  expect((await buildArchive()).complete).toBe(true)
  const path = archivePath()
  const short = 'marker-' + createHash('sha256').update('short').digest('hex').slice(0, 24)
  const long = ('marker-long-' + createHash('sha256').update('long').digest('hex')).repeat(400)
  const columns = ['provider', 'source_id', 'session_id', 'turn_number', 'frame_id', 'position', 'filter_version', 'translator_version', 'path']
  const writer = (sql: string) => {
    const { db } = openWriter(path)
    try {
      db.exec(sql)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
  }
  const values = (text: string) => `'claude', (SELECT min(id) FROM sources), 's', 0, (SELECT min(id) FROM frames), 999, 0, 0, '${text}'`
  writer(`INSERT INTO tool_uses (${columns.join(', ')}) VALUES (${values(short)}), (${values(long)})`)
  const bytes = () => [path, `${path}-wal`].filter(existsSync).map(name => readFileSync(name).toString('latin1')).join('')
  expect(bytes()).toContain(short)
  writer(`DELETE FROM tool_uses WHERE path IN ('${short}', '${long}')`)
  expect(bytes()).not.toContain(short)
  expect(bytes()).not.toContain(long.slice(0, 64))
})
