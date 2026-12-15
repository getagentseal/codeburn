import { appendFile, chmod, mkdir, readdir, rename, utimes, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { noonTz, utcDaysAgo } from './fixtures/clock.js'
import { STORE_SQL } from '../src/store.js'

vi.setConfig({ testTimeout: 180_000 })

const TZ = noonTz()
const FAILING_READ = join(process.cwd(), 'tests', 'fixtures', 'failing-read.mjs')
const homes: string[] = []

type Sqlite = { exec(s: string): void; prepare(s: string): { get(...p: unknown[]): Record<string, unknown> | undefined; all(...p: unknown[]): Record<string, unknown>[] }; close(): void }
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Sqlite }

type Ctx = { home: string; claudeDir: string; projectDir: string }

function env(ctx: Ctx, cacheDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: ctx.claudeDir,
    HOME: ctx.home, USERPROFILE: ctx.home,
    CODEBURN_CACHE_DIR: cacheDir,
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
    CODEBURN_CURSOR_SYNC: '0',
    TZ,
    ...extra,
  }
}

function cli(ctx: Ctx, args: string[], cacheDir: string, extra?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--import', FAILING_READ, 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(ctx, cacheDir, extra), encoding: 'utf-8' })
}

function cliAsync(ctx: Ctx, args: string[], cacheDir: string, extra?: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(ctx, cacheDir, extra) })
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

function noId(sessionId: string, at: string, input: number): string {
  return JSON.stringify({
    type: 'assistant', sessionId, timestamp: at,
    message: { type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: sessionId }], usage: { input_tokens: input, output_tokens: 5 } },
  }) + '\n'
}

async function newHome(): Promise<Ctx> {
  const home = await mkdtemp(join(tmpdir(), 'codeburn-store-slice-'))
  homes.push(home)
  const claudeDir = join(home, '.claude')
  const projectDir = join(claudeDir, 'projects', 'app')
  await mkdir(projectDir, { recursive: true })
  return { home, claudeDir, projectDir }
}

const SHARED = { input_tokens: 4000, output_tokens: 400, cache_read_input_tokens: 9000, cache_creation_input_tokens: 800, cache_creation: { ephemeral_1h_input_tokens: 300 } }

