// OpenCode and KiloCode keep all sessions in one database file, and only the sessions whose own clock moved are
// read again. The usage database must still hold every one of them as a first read of the file would give it.
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readHistory } from '../src/db/history.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { createKiloCodeProvider, kiloCode } from '../src/providers/kilo-code.js'
import { createOpenCodeProvider, opencode } from '../src/providers/opencode.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { report } from './db-provider-roundtrip.js'
import seed from './fixtures/served/opencode.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-shared-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', XDG_DATA_HOME: join(home, 'share'), TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  newProcess()
})

afterEach(() => {
  newProcess()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function newProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
}

/// What a report says from a first read of the file, without a usage database.
async function firstRead(tool: string) {
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  vi.stubEnv('CODEBURN_CACHE_DIR', mkdtempSync(join(home, 'first-')))
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  newProcess()
  try {
    return await parseAllSessions(undefined, tool, { includeAggregateOnly: true })
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_DB_PATH', path)
    newProcess()
  }
}

it.each(['opencode', 'kilo-code'])('%s: holds every session that changed and reads no other', async tool => {
  seed(home)
  const file = tool === 'opencode' ? join(home, 'share', 'opencode', 'opencode.db') : join(home, 'share', 'kilo', 'kilo.db')
  mkdirSync(dirname(file), { recursive: true })
  renameSync(join(home, 'opencode-data', 'opencode.db'), file)
  // The registry takes the folders when it is loaded.
  const provider = tool === 'opencode' ? opencode : kiloCode
  const real = tool === 'opencode' ? createOpenCodeProvider() : createKiloCodeProvider()
  vi.spyOn(provider, 'discoverSessions').mockImplementation(real.discoverSessions)
  const read: string[] = []
  vi.spyOn(provider, 'createSessionParser').mockImplementation((source, seen) => {
    read.push(source.path.slice(file.length + 1))
    return real.createSessionParser(source, seen)
  })
  const change = (fn: (db: DatabaseSync) => void) => {
    const db = new DatabaseSync(file)
    try { fn(db) } finally { db.close() }
  }
  const at = (iso: string) => Date.parse(iso)
  const open = (id: string, parent: string | null, iso: string) => change(db => db.prepare(`INSERT INTO session
    (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'proj-1', ?, 's', '/work/app', 'App', '1.0', ?, ?)`)
    .run(id, parent, at(iso), at(iso)))
  /// A prompt and its answer. The tool sets the clock of the session it writes to, and of no other.
  const say = (session: string, id: string, iso: string, output: number) => change(db => {
    const message = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    message.run(`${id}-u`, session, at(iso), at(iso), JSON.stringify({ role: 'user' }))
    db.prepare('INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, ?, ?)')
      .run(`${id}-p`, `${id}-u`, session, JSON.stringify({ type: 'text', text: 'go on' }))
    message.run(`${id}-a`, session, at(iso) + 5000, at(iso) + 5000, JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4-5', providerID: 'anthropic',
      cost: output / 1000, tokens: { input: 100, output, reasoning: 0, cache: { read: 0, write: 0 } } }))
    db.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(at(iso) + 5000, session)
  })

  const worker: WorkerBaseline = {}
  const sessions = () => database().prepare('SELECT native_id FROM sessions ORDER BY 1').all().map(row => String(row.native_id))
  const output = () => Number(database().prepare('SELECT sum(output_tokens) AS n FROM calls WHERE counted = 1').get()!.n)
  /// Updates as the running worker does, and returns the sessions it read.
  async function update() {
    read.length = 0
    await refreshUsageDatabase(undefined, worker)
    const seen = read.splice(0).sort()
    const history = readHistory(database())
    const said = (projects: Awaited<ReturnType<typeof firstRead>>) => JSON.parse(JSON.stringify(report(projects, history)))
    expect(said(readProjects(database(), undefined, tool, true))).toEqual(said(await firstRead(tool)))
    return seen
  }

  expect(await update()).toEqual(['ses_a', 'ses_b'])
  expect(output()).toBe(1100)
  say('ses_a', 'a2', '2026-05-06T10:00:00Z', 40)
  expect(await update()).toEqual(['ses_a'])
  expect(output()).toBe(1140)

  // A helper has a row of its own and is read with the session that started it.
  open('ses_b1', 'ses_b', '2026-05-07T09:00:00Z')
  say('ses_b1', 'h1', '2026-05-07T10:00:00Z', 50)
  expect(await update()).toEqual(['ses_b'])
  say('ses_b1', 'h2', '2026-05-07T11:00:00Z', 60)
  expect(await update()).toEqual(['ses_b'])
  expect(output()).toBe(1250)

  open('ses_c', null, '2026-05-08T09:00:00Z')
  say('ses_c', 'c1', '2026-05-08T10:00:00Z', 70)
  expect(await update()).toEqual(['ses_c'])
  expect(output()).toBe(1320)

  // The file changed and no session did.
  change(db => db.exec('CREATE TABLE preference (name TEXT)'))
  expect(await update()).toEqual([])
  expect(output()).toBe(1320)

  // Deleted in the tool: it goes, as from a report.
  const before = sessions()
  change(db => { for (const table of ['part', 'message']) db.exec(`DELETE FROM ${table} WHERE session_id = 'ses_c'`); db.exec("DELETE FROM session WHERE id = 'ses_c'") })
  expect(await update()).toEqual([])
  expect(before.filter(id => !sessions().includes(id))).toEqual(['ses_c'])
  expect(output()).toBe(1250)

  // The whole file is gone: every session stays as it was stored.
  const all = () => JSON.parse(JSON.stringify(report(readProjects(database(), undefined, tool, true), readHistory(database()))))
  const held = all()
  rmSync(file)
  await refreshUsageDatabase(undefined, worker)
  expect(all()).toEqual(held)
  expect(output()).toBe(1250)
})
