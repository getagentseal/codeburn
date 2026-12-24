// The worker of a real install and the process it starts for a pass over every log: stopped in the middle of it, and seeing
// something else than it.
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { wait, worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
let run: ReturnType<typeof worker> | undefined
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'db-helper-')) })
// A clean-up that is given up goes on and removes the folder of the next test, so it gets time on a busy machine.
afterEach(async () => {
  await run?.stop()
  run = undefined
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)
const log = () => join(home, '.claude', 'projects', '-work-app', 's1.jsonl')
let n = 0
const call = () => {
  const row = { sessionId: 's1', cwd: '/work/app', timestamp: new Date().toISOString() }
  return jsonl({ ...row, type: 'user', message: { role: 'user', content: 'fix it' } }, { ...row, type: 'assistant', message: {
    id: `m${++n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20 } } })
}
/** Runs in the worker and in every process it starts. */
function before(code: string): Record<string, string> {
  writeFileSync(join(home, 'before.mjs'), code)
  return { NODE_OPTIONS: `--import=${pathToFileURL(join(home, 'before.mjs'))}` }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const said = (event: string) => run!.events.find(each => each.event === event)
const until = async (yes: () => unknown) => { for (const end = Date.now() + 30_000; !yes() && Date.now() < end;) await wait(5); expect(yes()).toBeTruthy() }

it.skipIf(process.platform === 'win32')('gives the lock back when the process it started is gone, not before', async () => {
  write(log(), call())
  // Deep in a write, where a process hears no signal.
  run = worker(home, 60_000, before(`
    import { DatabaseSync } from 'node:sqlite'
    import { writeFileSync } from 'node:fs'
    if (process.argv.includes('--of-worker')) {
      const { exec } = DatabaseSync.prototype
      DatabaseSync.prototype.exec = function (sql) {
        if (/^COMMIT/i.test(sql)) { writeFileSync(${JSON.stringify(join(home, 'pid'))}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000) }
        return exec.call(this, sql)
      }
      process.once('SIGTERM', () => process.exit(1))
    }`))
  const pid = () => existsSync(join(home, 'pid')) ? Number(readFileSync(join(home, 'pid'), 'utf8')) : 0
  await until(pid)
  const asked = Date.now()
  run.child.kill('SIGTERM')
  await until(() => said('stopped'))
  expect(alive(pid())).toBe(false)
  expect(Date.now() - asked).toBeLessThan(3000)
}, 60_000)

// A running Node keeps the time zone it started with. A new one takes the zone of the machine.
const ZONE = `
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const { fork } = cp
cp.fork = (file, args, options) => fork(file, args, { ...options, env: { ...options.env, TZ: 'Asia/Tokyo' } })
syncBuiltinESMExports()`

it('ends when a new process sees another time zone, so that it is started again', async () => {
  write(log(), call())
  run = worker(home, 1000, before(ZONE))
  if (run.child.exitCode === null) await once(run.child, 'exit')
  expect(run.child.exitCode).toBe(1)
  expect(run.events.at(-1)).toEqual({ event: 'stopped' })
  expect(said('out-of-step')).toMatchObject({ message: expect.stringContaining('settings') })
  expect(run.events.filter(({ event, pass }) => event === 'ready' && pass === 'all')).toHaveLength(1)
  expect(said('retry')).toBeUndefined()
  // Started again, it sees what the others see.
  run = worker(home, 1000, { TZ: 'Asia/Tokyo' })
  await until(() => said('ready'))
  appendFileSync(log(), call())
  expect((await run.updates()).at(-1)).toBe('files')
  const had = run.events.length
  await wait(4000)
  expect(run.events.slice(had)).toEqual([])
}, 120_000)
