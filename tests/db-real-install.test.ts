// A real install sets no CODEBURN_DB_PATH: the `db` command asks for the database by its name, in its own thread. Whatever
// starts the first fill, with or without threads that read the logs, the database holds the same.
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { contentOf, differences } from './db-content.js'
import { buildHome } from './db-provider-samples.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const home = mkdtempSync(join(tmpdir(), 'db-real-install-'))
const real = databaseHome(process.platform, {}, home)
const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
let extra: Record<string, string>

beforeAll(async () => {
  extra = await buildHome('codex', home)
  for (let i = 0; i < 12; i++) {
    const at = (s: number) => new Date(Date.UTC(2026, 10, 1 + i, 9, 0, s)).toISOString()
    const base = { sessionId: `s${i}`, cwd: '/work/app', gitBranch: 'main' }
    const turn = (n: number, text: string) => [
      { ...base, type: 'user', timestamp: at(n), message: { role: 'user', content: `step ${n}` } },
      { ...base, type: 'assistant', timestamp: at(n + 1), message: { id: `msg-${i}-${n}`, type: 'message', role: 'assistant', model: i % 2 ? 'claude-sonnet-4-5' : 'claude-opus-4-6',
        content: [{ type: 'text', text }], usage: { input_tokens: 100 + n, output_tokens: 20 } } },
    ]
    write(log(`s${i}`), jsonl(...turn(1, 'Done.'), ...turn(3, i % 3 ? 'Done as well.' : 'You are right, my mistake. I will fix it.'), ...turn(5, 'ok')))
  }
  // Taken up again under another id: the threads read the same messages twice.
  write(log('s90'), readFileSync(log('s3'), 'utf8').replaceAll('"sessionId":"s3"', '"sessionId":"s90"'))
})
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))

const plain = { HOME: home, USERPROFILE: home, TZ: 'UTC' }

function refresh(env: Record<string, string>, workers: number) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'db', 'refresh'], {
    encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', ...extra, ...env, CODEBURN_VERBOSE: '1', CODEBURN_PARSE_WORKERS: String(workers) } })
  expect(result.status, result.stderr).toBe(0)
  return { pass: String(JSON.parse(result.stdout).pass), threads: /claude parse workers=(\d+)/.exec(result.stderr)?.[1] }
}

function look<T>(path: string, ask: (db: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(path, { readOnly })
  try { return ask(db) } finally { db.close() }
}
const corrections = (path: string) => look(path, db => db.prepare('SELECT session_native_id AS id, model, ts FROM self_corrections ORDER BY 1, 3').all().map(row => ({ ...row })))

/** Without what names the run or the moment, the folder of its caches, or the settings it found (snapshot:folders). */
const content = (path: string) => look(path, db => {
  const found = contentOf(db, (table, row) => table === 'state' && /^(snapshot:(generation|asOf|folders)|input-fact:history|input-tool:antigravity|checkpoint:.*)$/.test(String(row['key'])))
  for (const [table, rows] of found) found.set(table, rows.map(row => row.replace(/"(first_seen|last_seen|saved_at)":\d+/g, '')).sort())
  return found
})

it('holds the same rows as a fill in one thread that names the file', () => {
  const named = join(home, 'named.sqlite')
  expect(refresh({ ...isolated(home), CODEBURN_DB_PATH: named }, 0).threads).toBe('0')
  rmSync(join(home, 'cache'), { recursive: true })
  expect(corrections(named).map(row => row['id'])).toEqual(['s0', 's3', 's6', 's9', 's90'])
  expect(refresh(plain, 4).threads).not.toBe('0')
  expect(differences(content(named), content(real))).toEqual({})
}, 240_000)

it('looks through every log again in a file whose logs were stamped without their corrections', () => {
  const right = corrections(real)
  expect(right).toHaveLength(5)
  look(real, db => {
    db.exec("DELETE FROM self_corrections; DELETE FROM state WHERE key GLOB 'corrections:claude*'")
    expect(db.prepare("UPDATE state SET value = 'as it was made before' WHERE key GLOB 'correction-version:claude*'").run().changes).toBe(13)
    db.exec("UPDATE state SET value = 'made by a build before' WHERE key = 'snapshot:ready'")
  }, false)
  expect(refresh(plain, 4).pass).toBe('all')
  expect(corrections(real)).toEqual(right)
  expect(refresh(plain, 4).pass).toBe('none')
}, 240_000)

it('knows what replies admit in lines the menu bar was first to read, as every start of the app has it', () => {
  const day = new Date()
  const say = (id: string, n: number, text: string) => {
    const base = { sessionId: id, cwd: '/work/app', gitBranch: 'main' }
    const at = (s: number) => new Date(day.getTime() + 60_000 * n + 1000 * s).toISOString()
    appendFileSync(log(id), jsonl({ ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: `go on ${n}` } },
      { ...base, type: 'assistant', timestamp: at(1), message: { id: `msg-${id}-later-${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text }], usage: { input_tokens: 50 + n, output_tokens: 5 } } }))
  }
  const menuBar = () => {
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', '--period', 'today'], {
      encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', ...extra, ...plain, CODEBURN_DB: 'off' } })
    expect(status, stderr).toBe(0)
  }
  const count = (path: string) => Object.fromEntries(look(path, db => db.prepare("SELECT session_native_id AS id, count(*) AS n FROM self_corrections WHERE session_native_id IN ('s1', 's3') GROUP BY 1").all()).map(({ id, n }) => [id, n]))
  menuBar()
  refresh(plain, 0)
  expect(count(real)).toEqual({ s3: 1 })
  say('s1', 1, "You're right, I made a mistake.")
  say('s3', 1, "You're right, I made a mistake.")
  say('s3', 2, 'I was wrong. Let me correct that.')
  menuBar()
  expect(refresh(plain, 0).pass).toBe('files')
  expect(count(real)).toEqual({ s1: 1, s3: 3 })
  // The next line is read by the database first, and a file filled from nothing says the same.
  say('s1', 3, 'Done.')
  say('s3', 3, 'I made an error.')
  expect(refresh(plain, 0).pass).toBe('files')
  expect(count(real)).toEqual({ s1: 1, s3: 4 })
  const updated = corrections(real)
  renameSync(real, `${real}.updated`)
  rmSync(join(home, '.cache'), { recursive: true, force: true })
  refresh(plain, 0)
  expect(corrections(real)).toEqual(updated)
}, 240_000)
