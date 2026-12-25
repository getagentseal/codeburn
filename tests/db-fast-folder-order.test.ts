// Folders and parts of a session that cost the same, reached by one log on the days asked about in another order than before.
import { afterEach, describe, expect, it } from 'vitest'
import { alike, both, claude, world } from './db-route-world.js'

let w: ReturnType<typeof world>
afterEach(() => w.end(), 30_000)

const DAY = ['--from', '2026-09-22', '--to', '2026-09-22']
const moves = (more = {}) => claude(w.home, 'c1', [{ id: 'm1', at: '2026-09-22T07:01:00.000Z', ...more }, { id: 'm2', at: '2026-09-22T10:30:06.000Z', cwd: '/projects/tool', ...more }], '/work/lib')

const asked = [['compare', '--format', 'cohort-json'], ['spend', '--format', 'branch-json'], ['spend', '--format', 'flow-json'], ['sessions', '--format', 'json']]
async function answers() {
  w.refresh()
  w.note()
  const [mine, logs] = [w.server(), w.logs()]
  const from = []
  for (const args of asked) from.push(await both(mine, logs, [...args, ...DAY]))
  return from
}

describe.each([['of one price', {}], ['without a price', { model: 'mystery-9' }]])('folders %s', (_, more) => {
  it('stand in the order of the logs', async () => {
    w = world()
    // An older log was in the second folder before.
    claude(w.home, 'early', [{ id: 'e1', at: '2026-09-20T08:00:00.000Z', cwd: '/projects/tool', ...more }], '/a/first')
    moves(more)
    // Which of the two the log was in first on this day is not stored.
    expect(await answers()).toEqual(['question', 'question', 'database', 'database'])
  }, 60_000)

  it('need no logs when all their work is on the days asked about', async () => {
    w = world()
    moves(more)
    expect(await answers()).toEqual(['database', 'database', 'database', 'database'])
  }, 60_000)
})

it('names a session after the first of two folders that cost the same', async () => {
  w = world()
  claude(w.home, 'early', [{ id: 'e1', at: '2026-09-20T08:00:00.000Z', cwd: '/projects/tool' }], '/a/first')
  moves()
  w.refresh()
  w.note()
  const [mine, logs, slow] = [w.server(), w.logs(), w.sessions()]
  const args = ['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests', '--no-timeline', ...DAY]
  expect(await both(mine, logs, args)).toBe('database')
  alike(JSON.parse((await slow.ask(args)).output), JSON.parse((await logs.ask(args)).output))
}, 60_000)
