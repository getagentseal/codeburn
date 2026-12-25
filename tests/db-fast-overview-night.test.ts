// Turns that begin on a day nothing else was used on and are answered after midnight, in the Overview of all tools.
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { both, claude, codex, copilot, world, type Server } from './db-route-world.js'

let w: ReturnType<typeof world>
let servers: [Server, Server]
const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3 })

beforeAll(async () => {
  w = world()
  // Asked on the evening of the 21st, answered today.
  claude(w.home, 'today', [
    { id: 'a1', asked: '2026-09-21T23:57:00.000Z', at: '2026-09-22T00:01:00.000Z', usage: usage(3), edit: true, ask: 'add a new export command' },
    { id: 'a2', at: '2026-09-22T00:17:00.000Z', usage: usage(4), ask: '' },
    { id: 'a3', at: '2026-09-22T09:00:00.000Z', usage: usage(5), ask: 'explain how the reader works' },
  ])
  // Asked on the 14th, answered on the 15th and once more today.
  claude(w.home, 'long', [
    { id: 'b1', asked: '2026-09-14T23:50:00.000Z', at: '2026-09-15T00:10:00.000Z', usage: usage(6), ask: 'fix the failing parser test' },
    { id: 'b2', at: '2026-09-22T00:30:00.000Z', usage: usage(7), ask: '' },
  ], '/work/long')
  // Asked on the 17th, answered on the 18th.
  claude(w.home, 'closed', [{ id: 'c1', asked: '2026-09-17T23:40:00.000Z', at: '2026-09-18T00:05:00.000Z', usage: usage(8), edit: true, ask: 'add a second export command' }], '/work/closed')
  codex(join(w.home, '.codex'), 'x', ['2026-09-15T10:00:00.000Z', '2026-09-22T08:00:00.000Z'])
  copilot(w.home, ['2026-09-12T12:00:00.000Z', '2026-09-22T12:00:00.000Z'])
  w.refresh()
  w.note()
  servers = [w.server(), w.logs()]
}, 120_000)
afterAll(() => w.end())

it.each([
  ...['today', 'week', '30days', 'lifetime'].map(period => ['--period', period]),
  ...[[8, 22], [13, 22], [14, 22], [15, 22], [16, 22], [17, 22], [18, 22], [21, 22], [21, 21], [14, 15], [14, 14], [17, 18], [17, 17], [14, 21]]
    .map(([from, to]) => ['--from', `2026-09-${String(from).padStart(2, '0')}`, '--to', `2026-09-${to}`]),
].map(range => ({ range, name: range.join(' ') })))('counts what the logs count: $name', async ({ range }) => {
  const args = ['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests', ...range]
  expect(await both(...servers, args)).toBe('database')
  // The daily history of one tool has days such turns begin on. Those questions are for the logs.
  expect(await both(...servers, [...args, '--provider', 'claude', '--no-timeline'])).toMatch(/^(database|question)$/)
}, 60_000)
