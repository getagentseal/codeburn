// The timeline of the status payload from the database: every answer must be the one the logs give.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { statusSelection } from '../src/cli-date.js'
import { fastTimeline } from '../src/db/fast/timeline.js'
import { alike, both, claude, CLOCK, codex, copilot, world, type Server } from './db-route-world.js'

let w: ReturnType<typeof world>
let logs: Server
let db: DatabaseSync

beforeAll(async () => {
  w = world()
  const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11 })
  let n = 0
  for (const day of ['2026-09-02', '2026-09-20', '2026-09-21', '2026-09-22']) claude(w.home, 's' + day, [
    { id: `a${day}`, at: `${day}T08:01:00.000Z`, usage: usage(++n), model: 'claude-opus-4-6', edit: true },
    { id: `b${day}`, at: `${day}T08:14:00.000Z`, usage: usage(++n), ask: '' },
    { id: `c${day}`, at: `${day}T08:16:00.000Z`, usage: usage(++n), model: 'claude-haiku-4-5', ask: 'explain how the reader works' },
    { id: `d${day}`, at: `${day}T10:00:00.000Z`, usage: usage(++n), edit: true, cwd: '/work/tool' },
  ])
  // One turn over midnight, and one session in two folders.
  claude(w.home, 'night', [
    { id: 'n1', at: '2026-09-20T23:50:00.000Z', usage: usage(31), ask: 'refactor the cache module' },
    { id: 'n2', at: '2026-09-21T00:10:00.000Z', usage: usage(33), model: 'claude-opus-4-6', ask: '' },
    { id: 'n3', at: '2026-09-21T00:40:00.000Z', usage: usage(34), cwd: '/work/tool' },
  ])
  // Its log goes away after the database has it.
  claude(w.home, 'gone', [{ id: 'g1', at: '2026-09-21T15:00:00.000Z', usage: usage(41) }, { id: 'g2', at: '2026-09-22T07:00:00.000Z', usage: usage(43) }])
  codex(join(w.home, '.codex'), 'x', ['2026-09-20T10:00:00.000Z', '2026-09-21T10:00:00.000Z'])
  copilot(w.home, ['2026-09-21T12:00:00.000Z', '2026-09-22T12:00:00.000Z'])
  w.refresh()
  db = new DatabaseSync(w.file, { readOnly: true })
  logs = w.logs()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(CLOCK) })
}, 120_000)
afterAll(async () => {
  vi.useRealTimers()
  db?.close()
  await w.end()
})

async function same(args: { period?: string; from?: string; to?: string; provider?: string }) {
  const { periodInfo: { range } } = statusSelection(args)
  const old = await logs.ask(['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests', ...Object.entries(args).flatMap(([name, value]) => ['--' + name, value])])
  expect(old.ok, old.error).toBe(true)
  const mine = fastTimeline(db, { period: args.period ?? 'week', range, provider: args.provider })
  expect(mine, JSON.stringify(args)).toBeDefined()
  alike(JSON.parse(JSON.stringify(mine)), JSON.parse(old.output).history.timeline, JSON.stringify(args))
  return mine!
}

it('is the one the logs give', async () => {
  for (const provider of [{}, { provider: 'claude' }, { provider: 'codex' }]) {
    for (const range of [{ period: 'today' }, { period: 'week' }, { period: '30days' }, { period: 'all' }, { period: 'lifetime' },
      { from: '2026-09-20', to: '2026-09-20' }, { from: '2026-09-20', to: '2026-09-21' }, { from: '2026-09-01', to: '2026-09-12' }]) await same({ ...range, ...provider })
  }
  expect((await same({ from: '2026-08-01', to: '2026-08-05' })).points).toEqual([])
}, 120_000)

it('keeps a session whose log is gone, and leaves a call from the future and chosen days to the logs', async () => {
  const week = await same({ period: 'week' })
  rmSync(join(w.home, '.claude', 'projects', '-work-app', 'gone.jsonl'))
  w.refresh()
  const { periodInfo: { range } } = statusSelection({ period: 'week' })
  expect(fastTimeline(db, { period: 'week', range })).toEqual(week)
  expect(fastTimeline(db, { period: 'week', range }, new Date('2026-09-22T07:30:00.000Z'))).toBeUndefined()
  expect(fastTimeline(db, { period: 'week', range, days: new Set(['2026-09-21']) })).toBeUndefined()
  expect(fastTimeline(db, { period: 'week', range, project: ['tool'] })).toBeUndefined()
}, 60_000)

it('keeps the order of the models of a day when its first turn is stored again', async () => {
  const other = world()
  try {
    const at = (time: string) => `2026-09-21T${time}:00.000Z`
    claude(other.home, 'p', [
      { id: 'p1', at: at('08:00'), usage: { input_tokens: 1000 } }, { id: 'p2', at: at('08:01'), ask: '', model: 'claude-opus-4-6', usage: { input_tokens: 5000 } },
      { id: 'p3', at: at('09:00'), model: 'claude-opus-4-6', usage: { input_tokens: 7000 } },
    ])
    other.refresh()
    // A new price for one model writes the calls from there to the end of the turn again. They get higher numbers than those of the next turn.
    const store = new DatabaseSync(other.file, { enableForeignKeyConstraints: false })
    store.exec(`UPDATE calls SET id = id + 1000 WHERE turn_id = (SELECT id FROM turns WHERE ordinal = 0);
      UPDATE session_day SET first_call_id = (SELECT min(c.id) FROM calls c WHERE c.model_id = session_day.model_id)`)
    expect(store.prepare('SELECT count(*) n FROM session_day WHERE first_ordinal = 0').get()!['n']).toBe(2)
    store.close()
    other.note({}, -1000)
    expect(await both(other.server(), other.logs(), ['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests', '--period', '30days'])).toBe('database')
  } finally {
    await other.end()
  }
}, 60_000)
