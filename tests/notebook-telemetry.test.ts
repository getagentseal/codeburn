import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { toDateString } from '../src/daily-cache.js'
import type { MenubarPayload } from '../src/menubar-json.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const DAY = 86_400_000
// Today alone answers on the normal path, so the archive's answers are longer periods.
const answered = [['--period', 'week'], ['--period', '30days'], ['--period', 'month']]
// Every tool reads the archive now; serve still routes a project filter to the normal path.
const declined = [['--project', 'sample'], ['--project', 'sample', '--period', 'week']]

const store = () => join(process.env.CODEBURN_CACHE_DIR!, 'notebook-telemetry.json')

function configure(settings: Record<string, unknown>) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify(settings))
}

/// The file a consenting client's serve keeps, holding yesterday's counts.
function keptCounts(extra: Record<string, unknown> = {}, current: Record<string, unknown> = {}) {
  mkdirSync(process.env.CODEBURN_CACHE_DIR!, { recursive: true })
  writeFileSync(store(), JSON.stringify({
    version: 1, day: toDateString(new Date(Date.now() - DAY)), on: true, ...extra,
    current: { answered: 4, sampled: 2, mismatches: 1, declined: { 'normal-path': 3 }, ...current },
  }))
}

const oneShot = () => {
  const run = cli('status', '--format', 'menubar-json', '--no-optimize', '--period', 'today')
  expect(run.status, run.stderr).toBe(0)
  return run.stdout
}

/// Status requests to one serve helper whose clock stands at `clock`; `telemetry` is what the client says its consent is.
async function serve(queries: string[][], clock: number, telemetry?: boolean): Promise<string[]> {
  configure({ experimentalArchiveRead: true })
  const probe = `
    const now = ${clock}
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    }`
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probe),
    'src/cli.ts', 'serve', '--stdio'])
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  const outputs: string[] = []
  try {
    expect(await next()).toMatchObject({ ready: true })
    for (const [index, args] of queries.entries()) {
      const id = index + 1
      child.stdin.write(jsonl({ id, args: ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline', ...args],
        ...(telemetry === undefined ? {} : { telemetry }) }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id })
      outputs.push(frame.output)
    }
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return outputs
}

async function dayOfRequests(clock: number, telemetry?: boolean) {
  const now = new Date(clock).toISOString()
  writeFileSync(file(), jsonl(prompt('today', now), reply('today', 123, now)))
  expect((await buildArchive()).complete).toBe(true)
  // Keep the background build from changing the archive under the requests.
  const { db } = openWriter(archivePath())
  try {
    await serve([...answered, ...declined], clock, telemetry)
  } finally { db.close() }
}

const notebookOf = (output: string) => JSON.parse(output).telemetrySnapshot?.notebook

