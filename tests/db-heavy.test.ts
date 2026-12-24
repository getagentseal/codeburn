// The server of the logs beside that of the database, and the order of the helpers that hold gigabytes: a full pass, the scan, the check.
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { besideDatabase, fullPassRuns, logsServerGone, logsServerRuns } from '../src/db/heavy.js'
import { workerNote } from '../src/db/route-note.js'
import { localDateKey } from '../src/serve.js'
import { claude, world } from './db-route-world.js'
import { run } from './fixtures/served/index.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await wait(25); expect(done()).toBe(true) }
const mark = () => process.env.CODEBURN_DB_PATH + '.logs.json'

let dir: string
let note: ReturnType<typeof workerNote>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-heavy-'))
  vi.stubEnv('CODEBURN_DB_PATH', join(dir, 'usage.sqlite'))
  note = workerNote(() => true)
})
afterEach(() => {
  note.end()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it('holds a scan back while a full pass runs, and not a question somebody looks at', async () => {
  note.passes(true)
  expect(fullPassRuns()).toBe(true)
  const scan = besideDatabase(() => false, () => {})
  let entered = false
  void scan.enter(true, () => {}).then(() => { entered = true })
  await wait(1500)
  expect([entered, logsServerRuns()]).toEqual([false, false])
  const looked = besideDatabase(() => false, () => {})
  await looked.enter(false, () => {})
  expect(logsServerRuns()).toBe(true)
  looked.end()
  expect(logsServerRuns()).toBe(false)
  note.passes(false)
  await until(() => entered)
  expect(logsServerRuns()).toBe(true)
  scan.end()
})

it('goes for a full pass as soon as nobody waits, and the full pass waits for that', async () => {
  let idle = false
  let left = false
  const logs = besideDatabase(() => idle, () => { left = true; logs.end() })
  await logs.enter(true, () => {})
  note.passes(true)
  let gone = false
  void logsServerGone(() => false).then(() => { gone = true })
  await wait(1500)
  expect([left, gone]).toEqual([false, false])
  idle = true
  await until(() => gone)
  expect([left, logsServerRuns()]).toEqual([true, false])
})

it('knows a server of the logs that is gone without a word', async () => {
  const child = fork('-e', [''], { execArgv: [], stdio: 'ignore' })
  await new Promise(resolve => child.once('close', resolve))
  writeFileSync(mark(), JSON.stringify({ pid: child.pid }))
  expect(logsServerRuns()).toBe(false)
  writeFileSync(mark(), '{')
  expect(logsServerRuns()).toBe(false)
})

it('keeps a question of many months back while everything is read, and no other', async () => {
  const w = world('real')
  try {
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    claude(w.home, 's0', [{ id: 'a', at: at(2), edit: true }, { id: 'b', at: at(1), ask: 'explain it', usage: { input_tokens: 5000 } }])
    // The logs were read by a CodeBurn without the database, so their figures come at once.
    run(w.env, 'models', '--format', 'json', '--period', 'lifetime')
    // A pass that does not end: this process stands for its worker.
    vi.stubEnv('CODEBURN_DB_PATH', w.file)
    mkdirSync(dirname(w.file), { recursive: true })
    const worker = workerNote(() => true)
    const server = w.server({ CODEBURN_DB_BACKGROUND: '1', CODEBURN_DB_CHECK: 'off' })
    const models = (...range: string[]) => ['models', '--format', 'json', '--min-cost', '0', ...range]
    const long = [models('--period', 'all'), models('--period', 'lifetime'), models('--from', '2026-01-01', '--to', localDateKey()),
      ['compare-periods', '--format', 'json', '--from-a', '2026-01-01', '--to-a', '2026-01-31', '--from-b', localDateKey(), '--to-b', localDateKey()], ['optimize', '--format', 'json', '--period', 'all']]
    worker.passes(true)
    for (const args of long) expect(await server.ask(args, { beside: true }), args.join(' ')).toMatchObject({ ok: false, beside: true, later: true })
    for (const range of [['--period', 'today'], ['--period', '30days'], ['--period', 'month'], ['--from', localDateKey(), '--to', localDateKey()]]) {
      expect(await server.ask(models(...range), { beside: true }), range.join(' ')).toMatchObject({ ok: true, source: 'logs' })
    }
    // Somebody waited long enough, or has only this server.
    expect(await server.ask(long[0]!, { beside: true, later: false })).toMatchObject({ ok: true, source: 'logs' })
    expect(await server.ask(long[1]!)).toMatchObject({ ok: true, source: 'logs' })
    // The pass is over and nothing came of it.
    worker.passes(false)
    worker.end()
    expect(await server.ask(long[2]!, { beside: true })).toMatchObject({ ok: true, source: 'logs' })
  } finally { await w.end() }
}, 90_000)

it('leaves to a client with two servers what is for the logs, and only while the database answers', async () => {
  const w = world('real')
  try {
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    claude(w.home, 's0', [{ id: 'a', at: at(2), edit: true }, { id: 'b', at: at(1), ask: 'explain it', usage: { input_tokens: 5000 } }])
    w.refresh()
    const server = w.server({ CODEBURN_DB_CHECK: 'off' })
    const mine = { ask(args: string[], more?: object) { w.note(); return server.ask(args, more) } }
    const models = ['models', '--format', 'json', '--period', 'week', '--min-cost', '0']
    const optimize = ['optimize', '--format', 'json', '--period', 'week']
    // Before its first answer nobody knows, so the logs answer here as ever.
    expect(await mine.ask(optimize, { beside: true })).toMatchObject({ ok: true })
    expect(await mine.ask(models, { beside: true })).toMatchObject({ ok: true, source: 'database' })
    const left = await mine.ask(optimize, { beside: true })
    expect(left).toMatchObject({ ok: false, beside: true, source: 'logs' })
    expect(left).not.toHaveProperty('reason')
    expect(await mine.ask([...models, '--project', 'app'], { beside: true })).toMatchObject({ ok: false, beside: true, source: 'logs', reason: 'filter' })
    // Who did not say that there is another server has the answer from here.
    expect(await mine.ask(optimize)).toMatchObject({ ok: true })
    expect(await mine.ask(['no-such-command'], { beside: true })).toMatchObject({ ok: false, refused: true })
    // Without the database this server is the only one again.
    rmSync(w.file)
    expect(await mine.ask(models, { beside: true })).toMatchObject({ ok: true, source: 'logs' })
    expect(await mine.ask(optimize, { beside: true })).toMatchObject({ ok: true })

    const logs = w.logs({ CODEBURN_SERVE_LOGS: '1' })
    const own = w.file + '.logs.json'
    expect(existsSync(own)).toBe(false)
    const [here, there] = [await mine.ask(optimize), await logs.ask(optimize)]
    expect(there).toMatchObject({ ok: true })
    const text = (output: string) => output.replace(/"generated[^,]*,/, '')
    expect(text(there.output)).toBe(text(here.output))
    expect(existsSync(own)).toBe(true)
    await logs.close()
    expect(existsSync(own)).toBe(false)
  } finally { await w.end() }
}, 90_000)
