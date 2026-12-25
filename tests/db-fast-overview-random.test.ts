// The whole Overview of made-up homes, from the stored sums and from the logs. More homes: SEEDS=1-100 npx vitest run tests/db-fast-overview-random.test.ts
import { afterEach, expect, it } from 'vitest'
import { randomHome } from './db-random-home.js'
import { both, claude, CLOCK, world, type Server } from './db-route-world.js'

let w: ReturnType<typeof world>
let servers: Server[] = []
function begin(fill: (home: string) => void) {
  w = world()
  fill(w.home)
  w.refresh()
  w.note()
  servers = [w.server(), w.logs()]
}
afterEach(async () => {
  // Closed in good order, the old way first finishes what it has put off.
  for (const { pid } of servers) process.kill(pid, 'SIGKILL')
  await w.end()
}, 30_000)
async function ask(...more: string[]) {
  const args = ['status', '--format', 'menubar-json', '--no-optimize', ...more]
  const from = await both(servers[0]!, servers[1]!, args)
  if (from !== 'waiting') return from
  // The system can tell the server late of the logs written above.
  w.note({}, -1)
  return both(servers[0]!, servers[1]!, args)
}

// Each of these found a fault of its own: a turn cut at midnight, or a folder named by a log that left it.
const [first, last] = (process.env['SEEDS'] ?? '').split('-').map(Number)
const seeds = first ? Array.from({ length: (last || first) - first + 1 }, (_, i) => first + i) : [1, 3, 8, 11, 18, 38]
const day = (n: number) => `2026-09-${String(n).padStart(2, '0')}`

it.each(seeds)('says what the logs say of home %i', async seed => {
  begin(home => randomHome(home, seed, CLOCK))
  const span = (from: number, to: number) => ['--from', day(from), '--to', day(to)]
  const ranges = [...['lifetime', '30days', 'week', 'today'].map(period => ['--period', period]), ...[9, 11, 13, 15, 17, 19, 21].map(n => span(n + seed % 2, n + seed % 2)), span(9, 10), span(11, 15), span(14, 20)]
  const from = []
  for (const range of ranges) for (const more of [['all'], ['claude', '--no-timeline'], ['codex', '--no-timeline'], ['copilot', '--no-timeline']]) from.push(await ask(...range, '--provider', ...more))
  if (first) console.log(`home ${seed}: ${from.filter(source => source === 'database').length} of ${from.length} from the database`)
  // The first call left of a turn that goes on in another folder can lie in that folder. Those questions are for the logs.
  expect(from.filter(source => source !== 'database' && source !== 'question')).toEqual([])
  expect(from.filter(source => source === 'database').length).toBeGreaterThan(from.length / 2)
}, 120_000)

it('leaves calls from the future to the logs, which do not count them', async () => {
  begin(home => claude(home, 's1', [{ id: 'a', at: '2026-09-22T10:00:00.000Z' }, { id: 'b', at: '2026-09-22T20:00:00.000Z' }]))
  for (const period of ['today', 'week']) for (const provider of ['all', 'claude']) expect(await ask('--period', period, '--provider', provider)).toBe('question')
}, 60_000)

it('does not time the first edit of a log that begins with a reply', async () => {
  begin(home => {
    // No prompt says when this session began, unless a period begins within its first turn.
    claude(home, 'reply', [{ id: 'r1', at: '2026-09-19T23:50:00.000Z', ask: '' }, { id: 'r2', at: '2026-09-20T00:20:00.000Z', ask: '' }, { id: 'r3', at: '2026-09-20T00:50:00.000Z', edit: true, ask: '' },
      { id: 'r4', at: '2026-09-21T09:00:00.000Z', edit: true }])
    claude(home, 'prompt', [{ id: 'p1', asked: '2026-09-19T10:00:00.000Z', at: '2026-09-19T10:01:00.000Z' }, { id: 'p2', at: '2026-09-19T10:09:00.000Z', edit: true }, { id: 'p3', at: '2026-09-21T10:09:00.000Z', edit: true }])
  })
  expect(await ask('--period', 'lifetime')).toBe('database')
  const from = []
  for (const [first, last] of [[19, 19], [19, 20], [20, 20], [20, 21], [21, 21], [19, 22]]) from.push(await ask('--from', day(first!), '--to', day(last!), '--provider', 'claude', '--no-timeline'))
  // Some questions about one tool with a turn over midnight are for the logs.
  expect(from.filter(source => source !== 'question').join()).toBe('database,database,database,database,database')
}, 60_000)
