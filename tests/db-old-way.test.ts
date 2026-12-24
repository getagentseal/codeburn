// Where the database must change nothing: the settings of the archive that is not part of this build, and the Windows Store build.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { wait } from './db-resident.js'
import { alike, claude, codex, world } from './db-route-world.js'

const week = ['--period', 'week']
const json = ['--format', 'json']
const pair = ['--model-a', 'claude-opus-4-6', '--model-b', 'claude-sonnet-4-5']
/** The screens that may ask the database, and the others. */
const asked = [
  ['models', ...json, '--min-cost', '0', ...week], ['models', ...json, '--by-task', ...week], ['models', ...json, '--by-agent', ...week],
  ['audit', ...json, ...week], ['compare', ...json, ...week], ['compare', ...json, ...pair, ...week], ['status', ...json, '--period', 'today'],
  ['status', '--format', 'menubar-json', '--no-optimize', ...week], ['sessions', ...json, ...week], ['spend', '--format', 'flow-json', ...week],
]
const others = [['status', '--format', 'menubar-json', ...week], ['sessions', ...json, '--by-pr', ...week], ['report', ...json, ...week], ['optimize', ...json, ...week]]

let w: ReturnType<typeof world>
beforeEach(() => {
  w = world()
  for (const [d, day] of ['2026-09-20', '2026-09-21', '2026-09-22'].entries()) claude(w.home, 's' + d, [
    { id: 'a' + d, at: `${day}T08:00:00.000Z`, usage: { input_tokens: 1000 * d + 700 }, model: 'claude-opus-4-6', edit: true },
    { id: 'b' + d, at: `${day}T09:00:00.000Z`, usage: { input_tokens: 2000 * d + 900 }, ask: 'explain how the reader works' },
  ])
  codex(join(w.home, '.codex'), 'x', ['2026-09-20T10:00:00.000Z', '2026-09-21T10:00:00.000Z'])
})
afterEach(() => w.end())

const files = () => (readdirSync(w.home, { recursive: true }) as string[]).filter(name => /archive|usage\.sqlite/i.test(name)).sort()
/** What a payload says apart from the moment it was made. */
const said = (output: string) => JSON.parse(output, (key, value) => key === 'generated' || key === 'generatedAt' ? undefined : value)
/** The programs this one started that work on the database. A question may start others, git for one. */
const workers = (pid: number) => spawnSync('ps', ['-axo', 'ppid=,command='], { encoding: 'utf8' }).stdout.split('\n')
  .filter(line => Number(line.trim().split(/\s+/, 1)[0]) === pid && / db /.test(line))
/** Every row of the database but its own notes. */
function rows() {
  const db = new DatabaseSync(w.file, { readOnly: true })
  const digest = (name: string) => {
    const all = db.prepare(`SELECT * FROM "${name}"`)
    all.setReadBigInts(true)
    return createHash('sha1').update(JSON.stringify(all.all(), (_, value) => typeof value === 'bigint' || value instanceof Uint8Array ? String(value) : value)).digest('hex')
  }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'state' ORDER BY name").all().map(row => String(row.name))
    return Object.fromEntries(tables.map(name => [name, digest(name)]))
  } finally { db.close() }
}

it('changes nothing with the three settings of the archive', async () => {
  w.config({ currency: { code: 'USD' } })
  w.refresh()
  w.note()
  const doctor = () => {
    const { database } = JSON.parse(spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'doctor', '--json'], { env: w.env, encoding: 'utf8' }).stdout)
    return database
  }
  const before = { files: files(), rows: rows(), sessions: doctor().sessions }
  expect(Object.keys(before.rows).length).toBeGreaterThan(20)
  const plain = w.server({ CODEBURN_DB_CHECK: 'off' })
  const first = []
  for (const args of [...asked, ...others]) first.push(await plain.ask(args))
  expect(first.map(frame => frame.source)).toEqual([...asked.map(() => 'database'), ...others.map(() => 'logs')])
  await plain.close()

  w.config({ currency: { code: 'USD' }, experimentalArchiveOnly: true, experimentalArchive: true, experimentalArchiveRead: true })
  // As after every change of the settings file, the worker looks once. It finds nothing to do.
  w.refresh()
  w.note()
  expect(rows()).toEqual(before.rows)
  const keyed = w.server({ CODEBURN_DB_CHECK: 'off' })
  for (const [i, args] of [...asked, ...others].entries()) {
    const frame = await keyed.ask(args)
    expect([frame.ok, frame.source, frame.reason], args.join(' ')).toEqual([true, first[i]!.source, first[i]!.reason])
    alike(said(frame.output), said(first[i]!.output), args.join(' '))
  }
  await keyed.close()
  expect(doctor()).toMatchObject({ state: 'ready', sessions: before.sessions, rebuilds: { price: 0, zone: 0, settings: 0, version: 0 } })
  expect(files().filter(name => !/\.counts\.json$|-(wal|shm)$/.test(name))).toEqual(before.files.filter(name => !/-(wal|shm)$/.test(name)))
}, 120_000)

// The app starts the server of a Windows Store build with CODEBURN_DB=off (app/electron/cli.test.ts). This is what the server makes of it.
it.skipIf(process.platform === 'win32')('has no worker, no file and only answers from the logs as in the Windows Store build', async () => {
  const store = w.server({ CODEBURN_DB: 'off' })
  const old = w.logs()
  for (const args of [...asked, ...others]) {
    const frame = await store.ask(args)
    expect([frame.ok, frame.source ?? 'logs'], args.join(' ')).toEqual([true, 'logs'])
    alike(said(frame.output), said((await old.ask(args)).output), args.join(' '))
    expect(workers(store.pid), args.join(' ')).toEqual([])
  }
  await wait(3000)
  expect(workers(store.pid)).toEqual([])
  expect(files()).toEqual([])

  // The same server where the database is used has a worker, and it makes the file.
  const other = w.server({ CODEBURN_DB_BACKGROUND: '1' })
  expect((await other.ask(asked[0]!)).ok).toBe(true)
  for (let i = 0; i < 300 && !existsSync(w.file); i++) await wait(100)
  expect(workers(other.pid).length).toBeGreaterThan(0)
  expect(existsSync(w.file)).toBe(true)
}, 120_000)
