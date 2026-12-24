// Readers of a real install (no CODEBURN_DB_PATH, an empty home) that ask without a break while the worker takes in one change after another.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { reader, residentEnv, wait, worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
let open: Array<{ stop(): Promise<void> }>
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'db-readers-')); open = [] })
// A clean-up that is given up goes on and removes the folder of the next test, so it gets time on a busy machine.
afterEach(async () => {
  for (const program of open) await program.stop()
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)

const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
let n = 0
const call = (id: string) => {
  const row = { sessionId: id, cwd: join(home, 'work', 'app'), timestamp: new Date().toISOString() }
  return jsonl({ ...row, type: 'user', message: { role: 'user', content: 'fix it' } }, { ...row, type: 'assistant', message: {
    id: `m${++n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20 } } })
}
const git = (...args: string[]) => execFileSync('git', ['-C', join(home, 'work', 'app'), ...args], { env: residentEnv(home), stdio: 'pipe' })

it('answers from the last complete state while an update runs, and from the new one as soon as it is there', async () => {
  mkdirSync(join(home, 'work', 'app'), { recursive: true })
  git('init', '-q')
  for (const id of ['s1', 's2', 's3']) write(log(id), call(id) + call(id))
  const run = worker(home, 1000)
  open.push(run)
  expect(await run.updates()).toEqual(['all'])
  const from = reader(home)
  open.push(from)

  const seen: Array<{ calls: number; busy: boolean }> = []
  const refused: string[] = []
  let on = true
  const asking = (async () => {
    // Each question is another one, so that no answer is a remembered one.
    for (let i = 0; on; i++) {
      const { ok, output, error } = await from.ask(['models', '--format', 'json', '--period', 'lifetime', '--min-cost', '0', '--top', String(50 + i)])
      if (!ok) refused.push(error!)
      else seen.push({ calls: JSON.parse(output!).reduce((sum: number, row: { calls: number }) => sum + row.calls, 0), busy: run.at.busy })
      await wait(5)
    }
  })()
  const changes: Array<[pass: string, change: () => void]> = [
    ['files', () => appendFileSync(log('s1'), call('s1'))],
    ['all', () => { git('remote', 'add', 'origin', 'https://example.com/work/app.git'); appendFileSync(log('s2'), call('s2')) }],
    // The calls of a log that is gone stay.
    ['all', () => { rmSync(log('s3')); appendFileSync(log('s1'), call('s1')) }],
    ['all', () => { git('remote', 'set-url', 'origin', 'https://example.com/other/app.git'); appendFileSync(log('s2'), call('s2')) }],
  ]
  let calls = 6
  for (const [pass, change] of changes) {
    change()
    // A remote is seen at the next look at the folders, which can come after the update for the line.
    const updates = await run.updates()
    if (!updates.includes(pass)) updates.push(...await run.updates())
    expect(updates).toContain(pass)
    calls++
    const from = seen.length
    for (const until = Date.now() + 20_000; seen.length < from + 2 && Date.now() < until;) await wait(20)
    expect(refused).toEqual([])
    expect(seen.at(-1)!.calls).toBe(calls)
  }
  on = false
  await asking
  expect(refused).toEqual([])
  expect(seen.map(({ calls }) => calls)).toEqual(seen.map(({ calls }) => calls).sort((a, b) => a - b))
  // Otherwise nothing was asked while an update ran.
  expect(seen.filter(({ busy }) => busy).length).toBeGreaterThan(5)
}, 180_000)

it('says nothing or everything during a first fill, beside which no other update writes', async () => {
  const lines = (id: string, from: number, to: number) => jsonl(...Array.from({ length: to - from }, (_, i) => from + i).flatMap(k => {
    const row = { sessionId: id, cwd: '/work/app', timestamp: new Date(Date.UTC(2026, 10, 1 + Number(id.slice(1)) % 28, 9, 0, k)).toISOString() }
    return [{ ...row, type: 'user', message: { role: 'user', content: 'fix it' } }, { ...row, type: 'assistant', message: { id: `${id}-${k}`, type: 'message', role: 'assistant',
      model: 'claude-sonnet-4-5', content: [{ type: 'text', text: k % 10 ? 'ok' : 'You are right, my mistake.' }], usage: { input_tokens: 10, output_tokens: 20 } } }]
  }))
  for (let i = 0; i < 400; i++) write(log(`s${i}`), lines(`s${i}`, 0, 40))
  const from = reader(home)
  open.push(from)
  const seen: number[] = []
  const refused: string[] = []
  let on = true
  const asking = (async () => {
    for (let i = 0; on; i++) {
      const { ok, output, error } = await from.ask(['models', '--format', 'json', '--period', 'lifetime', '--min-cost', '0', '--top', String(50 + i)])
      if (ok) seen.push(JSON.parse(output!).reduce((sum: number, row: { calls: number }) => sum + row.calls, 0))
      else refused.push(error!)
      await wait(5)
    }
  })()
  const run = worker(home, 1000)
  open.push(run)
  const until = Date.now() + 60_000
  while (!run.at.busy && Date.now() < until) await wait(10)
  // Written while the logs are read: in the first answer or in a later one, but never without the rest.
  appendFileSync(log('s5'), lines('s5', 40, 50))
  const other = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'db', 'refresh'], { env: residentEnv(home), encoding: 'utf8' })
  expect([other.status, other.stderr]).toEqual([1, expect.stringContaining('already running')])
  await run.updates()
  const last = seen.length
  while (seen.length < last + 2 && Date.now() < until) await wait(20)
  on = false
  await asking
  expect(refused.length).toBeGreaterThan(2)
  expect(new Set(seen)).toEqual(new Set([...seen.includes(16_000) ? [16_000] : [], 16_010]))
  expect(seen.at(-1)).toBe(16_010)
  const db = new DatabaseSync(databaseHome(process.platform, residentEnv(home), home), { readOnly: true })
  try { expect(db.prepare('SELECT count(*) AS n FROM self_corrections').get()!['n']).toBe(1601) } finally { db.close() }
}, 180_000)
