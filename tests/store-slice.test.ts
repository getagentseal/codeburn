import { appendFile, chmod, mkdir, readdir, utimes, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { noonTz, utcDaysAgo } from './fixtures/clock.js'
import { STORE_SQL } from '../src/store.js'

vi.setConfig({ testTimeout: 180_000 })

const TZ = noonTz()
const SHIFT_CLOCK = join(process.cwd(), 'tests', 'fixtures', 'shift-clock.mjs')
let shiftDays = 0
const homes: string[] = []

type Sqlite = { exec(s: string): void; prepare(s: string): { get(...p: unknown[]): Record<string, unknown> | undefined }; close(): void }
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Sqlite }

type Ctx = { home: string; claudeDir: string; projectDir: string }

function env(ctx: Ctx, cacheDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: ctx.claudeDir,
    HOME: ctx.home, USERPROFILE: ctx.home,
    CODEBURN_CACHE_DIR: cacheDir,
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
    CODEBURN_CURSOR_SYNC: '0',
    STORE_TEST_SHIFT_DAYS: String(shiftDays),
    TZ,
  }
}

function cli(ctx: Ctx, args: string[], cacheDir: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--import', SHIFT_CLOCK, 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(ctx, cacheDir), encoding: 'utf-8' })
}

function cliAsync(ctx: Ctx, args: string[], cacheDir: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', SHIFT_CLOCK, 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(ctx, cacheDir) })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', status => resolve({ status, stdout, stderr }))
  })
}

