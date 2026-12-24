// A system that stops telling of changed files says nothing of it. The worker finds out by its own note.
import { EventEmitter, once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('node:fs', async original => { const fs = await original<typeof import('node:fs')>(); return { ...fs, watch: vi.fn(fs.watch) } })
import { hearing } from '../src/db/hearing.js'
import { databaseHome } from '../src/db/home.js'
import { residentEnv, worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'codeburn-hearing-')) })
afterEach(() => { vi.mocked(watch).mockReset(); rmSync(home, { recursive: true, force: true, maxRetries: 3 }) })

/** `rounds`: in each, whether something was written and how much was heard. Returns what was told, and in which round. */
function listen(rounds: Array<[written: boolean, heard: number]>) {
  let hear = () => {}
  vi.mocked(watch).mockImplementation(((_: string, __: unknown, listener: () => void) => { hear = listener; return Object.assign(new EventEmitter(), { close() {} }) as unknown as FSWatcher }) as typeof watch)
  const told: Array<[number, boolean]> = []
  let round = -1
  let writes = 4
  const ear = hearing(home, deaf => told.push([round, deaf]))
  ear.round(writes)
  for (const [written, heard] of rounds) {
    round++
    if (written) writes++
    for (let i = 0; i < heard; i++) hear()
    ear.round(writes)
  }
  return told
}
const well: [boolean, number] = [true, 1]
const silent: [boolean, number] = [true, 0]
const held: [boolean, number] = [false, 0]

it('tells of silence after three rounds in a row, and of words after as many', () => {
  expect(listen([well, silent, silent, silent, silent, silent, well, well, well, well])).toEqual([[3, true], [8, false]])
  expect(listen([silent, silent, well, silent, silent, well])).toEqual([])
  expect(listen([silent, silent, silent, well, well, silent, well, well, well])).toEqual([[2, true], [8, false]])
})

it('takes neither a machine that slept or was held up for a silent one, nor one whose notices come late', () => {
  expect(listen([silent, held, held, held, held, held, silent, well])).toEqual([])
  // Each notice is one of ten seconds before.
  expect(listen([silent, silent, well, well, [true, 0], [true, 2], well])).toEqual([])
})

it('says nothing where it cannot listen', () => {
  vi.mocked(watch).mockImplementation(() => { throw Object.assign(new Error('too many'), { code: 'EMFILE' }) })
  const told: boolean[] = []
  const ear = hearing(home, deaf => told.push(deaf))
  for (let n = 1; n < 9; n++) ear.round(n)
  expect(told).toEqual([])
})

it('a worker that is told of nothing says so, finds a new line by itself all the same and does not work for its own note', async () => {
  const file = databaseHome(process.platform, residentEnv(home), home)
  const log = join(home, '.claude', 'projects', '-made-up', 's.jsonl')
  const reply = (n: number) => jsonl({ sessionId: 's', cwd: '/made-up', timestamp: new Date().toISOString(), type: 'assistant', message: { role: 'assistant', type: 'message', id: 'm' + n, model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } } })
  write(log, reply(1))
  // Every watch opens and none ever says a word.
  write(join(home, 'silent.mjs'), `import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
fs.watch = () => Object.assign(new EventEmitter(), { close() {} })
syncBuiltinESMExports()`)
  const one = worker(home, 60_000, { NODE_OPTIONS: `--import=${pathToFileURL(join(home, 'silent.mjs')).href}` })
  try {
    await one.updates()
    const note = () => JSON.parse(readFileSync(file + '.worker.json', 'utf8')) as { deaf?: boolean }
    await expect.poll(() => existsSync(file + '.worker.json') && note().deaf, { timeout: 40_000 }).toBe(true)
    expect(one.events.filter(({ event }) => event === 'hears-nothing')).toHaveLength(1)
    const passes = () => one.events.filter(({ event }) => event === 'ready').length
    const before = passes()
    await new Promise(resolve => setTimeout(resolve, 11_000))
    expect(passes()).toBe(before)
    const since = Date.now()
    appendFileSync(log, reply(2))
    await expect.poll(passes, { timeout: 15_000 }).toBe(before + 1)
    expect(Date.now() - since).toBeLessThan(15_000)
  } finally {
    if (one.child.exitCode === null) { one.child.kill('SIGTERM'); await once(one.child, 'close') }
  }
}, 120_000)
