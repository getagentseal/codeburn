import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { resetTripwire, stepArchive } from '../src/archive/only.js'
import { verify } from '../src/archive/verify.js'
import { loadPricing } from '../src/models.js'
import { archiveFixture, at, codexRollout, jsonl, menubarSessions, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'
import { fillerLogs, notebookContent } from './helpers/notebook-steps.js'

const file = archiveFixture()
afterEach(() => resetTripwire())

const week = ['status', '--format', 'menubar-json', '--period', 'week', '--provider', 'all', '--no-timeline', '--no-optimize']
const cli = (args: string[], env: Record<string, string>) =>
  spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } })

async function finished(child: ReturnType<typeof cli>) {
  let out = ''
  let err = ''
  child.stdout!.on('data', chunk => { out += chunk })
  child.stderr!.on('data', chunk => { err += chunk })
  const [code] = await once(child, 'exit')
  expect(code, err).toBe(0)
  return rounded(JSON.parse(out))
}

it('builds once with two processes started together: the second reads no log and both answer as the old way', async () => {
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2', 20, at(0, 0, 2))))
  codexRollout('c1', at(2, 11), process.env.HOME!, 'codex prompt')
  // Logs back to two days ago: the week waits for some of them.
  fillerLogs(60, 2)
  const old = await finished(cli(week, { CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') }))
  const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
  const only = { CODEBURN_ARCHIVE: 'only', CODEBURN_TRIPWIRE_FILE: tripwire, CODEBURN_ARCHIVE_STEP_SECONDS: '0' }
  const answers = await Promise.all([finished(cli(week, only)), finished(cli(week, only))])
  for (const answer of answers) expect(alignNumbers(old, answer)).toEqual(old)
  const lines = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(lines).toHaveLength(2)
  const [builder, waiter] = [...lines].sort((a, b) => b.built - a.built)
  // One build: one process read every log, the other none, and it fed no tool either.
  expect(builder.built).toBeGreaterThanOrEqual(61)
  expect(waiter).toMatchObject({ built: 0, oldParse: { answer: 0, build: 0 }, feed: {}, answered: 1 })
  expect(waiter.waits).toBeGreaterThan(0)
  expect(builder).toMatchObject({ oldParse: { answer: 0 }, answered: 1 })
}, 180_000)

it('resumes a builder killed mid-build to the notebook an uninterrupted build makes', async () => {
  await loadPricing()
  menubarSessions(file)
  fillerLogs(60)
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_ARCHIVE_STEP_SECONDS', '0')
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'whole'))
  expect(await stepArchive('archive-missing', () => {})).toBe('built')
  const whole = notebookContent()
  const logs = whole.sources!.filter(row => JSON.parse(row).provider === 'claude').length
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)

  // The menu bar's day history needs every log of the year, so this build does not stop early on its own.
  const child = cli(['status', '--format', 'menubar-json', '--period', 'today'], { CODEBURN_ARCHIVE: 'only', CODEBURN_ARCHIVE_STEP_SECONDS: '0' })
  const exit = once(child, 'exit')
  const stored = () => {
    if (!existsSync(archivePath())) return 0
    try { return Number(readSnapshot(archivePath(), db => db.prepare("SELECT count(*) AS n FROM sources WHERE provider='claude'").get()!.n, 0)) } catch { return 0 }
  }
  const deadline = Date.now() + 90_000
  while (stored() < 10 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  process.kill(child.pid!, 'SIGKILL')
  const [code, signal] = await exit
  // Windows has no signals: the kill is TerminateProcess with exit code 1, and the exit reports no signal.
  if (process.platform === 'win32') expect([code, signal]).toEqual([1, null])
  else expect(signal).toBe('SIGKILL')
  const left = stored()
  // Killed with some logs committed and others still to read.
  expect(left).toBeGreaterThanOrEqual(10)
  expect(left).toBeLessThan(logs)

  // The next process to step takes the lock and resumes from the last commit.
  expect(await stepArchive('archive-incomplete', () => {})).toBe('built')
  expect(Object.entries(verify(archivePath())).filter(([, value]) => value !== 0)).toEqual([])
  expect(notebookContent()).toEqual(whole)
  const answer = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...week], {
    encoding: 'utf8', env: { ...process.env, CODEBURN_ARCHIVE: 'only' },
  })
  expect(answer.status, answer.stderr).toBe(0)
}, 180_000)
