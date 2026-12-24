// A new session of Codex in a folder it knows is read alone, and the database says what a full pass says.
// The database starts as an installed one does, by a `db` command and at its own place, not by CODEBURN_DB_PATH.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { databasePath, useDatabase } from '../src/db/home.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { clearSessionCache } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { forgetInputs } from './db-forget-inputs.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'codeburn-db-codex-'))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), XDG_DATA_HOME: join(home, 'share'), CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: undefined,
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  useDatabase()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T12:00:00Z') })
  restart()
  expect(databasePath().startsWith(home)).toBe(true)
})
afterEach(() => { restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }

/** Codex reads its dated folders before the archived ones, whatever order the system lists each in. */
const DATED = join('sessions', '2026', '09', '22'), ARCHIVED = 'archived_sessions'
function thread(folder: string, id: string, minute: number, cwd: string, session = id) {
  const at = (m: number) => `2026-09-22T10:${String(m).padStart(2, '0')}:00.000Z`
  const usage = { input_tokens: 500 + minute, cached_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: 590 + minute }
  write(join(home, 'codex', folder, `rollout-2026-09-22T10-00-00-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: at(minute), payload: { id, session_id: session, timestamp: at(minute), cwd, originator: 'codex_cli_rs', cli_version: '0.144.0' } },
    { type: 'turn_context', timestamp: at(minute), payload: { turn_id: `t-${id}`, model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: at(minute), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `do ${id}` }] } },
    { type: 'event_msg', timestamp: at(minute + 1), payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } }))
}
const update = async () => { restart(); return refreshUsageDatabase() }
const listed = (path: string) => database().prepare(`SELECT s.native_id AS id FROM report_slices r JOIN report_projects p ON p.position = r.project_position JOIN sessions s ON s.id = r.session_id
  WHERE p.path = ? ORDER BY r.project_position, r.position`).all(path).map(row => row['id'])

const OWN = /^(snapshot:(generation|asOf|counts|day)|input-|checkpoint:|kept:|store:)/
const content = () => contentOf(database(), (table, row) => table === 'state' && OWN.test(String(row['key'])))
async function sameAsFullPass() {
  const now = content()
  forgetInputs()
  expect((await update()).pass).toBe('all')
  expect(differences(now, content())).toEqual({})
}

it('reads new sessions of a known folder alone, with the threads that help them', async () => {
  thread(DATED, 'old', 0, '/work/app')
  thread(DATED, 'elsewhere', 1, '/work/other')
  await update()
  thread(ARCHIVED, 'new', 5, '/work/app')
  thread(ARCHIVED, 'helper', 7, '/work/app', 'new')
  expect(await update()).toMatchObject({ pass: 'files', logs: 2, sessions: 3 })
  expect(listed('/work/app')).toEqual(['old', 'new'])
  await sameAsFullPass()
  // Another one between the two.
  thread(DATED, 'other', 9, '/work/other')
  thread(ARCHIVED, 'last', 11, '/work/other')
  await update()
  expect(listed('/work/other').at(-1)).toBe('last')
  await sameAsFullPass()
})

it.each([
  ['the first one of a folder', DATED, 'new', '/work/new', 'new', 'codex: a new session in a new folder'],
  ['one that is read before the others of its folder', DATED, 'new', '/work/app', 'new', 'codex: a new session before the others of its folder'],
  ['a thread that helps a session without rows', ARCHIVED, 'new', '/work/other', 'unknown', 'codex: a thread that helps one without rows'],
])('leaves %s to a full pass', async (_, folder, id, cwd, session, why) => {
  thread(ARCHIVED, 'old', 0, '/work/app')
  thread(DATED, 'elsewhere', 1, '/work/other')
  await update()
  thread(folder, id, 5, cwd, session)
  expect(await update()).toMatchObject({ pass: 'all', why: expect.arrayContaining([why]) })
  await sameAsFullPass()
})
