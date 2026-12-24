// The questions of the app while the database is filled in pieces: one about days that are read has the answer of the finished database, every other
// one is told to wait. More homes: SEEDS=1-100 npx vitest run tests/db-first-fill-route.test.ts
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { alike, CLOCK, world, type Frame } from './db-route-world.js'
import { dateLogs, randomHome } from './random-home.js'

let w: ReturnType<typeof world>
afterEach(() => w.end(), 60_000)

const [first, last] = (process.env['SEEDS'] ?? '').split('-').map(Number)
const seeds = first ? Array.from({ length: (last || first) - first + 1 }, (_, i) => first + i) : [1, 3, 8, 11]
const TODAY = CLOCK.slice(0, 10)
const back = (days: number) => new Date(Date.parse(CLOCK) - days * 86_400_000).toISOString().slice(0, 10)

/** Every kind of question the database takes, about these days. */
const questions = (range: string[], middle: string, from: string, to: string) => [
  ...['all', 'claude', 'codex'].flatMap(provider => [
    ['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests', ...range, '--provider', provider],
    ['status', '--format', 'menubar-json', '--no-timeline', '--no-optimize', '--no-pull-requests', ...range, '--provider', provider],
    ...[[], ['--by-task'], ['--by-agent']].map(more => ['models', '--format', 'json', '--min-cost', '0', ...range, '--provider', provider, ...more]),
    ['audit', '--format', 'json', ...range, '--provider', provider],
    ['compare', '--format', 'json', ...range, '--provider', provider],
    ['compare', '--format', 'cohort-json', ...range, '--provider', provider],
    ['spend', '--format', 'flow-json', ...range, '--provider', provider],
    ['spend', '--format', 'branch-json', ...range, '--provider', provider],
    ['sessions', '--format', 'json', ...range, '--provider', provider],
    ['compare-periods', '--format', 'json', '--from-a', from, '--to-a', middle, '--from-b', middle, '--to-b', to, '--provider', provider],
  ]),
]

/** Without what tells of other days than the ones asked about: the chart of the year, the days in a row, when a tool was last used, and that it is not
 * all there yet. A folder gets its name from the first log that worked there, of any day, and a session that worked in two folders counts once for each
 * name. A folder that was used on other days only stands in a list with nothing. The tools stand in the
 * order they were met, and the app sorts them. */
function ofItsDays(output: string): unknown {
  const answer = JSON.parse(output, (key, value) => ['hydration', 'history', 'streak', 'lastRecordedDay', 'project', 'projectKey', 'distinctSessions', 'checkoutCount'].includes(key) ? undefined
    : key === 'providers' && !Array.isArray(value) ? Object.entries(value).sort()
    : key === 'providerDetails' ? value.sort((a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : 1)
    : key === 'projects' || key === 'checkouts' ? value.filter((one: { cost?: number; costUSD?: number }) => (one.costUSD ?? one.cost) !== 0) : value)
  for (const project of answer?.current?.topProjects ?? []) {
    delete project.name
    if (project.checkouts?.length < 2) delete project.checkouts
  }
  return answer
}

it.each(seeds)('answers for the days of home %i that are read, and for no other', async seed => {
  w = world()
  randomHome(w.home, seed)
  dateLogs(w.home)
  mkdirSync(dirname(w.file), { recursive: true })
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', new URL('./db-first-fill-run.ts', import.meta.url).pathname, 'pieces', 'copies'], {
    encoding: 'utf8', timeout: 60_000, env: { ...w.env, CODEBURN_DB_PATH: w.file } })
  expect(status, stderr).toBe(0)
  const { copies } = JSON.parse(stdout) as { copies: string[] }
  w.note()
  const asked = (from: string) => [[TODAY, TODAY], [from, TODAY], [from, from], [back(3), back(1)], [back(7), TODAY], [back(9), back(5)], [back(20), back(10)]].filter(([a]) => a! >= from)
    .flatMap(([a, b]) => questions(['--from', a!, '--to', b!], a! < b! ? back(2) > a! ? back(2) : a! : a!, a!, b!))
  const whole = w.server()
  const right = new Map<string, Frame>()
  for (const args of copies.flatMap(asked)) if (!right.has(args.join(' '))) {
    let answer = await whole.ask(args)
    // The system can tell the server late of the logs written above.
    if (answer.reason === 'waiting') { w.note({}, -1); answer = await whole.ask(args) }
    right.set(args.join(' '), answer)
  }
  /** The saved days come with the last piece, or from a server that answers from the logs. */
  const noHistory = () => rmSync(join(w.home, 'cache'), { recursive: true, force: true })
  let answers = 0
  let left = 0
  for (const from of copies) {
    const piece = w.server({ CODEBURN_DB_PATH: `${w.file}.${from}` })
    for (const args of asked(from)) {
      noHistory()
      const [part, full] = [await piece.ask(args, { beside: true }), right.get(args.join(' '))!]
      const at = `${from}: ${args.join(' ')}`
      // The stored sums cannot tell every answer for certain.
      if (part.source !== 'database') { left++; continue }
      if (full.source === 'database') alike(ofItsDays(part.output), ofItsDays(full.output), at)
      answers++
    }
    // A day further back, what says no days, and the pull requests: an older session can say which one a session of these days worked on.
    const before = new Date(Date.parse(from) - 86_400_000).toISOString().slice(0, 10)
    for (const args of [...questions(['--from', before, '--to', TODAY], from, before, TODAY), ['status', '--format', 'json'],
      ['status', '--format', 'menubar-json', '--no-optimize', '--from', from, '--to', TODAY, '--provider', 'all'],
      ['sessions', '--format', 'json', '--contributions', '--from', from, '--to', TODAY, '--provider', 'all'], ['models', '--format', 'json', '--period', 'lifetime']]) {
      expect(await piece.ask(args, { beside: true }), args.join(' ')).not.toMatchObject({ source: 'database' })
    }
  }
  if (first) console.log(`home ${seed}: ${copies}, ${answers} answers, ${left} for the logs`)
  expect(answers).toBeGreaterThan(50)
}, 240_000)
