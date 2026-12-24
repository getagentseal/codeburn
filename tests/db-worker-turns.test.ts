// The resident worker of a real install (no CODEBURN_DB_PATH, an empty home) beside a tool whose every change needs a pass over all logs.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { residentEnv, wait, worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
let other: DatabaseSync
let run: ReturnType<typeof worker>
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-turns-'))
  mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true })
  other = new DatabaseSync(join(home, '.local', 'share', 'opencode', 'opencode.db'))
  other.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session VALUES ('ses', 'p', NULL, 's', '/work/other', 'Other', '1.0', ${Date.now()}, NULL, NULL)`)
})
// A clean-up that is given up goes on and removes the folder of the next test, so it gets time on a busy machine.
afterEach(async () => {
  other.close()
  await run.stop()
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)

let n = 0
const message = () => {
  other.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(`msg${++n}`, 'ses', Date.now(), Date.now(), JSON.stringify({
    role: 'assistant', modelID: 'claude-opus-4-6', providerID: 'anthropic', cost: 0.05, tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
  }))
  other.prepare('UPDATE session SET time_updated = ?').run(Date.now())
}
const log = join.bind(null, '.claude', 'projects', '-work-app', 's1.jsonl')
const line = () => {
  const row = { sessionId: 's1', cwd: '/work/app', timestamp: new Date().toISOString() }
  return jsonl({ ...row, type: 'user', message: { role: 'user', content: 'fix it' } }, { ...row, type: 'assistant', message: {
    id: `m${++n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20 } } })
}
const calls = () => {
  const db = new DatabaseSync(databaseHome(process.platform, residentEnv(home), home), { readOnly: true })
  try {
    const count = db.prepare('SELECT count(*) AS n FROM calls c JOIN providers p ON p.id = c.provider_id WHERE p.name = ?')
    return { claude: count.get('claude')!['n'], opencode: count.get('opencode')!['n'] }
  } finally { db.close() }
}

it('lets a full pass wait for its turn, reads the live log meanwhile, and loses neither', async () => {
  write(join(home, log()), line())
  message()
  run = worker(home, 1000)
  expect(await run.updates()).toEqual(['all'])
  expect(calls()).toEqual({ claude: 1, opencode: 1 })

  // Changes that need a full pass come without a break, far more often than one may run.
  const from = performance.now()
  const seen = run.events.length
  let claude = 1
  while (performance.now() - from < 25_000) {
    message()
    if (n % 5 === 0) { appendFileSync(join(home, log()), line()); claude++ }
    await wait(300)
  }
  const span = performance.now() - from
  const ready = run.events.slice(seen).filter(({ event }) => event === 'ready')
  const full = ready.filter(({ pass }) => pass === 'all')
  expect(full.length).toBeGreaterThan(0)
  expect(full.reduce((sum, { elapsedMs }) => sum + elapsedMs, 0) / span).toBeLessThan(0.25)
  // Each says that something still waits, so that nobody takes the numbers for the last word.
  expect(ready.filter(({ pass }) => pass === 'files').length).toBeGreaterThan(3)
  expect(ready.filter(({ waitMs }) => waitMs > 0).every(({ pending }) => pending)).toBe(true)
  await run.updates()
  expect(calls()).toEqual({ claude, opencode: other.prepare('SELECT count(*) AS n FROM message').get()!['n'] })
  expect(run.events.filter(({ event }) => event === 'retry')).toEqual([])
}, 120_000)
