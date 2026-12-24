// Cases in which the stored sums cannot say for certain what the old way shows. Each was a wrong answer of a fast reader once.
import { readFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { buildHome } from './db-provider-samples.js'
import { both, claude, CLOCK, codex, copilot, world } from './db-route-world.js'
import { write } from './fixtures/served/index.js'

let w: ReturnType<typeof world>
afterEach(() => w.end(), 60_000)
const plans = ['status', '--format', 'json']
const compare = ['compare', '--format', 'json']
const on = (from: string, to = from) => ['--from', from, '--to', to]
const at = (day: number, hour: number) => `2026-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`

/** Fills the database and asks one question after the other, with the database and without. */
async function answers(...questions: string[][]) {
  w.refresh()
  w.note()
  const [mine, logs] = [w.server(), w.logs()]
  const got: Array<string | undefined> = []
  for (const question of questions) got.push(await both(mine, logs, question))
  return got
}

it('leaves today\'s Plans to the logs while a call lies in the future', async () => {
  w = world()
  claude(w.home, 's', [{ id: 'm1', at: at(21, 10) }, { id: 'm2', at: at(22, 12) }, { id: 'm3', at: '2026-09-22T13:10:00.000Z' }])
  expect(await answers(plans, ['models', '--format', 'json', '--period', 'today', '--min-cost', '0'])).toEqual(['question', 'database'])
}, 60_000)

it.each([[7, 2, 2.625], [11, 3, 4.125], [14, 2, 4.2]])('leaves a plan to the logs that is spent to a limit (%i calls)', async (calls, aDay, budget) => {
  w = world()
  // 0.30 dollars a call.
  const usage = { input_tokens: 100_000, output_tokens: 0 }
  claude(w.home, 's', Array.from({ length: calls }, (_, i) => ({ id: 's' + i, at: at(2 + Math.floor(i / aDay), 10 + i % aDay), usage })))
  w.config({ plans: { claude: { id: 'custom', monthlyUsd: budget, resetDay: 1 } } })
  expect(await answers(plans)).toEqual(['question'])
}, 60_000)

it('leaves the winner to the logs when two models cost the same a call', async () => {
  w = world()
  const usage = { input_tokens: 20_000, output_tokens: 0 }
  claude(w.home, 'x', Array.from({ length: 6 }, (_, i) => ({ id: 'x' + i, at: at(18, 10 + i), model: 'claude-opus-4-5', usage })))
  claude(w.home, 'y', Array.from({ length: 7 }, (_, i) => ({ id: 'y' + i, at: at(16 + Math.floor(i / 2), 10 + i % 2), model: 'claude-opus-4-6', usage })))
  const pair = [...compare, '--period', 'week', '--model-a', 'claude-opus-4-5', '--model-b']
  expect(await answers([...pair, 'claude-opus-4-6'], [...compare, '--period', 'week'])).toEqual(['question', 'database'])
}, 60_000)

it('leaves a turn to the logs that went on in another folder after midnight', async () => {
  w = world()
  claude(w.home, 's', [
    { id: 'm1', at: '2026-09-20T23:59:00.000Z', ask: 'fix the parser', cwd: '/work/a' },
    { id: 'm2', at: '2026-09-21T00:01:00.000Z', ask: '', cwd: '/work/b', edit: true },
  ], '/work/a')
  expect(await answers([...compare, ...on('2026-09-20')], [...compare, ...on('2026-09-21')], [...compare, ...on('2026-09-20', '2026-09-21')])).toEqual(['database', 'question', 'database'])
}, 60_000)

it('answers for such a turn that edited nothing', async () => {
  w = world()
  claude(w.home, 's', [
    { id: 'm1', at: '2026-09-20T23:59:00.000Z', ask: 'run the tests', cwd: '/work/a' },
    { id: 'm2', at: '2026-09-21T00:01:00.000Z', ask: '', cwd: '/work/b' },
  ], '/work/a')
  expect(await answers([...compare, ...on('2026-09-20')], [...compare, ...on('2026-09-21')], [...compare, ...on('2026-09-20', '2026-09-21')])).toEqual(['database', 'database', 'database'])
}, 60_000)

it('leaves every question for a tool to the logs that has a session the database refused', async () => {
  w = world()
  claude(w.home, 'good', [{ id: 'g1', at: at(20, 10) }])
  claude(w.home, 'bad', [{ id: 'b1', at: at(20, 11) }, { id: 'b2', at: at(20, 12), usage: { server_tool_use: { web_search_requests: 0.5 } } as never }])
  codex(join(w.home, '.codex'), 'x', [at(20, 10)])
  const models = ['models', '--format', 'json', '--min-cost', '0', '--period', 'week']
  expect(await answers(models, [...models, '--provider', 'claude'], [...models, '--provider', 'codex'], ['audit', '--format', 'json', '--period', 'week'],
    [...compare, '--period', 'week'], [...plans, '--provider', 'codex'])).toEqual(['session', 'session', 'database', 'session', 'session', 'session'])
}, 60_000)

/** Two kinds of work with as many turns: the one whose folder cost more stands first. Amp gives its folder a name and no path, Copilot a path that does not count. */
async function twoKinds(folder: string) {
  w = world()
  Object.assign(w.env, await buildHome('amp', w.home))
  copilot(w.home, [at(20, 12)])
  const models = ['claude-opus-4-6', 'claude-sonnet-4-5']
  claude(w.home, 'x', models.map((model, i) => ({ id: 'x' + i, at: at(20, 10 + i), model, ask: 'refactor the cache module', edit: true, usage: { input_tokens: 50_000 } })), folder)
  claude(w.home, 'y', models.map((model, i) => ({ id: 'y' + i, at: at(21, 10 + i), model, ask: 'fix the failing parser test', edit: true })), '/work/lib')
  return [...compare, '--period', '30days', '--model-a', models[0]!, '--model-b', models[1]!]
}

it('puts work in the order of its folders beside a tool that names a folder without a path', async () => {
  const question = await twoKinds('/work/app')
  expect(await answers(question)).toEqual(['database'])
  // Once a folder has moved, the order is another one than the database knows.
  w.note({ folders: 0 })
  expect(await both(w.server(), w.logs(), question)).toBe('question')
}, 60_000)

it('puts work in the order of its folders when the name is that of one of them in the asked days, and of two in all', async () => {
  const question = await twoKinds('/work/Amp')
  claude(w.home, 'z', [{ id: 'z', at: '2026-08-01T10:00:00.000Z' }], '/else/Amp')
  expect(await answers(question)).toEqual(['database'])
}, 60_000)

it('leaves a tool to the logs whose change waits since a time that is still to come', async () => {
  w = world()
  claude(w.home, 's', [{ id: 'm1', at: at(20, 10) }])
  w.refresh()
  claude(w.home, 'later', [{ id: 'm2', at: at(20, 11) }])
  // The clock was an hour ahead when the worker heard of it, and was set back since.
  w.note({ claude: -3_600_000 })
  expect(await both(w.server(), w.logs(), ['models', '--format', 'json', '--min-cost', '0', '--period', 'week'])).toBe('waiting')
}, 60_000)

it('answers with the time of the last look while the system tells of no change, as long as that is a minute old at most', async () => {
  w = world()
  claude(w.home, 's', [{ id: 'm1', at: at(20, 10) }])
  w.refresh()
  const [mine, logs] = [w.server(), w.logs()]
  const models = ['models', '--format', 'json', '--min-cost', '0', '--period', 'week']
  const now = Date.parse(CLOCK)
  const deaf = (lookedAgo: number, waiting: Record<string, number> = {}) => {
    w.note(waiting, lookedAgo)
    const note = w.file + '.worker.json'
    write(note, JSON.stringify({ ...JSON.parse(readFileSync(note, 'utf8')), deaf: true }))
    utimesSync(note, new Date(now - lookedAgo), new Date(now - lookedAgo))
  }
  w.note({}, 60_000)
  expect(await both(mine, logs, models)).toBe('stopped')
  deaf(60_000)
  expect(await both(mine, logs, models)).toBe('database')
  expect((await mine.ask(models)).asOf).toBe(new Date(now - 70_000).toISOString())
  deaf(80_000)
  expect(await both(mine, logs, models)).toBe('stopped')
  // A line it found and has not written yet can have come right after the look before.
  deaf(1000, { claude: 40_000 })
  expect((await mine.ask(models)).asOf).toBe(new Date(now - 50_000).toISOString())
  deaf(1000, { copilot: 40_000 })
  expect((await mine.ask(models)).asOf).toBe(new Date(now - 50_000).toISOString())
}, 60_000)