/// Six distinct calls over four days; one call appears alike in both files,
/// another appears in both with different tokens.
async function baseHome(): Promise<Ctx> {
  const ctx = await newHome()
  await writeFile(join(ctx.projectDir, 'a.jsonl'),
    turn('s1', '2026-04-10T09:00:00Z')
    + turn('s1', '2026-04-10T23:50:00Z', 'claude-opus-4-1')
    + turn('s1', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', SHARED)
    + turn('s1', '2026-04-11T13:00:00Z', 'claude-sonnet-4-5', 'differs-msg', { input_tokens: 10 })
    + turn('s1', '2026-04-13T08:00:00Z', 'claude-haiku-4-5'))
  await writeFile(join(ctx.projectDir, 'b.jsonl'),
    turn('s2', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', SHARED)
    + turn('s2', '2026-04-11T13:00:00Z', 'claude-sonnet-4-5', 'differs-msg', { input_tokens: 99999 })
    + turn('s2', '2026-04-12T15:00:00Z', 'claude-opus-4-1', undefined, { speed: 'fast' }))
  return ctx
}

type ReportJson = { daily: { date: string; calls: number; cost: number }[] }
type Day = { date: string; calls: number; cost: number; inputTokens: number | null; storedCopies: number; state: string; disputed: boolean; stillFillingHint: boolean }
type DaysJson = {
  complete: boolean; estimatedReadFromHint: string | null; unreadFiles: number; unreadableFiles: number
  days: Day[]
  totals: { calls: number; cost: number; storedCopies: number; pendingDays: number; stillFillingHintDays: number; importedDays: number; importedCalls: number; disputedDays: number; daysWithoutTokens: number }
  unlistableFolders: number
  store: { path: string }
}
type BuildJson = { path: string; created: boolean; filesFound: number; filesRead: number; filesSkipped: number; filesGone: number; unlistableFolders: number; filesUnreadable: number; unreadFiles: number; stopped: boolean; storedCopiesWritten: number; legacyDays: number }

const build = (ctx: Ctx, cache: string, ...extra: string[]) => json<BuildJson>(cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', ...extra], cache))
const lifetime = (ctx: Ctx, cache: string) => json<DaysJson>(cli(ctx, ['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache))
let coldSeq = 0
const coldReport = (ctx: Ctx, rangeArgs: string[] = ['--period', 'lifetime']) =>
  json<ReportJson>(cli(ctx, ['report', '--format', 'json', '--provider', 'claude', ...rangeArgs], join(ctx.home, `cold-${++coldSeq}`))).daily.filter(d => d.calls > 0 || d.cost > 0)

function expectSameDays(ctx: Ctx, cacheDir: string, rangeArgs: string[] = ['--period', 'lifetime'], report = coldReport(ctx, rangeArgs)): void {
  const days = json<DaysJson>(cli(ctx, ['store', 'days', '--provider', 'claude', '--format', 'json', ...rangeArgs], cacheDir))
  const shown = days.days.filter(d => d.calls > 0 || d.cost > 0)
  for (const d of days.days.filter(d => !shown.includes(d))) expect(d.disputed, `${d.date} holds only a losing copy`).toBe(true)
  expect(shown.map(d => d.date)).toEqual(report.map(d => d.date))
  for (const [i, d] of shown.entries()) {
    expect(d.state).toBe('current')
    expect(d.stillFillingHint).toBe(false)
    expect(d.calls, d.date).toBe(report[i]!.calls)
    expect(Math.abs(d.cost - report[i]!.cost), d.date).toBeLessThan(1e-9)
  }
  expect(days.complete).toBe(true)
  expect(report.length).toBeGreaterThan(0)
}

const stripPath = (d: DaysJson) => d.days

function sql(cache: string, statement: string): void {
  const db = new DatabaseSync(join(cache, 'store.sqlite'))
  db.exec(statement)
  db.close()
}

function query(cache: string, statement: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(cache, 'store.sqlite'))
  try { return db.prepare(statement).all() } finally { db.close() }
}

afterAll(async () => {
  for (const home of homes) {
    await chmod(join(home, '.claude', 'projects', 'app'), 0o755).catch(() => {})
    await rm(home, { recursive: true, force: true })
  }
})

describe('codeburn store (experimental)', () => {
  it('a first fill equals a cold report day by day; a shared call counts once, a differing copy flags its day disputed', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    expect(build(ctx, cache)).toMatchObject({ path: join(cache, 'store.sqlite'), created: true, filesFound: 2, filesRead: 2, storedCopiesWritten: 8, unreadFiles: 0 })
    expectSameDays(ctx, cache)
    expectSameDays(ctx, cache, ['--from', '2026-04-11', '--to', '2026-04-12'])
    const days = lifetime(ctx, cache)
    expect(days.totals.calls).toBe(6)
    expect(days.totals.storedCopies).toBe(8)
    expect(days.days.filter(d => d.disputed).map(d => d.date)).toEqual(['2026-04-11'])
    expect(days.totals.disputedDays).toBe(1)
  })

  it('nothing changed means no file is read and nothing changes', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    expect(build(ctx, cache)).toMatchObject({ created: false, filesFound: 2, filesRead: 0, filesSkipped: 2, storedCopiesWritten: 0 })
    expect(lifetime(ctx, cache).days).toEqual(before.days)
    const status = json<{ tables: { files: number }; storedCopiesOnDays: number; idLessRows: number; pendingDays: number; schemaVersion: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache))
    expect(status).toMatchObject({ tables: { files: 2 }, storedCopiesOnDays: 8, idLessRows: 0, pendingDays: 0, schemaVersion: 7 })
  })

  it('an appended file replaces only its own rows and equals a fresh fill and a cold report', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const bIds = () => query(cache, "SELECT c.id FROM calls c JOIN files f ON f.id = c.file_id WHERE f.path LIKE '%b.jsonl' ORDER BY c.id")
    const before = bIds()
    await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-14T10:00:00Z') + turn('s1', '2026-04-14T11:00:00Z', 'claude-opus-4-1'))
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1, filesSkipped: 1, storedCopiesWritten: 7 })
    expect(bIds()).toEqual(before)
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(stripPath(lifetime(ctx, cache))).toEqual(stripPath(lifetime(ctx, fresh)))
    expectSameDays(ctx, cache)
  })

  it('a deleted file changes nothing in the store while a cold report shows less', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    await rm(join(ctx.projectDir, 'b.jsonl'))
    expect(build(ctx, cache)).toMatchObject({ filesRead: 0, filesGone: 1 })
    expect(lifetime(ctx, cache).days).toEqual(before.days)
    expect(coldReport(ctx).reduce((n, d) => n + d.calls, 0)).toBe(before.totals.calls - 1)
  })

  it('deleting the winning file keeps the total; rewriting it in place without the call lets the other copy count', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    const aText = await readFile(join(ctx.projectDir, 'a.jsonl'), 'utf-8')
    await rm(join(ctx.projectDir, 'a.jsonl'))
    build(ctx, cache)
    expect(lifetime(ctx, cache).days).toEqual(before.days)

    const again = await baseHome()
    const againCache = join(again.home, 'c')
    build(again, againCache)
    const without = aText.split('\n').filter(l => !l.includes('"shared-msg"') && !l.includes('"differs-msg"')).join('\n')
    await writeFile(join(again.projectDir, 'a.jsonl'), without)
    expect(build(again, againCache)).toMatchObject({ filesRead: 1 })
    const after = lifetime(again, againCache)
    expect(after.totals.calls).toBe(before.totals.calls)
    expect(after.days.find(d => d.date === '2026-04-11')?.disputed).toBe(false)
    expectSameDays(again, againCache)
  })

  it('a fill killed after one file is finished by the next fill and then equals a clean fill', async () => {
    const ctx = await baseHome()
    await writeFile(join(ctx.projectDir, 'c.jsonl'), turn('s3', '2026-04-15T10:00:00Z'))
    const cache = join(ctx.home, 'c')
    const killed = cli(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_TEST_KILL_AFTER: '1' })
    expect(killed.status).not.toBe(0)
    const partial = lifetime(ctx, cache)
    expect(partial.complete).toBe(false)
    expect(partial.unreadFiles).toBe(2)
    expect(build(ctx, cache)).toMatchObject({ filesRead: 2, filesSkipped: 1, unreadFiles: 0 })
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(lifetime(ctx, cache).days).toEqual(lifetime(ctx, fresh).days)
    expectSameDays(ctx, cache)
  })

  it('one build or reprice at a time: a second one exits with one line and changes nothing; a build after a killed one runs', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-14T10:00:00Z'))
    const pause = join(ctx.home, 'pause')
    await mkdir(pause)
    const running = cliAsync(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_TEST_PAUSE: pause })
    let pid = ''
    while (!pid) {
      pid = (await readdir(pause)).find(n => n.startsWith('parsed-'))?.slice('parsed-'.length) ?? ''
      await new Promise(r => setTimeout(r, 25))
    }
    const before = { days: lifetime(ctx, cache).days, bytes: await readFile(join(cache, 'store.sqlite')) }
    for (const args of [['store', 'build'], ['store', 'build', '--full'], ['store', 'reprice']]) {
      const r = cli(ctx, [...args, '--format', 'json'], cache)
      expect(r.status, args.join(' ')).toBe(1)
      expect(r.stderr.trim().split('\n'), args.join(' ')).toHaveLength(1)
      expect(r.stderr).toContain('another store build or reprice is running')
    }
    expect(lifetime(ctx, cache).days).toEqual(before.days)
    expect(await readFile(join(cache, 'store.sqlite'))).toEqual(before.bytes)
    await writeFile(join(pause, `go-${pid}`), '')
    expect(json<BuildJson>(await running)).toMatchObject({ filesRead: 1 })

    await appendFile(join(ctx.projectDir, 'b.jsonl'), turn('s2', '2026-04-15T10:00:00Z'))
    expect(cli(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_TEST_KILL_AFTER: '0' }).status).not.toBe(0)
    expect(lifetime(ctx, cache).complete, 'killed before deriving').toBe(false)
    expect(build(ctx, cache)).toMatchObject({ unreadFiles: 0 })
    expectSameDays(ctx, cache)
  })

  it('reads newest first: a stopped fill keeps complete false and only hints which days are read; finished, it equals a fill in one go and a cold report', async () => {
    const ctx = await newHome()
    const noon = (daysAgo: number) => `${utcDaysAgo(daysAgo)}T12:00:00Z`
    const oldPath = join(ctx.projectDir, 'a-old.jsonl')
    const newPath = join(ctx.projectDir, 'b-new.jsonl')
    await writeFile(oldPath, turn('s1', noon(12), 'claude-sonnet-4-5', 'copied') + turn('s1', noon(10)) + turn('s1', noon(11), 'claude-sonnet-4-5', 'redated', { input_tokens: 5 }))
    await writeFile(newPath, turn('s1', noon(12), 'claude-sonnet-4-5', 'copied') + turn('s2', noon(3)) + turn('s2', noon(1), 'claude-opus-4-1')
      + turn('s2', noon(2), 'claude-sonnet-4-5', 'redated', { input_tokens: 6 }))
    await utimes(oldPath, new Date(noon(10)), new Date(noon(10)))
    const cache = join(ctx.home, 'c')
    expect(build(ctx, cache, '--max-seconds', '0')).toMatchObject({ filesRead: 0, stopped: true, unreadFiles: 2 })
    expect(lifetime(ctx, cache)).toMatchObject({ complete: false, unreadFiles: 2, days: [] })
    expect(cli(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_TEST_STOP_AFTER: '1' }).status).toBe(0)
    const step = lifetime(ctx, cache)
    expect(query(cache, 'SELECT path FROM files ORDER BY id').map(r => String(r['path']))).toEqual([oldPath, newPath])
    expect(query(cache, "SELECT path FROM files WHERE read_at IS NOT NULL").map(r => String(r['path']))).toEqual([newPath])
    expect(step).toMatchObject({ complete: false, unreadFiles: 1, estimatedReadFromHint: utcDaysAgo(9) })
    expect(step.days.find(d => d.date === utcDaysAgo(12))).toMatchObject({ stillFillingHint: true, calls: 1 })
    expect(step.totals.stillFillingHintDays).toBe(1)
    const report = coldReport(ctx)
    for (const d of step.days.filter(d => !d.stillFillingHint && d.date !== utcDaysAgo(2))) {
      const r = report.find(x => x.date === d.date)!
      expect(d.calls, d.date).toBe(r.calls)
      expect(Math.abs(d.cost - r.cost)).toBeLessThan(1e-9)
    }
    expect(step.days.find(d => d.date === utcDaysAgo(2))?.calls, 'a message the unread older file holds sits on its newer copy\'s day for now').toBe(1)
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1, unreadFiles: 0 })
    const done = lifetime(ctx, cache)
    expect(done.totals.calls - step.totals.calls, 'the older file adds only its own call').toBe(1)
    expect(done.days.find(d => d.date === utcDaysAgo(12))).toMatchObject({ state: 'current', calls: 1, stillFillingHint: false })
    expect(done.days.find(d => d.date === utcDaysAgo(2)), 'a losing copy on another day flags that day too').toMatchObject({ calls: 0, disputed: true })
    expect(done.days.find(d => d.date === utcDaysAgo(11))).toMatchObject({ calls: 1, disputed: true })
    const oneGo = join(ctx.home, 'one-go')
    build(ctx, oneGo)
    expect(done.days).toEqual(lifetime(ctx, oneGo).days)
    expectSameDays(ctx, cache, ['--period', 'lifetime'], report)
  })

  it('a message belongs to the first file holding it: an extra call only a later copy has is not counted', async () => {
    const ctx = await newHome()
    const withAdvisor = (sessionId: string, at: string, advisor: boolean) => JSON.stringify({
      type: 'assistant', sessionId, timestamp: at,
      message: {
        id: 'owned-msg', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 100, output_tokens: 10, ...(advisor ? { iterations: [{ type: 'advisor_message', model: 'claude-opus-4-1', input_tokens: 500, output_tokens: 50 }] } : {}) },
      },
    }) + '\n'
    await writeFile(join(ctx.projectDir, 'a.jsonl'), withAdvisor('s1', '2026-04-10T09:00:00Z', false))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), withAdvisor('s2', '2026-04-10T09:00:00Z', true) + turn('s2', '2026-04-10T10:00:00Z'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(query(cache, "SELECT count(*) AS n FROM calls WHERE claim_key = 'owned-msg'")[0]!['n']).toBe(3)
    expectSameDays(ctx, cache)
    const days = lifetime(ctx, cache)
    expect(days.totals.calls).toBe(2)
    expect(days.days[0]!.disputed, 'the later copy holds a call the owning copy lacks').toBe(true)
  })

  it('an interrupted --full resumes on the next build, and a discount change reprices on the next build', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(cli(ctx, ['store', 'build', '--full', '--format', 'json'], cache, { CODEBURN_STORE_TEST_STOP_AFTER: '1' }).status).toBe(0)
    expect(lifetime(ctx, cache)).toMatchObject({ complete: false, unreadFiles: 1 })
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1, unreadFiles: 0, repriced: false })
    expect(cli(ctx, ['price-discount', 'set', 'claude', '20'], cache).status).toBe(0)
    expect(build(ctx, cache)).toMatchObject({ filesRead: 0, repriced: true })
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(lifetime(ctx, cache).days).toEqual(lifetime(ctx, fresh).days)
  })

  it('a folder that cannot be listed does not turn its files gone and keeps the store incomplete', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    await chmod(ctx.projectDir, 0o000)
    try {
      expect(build(ctx, cache)).toMatchObject({ filesGone: 0, filesUnreadable: 2 })
      expect(query(cache, 'SELECT count(*) AS n FROM files WHERE gone_at IS NOT NULL')[0]!['n']).toBe(0)
      const days = lifetime(ctx, cache)
      expect(days).toMatchObject({ complete: false, unreadableFiles: 2, unlistableFolders: 1 })
      expect(days.days.map(d => [d.date, d.calls, d.cost])).toEqual(before.days.map(d => [d.date, d.calls, d.cost]))
      const fresh = join(ctx.home, 'fresh')
      expect(build(ctx, fresh)).toMatchObject({ filesFound: 0, unlistableFolders: 1 })
      expect(lifetime(ctx, fresh)).toMatchObject({ complete: false, unreadFiles: 0, unlistableFolders: 1 })
    } finally {
      await chmod(ctx.projectDir, 0o755)
    }
    expect(build(ctx, cache)).toMatchObject({ filesRead: 2, unreadFiles: 0 })
    expectSameDays(ctx, cache)

    const sub = join(ctx.projectDir, 's9', 'subagents')
    await mkdir(sub, { recursive: true })
    await writeFile(join(sub, 'agent-a.jsonl'), turn('s9', '2026-04-17T10:00:00Z'))
    await chmod(sub, 0o000)
    try {
      expect(build(ctx, cache)).toMatchObject({ filesFound: 2, unlistableFolders: 1 })
      expect(lifetime(ctx, cache)).toMatchObject({ complete: false, unreadFiles: 0, unlistableFolders: 1 })
    } finally {
      await chmod(sub, 0o755)
    }
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1, unlistableFolders: 0 })
    expectSameDays(ctx, cache)
  })

  it('a file is stamped read only from a read it did not change under', async () => {
    for (const change of ['grows', 'shrinks', 'is replaced'] as const) {
      const ctx = await newHome()
      const file = join(ctx.projectDir, 'a.jsonl')
      const first = turn('s1', '2026-04-10T09:00:00Z') + turn('s1', '2026-04-10T10:00:00Z')
      await writeFile(file, first)
      const cache = join(ctx.home, 'c')
      build(ctx, cache)
      await appendFile(file, turn('s1', '2026-04-11T09:00:00Z'))
      const before = lifetime(ctx, cache)
      const pause = join(ctx.home, 'pause')
      await mkdir(pause)
      const running = cliAsync(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_TEST_PAUSE: pause })
      let pid = ''
      while (!pid) {
        pid = (await readdir(pause)).find(n => n.startsWith('parsed-'))?.slice('parsed-'.length) ?? ''
        await new Promise(r => setTimeout(r, 25))
      }
      if (change === 'grows') await appendFile(file, turn('s1', '2026-04-12T09:00:00Z'))
      else if (change === 'shrinks') await writeFile(file, first)
      else {
        await writeFile(join(ctx.home, 'swap.jsonl'), await readFile(file, 'utf-8') + turn('s1', '2026-04-12T09:00:00Z'))
        await rename(join(ctx.home, 'swap.jsonl'), file)
      }
      await writeFile(join(pause, `go-${pid}`), '')
      const r = json<BuildJson & { filesChangedWhileRead: number }>(await running)
      expect(r, change).toMatchObject({ filesChangedWhileRead: 1, unreadFiles: 1 })
      const mid = lifetime(ctx, cache)
      expect(mid, change).toMatchObject({ complete: false, unreadFiles: 1 })
      if (change === 'grows') expect(mid.totals.calls, 'the rows of the read are written').toBe(3)
      else expect(mid.days.map(d => [d.date, d.calls, d.cost, d.storedCopies]), `${change}: nothing written`).toEqual(before.days.map(d => [d.date, d.calls, d.cost, d.storedCopies]))
      expect(build(ctx, cache), change).toMatchObject({ filesRead: 1, unreadFiles: 0 })
      expectSameDays(ctx, cache)
    }
  })

  it('imports the daily cache once before reading any file and never changes it afterwards', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'old.jsonl'), turn('s1', `${utcDaysAgo(20)}T10:00:00Z`) + turn('s1', `${utcDaysAgo(19)}T10:00:00Z`, 'claude-opus-4-1'))
    await writeFile(join(ctx.projectDir, 'new.jsonl'), turn('s2', `${utcDaysAgo(5)}T10:00:00Z`) + turn('s2', `${utcDaysAgo(4)}T10:00:00Z`, 'claude-haiku-4-5'))
    const cache = join(ctx.home, 'c')
    expect(cli(ctx, ['report', '--format', 'json', '--period', 'lifetime'], cache).status).toBe(0)
    const withLogs = json<ReportJson>(cli(ctx, ['report', '--format', 'json', '--provider', 'claude', '--period', 'lifetime'], cache)).daily.filter(d => d.calls > 0)
    await rm(join(ctx.projectDir, 'old.jsonl'))
    expect(build(ctx, cache, '--max-seconds', '0')).toMatchObject({ legacyDays: 4, filesRead: 0 })
    const early = lifetime(ctx, cache)
    expect(early.days.map(d => d.state)).toEqual(['imported', 'imported', 'imported', 'imported'])
    expect(early.totals.calls).toBe(4)
    build(ctx, cache)
    const days = lifetime(ctx, cache)
    expect(days.days.map(d => d.state)).toEqual(['imported', 'imported', 'current', 'current'])
    expect(days.totals).toMatchObject({ calls: 4, importedDays: 2, importedCalls: 2 })
    expect(days.days.map(d => [d.date, d.calls])).toEqual(withLogs.map(d => [d.date, d.calls]))
    for (const [i, d] of days.days.entries()) expect(Math.abs(d.cost - withLogs[i]!.cost)).toBeLessThan(1e-9)

    const file = join(cache, (await readdir(cache)).filter(n => /^daily-cache\.v\d+\.json$/.test(n)).sort().at(-1)!)
    const saved = JSON.parse(await readFile(file, 'utf-8')) as { days: { providers: Record<string, Record<string, unknown>> }[] }
    for (const day of saved.days) if (day.providers['claude']) day.providers['claude']['calls'] = 50
    const bytes = JSON.stringify(saved)
    await writeFile(file, bytes)
    build(ctx, cache, '--full')
    expect(lifetime(ctx, cache).days).toEqual(days.days)
    expect(await readFile(file, 'utf-8')).toBe(bytes)
  })

  it('a moved file is a new file: its messages count once, its id-less calls count again and are shown; a new file at a gone path gets its own id', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-10T09:00:00Z') + noId('s1', '2026-04-10T10:00:00.000Z', 7))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), turn('s2', '2026-04-11T09:00:00Z'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    const other = join(ctx.claudeDir, 'projects', 'other')
    await mkdir(other, { recursive: true })
    await rename(join(ctx.projectDir, 'a.jsonl'), join(other, 'a.jsonl'))
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1, filesGone: 1 })
    const moved = lifetime(ctx, cache)
    expect(moved.totals.calls, 'the message counts once, the id-less call twice (known limit)').toBe(before.totals.calls + 1)
    expect(json<{ idLessRows: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache)).idLessRows).toBe(2)

    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s3', '2026-04-12T09:00:00Z'))
    expect(build(ctx, cache)).toMatchObject({ filesRead: 1 })
    const rows = query(cache, "SELECT f.id, f.gone_at IS NOT NULL AS gone, count(c.id) AS n FROM files f LEFT JOIN calls c ON c.file_id = f.id WHERE f.path LIKE '%app/a.jsonl' GROUP BY f.id ORDER BY f.id")
    expect(rows.map(r => [r['gone'], r['n']])).toEqual([[1, 2], [0, 1]])
    expect(lifetime(ctx, cache).totals.calls).toBe(moved.totals.calls + 1)
  })

  it('a read that does not reach the end of the file keeps the old rows and leaves the store incomplete', async () => {
    for (const how of ['fails part way', 'not a regular file', 'size limit'] as const) {
      const ctx = await baseHome()
      const cache = join(ctx.home, 'c')
      build(ctx, cache)
      const before = lifetime(ctx, cache)
      const b = join(ctx.projectDir, 'b.jsonl')
      let extra: NodeJS.ProcessEnv = {}
      if (how === 'fails part way') {
        for (let i = 0; i < 600; i++) await appendFile(b, turn('s2', `2026-04-16T10:${String(i % 60).padStart(2, '0')}:00Z`))
        expect((await stat(b)).size).toBeGreaterThan(3 * 65536)
        extra = { STORE_TEST_FAIL_READ: 'b.jsonl' }
      } else if (how === 'not a regular file') {
        await rm(b)
        await mkdir(b)
      } else {
        await appendFile(b, turn('s2', '2026-04-16T10:00:00Z'))
        extra = { CODEBURN_STORE_TEST_MAX_BYTES: '200' }
      }
      const r = json<BuildJson>(cli(ctx, ['store', 'build', '--format', 'json'], cache, extra))
      expect(r, how).toMatchObject({ filesUnreadable: 1, filesRead: 0, unreadFiles: 1 })
      const days = lifetime(ctx, cache)
      expect(days, how).toMatchObject({ complete: false, unreadableFiles: 1 })
      expect(days.days.map(d => [d.date, d.calls, d.cost]), how).toEqual(before.days.map(d => [d.date, d.calls, d.cost]))
    }
  })

  it('a store refuses to merge another Claude data folder', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const other: Ctx = { ...ctx, claudeDir: join(ctx.home, 'other-claude'), projectDir: join(ctx.home, 'other-claude', 'projects', 'x') }
    await mkdir(other.projectDir, { recursive: true })
    await writeFile(join(other.projectDir, 'x.jsonl'), turn('s9', '2026-03-01T10:00:00Z'))
    const r = cli(other, ['store', 'build', '--format', 'json'], cache)
    expect(r.status).toBe(1)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(r.stderr).toContain('none of it is configured now')
    const both = cli(ctx, ['store', 'build', '--format', 'json'], cache, { CLAUDE_CONFIG_DIRS: `${ctx.claudeDir}:${other.claudeDir}` })
    expect(json<BuildJson>(both), 'an added folder is fine').toMatchObject({ filesRead: 1 })
    expect(cli(ctx, ['store', 'build', '--format', 'json'], cache).status, 'a second folder going away is fine; its files are kept').toBe(0)
    expect(lifetime(ctx, cache).totals.calls).toBe(7)
  })

  it('a call stored without a price is repriced once a price exists', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-10T09:00:00Z', 'claude-mystery-2'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(lifetime(ctx, cache).totals.cost).toBe(0)
    expect(cli(ctx, ['price-override', 'claude-mystery-2', '--input', '9', '--output', '99'], cache).status).toBe(0)
    expect(json<{ changed: number }>(cli(ctx, ['store', 'reprice', '--format', 'json'], cache)).changed).toBe(1)
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(lifetime(ctx, cache).days).toEqual(lifetime(ctx, fresh).days)
    expect(lifetime(ctx, cache).totals.cost).toBeGreaterThan(0)
  })

  it('an unreadable file keeps its rows, is reported, and leaves the store incomplete', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const before = lifetime(ctx, cache)
    const b = join(ctx.projectDir, 'b.jsonl')
    await appendFile(b, turn('s2', '2026-04-16T10:00:00Z'))
    await chmod(b, 0o000)
    try {
      expect(build(ctx, cache)).toMatchObject({ filesUnreadable: 1, unreadFiles: 1 })
      const days = lifetime(ctx, cache)
      expect(days.days.map(d => [d.date, d.calls, d.cost, d.state, d.stillFillingHint])).toEqual(before.days.map(d => [d.date, d.calls, d.cost, 'current', true]))
      expect(days).toMatchObject({ complete: false, unreadableFiles: 1 })
      expect(days.totals.calls).toBe(before.totals.calls)
    } finally {
      await chmod(b, 0o644)
    }
    build(ctx, cache)
    expect(lifetime(ctx, cache).complete).toBe(true)
    expectSameDays(ctx, cache)
  })

  it('a Claude Desktop usage ledger makes the build refuse and write nothing', async () => {
    const ctx = await baseHome()
    const desk = join(ctx.home, 'desk')
    await mkdir(join(desk, 'app', 'ws', 'usage-ledger'), { recursive: true })
    await writeFile(join(desk, 'app', 'ws', 'usage-ledger', 'x.ndjson'), '{}\n')
    const cache = join(ctx.home, 'c')
    const r = cli(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_DESKTOP_SESSIONS_DIR: desk })
    expect(r.status).toBe(1)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(r.stderr).toContain('ledger sources are not supported by the experimental store yet')
    expect(existsSync(join(cache, 'store.sqlite'))).toBe(false)
  })

  it('a fill needs no session cache and runs while another CodeBurn holds the refresh lock', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    await mkdir(join(cache, 'session-refresh.lock'), { recursive: true })
    expect(build(ctx, cache)).toMatchObject({ filesRead: 2, unreadFiles: 0 })
    expect((await readdir(cache)).sort()).toEqual(['session-refresh.lock', 'store.lock.sqlite', 'store.sqlite', 'store.sqlite-shm', 'store.sqlite-wal'].filter(n => existsSync(join(cache, n))))
    expectSameDays(ctx, cache)
  })

  it('a reader keeps its snapshot while a fill commits', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const reader = new DatabaseSync(join(cache, 'store.sqlite'))
    const total = () => reader.prepare('SELECT sum(calls) AS n FROM days').get()!['n']
    try {
      reader.exec('BEGIN')
      expect(total()).toBe(6)
      await appendFile(join(ctx.projectDir, 'a.jsonl'), turn('s1', '2026-04-14T10:00:00Z'))
      expect(build(ctx, cache).storedCopiesWritten).toBe(6)
      expect(total()).toBe(6)
      reader.exec('COMMIT')
      expect(total()).toBe(7)
    } finally {
      reader.close()
    }
  })

  it('a time zone change is refused with one plain line', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    sql(cache, "UPDATE meta SET value = 'Pacific/Chatham' WHERE key = 'tz'")
    for (const args of [['store', 'build'], ['store', 'reprice'], ['store', 'days']]) {
      const r = cli(ctx, [...args, '--format', 'json'], cache)
      expect(r.status, args.join(' ')).toBe(1)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
      expect(r.stderr).toContain('built for time zone Pacific/Chatham')
    }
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

  it('option and argument errors end as one plain line', () => {
    const ctx = { home: tmpdir(), claudeDir: join(tmpdir(), 'none'), projectDir: '' }
    for (const args of [['store', 'days', '--from', 'bad', '--format', 'json'], ['store', 'days', '--bogus'], ['store', 'days', '--period', 'nope'], ['store', 'build', '--format', 'xml'], ['store', 'build', '--max-seconds', 'soon']]) {
      const r = cli(ctx, args, join(tmpdir(), 'codeburn-store-none'))
      expect(r.status, args.join(' ')).toBe(1)
      expect(r.stderr.trim().split('\n'), args.join(' ')).toHaveLength(1)
      expect(r.stderr, args.join(' ')).toMatch(/^codeburn store/)
    }
  })

  it('a day left pending by a crash is reported as incomplete and finished by the next fill', async () => {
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

  it('reprice gives what a fresh fill gives under a plan discount and keeps a cost it cannot recompute', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const same = json<{ calls: number; changed: number; kept: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(same).toMatchObject({ calls: 8, changed: 0, kept: 0 })
    expect(cli(ctx, ['price-discount', 'set', 'claude', '20'], cache).status).toBe(0)
    const moved = json<{ changed: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(moved.changed).toBe(8)
    const fresh = join(ctx.home, 'fresh')
    build(ctx, fresh)
    expect(lifetime(ctx, cache).days).toEqual(lifetime(ctx, fresh).days)
    expectSameDays(ctx, cache)

    sql(cache, "UPDATE calls SET repriceable = 0, cost = 2.5 WHERE dedup_key = 'shared-msg'")
    expect(cli(ctx, ['price-discount', 'remove', 'claude'], cache).status).toBe(0)
    const kept = json<{ changed: number; kept: number }>(cli(ctx, ['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(kept).toMatchObject({ changed: 6, kept: 2 })
    const row = query(cache, "SELECT d.cost AS dayCost, (SELECT sum(c.cost) FROM calls c WHERE c.day = d.day AND (c.dedup_key LIKE 'claude:%' OR c.file_id = (SELECT min(file_id) FROM calls m WHERE m.dedup_key = c.dedup_key))) AS sum FROM days d WHERE d.day = '2026-04-11'")[0]!
    expect(row['dayCost']).toBe(row['sum'])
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

  it('calls without a message id are never de-duplicated across files, as report counts them', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), noId('s1', '2026-04-10T09:00:30.000Z', 10) + noId('s1', '2026-04-10T09:00:30.000Z', 11))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), noId('s2', '2026-04-10T09:00:30.000Z', 10))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expectSameDays(ctx, cache)
    expect(lifetime(ctx, cache).totals.calls).toBe(3)
  })

  it('refuses a corrupt, foreign, newer or older store.sqlite and leaves it untouched; an empty one is not built yet', async () => {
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

    for (const [name, version, message] of [['newer', '99', 'newer CodeBurn'], ['older', '4', 'made by an earlier experimental build; delete store.sqlite']] as const) {
      const dir = join(ctx.home, name)
      await mkdir(dir, { recursive: true })
      sql(dir, `PRAGMA application_id = 1128420145; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '${version}')`)
      const bytes = await readFile(join(dir, 'store.sqlite'))
      for (const args of [['store', 'build', '--provider', 'claude'], ['store', 'build', '--provider', 'claude', '--full'], ['store', 'reprice'], ['store', 'days', '--period', 'lifetime'], ['store', 'status']]) {
        const n = cli(ctx, [...args, '--format', 'json'], dir)
        expect(n.status, args.join(' ')).toBe(1)
        expect(n.stderr).toContain(message)
      }
      expect(await readFile(join(dir, 'store.sqlite'))).toEqual(bytes)
      expect(existsSync(join(dir, 'store.sqlite-wal'))).toBe(false)
    }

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

  it('no statement on the per-file, derive, reprice or read path scans calls, under any alias', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const db = new DatabaseSync(join(cache, 'store.sqlite')) as unknown as { exec(s: string): void; prepare(s: string): { all(): { detail: string }[] }; close(): void }
    const scans = (statement: string): string[] => {
      const aliases = new Set(['calls'])
      for (const m of statement.matchAll(/\bcalls\s+(?:AS\s+)?(?!WHERE\b|INDEXED\b|ORDER\b|GROUP\b|ON\b|SET\b|LIMIT\b)([a-z]\w*)/gi)) aliases.add(m[1]!)
      return db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map(r => r.detail).filter(line => {
        const m = /^(SCAN|SEARCH) (\w+)\b/.exec(line)
        return !!m && aliases.has(m[2]!) && !/ INDEX calls_idless\b/.test(line) && (m[1] === 'SCAN' || /\(provider=\?\)$/.test(line))
      })
    }
    try {
      db.exec('CREATE TEMP TABLE target_days (day TEXT PRIMARY KEY); CREATE TEMP TABLE touched_keys (key TEXT PRIMARY KEY)')
      expect(scans("SELECT * FROM calls c WHERE c.provider = 'claude'")).toHaveLength(1)
      expect(scans('SELECT count(*) AS n FROM calls')).toHaveLength(1)
      expect(scans("SELECT 1 FROM days d JOIN calls x ON x.day = d.day WHERE d.provider = 'claude'").length).toBeGreaterThan(0)
      for (const [name, statement] of Object.entries(STORE_SQL)) expect(scans(statement), name).toEqual([])
      expect(readFileSync(join(process.cwd(), 'src', 'store.ts'), 'utf-8'), 'every statement the store prepares is in STORE_SQL').not.toMatch(/\.prepare\((?!STORE_SQL\.|sql\))/)
    } finally {
      db.close()
    }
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
