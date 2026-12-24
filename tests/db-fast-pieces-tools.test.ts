// The timeline and the pull requests of a home with a sample of every tool, from the database and from the logs.
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { statusSelection } from '../src/cli-date.js'
import { fastPullRequests } from '../src/db/fast/pull-requests.js'
import { fastTimeline } from '../src/db/fast/timeline.js'
import { allProviderNames } from '../src/providers/index.js'
import { toolOf } from '../src/tools.js'
import { buildHome } from './db-provider-samples.js'
import { alike, CLOCK, world, type Server } from './db-route-world.js'

const tools = allProviderNames().filter(name => name !== 'vercel-gateway' && toolOf(name) === name)
let w: ReturnType<typeof world>
let logs: Server
let db: DatabaseSync

beforeAll(async () => {
  w = world()
  const env: Record<string, string> = {}
  for (const tool of tools) Object.assign(env, await buildHome(tool, w.home))
  // Antigravity's usage lies in the cache folder, and the old way has one of its own.
  mkdirSync(join(w.home, 'cache-of-the-old-way'))
  copyFileSync(join(w.home, 'cache', 'antigravity-statusline.jsonl'), join(w.home, 'cache-of-the-old-way', 'antigravity-statusline.jsonl'))
  w.refresh(env)
  logs = w.logs(env)
  db = new DatabaseSync(w.file, { readOnly: true })
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(CLOCK) })
}, 120_000)
afterAll(async () => {
  vi.useRealTimers()
  db?.close()
  process.kill(logs.pid, 'SIGKILL')
  await w.end()
}, 30_000)

it('are the ones the logs give, or left to them', async () => {
  let answered = 0
  const left: string[] = []
  const day = (from: string, to = from) => ({ from, to })
  for (const asked of [{ period: 'lifetime' }, { period: '30days' }, { period: 'today' }, day('2026-04-14'), day('2026-04-15'), day('2026-04-14', '2026-04-15'), day('2026-04-01', '2026-04-30'), day('2026-05-01', '2026-05-31'), day('2026-07-14', '2026-07-15'), day('2026-09-20', '2026-09-21')]) {
    for (const provider of ['all', ...tools]) {
      const args = Object.entries({ ...asked, provider }).flatMap(([name, value]) => ['--' + name, value])
      const old = await logs.ask(['status', '--format', 'menubar-json', '--no-optimize', ...args])
      expect(old.ok, old.error).toBe(true)
      const { history, current } = JSON.parse(old.output)
      const request = { range: statusSelection(asked).periodInfo.range, provider }
      for (const [name, mine, right] of [['timeline', fastTimeline(db, request), history.timeline], ['pull requests', fastPullRequests(db, request), current.pullRequests ?? null]] as const) {
        const at = [name, ...args].join(' ')
        if (mine === undefined) { left.push(at); continue }
        alike(JSON.parse(JSON.stringify(mine)), right, at)
        answered++
      }
    }
  }
  // Sums that are equal to the last digits are ranked by the logs: some samples hold the same call twice.
  expect(answered).toBeGreaterThan(700)
  expect(left.length, left.join('\n')).toBeLessThan(20)
}, 240_000)