it('with consent, the next day\'s snapshot carries that day\'s answered and declined counts', async () => {
  const clock = Date.now()
  await dayOfRequests(clock, true)
  const [output] = await serve([['--period', 'today']], clock + DAY, true)
  expect(notebookOf(output!)).toMatchObject({
    on: true,
    mode: 'read',
    modeSet: 'user',
    answered: answered.length,
    declined: { 'normal-path': declined.length },
    fallbacks: { declined: declined.length },
    mismatches: 0,
  })
  // Answer times by period kind and who answered: the archive's answers and the old way's declines.
  expect(Object.keys(notebookOf(output!).speed).sort()).toEqual(['month-notebook', 'today-old', 'week-notebook', 'week-old'])
  // The counts belong to one day and go out once: the day after, they are gone.
  const [later] = await serve([['--period', 'today']], clock + 2 * DAY, true)
  const { answered: next, declined: reasons } = notebookOf(later!)
  expect(next + Object.values(reasons as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1)
}, 60_000)

it('without consent nothing is kept and the snapshot has no notebook block', async () => {
  const clock = Date.now()
  await dayOfRequests(clock)
  expect(existsSync(store())).toBe(false)
  const [output] = await serve([['--period', 'today']], clock + DAY)
  expect(existsSync(store())).toBe(false)
  expect(JSON.parse(output!).telemetrySnapshot).toBeTruthy()
  expect(notebookOf(output!)).toBeUndefined()
  // Without consent the payload is the one it was before the block existed.
  expect(output).not.toContain('"notebook"')

  // Consent given, then withdrawn: what was kept is deleted with the first request that says so.
  await serve([['--period', 'today']], clock + DAY, true)
  expect(existsSync(store())).toBe(true)
  await serve([['--period', 'today']], clock + DAY, false)
  expect(existsSync(store())).toBe(false)
}, 60_000)

it('sends only allow-listed strings, whatever the kept file holds', () => {
  configure({ experimentalArchiveRead: true })
  keptCounts({ path: '/Users/alice/secret-project' }, {
    email: 'alice@example.com',
    declined: { 'moving-day': 1, '/Users/alice/secret-project': 5, 'alice@example.com': 2, 'normal-path': 'three' },
  })
  const snapshot = JSON.parse(oneShot()).telemetrySnapshot
  expect(JSON.stringify(snapshot)).not.toMatch(/alice|secret/)
  const notebook = snapshot.notebook
  expect(notebook).toEqual({
    on: true, mode: 'read', modeSet: 'user', answered: 4, declined: { 'moving-day': 1, other: 7 }, sampled: 2, mismatches: 1,
    build: { state: 'none' }, sizeBucket: 'none', buildBucket: 'none',
  })
  const allowed = new Set(['mode', 'read', 'modeSet', 'user', 'build', 'state', 'on', 'answered', 'declined', 'sampled', 'mismatches', 'sizeBucket', 'buildBucket',
    'archive-missing', 'archive-unavailable', 'archive-incomplete', 'archive-child-failed', 'moving-day', 'stale-derivation',
    'past-range', 'normal-path', 'unsupported-provider', 'terminal', 'optimize', 'invalid-cursor', 'oversized-source',
    'source-changed', 'source-without-status', 'resumed-owner', 'resumed-tail', 'partial-tail', 'undated-tail', 'other',
    'none', '<0.5GB', '0.5-1GB', '1-2GB', '2-4GB', '4GB+', 'failed', '<10s', '10-60s', '1-5m', '5-15m', '15m+'])
  const strings: string[] = []
  const walk = (value: unknown) => {
    if (typeof value === 'string') strings.push(value)
    else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { strings.push(key); walk(inner) }
  }
  walk(notebook)
  expect(strings.filter(value => !allowed.has(value))).toEqual([])
})

it('with the setting off, a kept file is neither read nor sent, by a fresh run or a saved answer', () => {
  configure({ experimentalArchiveRead: true })
  keptCounts()
  expect(notebookOf(oneShot())).toMatchObject({ on: true, answered: 4 })
  // The setting goes off (the mac app writes the config itself); the one-shot run may answer from its saved snapshot.
  configure({ experimentalArchiveRead: false })
  const output = oneShot()
  expect(JSON.parse(output).telemetrySnapshot).toBeTruthy()
  expect(output).not.toContain('"notebook"')
  // An environment switch-off counts the same as the setting.
  configure({ experimentalArchiveRead: true })
  const env = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', '--no-optimize', '--period', 'week'],
    { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODEBURN_ARCHIVE: 'off' } })
  expect(env.status, env.stderr).toBe(0)
  expect(env.stdout).not.toContain('"notebook"')
})

it('share never carries the notebook block, even with the setting on and consent kept', () => {
  configure({ experimentalArchiveRead: true })
  keptCounts()
  const payload = JSON.parse(oneShot()) as MenubarPayload
  expect(payload.telemetrySnapshot?.notebook).toMatchObject({ on: true })
  const shared = sanitizeForSharing(payload)
  expect(shared.telemetrySnapshot).toBeTruthy()
  expect(JSON.stringify(shared)).not.toContain('"notebook"')
})

it('answers a request carrying fields it does not know, as an older serve does', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'])
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value!)
  try {
    expect(await next()).toMatchObject({ ready: true })
    child.stdin.write(jsonl({ id: 1, args: ['status', '--format', 'menubar-json', '--no-optimize'], telemetry: true, future: { nested: [1] } }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    expect(frame).toMatchObject({ id: 1, ok: true })
  } finally {
    child.stdin.end()
    expect((await exit)[0]).toBe(0)
  }
})