function json<T>(r: { status: number | null; stdout: string; stderr: string }): T {
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr}`)
  return JSON.parse(r.stdout) as T
}

let msgSeq = 0
function assistant(sessionId: string, at: string, model = 'claude-sonnet-4-5', id = `m-${++msgSeq}`, usage: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant', sessionId, timestamp: at,
    message: {
      id, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000 + msgSeq, output_tokens: 100 + msgSeq, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700, ...usage },
    },
  }) + '\n'
}

function turn(sessionId: string, at: string, model?: string, id?: string, usage?: Record<string, unknown>): string {
  const user = JSON.stringify({ type: 'user', sessionId, timestamp: at, message: { role: 'user', content: 'do it' } })
  return `${user}\n${assistant(sessionId, new Date(new Date(at).getTime() + 30_000).toISOString(), model, id, usage)}`
}

async function newHome(): Promise<Ctx> {
  const home = await mkdtemp(join(tmpdir(), 'codeburn-store-slice-'))
  homes.push(home)
  const claudeDir = join(home, '.claude')
  const projectDir = join(claudeDir, 'projects', 'app')
  await mkdir(projectDir, { recursive: true })
  return { home, claudeDir, projectDir }
}

/// Five distinct calls over four days; one call appears in both files.
async function baseHome(): Promise<Ctx> {
  const ctx = await newHome()
  await writeFile(join(ctx.projectDir, 'a.jsonl'),
    turn('s1', '2026-04-10T09:00:00Z')
    + turn('s1', '2026-04-10T23:50:00Z', 'claude-opus-4-1')
    + turn('s1', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', { cache_creation: { ephemeral_1h_input_tokens: 300 } })
    + turn('s1', '2026-04-13T08:00:00Z', 'claude-haiku-4-5'))
  await writeFile(join(ctx.projectDir, 'b.jsonl'),
    turn('s2', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', { cache_creation: { ephemeral_1h_input_tokens: 300 } })
    + turn('s2', '2026-04-12T15:00:00Z', 'claude-opus-4-1', undefined, { speed: 'fast' }))
  return ctx
}

type ReportJson = { daily: { date: string; calls: number; cost: number }[] }
type DaysJson = {
  complete: boolean
  days: { date: string; calls: number; cost: number; inputTokens: number | null; state: string }[]
  totals: { calls: number; cost: number; pendingDays: number; importedDays: number; importedCalls: number; daysWithoutTokens: number; unsettledDays: number }
  store: { path: string; calls: number }
}
type BuildJson = { path: string; created: boolean; calls: number; days: number; mode: string; importedDays: number; importedCalls: number; importedWithStoredCalls: number; currentAboveSaved: number }

const build = (ctx: Ctx, cache: string, ...extra: string[]) => json<BuildJson>(cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', ...extra], cache))
const lifetime = (ctx: Ctx, cache: string) => json<DaysJson>(cli(ctx, ['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache))

function expectSameDays(ctx: Ctx, cacheDir: string, reportCache: string, rangeArgs: string[]): void {
  const report = json<ReportJson>(cli(ctx, ['report', '--format', 'json', '--provider', 'claude', ...rangeArgs], reportCache))
  const days = json<DaysJson>(cli(ctx, ['store', 'days', '--provider', 'claude', '--format', 'json', ...rangeArgs], cacheDir))
  const expected = report.daily.filter(d => d.calls > 0 || d.cost > 0)
  expect(days.days.map(d => d.date)).toEqual(expected.map(d => d.date))
  for (const [i, d] of days.days.entries()) {
    expect(d.state).not.toBe('pending')
    expect(d.calls).toBe(expected[i]!.calls)
    expect(Math.abs(d.cost - expected[i]!.cost)).toBeLessThan(1e-9)
  }
  expect(days.complete).toBe(true)
  expect(expected.length).toBeGreaterThan(0)
}

function sql(cache: string, statement: string): void {
  const db = new DatabaseSync(join(cache, 'store.sqlite'))
  db.exec(statement)
  db.close()
}

afterAll(async () => {
  for (const home of homes) {
    await chmod(join(home, '.claude', 'projects', 'app'), 0o755).catch(() => {})
    await rm(home, { recursive: true, force: true })
  }
})

describe('codeburn store (experimental)', () => {
  it('builds, then store days equals report day by day for several ranges, counting a shared call once', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    expect(build(ctx, cache)).toMatchObject({ path: join(cache, 'store.sqlite'), created: true, mode: 'full', calls: 5 })
    const reportCache = join(ctx.home, 'r')
    expectSameDays(ctx, cache, reportCache, ['--from', '2026-04-01', '--to', '2026-04-30'])
    expectSameDays(ctx, cache, reportCache, ['--from', '2026-04-11', '--to', '2026-04-12'])
    expectSameDays(ctx, cache, reportCache, ['--period', 'lifetime'])
    const days = lifetime(ctx, cache)
    expect(days.totals.calls).toBe(5)
    expect(days.store.calls).toBe(5)
  })

  it('a second build with no changes changes nothing', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    expect(build(ctx, cache)).toMatchObject({ created: false, mode: 'incremental' })
    expect(lifetime(ctx, cache).days).toEqual(before.days)
    const status = json<{ tables: { calls: number }; pendingDays: number; schemaVersion: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache))
    expect(status).toMatchObject({ tables: { calls: 5 }, pendingDays: 0, schemaVersion: 4, generation: 2 })
  })

  it('an incremental build after appending calls equals a fresh full build', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', new Date().toISOString()) + turn('s1', new Date().toISOString(), 'claude-opus-4-1'))
    expect(build(ctx, cache).mode).toBe('incremental')
    const fresh = join(ctx.home, 'fresh')
    expect(build(ctx, fresh).mode).toBe('full')
    const a = lifetime(ctx, cache)
    expect(a.days).toEqual(lifetime(ctx, fresh).days)
    expect(a.totals.calls).toBe(7)
    expectSameDays(ctx, cache, join(ctx.home, 'r'), ['--period', 'lifetime'])
  })

  it('a call copied across midnight into the incremental range counts once, as in a full build', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const midnight = Date.parse(`${localToday}T00:00:00Z`) - east * 3600_000
    const before = new Date(midnight - 5_000).toISOString()
    const after = new Date(midnight + 5_000).toISOString()
    await writeFile(join(ctx.projectDir, 'b.jsonl'), assistant('s2', after, 'claude-sonnet-4-5', 'cross-midnight'))
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', new Date(midnight - 600_000).toISOString()) + assistant('s1', before, 'claude-sonnet-4-5', 'cross-midnight'))
    await utimes(join(ctx.projectDir, 'b.jsonl'), new Date(midnight - 3_600_000), new Date(midnight - 3_600_000))
    const cache = join(ctx.home, 'c')
    const full = build(ctx, cache)
    expect(full.calls).toBe(2)
    const fullDays = lifetime(ctx, cache)
    expect(fullDays.days.find(d => d.date < localToday)?.calls, 'the full build keeps the copy dated before midnight').toBe(2)
    expect(build(ctx, cache).mode).toBe('incremental')
    const incDays = lifetime(ctx, cache)
    expect(incDays.days).toEqual(fullDays.days)
    expect(incDays.store.calls).toBe(2)
  })

  it('two first builds and two full builds at once: a builder only replaces the store it planned from', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    const status = () => json<{ generation: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache))
    let generation = 0
    for (const args of [[], ['--full']]) {
      const results = await Promise.all([0, 1].map(() => cliAsync(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', ...args], cache)))
      const ok = results.filter(r => r.status === 0)
      expect(ok.length).toBeGreaterThan(0)
      for (const r of results) if (r.status !== 0) expect(r.stderr).toContain('the store changed while building; run again')
      generation += ok.length
      expect(status().generation).toBe(generation)
      expectSameDays(ctx, cache, join(ctx.home, 'r'), ['--period', 'lifetime'])
    }
  })

  it('a build whose parse served a stale snapshot writes nothing', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    sql(cache, "UPDATE days SET state = 'pending', calls = 99 WHERE day = (SELECT max(day) FROM days)")
    const statusBefore = cli(ctx, ['store', 'status', '--format', 'json'], cache).stdout
    const daysBefore = lifetime(ctx, cache)
    expect(daysBefore.totals.pendingDays).toBe(1)
    const bytesBefore = await readFile(join(cache, 'store.sqlite'))
    await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', new Date().toISOString()))
    await mkdir(join(cache, 'session-refresh.lock'))
    try {
      const r = cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', '--full'], cache)
      expect(r.status, r.stdout).toBe(1)
      expect(r.stderr).toContain('did not see the complete history')
    } finally {
      await rm(join(cache, 'session-refresh.lock'), { recursive: true })
    }
    expect(await readFile(join(cache, 'store.sqlite'))).toEqual(bytesBefore)
    expect(cli(ctx, ['store', 'status', '--format', 'json'], cache).stdout).toBe(statusBefore)
    expect(lifetime(ctx, cache).days).toEqual(daysBefore.days)
  })

  it('a reader keeps its snapshot while a full build commits', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const reader = new DatabaseSync(join(cache, 'store.sqlite'))
    const total = () => reader.prepare('SELECT sum(calls) AS n FROM days').get()!['n']
    try {
      reader.exec('BEGIN')
      expect(total()).toBe(5)
      await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-14T10:00:00Z'))
      expect(build(ctx, cache, '--full').calls).toBe(6)
      expect(total()).toBe(5)
      reader.exec('COMMIT')
      expect(total()).toBe(6)
    } finally {
      reader.close()
    }
  })

  it('a build more than seven days after the last one is a full one', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(build(ctx, cache).mode).toBe('incremental')
    sql(cache, "UPDATE meta SET value = '2026-01-01' WHERE key = 'last_build_day:claude'")
    expect(build(ctx, cache).mode).toBe('full')
  })

  it('a database error ends as one plain line, not a stack trace', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    await chmod(join(cache, 'store.sqlite'), 0o444)
    try {
      const r = cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', '--full'], cache)
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/^codeburn store: .*readonly/m)
      expect(r.stderr).not.toMatch(/^\s+at /m)
    } finally {
      await chmod(join(cache, 'store.sqlite'), 0o644)
    }
  })

  it('a repeated key is stored alike by a full and an incremental build', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localAt = (offsetDays: number, hour: number) => new Date(Date.parse(`${localToday}T${String(hour).padStart(2, '0')}:00:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    const noId = (sessionId: string, at: string | undefined, input: number) => JSON.stringify({
      type: 'assistant', sessionId, ...(at ? { timestamp: at } : {}),
      message: { type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: sessionId }], usage: { input_tokens: input, output_tokens: 5 } },
    }) + '\n'
    const user = (sessionId: string, at: string) => JSON.stringify({ type: 'user', sessionId, timestamp: at, message: { role: 'user', content: 'go' } }) + '\n'
    const sameDay = localAt(0, 9)
    await writeFile(join(ctx.projectDir, 'a.jsonl'), user('s1', localAt(-5, 9)) + noId('s1', undefined, 11) + noId('s1', sameDay, 12))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), user('s2', localAt(0, 8)) + noId('s2', undefined, 13) + noId('s2', sameDay, 14))
    const cache = join(ctx.home, 'c')
    const fresh = join(ctx.home, 'fresh')
    build(ctx, cache)
    const keys = (dir: string) => {
      const db = new DatabaseSync(join(dir, 'store.sqlite'))
      const rows = (db as unknown as { prepare(s: string): { all(): unknown[] } }).prepare('SELECT day, dedup_key, input_tokens FROM calls ORDER BY day, dedup_key, input_tokens').all()
      db.close()
      return rows
    }
    const full = keys(cache)
    expect(full, 'calls without a timestamp are dropped by the parser, so an id-less key cannot span two days').toHaveLength(2)
    expect(build(ctx, cache).mode).toBe('incremental')
    expect(keys(cache)).toEqual(full)
    build(ctx, fresh, '--full')
    expect(keys(fresh)).toEqual(full)
    expectSameDays(ctx, cache, join(ctx.home, 'r'), ['--period', 'lifetime'])
  })

  it('only a key the parse holds once removes its stored copy on an earlier day', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const at = new Date(Date.parse(`${localToday}T09:00:00Z`) - east * 3600_000).toISOString()
    const noId = (sessionId: string, input: number) => JSON.stringify({
      type: 'assistant', sessionId, timestamp: at,
      message: { type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: sessionId }], usage: { input_tokens: input, output_tokens: 5 } },
    }) + '\n'
    await writeFile(join(ctx.projectDir, 'a.jsonl'), noId('s1', 11) + assistant('s1', at, 'claude-sonnet-4-5', 'm-once'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), noId('s2', 12))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const stored = (key: string) => `INSERT INTO calls (provider, dedup_key, session_id, day, ts, model, speed, input_tokens, output_tokens, reasoning_tokens,
      cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, web_search_requests, weight, cost, cost_basis, repriceable, price_key)
      VALUES ('claude', '${key}', 'old', '2026-01-01', '2026-01-01T10:00:00Z', 'claude-sonnet-4-5', 'standard', 1, 1, 0, 0, 0, 0, 0, 1, 0.5, 'calculated', 1, 'p');`
    sql(cache, stored(`claude:${at}`) + stored('m-once') + "INSERT INTO days (provider, day, calls, cost, state) VALUES ('claude', '2026-01-01', 2, 1.0, 'current')")
    expect(build(ctx, cache).mode).toBe('incremental')
    const db = new DatabaseSync(join(cache, 'store.sqlite'))
    const old = (db as unknown as { prepare(s: string): { all(): unknown[] } }).prepare("SELECT dedup_key FROM calls WHERE day = '2026-01-01'").all()
    const day = db.prepare("SELECT calls, cost, state FROM days WHERE day = '2026-01-01'").get()
    db.close()
    expect(old).toEqual([{ dedup_key: `claude:${at}` }])
    expect(day).toMatchObject({ calls: 1, cost: 0.5, state: 'current' })
  })

  it('option and argument errors end as one plain line', () => {
    const ctx = { home: tmpdir(), claudeDir: join(tmpdir(), 'none'), projectDir: '' }
    for (const args of [['store', 'days', '--from', 'bad', '--format', 'json'], ['store', 'days', '--bogus'], ['store', 'days', '--period', 'nope'], ['store', 'build', '--format', 'xml']]) {
      const r = cli(ctx, args, join(tmpdir(), 'codeburn-store-none'))
      expect(r.status, args.join(' ')).toBe(1)
      expect(r.stderr.trim().split('\n'), args.join(' ')).toHaveLength(1)
      expect(r.stderr, args.join(' ')).toMatch(/^codeburn store/)
    }
  })

  it('a changed Claude data folder makes the next build a full one', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const other: Ctx = { ...ctx, claudeDir: join(ctx.home, 'other-claude'), projectDir: join(ctx.home, 'other-claude', 'projects', 'x') }
    await mkdir(other.projectDir, { recursive: true })
    await writeFile(join(other.projectDir, 'x.jsonl'), turn('s9', '2026-03-01T10:00:00Z'))
    expect(build(other, cache).mode).toBe('full')
    const fresh = join(ctx.home, 'fresh')
    build(other, fresh)
    expect(lifetime(other, cache).days).toEqual(lifetime(other, fresh).days)
    expect(lifetime(other, cache).totals.calls).toBe(1)
  })

  it('a day left pending by a crashed build is reported as incomplete and finished by the next build', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const good = lifetime(ctx, cache)
    sql(cache, "UPDATE days SET state = 'pending', calls = 99, cost = 1234 WHERE day = (SELECT max(day) FROM days)")
    const crashed = lifetime(ctx, cache)
    expect(crashed.complete).toBe(false)
    expect(crashed.totals.pendingDays).toBe(1)
    expect(crashed.days.at(-1)!.state).toBe('pending')
    build(ctx, cache)
    const healed = lifetime(ctx, cache)
    expect(healed.complete).toBe(true)
    expect(healed.days).toEqual(good.days)
  })

  it('reprice gives what a fresh build gives under a plan discount and keeps a cost it cannot recompute', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const same = json<{ calls: number; changed: number; kept: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(same).toMatchObject({ calls: 5, changed: 0, kept: 0 })
    expect(cli(ctx, ['price-discount', 'set', 'claude', '20'], cache).status).toBe(0)
    const moved = json<{ changed: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(moved.changed).toBe(5)
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(lifetime(ctx, cache).days).toEqual(lifetime(ctx, fresh).days)
    expectSameDays(ctx, cache, join(ctx.home, 'r'), ['--period', 'lifetime'])

    sql(cache, "UPDATE calls SET repriceable = 0, cost = 2.5 WHERE dedup_key = 'shared-msg'; UPDATE days SET state = 'pending' WHERE day = (SELECT day FROM calls WHERE dedup_key = 'shared-msg')")
    expect(cli(ctx, ['price-discount', 'remove', 'claude'], cache).status).toBe(0)
    const kept = json<{ changed: number; kept: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(kept).toMatchObject({ changed: 4, kept: 1 })
    const db = new DatabaseSync(join(cache, 'store.sqlite'))
    const row = db.prepare("SELECT c.cost AS cost, d.cost AS dayCost, (SELECT sum(cost) FROM calls WHERE day = c.day) AS sum FROM calls c JOIN days d ON d.day = c.day WHERE c.dedup_key = 'shared-msg'").get()
    db.close()
    expect(row).toMatchObject({ cost: 2.5 })
    expect(row!['dayCost']).toBe(row!['sum'])
  })

  it('reprice keeps a computed cost when the price list stops pricing its model', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-10T09:00:00Z', 'claude-mystery-1') + turn('s1', '2026-04-10T10:00:00Z'))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['price-override', 'claude-mystery-1', '--input', '9', '--output', '99'], cache).status).toBe(0)
    build(ctx, cache)
    const before = lifetime(ctx, cache).days[0]!
    expect(before.cost).toBeGreaterThan(0.009)
    expect(cli(ctx, ['price-override', '--remove', 'claude-mystery-1'], cache).status).toBe(0)
    const r = json<{ changed: number; kept: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(r).toMatchObject({ changed: 0, kept: 1 })
    expect(lifetime(ctx, cache).days[0]!.cost).toBe(before.cost)
  })

  it('two different calls without a message id at the same timestamp are both kept, as report counts them', async () => {
    const ctx = await newHome()
    const noId = (sessionId: string) => JSON.stringify({
      type: 'assistant', sessionId, timestamp: '2026-04-10T09:00:30.000Z',
      message: { type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: sessionId }], usage: { input_tokens: 10, output_tokens: 5 } },
    }) + '\n'
    await writeFile(join(ctx.projectDir, 'a.jsonl'), noId('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), noId('s2'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expectSameDays(ctx, cache, join(ctx.home, 'r'), ['--period', 'lifetime'])
    expect(lifetime(ctx, cache).totals.calls).toBe(2)
  })

  it('refuses a corrupt, foreign or newer store.sqlite and leaves it untouched; an empty one is not built yet', async () => {
    const ctx = await newHome()
    const corrupt = join(ctx.home, 'corrupt')
    await mkdir(corrupt, { recursive: true })
    await writeFile(join(corrupt, 'store.sqlite'), 'not a database at all, just text that is long enough to look like a file header')
    const before = await readFile(join(corrupt, 'store.sqlite'))
    const r = cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json'], corrupt)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not a CodeBurn store')
    expect(await readFile(join(corrupt, 'store.sqlite'))).toEqual(before)

    const foreign = join(ctx.home, 'foreign')
    await mkdir(foreign, { recursive: true })
    sql(foreign, "CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('mine')")
    const foreignBefore = await readFile(join(foreign, 'store.sqlite'))
    const f = cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json'], foreign)
    expect(f.status).toBe(1)
    expect(f.stderr).toContain('is not a CodeBurn store (application id 0)')
    expect(await readFile(join(foreign, 'store.sqlite'))).toEqual(foreignBefore)
    expect(existsSync(join(foreign, 'store.sqlite-wal'))).toBe(false)

    const newer = join(ctx.home, 'newer')
    await mkdir(newer, { recursive: true })
    sql(newer, "PRAGMA application_id = 1128420145; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '99')")
    const newerBefore = await readFile(join(newer, 'store.sqlite'))
    for (const args of [['store', 'build', '--provider', 'claude'], ['store', 'build', '--provider', 'claude', '--full'], ['store', 'reprice'], ['store', 'days', '--period', 'lifetime'], ['store', 'status']]) {
      const n = cli(ctx, [...args, '--format', 'json'], newer)
      expect(n.status, args.join(' ')).toBe(1)
      expect(n.stderr).toContain('newer CodeBurn')
    }
    expect(await readFile(join(newer, 'store.sqlite'))).toEqual(newerBefore)
    expect(existsSync(join(newer, 'store.sqlite-wal'))).toBe(false)

    const older = join(ctx.home, 'older')
    await mkdir(older, { recursive: true })
    sql(older, "PRAGMA application_id = 1128420145; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '1'); CREATE TABLE calls (x); INSERT INTO calls VALUES (1)")
    const olderBefore = await readFile(join(older, 'store.sqlite'))
    for (const args of [['store', 'build', '--provider', 'claude'], ['store', 'build', '--provider', 'claude', '--full'], ['store', 'reprice'], ['store', 'days', '--period', 'lifetime'], ['store', 'status']]) {
      const o = cli(ctx, [...args, '--format', 'json'], older)
      expect(o.status, args.join(' ')).toBe(1)
      expect(o.stderr).toContain('made by an earlier experimental build; delete store.sqlite')
    }
    expect(await readFile(join(older, 'store.sqlite'))).toEqual(olderBefore)
    expect(existsSync(join(older, 'store.sqlite-wal'))).toBe(false)

    const empty = join(ctx.home, 'empty')
    await mkdir(empty, { recursive: true })
    await writeFile(join(empty, 'store.sqlite'), '')
    for (const args of [['store', 'days'], ['store', 'status'], ['store', 'reprice']]) {
      const e = cli(ctx, [...args, '--format', 'json'], empty)
      expect(e.status, args.join(' ')).toBe(1)
      expect(e.stderr).toContain('store not built yet')
    }
    expect((await readFile(join(empty, 'store.sqlite'))).length).toBe(0)
    expect(existsSync(join(empty, 'store.sqlite-wal'))).toBe(false)
  })

  it('imports days whose logs are gone from the daily cache, so lifetime equals report', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'old.jsonl'), turn('s1', `${utcDaysAgo(20)}T10:00:00Z`) + turn('s1', `${utcDaysAgo(19)}T10:00:00Z`, 'claude-opus-4-1'))
    await writeFile(join(ctx.projectDir, 'new.jsonl'), turn('s2', `${utcDaysAgo(5)}T10:00:00Z`) + turn('s2', `${utcDaysAgo(4)}T10:00:00Z`, 'claude-haiku-4-5'))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'old.jsonl'))
    const b = build(ctx, cache)
    expect(b).toMatchObject({ calls: 2, importedDays: 2, importedCalls: 2 })
    const days = lifetime(ctx, cache)
    expect(days.days.map(d => d.state)).toEqual(['imported', 'imported', 'current', 'current'])
    expect(days.totals).toMatchObject({ calls: 4, importedDays: 2, importedCalls: 2 })
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('an imported day directly before the last build day survives an incremental build', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localNoon = (offsetDays: number) => new Date(Date.parse(`${localToday}T12:00:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    await writeFile(join(ctx.projectDir, 'old.jsonl'), turn('s1', localNoon(-1)))
    await writeFile(join(ctx.projectDir, 'new.jsonl'), turn('s2', localNoon(-5)))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'old.jsonl'))
    expect(build(ctx, cache)).toMatchObject({ mode: 'full', importedDays: 1 })
    const before = lifetime(ctx, cache)
    expect(before.days.at(-1)!.state).toBe('imported')
    expect(build(ctx, cache).mode).toBe('incremental')
    const after = lifetime(ctx, cache)
    expect(after.days).toEqual(before.days)
    expect(after.complete).toBe(true)
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('a current day whose logs are deleted comes back as imported on the next full build', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'old.jsonl'), turn('s1', `${utcDaysAgo(20)}T10:00:00Z`) + turn('s1', `${utcDaysAgo(19)}T10:00:00Z`, 'claude-opus-4-1'))
    await writeFile(join(ctx.projectDir, 'new.jsonl'), turn('s2', `${utcDaysAgo(5)}T10:00:00Z`))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    expect(before.days.map(d => d.state)).toEqual(['current', 'current', 'current'])
    await rm(join(ctx.projectDir, 'old.jsonl'))
    expect(build(ctx, cache, '--full')).toMatchObject({ calls: 1, importedDays: 2, importedCalls: 2 })
    const after = lifetime(ctx, cache)
    expect(after.complete).toBe(true)
    expect(after.days.map(d => d.state)).toEqual(['imported', 'imported', 'current'])
    expect(after.days.map(d => [d.date, d.calls, d.inputTokens])).toEqual(before.days.map(d => [d.date, d.calls, d.inputTokens]))
    for (const [i, d] of after.days.entries()) expect(Math.abs(d.cost - before.days[i]!.cost)).toBeLessThan(1e-9)
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('a saved day without token counts is imported with its calls and cost and null tokens', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'old.jsonl'), turn('s1', `${utcDaysAgo(20)}T10:00:00Z`))
    await writeFile(join(ctx.projectDir, 'new.jsonl'), turn('s2', `${utcDaysAgo(5)}T10:00:00Z`))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'old.jsonl'))
    const file = join(cache, (await readdir(cache)).filter(n => /^daily-cache\.v\d+\.json$/.test(n)).sort().at(-1)!)
    const saved = JSON.parse(await readFile(file, 'utf-8')) as { days: { providers: Record<string, Record<string, unknown>> }[] }
    for (const day of saved.days) {
      const slice = day.providers['claude']
      if (slice) for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'models', 'categories']) delete slice[k]
    }
    await writeFile(file, JSON.stringify(saved))
    expect(build(ctx, cache)).toMatchObject({ importedDays: 1, importedCalls: 1 })
    const days = lifetime(ctx, cache)
    expect(days.days[0]).toMatchObject({ state: 'imported', calls: 1, inputTokens: null })
    expect(days.totals.daysWithoutTokens).toBe(1)
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('a settled day whose logs are partly gone keeps its saved total until its calls are back', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localNoon = (offsetDays: number) => new Date(Date.parse(`${localToday}T12:00:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    const day = new Date(Date.parse(`${localToday}T00:00:00Z`) - 8 * 86_400_000).toISOString().slice(0, 10)
    const partB = turn('s2', localNoon(-8), 'claude-opus-4-1')
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', localNoon(-8)) + turn('s1', localNoon(0)))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), partB)
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'b.jsonl'))
    expect(build(ctx, cache)).toMatchObject({ importedDays: 1, importedCalls: 2, importedWithStoredCalls: 1 })
    const saved = lifetime(ctx, cache).days.find(d => d.date === day)!
    expect(saved).toMatchObject({ state: 'imported', calls: 2 })
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])

    const setBack = () => sql(cache, `UPDATE meta SET value = '${new Date(Date.parse(`${localToday}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10)}' WHERE key = 'last_build_day:claude'`)
    setBack()
    expect(build(ctx, cache).mode).toBe('incremental')
    expect(lifetime(ctx, cache).days.find(d => d.date === day)).toEqual(saved)

    await writeFile(join(ctx.projectDir, 'b.jsonl'), partB)
    setBack()
    expect(build(ctx, cache).mode).toBe('incremental')
    expect(lifetime(ctx, cache).days.find(d => d.date === day)).toMatchObject({ state: 'current', calls: 2 })
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('no statement on the incremental path reads calls beyond the days or keys it names', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const db = new DatabaseSync(join(cache, 'store.sqlite')) as unknown as { exec(s: string): void; prepare(s: string): { all(): { detail: string }[] }; close(): void }
    try {
      db.exec('CREATE TEMP TABLE target_days (day TEXT PRIMARY KEY)')
      for (const [name, statement] of Object.entries(STORE_SQL)) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map(r => r.detail).filter(d => / calls\b/.test(d))
        for (const line of plan) {
          expect(line, name).not.toMatch(/^SCAN calls/)
          expect(line, name).not.toMatch(/\(provider=\?\)$/)
          expect(line, name).not.toMatch(/\(provider=\?( AND dedup_key=\?)? AND day<\?\)/)
        }
      }
    } finally {
      db.close()
    }
  })

  it('(a) a partly logged day stored current inside the settle window turns imported once the clock moves past it', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localNoon = (offsetDays: number) => new Date(Date.parse(`${localToday}T12:00:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    const day = new Date(Date.parse(`${localToday}T00:00:00Z`) - 3 * 86_400_000).toISOString().slice(0, 10)
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', localNoon(-3)) + turn('s1', localNoon(0)))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), turn('s2', localNoon(-3), 'claude-opus-4-1'))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'b.jsonl'))
    build(ctx, cache)
    expect(lifetime(ctx, cache).days.find(d => d.date === day)).toMatchObject({ state: 'current', calls: 1 })
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
    shiftDays = 6
    try {
      const waiting = lifetime(ctx, cache)
      expect(waiting.complete).toBe(false)
      expect(waiting.totals.unsettledDays).toBe(1)
      expect(json<{ unsettledDays: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache)).unsettledDays).toBe(1)
      expect(build(ctx, cache).mode).toBe('incremental')
      expect(lifetime(ctx, cache).days.find(d => d.date === day)).toMatchObject({ state: 'imported', calls: 2 })
      expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
    } finally {
      shiftDays = 0
    }
  })

  it('(b) a day the store saw current keeps its figure after its logs are pruned, without a full build', async () => {
    const ctx = await newHome()
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localNoon = (offsetDays: number) => new Date(Date.parse(`${localToday}T12:00:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    const yesterday = new Date(Date.parse(`${localToday}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', localNoon(0)))
    await writeFile(join(ctx.projectDir, 'e.jsonl'), turn('s2', localNoon(-1)) + turn('s2', localNoon(-1), 'claude-opus-4-1'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    await rm(join(ctx.projectDir, 'e.jsonl'))
    expect(build(ctx, cache).mode).toBe('incremental')
    expect(lifetime(ctx, cache).days.find(d => d.date === yesterday)).toMatchObject({ state: 'imported', calls: 2 })
    expectSameDays(ctx, cache, cache, ['--period', 'lifetime'])
  })

  it('a full build under another time zone starts the saved record afresh', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    sql(cache, "INSERT INTO saved_days (provider, day, calls, cost) VALUES ('claude', '2020-01-01', 5, 1.0); UPDATE meta SET value = 'Pacific/Chatham' WHERE key = 'tz'")
    expect(build(ctx, cache).mode).toBe('full')
    expect(lifetime(ctx, cache).days.find(d => d.date === '2020-01-01')).toBeUndefined()
  })

  it('reprice refuses a store built for another time zone', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    sql(cache, "UPDATE meta SET value = 'Pacific/Chatham' WHERE key = 'tz'")
    const r = cli(ctx, ['store', 'reprice', '--format', 'json'], cache)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('built for time zone Pacific/Chatham')
  })

  it('a day follows report through deletions and late calls, inside and past the settle window', async () => {
    const east = Number(TZ === 'UTC' ? 0 : -Number(TZ.slice(7)))
    const localToday = new Date(Date.now() + east * 3600_000).toISOString().slice(0, 10)
    const localNoon = (offsetDays: number, minute = 0) => new Date(Date.parse(`${localToday}T12:${String(minute).padStart(2, '0')}:00Z`) + offsetDays * 86_400_000 - east * 3600_000).toISOString()
    const day = new Date(Date.parse(`${localToday}T00:00:00Z`) - 3 * 86_400_000).toISOString().slice(0, 10)
    type Change = (ctx: Ctx) => Promise<void>
    const dropPart: Change = ctx => rm(join(ctx.projectDir, 'd2.jsonl'))
    const dropAll: Change = async ctx => { await rm(join(ctx.projectDir, 'd1.jsonl')); await rm(join(ctx.projectDir, 'd2.jsonl')) }
    const addLate: Change = ctx => writeFile(join(ctx.projectDir, 'd3.jsonl'), turn('s4', localNoon(-3, 30)))
    const cases: [string, Change, 'inside' | 'after'][] = [
      ['i part deleted inside', dropPart, 'inside'],
      ['ii part deleted after', dropPart, 'after'],
      ['iii added late inside', addLate, 'inside'],
      ['iv all deleted inside', dropAll, 'inside'],
      ['v all deleted after', dropAll, 'after'],
    ]
    const table: Record<string, string> = {}
    try {
      for (const [name, change, when] of cases) {
        const ctx = await newHome()
        await writeFile(join(ctx.projectDir, 'd1.jsonl'), turn('s1', localNoon(-3)))
        await writeFile(join(ctx.projectDir, 'd2.jsonl'), turn('s2', localNoon(-3, 10)))
        await writeFile(join(ctx.projectDir, 't.jsonl'), turn('s3', localNoon(0)))
        const cache = join(ctx.home, 'c')
        const observe = () => {
          expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
          build(ctx, cache)
          const report = json<ReportJson>(cli(ctx, ['report', '--format', 'json', '--provider', 'claude', '--period', 'lifetime'], cache)).daily.find(d => d.date === day)
          const store = lifetime(ctx, cache).days.find(d => d.date === day)
          return `${report?.calls ?? 0}/${store?.calls ?? 0}${store ? store.state[0] : '-'}`
        }
        const moments: string[] = []
        shiftDays = 0
        moments.push(observe())
        if (when === 'inside') await change(ctx)
        shiftDays = 1
        moments.push(observe())
        if (when === 'after') await change(ctx)
        shiftDays = 6
        moments.push(observe())
        table[name] = moments.join('  ')
      }
    } finally {
      shiftDays = 0
    }
    expect(table).toEqual({
      'i part deleted inside': '2/2c  1/1c  2/2i',
      'ii part deleted after': '2/2c  2/2c  2/2c',
      'iii added late inside': '2/2c  3/3c  3/3c',
      'iv all deleted inside': '2/2c  2/2i  2/2i',
      'v all deleted after': '2/2c  2/2c  2/2c',
    })
  })

  it('no other command opens, creates or changes the store, and store is hidden from help', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    const commands = [
      ['report', '--format', 'json', '--provider', 'claude', '--period', 'lifetime'],
      ['today', '--format', 'json'],
      ['models', '--format', 'json', '--period', 'lifetime'],
      ['export', '--format', 'json', '--output', join(ctx.home, 'export.json')],
    ]
    for (const args of commands) {
      const r = cli(ctx, args, cache)
      expect(r.status, `${args.join(' ')}: ${r.stderr}`).toBe(0)
      expect(existsSync(join(cache, 'store.sqlite')), args.join(' ')).toBe(false)
    }
    build(ctx, cache)
    const file = join(cache, 'store.sqlite')
    const before = { bytes: await readFile(file), mtime: (await stat(file)).mtimeMs, wal: existsSync(file + '-wal') ? (await readFile(file + '-wal')).length : -1 }
    for (const args of commands) expect(cli(ctx, args, cache).status, args.join(' ')).toBe(0)
    expect(await readFile(file)).toEqual(before.bytes)
    expect((await stat(file)).mtimeMs).toBe(before.mtime)
    expect(existsSync(file + '-wal') ? (await readFile(file + '-wal')).length : -1).toBe(before.wal)
    const help = cli(ctx, ['--help'], cache)
    expect(help.status).toBe(0)
    expect(help.stdout).not.toMatch(/^\s+store\b/m)
    const empty = join(ctx.home, 'none')
    const none = cli(ctx, ['store', 'days', '--format', 'json'], empty)
    expect(none.status).toBe(1)
    expect(none.stderr).toContain('store not built yet')
    expect(existsSync(join(empty, 'store.sqlite'))).toBe(false)
  })
})
