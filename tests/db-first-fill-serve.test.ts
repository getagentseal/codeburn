// A first start: the server asks nothing of the logs itself, its worker fills the database in pieces, and what is asked waits for the piece it needs.
import { utimesSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { localDateKey } from '../src/serve.js'
import { claude, world, type Frame, type Server } from './db-route-world.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const models = (...range: string[]) => ['models', '--format', 'json', '--min-cost', '0', ...range]
const overview = (period: string) => ['status', '--format', 'menubar-json', '--no-optimize', '--period', period, '--provider', 'all']
const calls = ({ output }: Frame) => (JSON.parse(output) as Array<{ calls: number }>).reduce((sum, row) => sum + row.calls, 0)

let w: ReturnType<typeof world>
/** One log for each of these days, with as many calls as its place in the list, last changed on that day. */
function logs(...daysAgo: number[]) {
  w = world('real')
  daysAgo.forEach((ago, i) => {
    const at = Date.now() - ago * 86_400_000 - 1000
    claude(w.home, `s${ago}`, Array.from({ length: i + 1 }, (_, n) => ({ id: `m${ago}-${n}`, at: new Date(at - n * 1000).toISOString() })))
    utimesSync(join(w.home, '.claude', 'projects', '-work-app', `s${ago}.jsonl`), at / 1000, at / 1000)
  })
}
afterEach(() => w.end(), 60_000)

/** As the app asks: again and again until the answer comes. */
async function until(server: Server, args: string[], hear: (frame: Frame & { later?: boolean }) => void = () => {}): Promise<Frame> {
  for (let i = 0; i < 600; i++) {
    const frame = await server.ask(args, { beside: true })
    hear(frame)
    if (frame.ok) return frame
    expect(frame, args.join(' ')).toMatchObject({ beside: true, later: true })
    await wait(100)
  }
  throw new Error('No answer')
}

it('has every answer from the database, the days that are read first', async () => {
  logs(0, 5, 20, 60, 400)
  const server = w.server({ CODEBURN_DB_BACKGROUND: '1', CODEBURN_DB_CHECK: 'off' })
  const parts: unknown[] = []
  const today = await until(server, models('--period', 'today'))
  expect([today.source, calls(today)]).toEqual(['database', 1])
  for (const [period, right] of [['week', 3], ['30days', 6], ['all', 10], ['lifetime', 15]] as const) {
    const answer = await until(server, models('--period', period))
    expect([period, answer.source, calls(answer)]).toEqual([period, 'database', right])
    const { hydration } = JSON.parse((await until(server, overview('today'))).output)
    parts.push(hydration?.complete ?? true)
  }
  expect(parts.at(-1)).toBe(true)
  // The logs were read by the process of the fill alone.
  expect((await server.ask(['optimize', '--format', 'json', '--period', 'today'], { beside: true }))).toMatchObject({ ok: false, beside: true, source: 'logs' })
}, 120_000)

it('lets a client wait that shows no part of the figures, and answers it from the database', async () => {
  logs(0, 5, 20, 60)
  const server = w.server({ CODEBURN_DB_BACKGROUND: '1', CODEBURN_DB_CHECK: 'off' })
  const answer = await server.ask(models('--period', 'lifetime'))
  expect([answer.ok, answer.source, calls(answer)]).toEqual([true, 'database', 10])
  const { hydration } = JSON.parse((await server.ask(overview('today'))).output)
  expect(hydration?.complete ?? true).toBe(true)
}, 120_000)

it('answers from the logs when somebody has waited long enough', async () => {
  logs(0, 5, 60)
  const server = w.server({ CODEBURN_DB_BACKGROUND: '1', CODEBURN_DB_CHECK: 'off' })
  const answer = await server.ask(models('--from', localDateKey(new Date(Date.now() - 90 * 86_400_000)), '--to', localDateKey()), { beside: true, later: false })
  expect([answer.ok, calls(answer)]).toEqual([true, 6])
}, 120_000)
