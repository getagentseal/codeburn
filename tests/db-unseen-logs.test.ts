// A log, a folder or a store that nobody can look at stops the update of nothing else: not the first fill, and not one of
// the updates after it. Its own stored sessions stay, and what it holds is back once it can be read.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'
import opencode from './fixtures/served/opencode.js'

const roots: string[] = []
function empty(name = '') {
  const root = mkdtempSync(join(tmpdir(), `db-unseen-${name}`))
  roots.push(root)
  return root
}
afterAll(() => {
  spawnSync('chmod', ['-R', 'u+rwx', ...roots])
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

// One tool with single logs, one that lists folders itself and fails with them, one with a store, and one with both.
it.concurrent.each(['amp', 'cursor-agent', 'opencode', 'crush', 'codex'])('every file and folder of a tool, one at a time (%s)', async tool => {
  const { PATH = '', TMPDIR = '' } = process.env
  const ways = ['a link to itself', 'a link to nothing', 'a shut folder', 'a store that is held']
  const run = spawn(process.execPath, ['--import', 'tsx', 'tests/db-unseen-run.ts', tool, empty(tool), ...ways], { env: { PATH, TMPDIR, NODE_NO_WARNINGS: '1' } })
  let out = ''
  run.stdout.on('data', data => { out += data })
  run.stderr.on('data', data => { out += data })
  await new Promise(resolve => run.on('close', resolve))
  const { cases, wrong } = JSON.parse(out.trim().split('\n').at(-1)!) as { cases: number; wrong: Array<{ path: string }> }
  expect(cases).toBeGreaterThan(5)
  // The list of the projects of Crush is no log. Without it the tool itself names no store, and every report leaves them out.
  expect(wrong.filter(({ path }) => path !== 'crush-global' && path !== 'crush-global/projects.json')).toEqual([])
}, 180_000)

const home = empty()
beforeEach(() => { for (const name of readdirSync(home)) rmSync(join(home, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
afterEach(() => { spawnSync('chmod', ['-R', 'u+rwx', home]) })

const at = (minute: number) => ({ sessionId: 'one', cwd: '/work/app', timestamp: new Date(Date.now() - 3_600_000 + minute * 60_000).toISOString() })
const call = (n: number) => jsonl({ ...at(n), type: 'user', message: { role: 'user', content: 'fix it' } }, { ...at(n), type: 'assistant', message: {
  id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20 } } })
const claude = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
const stored = () => {
  const db = new DatabaseSync(databaseHome(process.platform, {}, home), { readOnly: true })
  try { return Object.fromEntries(db.prepare('SELECT p.name, count(*) AS n FROM calls c JOIN providers p ON p.id = c.provider_id WHERE c.counted = 1 GROUP BY 1').all().map(row => [row['name'], row['n']])) } finally { db.close() }
}

it('a worker reads single logs beside them, comes to rest, and takes them in once they can be read', async () => {
  const cursor = join(home, '.cursor', 'projects', 'proj-a', 'agent-transcripts')
  write(join(cursor, '123e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-12d3-a456-426614174000.jsonl'), jsonl(
    { role: 'user', message: { content: [{ type: 'text', text: 'add the export' }] } }, { role: 'assistant', message: { content: [{ type: 'text', text: 'Done, the export is there now.' }] } }))
  write(claude('one'), call(1))
  symlinkSync(join(home, 'not-there'), claude('nothing'))
  symlinkSync(claude('itself'), claude('itself'))
  chmodSync(cursor, 0)
  const run = worker(home, 1500)
  try {
    expect(await run.updates()).toEqual(['all'])
    for (let n = 2; n < 5; n++) {
      appendFileSync(claude('one'), call(n))
      expect(await run.updates()).toEqual(['files'])
      expect(stored()).toEqual({ claude: n })
    }
    const events = run.events.length
    await new Promise(resolve => setTimeout(resolve, 5000))
    expect(run.events.slice(events)).toEqual([])

    chmodSync(cursor, 0o700)
    unlinkSync(claude('nothing'))
    write(claude('nothing'), call(9).replaceAll('"one"', '"nothing"'))
    expect(await run.updates()).toContain('all')
    expect(stored()).toEqual({ claude: 5, 'cursor-agent': 1 })
  } finally { await run.stop(/^(codeburn: skipped cursor-agent discovery after an error: EACCES.*\n)*$/) }
}, 120_000)

it('a store another program holds stops no other tool, and is tried again without a change in it', async () => {
  opencode(home)
  mkdirSync(join(home, '.local', 'share'), { recursive: true })
  renameSync(join(home, 'opencode-data'), join(home, '.local', 'share', 'opencode'))
  write(claude('one'), call(1))
  const holder = new DatabaseSync(join(home, '.local', 'share', 'opencode', 'opencode.db'))
  holder.exec('BEGIN EXCLUSIVE')
  const run = worker(home, 1500)
  const until = (done: () => boolean) => expect.poll(done, { timeout: 60_000, interval: 100 }).toBe(true)
  try {
    await until(() => run.events.some(({ event }) => event === 'ready'))
    expect(stored()).toEqual({ claude: 1 })
    appendFileSync(claude('one'), call(2))
    await until(() => stored()['claude'] === 2)
    expect(run.events.filter(({ event }) => event === 'retry')).toEqual([])
    holder.exec('ROLLBACK')
    await until(() => stored()['opencode'] === 3)
    expect(await run.updates()).toContain('all')
    expect(run.at.pending).toBe(false)
  } finally {
    holder.close()
    await run.stop(/opencode/)
  }
}, 180_000)
