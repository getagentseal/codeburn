import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { collectLiveSessions } from '../src/live-sessions.js'
import { shadowDirectory } from '../src/shadow/diagnostics.js'
import { comparePayload, readSampler } from '../src/shadow/sample.js'
import { flushComparisons, readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function configure(read: boolean, extra: Record<string, unknown> = {}) {
  const path = getConfigFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ experimentalArchiveRead: read, experimentalArchiveShadow: false, ...extra }))
}

it('compares nested payload fields, preserving meaningful session activity times', () => {
  const payload = (generated: number, lastActivityAt: string) => JSON.stringify({
    generated, liveSessions: { sessions: [{ idleSeconds: generated, lastActivityAt }] },
    history: { daily: [{ date: '2026-04-10', topModels: [{ cost: 1 }] }] },
  })
  const a = payload(0, 'start')
  expect(comparePayload(a, payload(20, 'start'), 'key')).toBeUndefined()
  expect(comparePayload(a, payload(20, 'end'), 'key')?.field).toBe('payload.liveSessions')
  expect(comparePayload(a, a.replace('"cost":1', '"cost":2'), 'key')).toMatchObject({
    field: 'payload.history.daily', archive: 1, product: 2,
  })
})

it('accepts roundoff throughout the payload but keeps large integer counts exact', () => {
  const compare = (a: number, b: number) => comparePayload(
    JSON.stringify({ current: { cost: a } }), JSON.stringify({ current: { cost: b } }), 'key',
  )
  expect(compare(0.0010500000000000002, 0.0010500000000000004)).toBeUndefined()
  expect(compare(0, 1e-9)).toBeUndefined()
  expect(compare(0, 1.01e-9)?.field).toBe('payload.current.cost')
  expect(compare(100000.1, 100000.10001)).toBeUndefined()
  const nested = (calls: number, cost: number) => JSON.stringify({ history: { daily: [{ cost, calls }] } })
  expect(comparePayload(nested(2e9, 0.1), nested(2e9 + 1, 0.1 + Number.EPSILON), 'key')).toMatchObject({
    field: 'payload.history.daily', archive: 2e9, product: 2e9 + 1,
  })
})

it('distinguishes private strings of equal length without recording their text or paths', () => {
  const payload = (project: string) => JSON.stringify({ liveSessions: { sessions: [{ project }] } })
  const diff = comparePayload(payload('/private/alpha'), payload('/private/bravo'), 'key')!
  expect(diff.archive).toMatch(/^string\(14, [a-f0-9]{8}\)$/)
  expect(diff.product).toMatch(/^string\(14, [a-f0-9]{8}\)$/)
  expect(diff.archive).not.toEqual(diff.product)
  expect(JSON.stringify(diff)).not.toMatch(/private|alpha|bravo/)
})

async function firstReply(preload: string) {
  // The sampling budget has its own test; a runner with little memory would skip every sample here.
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], {
    env: { ...process.env, CODEBURN_SAMPLE_BUDGET: 'off', NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(preload) },
  })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value!)
  try {
    expect(await next()).toMatchObject({ ready: true })
    // Today alone stays on the normal path; a week reads the archive.
    child.stdin.write(jsonl({ id: 1, args: ['status', '--provider', 'claude', '--format', 'menubar-json', '--no-timeline', '--no-optimize', '--period', 'week'] }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    return JSON.parse(frame.output)
  } finally {
    child.stdin.end()
    await exit
  }
}

it('compares the same live session when an older copy expires between probes', async () => {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  const now = date.toISOString()
  for (const name of ['a', 'b']) {
    writeFileSync(file(name), jsonl(prompt(name, now), reply(name, 10, now)))
    const touched = new Date(date.getTime() - (name === 'a' ? 1000 : 599000))
    utimesSync(file(name), touched, touched)
  }
  configure(true)
  archive('build', '--provider', 'claude')
  recordBuild({ time: now, seconds: 0, filesRead: 2, complete: true })
  const clock = `
    const now = ${date.getTime()} + (process.argv[2] === 'status' ? 2000 : 0)
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    }
  `
  expect((await collectLiveSessions(date.getTime() + 2000)).sessions[0]?.project).toBe('a')
  const payload = await firstReply(clock)
  expect(payload.liveSessions.sessions[0].project).toBe('b')
  expect(archive('shadow').read).toMatchObject({ answered: 1, sampled: 1, skippedMoved: 0, mismatches: 0, failed: 0 })
})

it('retries a moved sample once on the next reply to the same query', async () => {
  let change = 1
  vi.stubEnv('CODEBURN_SAMPLE_BUDGET', 'off')
  const sampler = readSampler(() => change)
  const read = { version: 'v', fingerprint: 'f', tails: new Map(), recent: new Map(), inactive: new Map() }
  const week = ['status', '--period', 'week']
  const reply = async (args: string[]) => {
    sampler.afterReply(read, args, '{}', change++)
    await sampler.drain(1000)
  }
  await reply(week)
  await reply(['status', '--period', 'month'])
  await reply(week)
  await reply(week)
  flushComparisons()
  expect(readShadowStatus().read).toMatchObject({ answered: 4, skippedMoved: 2, sampled: 0 })
})

it.each(['before', 'during', 'archive'])('skips a sample when inputs move (%s)', async when => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('m', 10, now)))
  configure(true)
  archive('build', '--provider', 'claude')
  recordBuild({ time: now, seconds: 0, filesRead: 1, complete: true })
  const grow = `
    import { appendFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    const append = () => appendFileSync(${JSON.stringify(file())}, ${JSON.stringify(jsonl(reply('new', 20, now)))})
    if (process.argv[2] === 'serve' && '${when}' === 'before') {
      const write = process.stdout.write.bind(process.stdout)
      process.stdout.write = (chunk, ...rest) => {
        if (String(chunk).includes('"ok":true')) append()
        return write(chunk, ...rest)
      }
    }
    if (process.argv[2] === 'status' && '${when}' === 'during') append()
    if (process.argv[2] === 'status' && '${when}' === 'archive') {
      const db = new DatabaseSync(${JSON.stringify(archivePath())})
      db.exec("UPDATE state SET step_started_at='2001-01-01T00:00:00Z' WHERE provider='claude'")
      db.close()
    }
  `
  expect((await firstReply(grow)).current.calls).toBe(1)
  expect(archive('shadow').read).toMatchObject({ answered: 1, sampled: 0, skippedMoved: 1, mismatches: 0, failed: 0 })
})

