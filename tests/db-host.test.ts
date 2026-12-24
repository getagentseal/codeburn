// The resident server of a real install starts the worker, and the next server takes over.
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteWorker, workerGivenUp } from '../src/db/switch.js'
import { wait } from './db-resident.js'
import { alike, both, world } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

const MODELS = ['models', '--period', 'today', '--format', 'json', '--provider', 'all']
const PAINT = ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize']
let install: ReturnType<typeof world>
beforeEach(() => { install = world('real') })
const app = (extra: Record<string, string> = {}) => install.server({ CODEBURN_DB_BACKGROUND: '1', ...extra })
afterEach(async () => { vi.unstubAllEnvs(); await install.end() }, 30_000)

const log = () => join(install.home, '.claude', 'projects', '-made-up', 'one.jsonl')
const lines = (input: number) => {
  const common = { sessionId: 'one', cwd: '/made-up/work', timestamp: new Date(Date.now() - 2000).toISOString() }
  return jsonl({ ...common, type: 'user', message: { role: 'user', content: 'look at the numbers' } },
    { ...common, type: 'assistant', message: { role: 'assistant', type: 'message', id: 'one' + input, model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: 10 } } })
}
const workerId = (): number | undefined => {
  try { return JSON.parse(readFileSync(install.file + '.worker.json', 'utf8')).pid } catch { return undefined }
}
const lives = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const fromDatabase = async (server: ReturnType<typeof install.server>) => {
  await expect.poll(async () => (await server.ask(MODELS)).source, { timeout: 30_000, interval: 300 }).toBe('database')
}

it('fills the database before it answers for the first time, with one worker, and the next server takes over when the first is gone', async () => {
  write(log(), lines(100))
  const one = app()
  await expect.poll(workerId, { timeout: 10_000, interval: 20 }).toBeDefined()
  // The one that comes second waits for the worker of the first.
  const [two, logs] = [app(), install.logs()]
  for (const answer of await Promise.all([one.ask(MODELS), two.ask(MODELS)])) expect(answer).toMatchObject({ ok: true, source: 'database' })
  const first = workerId()!
  expect(lives(first)).toBe(true)
  await fromDatabase(two)
  // Two looks of the second server.
  await wait(11_000)
  expect(workerId()).toBe(first)
  expect(await both(two, logs, MODELS)).toBe('database')

  await one.close()
  await expect.poll(() => lives(first), { timeout: 5000 }).toBe(false)
  await expect.poll(() => workerId() ?? first, { timeout: 15_000 }).not.toBe(first)
  appendFileSync(log(), lines(200))
  await wait(3000)
  await fromDatabase(two)
  expect(await both(two, logs, MODELS)).toBe('database')
  const last = workerId()!
  await two.close()
  await expect.poll(() => lives(last), { timeout: 5000 }).toBe(false)
}, 90_000)

it('answers from the logs, a part of them first, while no worker can fill the database', async () => {
  write(log(), lines(100))
  vi.stubEnv('CODEBURN_DB_PATH', install.file)
  for (let i = 0; i < 3; i++) noteWorker('died')
  expect(workerGivenUp()).toBe(true)
  const server = app({ CODEBURN_SERVE_PROGRESSIVE: '1', CODEBURN_SERVE_FILL_DELAY_MS: '2500' })
  const old = join(install.home, '.claude', 'projects', '-made-up', 'old.jsonl')
  write(old, lines(5).replaceAll('"one', '"old').replaceAll(new Date().toISOString().slice(0, 10), '2026-09-01'))
  utimesSync(old, new Date('2026-09-01T12:00:00Z'), new Date('2026-09-01T12:00:00Z'))
  const painted = await server.ask(PAINT)
  expect(JSON.parse(painted.output).hydration).toMatchObject({ complete: false, totalFiles: 2 })
  rmSync(install.file + '.health.json')
  await fromDatabase(server)
}, 60_000)

it('starts none when the database is off, nor for a server that sees other folders', async () => {
  write(log(), lines(100))
  const off = app({ CODEBURN_DB: 'off' })
  expect((await off.ask(MODELS)).source).not.toBe('database')
  await wait(2000)
  expect(existsSync(install.file)).toBe(false)
  await off.close()

  install.refresh()
  const other = app({ CODEX_HOME: join(install.home, 'another-codex') })
  expect(await other.ask(MODELS)).toMatchObject({ source: 'logs', reason: 'folders' })
  await wait(6500)
  expect(existsSync(install.file + '.worker.json')).toBe(false)
  const own = app()
  await own.ask(MODELS)
  await fromDatabase(own)
  expect(await other.ask(MODELS)).toMatchObject({ source: 'logs', reason: 'folders' })
  alike(JSON.parse((await own.ask(MODELS)).output), JSON.parse((await other.ask(MODELS)).output))
}, 60_000)

it.runIf(process.platform === 'darwin')('answers from the database while macOS does not let anybody read the one of Warp', async () => {
  write(log(), lines(100))
  const warp = join(install.home, 'Library', 'Group Containers', '2BBY89MBSN.dev.warp', 'Library', 'Application Support', 'dev.warp.Warp-Stable', 'warp.sqlite')
  write(warp, 'not for you')
  chmodSync(warp, 0)
  const [server, logs] = [app(), install.logs()]
  await server.ask(MODELS)
  await fromDatabase(server)
  appendFileSync(log(), lines(200))
  await wait(3000)
  await fromDatabase(server)
  expect(await both(server, logs, MODELS)).toBe('database')
}, 90_000)