it('hot reloads read mode, builds after fallback, then samples the first and tenth archive replies', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('m', 10, now)))
  const checks = join(process.env.HOME!, 'readiness-checks')
  writeFileSync(checks, '')
  const tamper = `
    if (process.argv[2] === 'serve') {
      // Readiness is checked on a timer after the writer exits; the test waits for that check instead of racing it.
      const sqlite = process.getBuiltinModule('node:sqlite')
      const { appendFileSync } = process.getBuiltinModule('node:fs')
      sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
        close() {
          if (/ at (async )?checkArchiveReadiness /.test(new Error().stack)) appendFileSync(${JSON.stringify(checks)}, 'checked\\n')
          return super.close()
        }
      }
      // This test follows the archive path, so the helper never sees its session cache as complete.
      const { syncBuiltinESMExports } = await import('node:module')
      const promises = process.getBuiltinModule('fs/promises')
      const readFile = promises.readFile
      promises.readFile = (path, ...rest) => String(path).endsWith('envelope.json')
        ? Promise.reject(Object.assign(new Error('cold'), { code: 'ENOENT' })) : readFile(path, ...rest)
      syncBuiltinESMExports()
    }
    if (process.argv[2] === 'status') {
      const log = console.log
      console.log = value => {
        const payload = JSON.parse(value)
        payload.current.topModels[0].name = 'private text'
        log(JSON.stringify(payload))
      }
    }
  `
  // The sampling budget has its own test; this one follows the first and tenth replies.
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio', '--takeover-delay', '600000'], {
    env: { ...process.env, CODEBURN_SAMPLE_BUDGET: 'off', NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(tamper) },
  })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value!)
  let id = 0
  async function request(provider = 'claude', flags = ['--no-optimize']) {
    child.stdin.write(jsonl({ id: ++id, args: ['status', '--provider', provider, '--format', 'menubar-json', '--no-timeline', '--period', 'week', ...flags] }))
    let frame
    do { frame = await next() } while ('progress' in frame)
    expect(frame).toMatchObject({ ok: true, id })
    return JSON.parse(frame.output).current
  }
  try {
    expect(await next()).toMatchObject({ ready: true })
    expect((await request()).calls).toBe(1)
    configure(true)
    expect((await request()).calls).toBe(1)
    await vi.waitFor(() => expect(readShadowStatus().lastBuild?.complete).toBe(true), { timeout: 20_000 })
    await vi.waitFor(() => expect(readFileSync(checks, 'utf8')).toContain('checked'), { timeout: 10_000 })
    expect(archive('shadow')).toMatchObject({
      enabled: true, readEnabled: true, read: { answered: 0, fallbacksByReason: { 'archive-missing': 1 } },
    })
    // A request the archive does not answer.
    await request('claude', ['--no-optimize', '--project', 'app'])
    expect((await request()).calls).toBe(1)
    await vi.waitFor(() => expect(readShadowStatus().read.sampled).toBe(1), { timeout: 10_000 })
    // A memo hit is never sampled: a changed config clears the memo, so each reply is derived again.
    for (let i = 2; i <= 10; i++) {
      configure(true, { round: i })
      expect((await request()).calls).toBe(1)
    }
    // The next deriving request would take the turn back from this comparison.
    await vi.waitFor(() => expect(readShadowStatus().read.sampled).toBe(2), { timeout: 10_000 })
    expect((await request('claude', [])).calls).toBe(1)
    const tomorrow = new Date(Date.now() + 86400_000).toISOString().slice(0, 10)
    for (const flag of ['--day', '--days', '--to']) {
      const current = await request('claude', ['--no-optimize', flag, tomorrow])
      expect(current.calls).toBe(flag === '--to' ? 1 : 0)
    }
    const db = openSqlite(archivePath(), false)
    try {
      db.exec("UPDATE state SET step_started_at='2001-01-01T00:00:00Z' WHERE provider='claude'")
    } finally { db.close() }
    expect((await request()).calls).toBe(1)
    configure(false)
    expect((await request()).calls).toBe(1)
  } finally {
    child.stdin.end()
    await exit
  }
  const status = archive('shadow')
  expect(status).toMatchObject({
    enabled: false, readEnabled: false,
    read: {
      answered: 10, sampled: 2, mismatches: 2, failed: 0,
      // Unproven shapes (other providers, optimize, --to) go to the normal path.
      fallbacksByReason: { 'archive-missing': 1, 'normal-path': 3, 'moving-day': 3 },
    },
  })
  const { repliedAt, startedAt, milliseconds } = status.read.lastSample
  expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(Date.parse(repliedAt))
  expect(milliseconds).toBeGreaterThan(0)
  expect(status.lastTenLines.map((row: { field: string }) => row.field)).toEqual(['payload.current.topModels', 'payload.current.topModels'])
  expect(readFileSync(join(shadowDirectory(), 'mismatches.jsonl'), 'utf8')).not.toContain('private text')
}, 60_000)
