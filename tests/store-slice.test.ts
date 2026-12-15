import { appendFile, chmod, mkdir, readdir, rename, symlink, utimes, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { noonTz, utcDaysAgo } from './fixtures/clock.js'
import { STORE_SQL } from '../src/store.js'
import { getShortModelName } from '../src/models.js'
import { COLUMN_GRAMMAR } from '../src/store-snapshot.js'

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

const verify = (ctx: Ctx, cache: string) => {
  const r = json<Record<string, number>>(cli(ctx, ['store', 'verify', '--format', 'json'], cache))
  expect(Object.keys(r).length).toBeGreaterThan(12)
  expect(Object.entries(r).filter(([, v]) => v !== 0), 'every store verify check is clean').toEqual([])
}
const build = (ctx: Ctx, cache: string, ...extra: string[]) => {
  const r = json<BuildJson>(cli(ctx, ['store', 'build', '--provider', 'claude', '--format', 'json', ...extra], cache))
  verify(ctx, cache)
  return r
}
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


type Fact = { key: string; uses: number; calls: number; turns: number; cost: number; inputTokens: number; outputTokens: number }
const facts = (ctx: Ctx, cache: string, by: string) =>
  json<{ facts: Fact[] }>(cli(ctx, ['store', 'facts', '--by', by, '--period', 'lifetime', '--format', 'json'], cache)).facts

const MARK = 'zqmk'
/// Digests are keyed by each store's own secret, so two stores differ there by design.
const unkeyed = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/d_[0-9a-f]{16}/g, 'd_*') : v]))
let recSeq = 0
const line = (o: Record<string, unknown>) => JSON.stringify({ uuid: `r-${++recSeq}`, entrypoint: 'cli', version: '2.1.0', cwd: '/work/app', gitBranch: 'main', ...o }) + '\n'
const ask = (sessionId: string, at: string, text: string, uuid: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', uuid, sessionId, timestamp: at, permissionMode: 'default', promptSource: 'typed', message: { role: 'user', content: text }, ...extra })
const answer = (sessionId: string, at: string, id: string, blocks: Record<string, unknown>[], extra: Record<string, unknown> = {}, model = 'claude-sonnet-4-5') =>
  line({ type: 'assistant', sessionId, timestamp: at, requestId: `req-${id}`, ...extra, message: { id, type: 'message', role: 'assistant', model, stop_reason: blocks.some(b => b['type'] === 'tool_use') ? 'tool_use' : 'end_turn',
    content: blocks, usage: { input_tokens: 1200, output_tokens: 150, cache_read_input_tokens: 4000, cache_creation_input_tokens: 600, service_tier: 'standard', inference_geo: 'us', output_tokens_details: { thinking_tokens: 77 } } } })
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input })
const result = (sessionId: string, at: string, id: string, output: string, tur: Record<string, unknown> = {}) =>
  line({ type: 'user', sessionId, timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: false }] }, toolUseResult: { stdout: output, durationMs: 120, ...tur } })
const event = (sessionId: string, at: string, subtype: string, extra: Record<string, unknown>) => line({ type: 'system', subtype, sessionId, timestamp: at, ...extra })

/// Line shapes as Claude Code writes them. `resumed` repeats the first prompt,
/// call and tool result of `first` with their record ids, as a resumed session does.
const rich = {
  first: (sid: string, padReply = 0, padResult = 0) =>
    ask(sid, '2026-04-10T09:00:00Z', 'fix the failing test', 'p-1')
    + answer(sid, '2026-04-10T09:00:20Z', 'msg-a', [{ type: 'text', text: 'x'.repeat(padReply) }, use('tu-1', 'Bash', { command: 'git status' }), use('tu-2', 'mcp__github__get_pr', { number: 7 })])
    + result(sid, '2026-04-10T09:00:25Z', 'tu-1', 'clean', { pad: 'y'.repeat(padResult), structuredPatch: [{ lines: ['+a', '+b', '-c', ' d'] }] })
    + result(sid, '2026-04-10T09:00:26Z', 'tu-2', '{}')
    + answer(sid, '2026-04-10T09:00:40Z', 'msg-b', [use('tu-3', 'Skill', { skill: 'review' })])
    + event(sid, '2026-04-10T09:00:50Z', 'turn_duration', { durationMs: 50000, messageCount: 6 }),
  resumed: (sid: string) =>
    ask(sid, '2026-04-10T09:00:00Z', 'fix the failing test', 'p-1')
    + answer(sid, '2026-04-10T09:00:20Z', 'msg-a', [use('tu-1', 'Bash', { command: 'git status' }), use('tu-2', 'mcp__github__get_pr', { number: 7 })])
    + result(sid, '2026-04-10T09:00:25Z', 'tu-1', 'clean')
    + result(sid, '2026-04-10T09:00:26Z', 'tu-2', '{}')
    + ask(sid, '2026-04-11T10:00:00Z', 'now read the config', 'p-2')
    + answer(sid, '2026-04-11T10:00:20Z', 'msg-c', [use('tu-4', 'Read', { file_path: '/work/app/config.ts' })])
    + ask(sid, '2026-04-11T11:00:00Z', 'thanks', 'p-3'),
  other: (sid: string) =>
    ask(sid, '2026-04-12T09:00:00Z', 'deploy and open the PR https://github.com/acme/app/pull/7', 'p-9', { cwd: '/work/site' })
    + answer(sid, '2026-04-12T09:00:20Z', 'msg-d', [use('tu-9', 'Skill', { skill: 'deploy' }), use('tu-10', 'Agent', { subagent_type: 'Explore', prompt: 'look' }), use('tu-11', 'Task', { subagent_type: 'general-purpose', prompt: 'go' })], { cwd: '/work/site' }, 'claude-opus-4-1')
    + line({ type: 'pr-link', sessionId: sid, timestamp: '2026-04-12T09:00:30Z', prUrl: 'https://github.com/acme/app/pull/7' }),
  marked: (sid: string, m: string) =>
    ask(sid, '2026-04-13T09:00:00Z', `${m} run ${m} on ${m}.ts and mcp__${m}__${m}`, 'p-m', { cwd: `/${m}/work/app` })
    + line({ type: 'ai-title', sessionId: sid, aiTitle: `${m} title` })
    + line({ type: 'custom-title', sessionId: sid, customTitle: `${m} custom` })
    + answer(sid, '2026-04-13T09:00:20Z', 'msg-m', [
      { type: 'thinking', thinking: `${m} thinking`, signature: m }, { type: 'text', text: `${m} reply` },
      use('tu-m1', 'Bash', { command: `${m} --${m} /${m}/${m}.${m}`, description: m }),
      use('tu-m2', 'Edit', { file_path: `/${m}/src/${m}.${m}`, old_string: m, new_string: m }),
      use('tu-m3', 'Read', { file_path: `/work/${m}/index.ts` }),
      use('tu-m4', 'Bash', { command: `git commit -m "${m}"` }),
      use('tu-m5', 'Agent', { subagent_type: 'Explore', prompt: m }),
    ], { cwd: `/${m}/work/app` })
    + result(sid, '2026-04-13T09:00:25Z', 'tu-m1', `${m} output`, { stdout: m, stderr: m })
    + result(sid, '2026-04-13T09:00:26Z', 'tu-m2', `${m}`, { filePath: `/${m}/src/${m}.${m}`, structuredPatch: [{ lines: [`-${m}`, `+${m}`] }] })
    + event(sid, '2026-04-13T09:00:40Z', 'informational', { content: m, level: m })
    + event(sid, '2026-04-13T09:00:41Z', 'compact_boundary', { content: m, compactMetadata: { trigger: m, preTokens: 5 } })
    + line({ type: 'permission-mode', sessionId: sid, permissionMode: m })
    + ask(sid, '2026-04-13T09:01:00Z', m, 'p-m2', { permissionMode: m, promptSource: `${m} ${m}`, cwd: `/${m}/work/app` }),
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
    expect(status).toMatchObject({ tables: { files: 2 }, storedCopiesOnDays: 8, idLessRows: 0, pendingDays: 0, schemaVersion: 8 })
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

  it('no statement on the per-file, derive, reprice or read path scans calls, tool uses, turns or events, under any alias', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const db = new DatabaseSync(join(cache, 'store.sqlite')) as unknown as { exec(s: string): void; prepare(s: string): { all(): { detail: string }[] }; close(): void }
    const scans = (statement: string): string[] => {
      const aliases = new Set(['calls', 'tool_uses', 'turns', 'events'])
      for (const m of statement.matchAll(/\b(?:calls|tool_uses|turns|events)\s+(?:AS\s+)?(?!WHERE\b|INDEXED\b|ORDER\b|GROUP\b|ON\b|SET\b|LIMIT\b|CROSS\b|LEFT\b|JOIN\b)([a-z]\w*)/gi)) aliases.add(m[1]!)
      return db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map(r => r.detail).filter(line => {
        const m = /^(SCAN|SEARCH) (\w+)\b/.exec(line)
        return !!m && aliases.has(m[2]!) && !/ INDEX \w+_idless\b/.test(line) && (m[1] === 'SCAN' || /\(provider=\?\)$/.test(line))
      })
    }
    try {
      db.exec('CREATE TEMP TABLE target_days (day TEXT PRIMARY KEY); CREATE TEMP TABLE touched_keys (key TEXT PRIMARY KEY); CREATE TEMP TABLE touched_ids (kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, key))')
      expect(scans("SELECT * FROM calls c WHERE c.provider = 'claude'")).toHaveLength(1)
      expect(scans('SELECT count(*) FROM tool_uses u WHERE u.counted = 1')).toHaveLength(1)
      expect(scans('SELECT count(*) FROM turns')).toHaveLength(1)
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
  it('upgrades a schema-7 store in place: a gone file keeps its calls and days, live files are backfilled, a live copy of a gone owner keeps its tool uses', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), rich.resumed('s2'))
    const cache = join(ctx.home, 'c')
    const v7 = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/store-v7-build.ts'], { cwd: process.cwd(), env: env(ctx, cache), encoding: 'utf-8' })
    expect(v7.status, v7.stderr).toBe(0)
    const v7Days = query(cache, 'SELECT day, calls, cost, copies, disputed FROM days ORDER BY day')
    expect(cli(ctx, ['store', 'days', '--format', 'json'], cache).stderr).toContain('run `codeburn store build` to upgrade it in place')
    await rm(join(ctx.projectDir, 'a.jsonl'))
    expect(build(ctx, cache)).toMatchObject({ upgradedFrom: 7, filesRead: 1, filesGone: 1, unreadFiles: 0 })
    const after = query(cache, 'SELECT day, calls, cost, copies, disputed FROM days ORDER BY day')
    expect(after.map(d => d['day'])).toEqual(v7Days.map(d => d['day']))
    for (const [i, d] of after.entries()) if (!d['disputed']) expect(d, 'a day moves only when its copies disagree').toEqual(v7Days[i])
    expect(query(cache, "SELECT count(*) AS n FROM calls c JOIN files f ON f.id = c.file_id WHERE c.counted = 1 AND c.claim_key = 'msg-a' AND f.gone_at IS NULL")[0]!['n'], 'the live copy read at the new level owns the message').toBe(1)
    const files = query(cache, "SELECT f.gone_at IS NOT NULL AS gone, f.fields_version AS v, f.classifier_version AS cv, s.session_id AS sid, (SELECT count(*) FROM calls c WHERE c.file_id = f.id) AS calls FROM files f JOIN sessions s ON s.file_id = f.id ORDER BY f.id")
    expect(files).toEqual([{ gone: 1, v: null, cv: null, sid: 's1', calls: 2 }, { gone: 0, v: 1, cv: 1, sid: 's2', calls: 2 }])
    const tools = facts(ctx, cache, 'tool')
    expect(Object.fromEntries(tools.map(f => [f.key, f.uses])), 'the tool use only the gone file had was never captured').toEqual({ Bash: 1, Read: 1, mcp__github__get_pr: 1 })
    expect(json<{ schemaVersion: number }>(cli(ctx, ['store', 'status', '--format', 'json'], cache)).schemaVersion).toBe(8)
  })

  it('a resumed session counts each prompt, call and tool use once by its own id; a prompt with no reply is a turn', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), rich.resumed('s2'))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(Object.fromEntries(facts(ctx, cache, 'tool').map(f => [f.key, f.uses]))).toEqual({ Bash: 1, Read: 1, Skill: 1, mcp__github__get_pr: 1 })
    expect(query(cache, 'SELECT count(*) AS n, sum(counted) AS counted, sum(calls = 0 AND counted) AS silent FROM turns')[0]).toEqual({ n: 4, counted: 3, silent: 1 })
    expect(query(cache, 'SELECT count(*) AS n, sum(counted) AS counted FROM tool_uses')[0]).toEqual({ n: 6, counted: 4 })
    expect(facts(ctx, cache, 'category').reduce((n, f) => n + f.turns, 0), 'a turn without a call has no category').toBe(2)
    expectSameDays(ctx, cache)
    await rm(join(ctx.projectDir, 'a.jsonl'))
    build(ctx, cache)
    expect(Object.fromEntries(facts(ctx, cache, 'tool').map(f => [f.key, f.uses])), 'a gone owner keeps counting its rows').toEqual({ Bash: 1, Read: 1, Skill: 1, mcp__github__get_pr: 1 })
  })

  it('store facts equal a cold report for tools, MCP servers, skills, subagents, models, projects and categories', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), rich.resumed('s2'))
    const other = join(ctx.claudeDir, 'projects', 'other')
    await mkdir(other, { recursive: true })
    await writeFile(join(other, 'c.jsonl'), rich.other('s3'))
    await mkdir(join(other, 's3', 'subagents'), { recursive: true })
    await writeFile(join(other, 's3', 'subagents', 'agent-x1.jsonl'), answer('s3', '2026-04-12T09:00:25Z', 'msg-sub', [use('tu-sub', 'Grep', { pattern: 'x' })], { isSidechain: true, agentId: 'x1' }))
    await writeFile(join(other, 's3', 'subagents', 'agent-x1.meta.json'), JSON.stringify({ agentType: 'Explore' }))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    type Named = { name: string; calls: number; cost: number; turns: number }
    const report = json<{ claudeAgentTypes: Named[]; tools: Named[]; mcpServers: Named[]; skills: Named[]; subagents: Named[]; models: (Named & { inputTokens: number; outputTokens: number })[]; projects: Named[]; activities: (Named & { rawCategory: string })[] }>(
      cli(ctx, ['report', '--format', 'json', '--provider', 'claude', '--period', 'lifetime'], join(ctx.home, 'cold')))
    const close = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-9)
    const map = <T>(rows: T[], key: (r: T) => string) => new Map(rows.map(r => [key(r), r]))
    const tool = facts(ctx, cache, 'tool').filter(f => !f.key.startsWith('mcp__'))
    expect(new Map(tool.map(f => [f.key, f.uses]))).toEqual(new Map(report.tools.map(t => [t.name, t.calls])))
    expect(new Map(facts(ctx, cache, 'mcp').map(f => [f.key, f.uses]))).toEqual(new Map(report.mcpServers.map(t => [t.name, t.calls])))
    const skills = map(facts(ctx, cache, 'skill'), f => f.key)
    expect(report.skills.length).toBeGreaterThan(0)
    for (const s of report.skills) { expect(skills.get(s.name)?.turns, s.name).toBe(s.turns); close(skills.get(s.name)!.cost, s.cost) }
    const subagents = map(facts(ctx, cache, 'subagent'), f => f.key)
    expect(report.subagents.length).toBeGreaterThan(1)
    for (const s of report.subagents) expect(subagents.get(s.name)?.uses, s.name).toBe(s.calls)
    const models = facts(ctx, cache, 'model')
    expect(models.map(m => getShortModelName(m.key)).sort()).toEqual(report.models.map(m => m.name).sort())
    for (const m of models) {
      const r = report.models.find(x => x.name === getShortModelName(m.key))!
      expect([m.calls, m.inputTokens, m.outputTokens]).toEqual([r.calls, r.inputTokens, r.outputTokens])
      close(m.cost, r.cost)
    }
    const projects = facts(ctx, cache, 'project')
    expect(projects.map(p => [p.key, p.calls])).toEqual(expect.arrayContaining(report.projects.map(p => [p.name, p.calls])))
    expect(projects.length).toBe(report.projects.length)
    for (const p of projects) close(p.cost, report.projects.find(x => x.name === p.key)!.cost)
    const categories = map(facts(ctx, cache, 'category'), f => f.key)
    for (const a of report.activities) { expect(categories.get(a.rawCategory)?.turns, a.rawCategory).toBe(a.turns); close(categories.get(a.rawCategory)!.cost, a.cost) }
    const byDay = json<{ facts: { date: string; key: string; uses: number }[] }>(cli(ctx, ['store', 'facts', '--by', 'skill', '--by-day', '--period', 'lifetime', '--format', 'json'], cache))
    expect(byDay.facts.map(f => [f.date, f.key, f.uses])).toEqual([['2026-04-10', 'review', 1], ['2026-04-12', 'deploy', 1]])
    const prs = facts(ctx, cache, 'pr')
    expect(prs.map(p => [p.key, p.turns])).toEqual([['github.com/acme/app#7', 1]])
    const days = lifetime(ctx, cache).totals
    for (const by of ['tool', 'mcp', 'skill', 'subagent', 'model', 'project', 'account', 'entrypoint', 'category', 'pr', 'config']) {
      const all = json<{ facts: Fact[]; coverage: { callsInDayTotals: number; callsCoveredByFacts: number } }>(cli(ctx, ['store', 'facts', '--by', by, '--period', 'lifetime', '--format', 'json'], cache))
      expect(all.coverage.callsCoveredByFacts).toBe(all.coverage.callsInDayTotals)
      const calls = all.facts.reduce((n, f) => n + f.calls, 0)
      const cost = all.facts.reduce((n, f) => n + f.cost, 0)
      expect(calls, by).toBeLessThanOrEqual(days.calls + 1e-9)
      expect(cost, by).toBeLessThanOrEqual(days.cost + 1e-9)
      if (['model', 'project', 'account', 'entrypoint', 'category', 'config'].includes(by)) { expect(calls, by).toBeCloseTo(days.calls, 9); expect(cost, by).toBeCloseTo(days.cost, 9) }
    }
    const agentTypes = facts(ctx, cache, 'subagent').filter(f => f.calls > 0)
    expect(report.claudeAgentTypes.length).toBe(1)
    for (const a of report.claudeAgentTypes) { const f = agentTypes.find(x => x.key === a.name)!; expect(f.calls).toBe(a.calls); close(f.cost, a.cost) }
    expect(facts(ctx, cache, 'entrypoint').map(e => e.key)).toEqual(['cli'])
  })

  it('attributes calls to accounts by query from the store\'s copy of the identity log', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1') + rich.other('s3'))
    const log = join(ctx.home, '.config', 'codeburn', 'identity-log.v1.json')
    await mkdir(join(ctx.home, '.config', 'codeburn'), { recursive: true })
    const mark = (accountHash: string, observedAt: string) => ({ accountHash, label: 'Org', observedAt, configDir: ctx.claudeDir })
    await writeFile(log, JSON.stringify({ version: 1, entries: [mark('aaaaaaaaaaaa', '2026-01-01T00:00:00Z'), mark('bbbbbbbbbbbb', '2026-04-11T00:00:00Z')], labels: {} }))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const accounts = () => Object.fromEntries(facts(ctx, cache, 'account').map(f => [f.key, f.calls]))
    expect(accounts()).toEqual({ aaaaaaaaaaaa: 2, bbbbbbbbbbbb: 1 })
    const early = await newHome()
    await writeFile(join(early.projectDir, 'a.jsonl'), rich.first('s1') + rich.other('s3'))
    await mkdir(join(early.home, '.config', 'codeburn'), { recursive: true })
    const at = (accountHash: string, observedAt: string) => ({ accountHash, label: 'Org', observedAt, configDir: early.claudeDir })
    await writeFile(join(early.home, '.config', 'codeburn', 'identity-log.v1.json'),
      JSON.stringify({ version: 1, entries: [at('dddddddddddd', '2026-04-12T00:00:00Z'), at('eeeeeeeeeeee', '2026-04-11T00:00:00Z')], labels: {} }))
    const earlyCache = join(early.home, 'c')
    build(early, earlyCache)
    expect(Object.fromEntries(facts(early, earlyCache, 'account').map(f => [f.key, f.calls])), 'by observed time, not ingestion order; before the first mark is unattributed')
      .toEqual({ unattributed: 2, dddddddddddd: 1 })
    await writeFile(log, JSON.stringify({ version: 1, entries: [mark('aaaaaaaaaaaa', '2026-01-01T00:00:00Z'), mark('bbbbbbbbbbbb', '2026-04-11T00:00:00Z'), mark('cccccccccccc', '2026-12-01T00:00:00Z')], labels: {} }))
    expect(build(ctx, cache)).toMatchObject({ filesRead: 0 })
    expect(accounts()).toEqual({ aaaaaaaaaaaa: 2, bbbbbbbbbbbb: 1 })
    expect(query(cache, 'SELECT count(*) AS n FROM identity_marks')[0]!['n']).toBe(3)
  })

  it('a record gives the same snapshot rows just below and just above the large-line threshold', async () => {
    const rows: unknown[] = []
    recSeq = 0
    const base = rich.first('s1').split('\n').map(l => l.length)
    const ctx = await newHome()
    for (const target of [32 * 1024 - 100, 32 * 1024 + 100]) {
      recSeq = 0
      const text = rich.first('s1', target - base[1]!, target - base[2]!)
      expect(text.split('\n').filter(l => l.length > 32 * 1024).length).toBe(target > 32 * 1024 ? 2 : 0)
      await writeFile(join(ctx.projectDir, 'a.jsonl'), text)
      const cache = join(ctx.home, `c-${target}`)
      build(ctx, cache)
      rows.push(Object.fromEntries(['calls', 'tool_uses', 'tool_use_commits', 'turns', 'turn_prs', 'events', 'sessions', 'names', 'day_facts']
        .map(t => [t, query(cache, `SELECT * FROM ${t}`).map(r => { const { id: _id, project_digest: _keyedPerStore, ...rest } = r; return unkeyed(rest) })])))
    }
    expect(rows[1]).toEqual(rows[0])
    expect((rows[0] as { tool_uses: unknown[] }).tool_uses.length).toBe(3)
    expect((rows[0] as { calls: Record<string, unknown>[] }).calls[0]).toMatchObject({ loc_added: 2, loc_removed: 1, reasoning_tokens: 77 })
    for (const text of ['short é prompt', 'é'.repeat(20 * 1024)]) {
      const home = await newHome()
      await writeFile(join(home.projectDir, 'p.jsonl'), ask('sp', '2026-04-10T09:00:00Z', text, 'p-size') + answer('sp', '2026-04-10T09:00:20Z', 'msg-size', []))
      const cache = join(home.home, 'c')
      build(home, cache)
      expect(query(cache, 'SELECT prompt_bytes FROM turns')[0]!['prompt_bytes'], 'prompt size is its encoded bytes on both paths').toBe(Buffer.byteLength(JSON.stringify(text)) - 2)
    }
  })

  it('stores no prompt, reply, thinking, command, argument, output, path or title text in any table', async () => {
    const ctx = await newHome()
    const projectDir = join(ctx.claudeDir, 'projects', '-work-app')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'm.jsonl'), rich.marked('s1', MARK))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(query(cache, 'SELECT count(*) AS n FROM tool_uses')[0]!['n']).toBeGreaterThan(3)
    const db = new DatabaseSync(join(cache, 'store.sqlite'))
    const hits: string[] = []
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r['name']))
      expect(tables).toEqual(expect.arrayContaining(['calls', 'tool_uses', 'turns', 'events', 'names', 'sessions', 'turn_prs', 'tool_use_commits', 'identity_marks', 'day_facts', 'meta', 'files']))
      for (const t of tables) {
        for (const c of db.prepare(`PRAGMA table_info(${t})`).all().map(r => String(r['name']))) {
          const n = Number(db.prepare(`SELECT count(*) AS n FROM ${t} WHERE typeof(${c}) = 'text' AND instr(lower(${c}), '${MARK}') > 0`).get()!['n'])
          if (n > 0) hits.push(`${t}.${c}`)
        }
      }
    } finally {
      db.close()
    }
    expect(hits).toEqual([])
    const names = query(cache, "SELECT kind, name FROM names WHERE kind IN ('command', 'ext') ORDER BY kind, name").map(r => `${r['kind']}:${r['name']}`)
    expect(names).toEqual(['command:git', 'command:other', 'ext:other', 'ext:ts'])
  })

  it('no other command changes output: report, sessions, models and menubar status equal the schema-7 build on the same history', async () => {
    const ctx = await newHome()
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), rich.resumed('s2'))
    await writeFile(join(ctx.projectDir, 'm.jsonl'), rich.marked('s4', MARK))
    const old = join(ctx.home, 'old')
    await mkdir(old)
    const archive = spawnSync('sh', ['-c', `git archive df8694ec src package.json | tar -x -C '${old}'`], { cwd: process.cwd(), encoding: 'utf-8' })
    expect(archive.status, archive.stderr).toBe(0)
    await symlink(join(process.cwd(), 'node_modules'), join(old, 'node_modules'))
    const run = (root: string, args: string[], cache: string) => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'src', 'cli.ts'), ...args], { cwd: root, env: env(ctx, cache), encoding: 'utf-8' })
      expect(r.status, r.stderr).toBe(0)
      return r.stdout.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>').replace(/"(generated|updated|asOf|lastUpdated|fetchedAt)": ?"[^"]*"/g, '"$1": "<time>"').replace(/"idleSeconds":\d+/g, '"idleSeconds":0')
    }
    for (const args of [['report', '--format', 'json', '--period', 'lifetime'], ['sessions', '--format', 'json', '--period', 'lifetime'], ['models', '--format', 'json', '--period', 'lifetime'], ['status', '--format', 'menubar-json']]) {
      expect(run(process.cwd(), args, join(ctx.home, `new-${args[0]}`)), args.join(' ')).toBe(run(old, args, join(ctx.home, `old-${args[0]}`)))
    }
  })
  it('no malformed line stops or hangs a build: truncated, wrong roots, deep nesting, unbalanced fields, huge and empty values', async () => {
    const ctx = await newHome()
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    const good = (i: number) => ask('sf', `2026-04-10T${String(9 + (i % 10)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`, `prompt ${i}`, `p-good-${i}`)
      + answer('sf', `2026-04-10T${String(9 + (i % 10)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:30Z`, `msg-good-${i}`, [use(`tu-good-${i}`, 'Bash', { command: 'ls' })])
    const big = 'z'.repeat(40 * 1024)
    const bad = [
      '[1,2,3]', '5', '"text"', 'null', 'true', '{}', '{"type":""}', '{"type":"user"', '{"type":"assistant","message":',
      '{"type":"system","subtype":"stop_hook_summary","hookErrors":[}],"timestamp":"2026-04-10T09:00:00Z"}',
      `{"type":"system","subtype":"stop_hook_summary","hookErrors":[}],"pad":"${big}"}`,
      '{"type":"assistant","message":{"id":"m-x","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":1},"content":[{"type":"tool_use","id":{},"name":[]}]}}',
      `{"type":"assistant","message":{"id":"m-y","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":1},"content":[{"type":"tool_use","id":"tu-y","name":"Bash","input":{"command":"${big}"}}]`,
      `{"type":"user","message":{"content":${'['.repeat(3000)}${']'.repeat(3000)}}}`,
      `{"type":"user","uuid":"${big}","sessionId":"sf","timestamp":"2026-04-10T09:00:00Z","message":{"role":"user","content":"hi"}}`,
      `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-good-1","content":"${big}"]},"toolUseResult":{"durationMs":"x"`,
      '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"prompt","prompt":{}}}',
      `{"type":"system","subtype":"compact_boundary","compactMetadata":[],"uuid":${'{'.repeat(50)}}`,
    ]
    const lines: string[] = []
    for (let i = 0; i < 3000; i++) {
      if (i % 30 === 0) { lines.push(good(i / 30).trimEnd()); continue }
      const b = bad[rnd(bad.length)]!
      lines.push(rnd(4) === 0 ? b.slice(0, rnd(b.length)) : b)
    }
    await writeFile(join(ctx.projectDir, 'f.jsonl'), lines.join('\n') + '\n')
    const cache = join(ctx.home, 'c')
    const started = Date.now()
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'store', 'build', '--format', 'json'], { cwd: process.cwd(), env: env(ctx, cache), encoding: 'utf-8', timeout: 60_000 })
    expect(r.status, r.stderr).toBe(0)
    expect(Date.now() - started).toBeLessThan(60_000)
    expect(JSON.parse(r.stdout)).toMatchObject({ filesRead: 1, unreadFiles: 0, filesUnreadable: 0 })
    verify(ctx, cache)
    expect(query(cache, "SELECT count(*) AS n FROM turns WHERE uuid LIKE 'p-good-%'")[0]!['n']).toBe(100)
    expect(query(cache, "SELECT count(*) AS n FROM tool_uses WHERE tool_use_id LIKE 'tu-good-%'")[0]!['n']).toBe(100)
  })

  it('reads on worker threads give the same rows as reads on the main thread', async () => {
    const ctx = await newHome()
    recSeq = 0
    await writeFile(join(ctx.projectDir, 'a.jsonl'), rich.first('s1'))
    await writeFile(join(ctx.projectDir, 'b.jsonl'), rich.resumed('s2'))
    await writeFile(join(ctx.projectDir, 'c.jsonl'), rich.other('s3'))
    const rows = []
    for (const workers of ['0', '2']) {
      const cache = join(ctx.home, `w${workers}`)
      json<BuildJson>(cli(ctx, ['store', 'build', '--format', 'json'], cache, { CODEBURN_STORE_WORKERS: workers }))
      verify(ctx, cache)
      rows.push(Object.fromEntries(['calls', 'tool_uses', 'turns', 'turn_prs', 'events', 'sessions', 'names', 'day_facts', 'days']
        .map(t => [t, query(cache, `SELECT * FROM ${t}`).map(r => { const { id: _id, project_digest: _keyedPerStore, ...rest } = r; return unkeyed(rest) })])))
    }
    expect(rows[1]).toEqual(rows[0])
  })
  it('every string field of every record kind: values that fit a grammar appear only where names and ids are kept, values that do not appear nowhere', async () => {
    const ctx = await newHome()
    const rec = (ok: boolean, n: number) => {
      const m = ok ? 'zqok' : 'zqbad'
      const v = (good: string, bad: string) => ok ? good : bad
      const sid = v(`zqok-session-${n}`, `zqbad session ${n}`)
      const base = { sessionId: sid, entrypoint: v('zqok', 'ZQBAD X'), version: v('1.2.3-zqok', 'zqbad'), gitBranch: v('zqok/feature', 'zqbad..x'), cwd: `/work/app${n}` }
      return [
        { ...base, type: 'user', uuid: v(`zqok-u-${n}`, `zqbad u ${n}`), timestamp: `2026-04-1${n}T09:00:00Z`, permissionMode: m, promptSource: v('zqok', 'ZQBAD X'), message: { role: 'user', content: 'go https://github.com/a/b/pull/1' } },
        { ...base, type: 'assistant', uuid: v(`zqok-a-${n}`, `zqbad a ${n}`), timestamp: `2026-04-1${n}T09:00:20Z`, requestedModel: v('zqok-model2', 'zqbad model'),
          attributionSkill: v('zqok-attr', 'zqbad attr'), attributionMcpServer: v('zqok-mcp', 'zqbad mcp'), attributionPlugin: v('zqok-plugin', 'zqbad plugin'),
          attributionAgent: v('zqok-agent', 'zqbad agent'), apiErrorStatus: m, error: m, isApiErrorMessage: false,
          message: { id: v(`zqok_msg_${n}`, `zqbad msg ${n}`), type: 'message', role: 'assistant', model: v('zqok-model', 'zqbad model!'), stop_reason: m,
            usage: { input_tokens: 10, output_tokens: 5, service_tier: m, inference_geo: v('zqok', 'ZQBAD X') },
            content: [
              { type: 'tool_use', id: v(`zqok-t1-${n}`, `zqbad t1 ${n}`), name: v('zqok_tool', 'zqbad tool'), input: {} },
              { type: 'tool_use', id: v(`zqok-t2-${n}`, `zqbad t2 ${n}`), name: 'Skill', input: { skill: v('zqok-skill', 'zqbad skill') } },
              { type: 'tool_use', id: v(`zqok-t3-${n}`, `zqbad t3 ${n}`), name: 'Agent', input: { subagent_type: v('zqok-sub', 'zqbad sub') } },
              { type: 'tool_use', id: v(`zqok-t4-${n}`, `zqbad t4 ${n}`), name: v('mcp__zqok-srv__zqok-tool', 'mcp__zqbad srv__x'), input: {} },
            ] } },
        { ...base, type: 'user', uuid: v(`zqok-r-${n}`, `zqbad r ${n}`), timestamp: `2026-04-1${n}T09:00:25Z`,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: v(`zqok-t1-${n}`, `zqbad t1 ${n}`), content: m, is_error: m }] },
          toolUseResult: { agentId: v(`zqok-agent-${n}`, `zqbad agent ${n}`), durationMs: m, success: m } },
        { ...base, type: 'system', subtype: m, uuid: v(`zqok-s-${n}`, `zqbad s ${n}`), timestamp: `2026-04-1${n}T09:00:30Z`, level: m, hookErrors: [m], compactMetadata: { trigger: m } },
        { ...base, type: 'system', subtype: 'compact_boundary', uuid: v(`zqok-c-${n}`, `zqbad c ${n}`), timestamp: `2026-04-1${n}T09:00:31Z`, compactMetadata: { trigger: m, preTokens: m } },
        { ...base, type: 'permission-mode', permissionMode: m },
        { ...base, type: 'pr-link', timestamp: `2026-04-1${n}T09:00:40Z`, prUrl: `https://zqbad:pw@github.com/${v('zqok-org/zqok-repo', 'zqbad org/x')}/pull/9?zqbad=1#zqbad` },
        { ...base, type: 'attachment', timestamp: `2026-04-1${n}T09:00:41Z`, attachment: { type: m, commandMode: m } },
      ].map(o => JSON.stringify(o)).join('\n') + '\n'
    }
    await writeFile(join(ctx.projectDir, 'g.jsonl'), rec(true, 1) + rec(false, 2))
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    const allowed = new Set(['names.name', 'calls.dedup_key', 'calls.claim_key', 'calls.model', 'tool_uses.tool_use_id', 'turns.uuid', 'events.uuid',
      'sessions.session_id', 'sessions.agent_id', 'sessions.parent_session_id', 'day_facts.key'])
    const db = new DatabaseSync(join(cache, 'store.sqlite'))
    const hits: Record<string, string[]> = { zqok: [], zqbad: [] }
    try {
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r['name']))) {
        for (const c of db.prepare(`PRAGMA table_info(${t})`).all().map(r => String(r['name']))) {
          for (const m of ['zqok', 'zqbad']) {
            if (Number(db.prepare(`SELECT count(*) AS n FROM ${t} WHERE typeof(${c}) = 'text' AND instr(lower(${c}), '${m}') > 0`).get()!['n']) > 0) hits[m]!.push(`${t}.${c}`)
          }
        }
      }
    } finally {
      db.close()
    }
    expect(hits['zqbad']).toEqual([])
    expect(hits['zqok']!.filter(c => !allowed.has(c))).toEqual([])
    expect(hits['zqok']).toEqual(expect.arrayContaining(['names.name', 'calls.claim_key', 'tool_uses.tool_use_id', 'turns.uuid']))
    expect(query(cache, "SELECT count(*) AS n FROM calls WHERE claim_key LIKE 'd\\_%' ESCAPE '\\'")[0]!['n'], 'an id outside the id form is kept as its digest').toBe(1)
    const status = json<{ idLessByTable: Record<string, number> }>(cli(ctx, ['store', 'status', '--format', 'json'], cache))
    expect(Object.keys(status.idLessByTable).sort()).toEqual(['calls', 'events', 'toolUses', 'turns'])
  })

  it('every text column in every table has a declared grammar', async () => {
    const ctx = await baseHome()
    const cache = join(ctx.home, 'c')
    build(ctx, cache)
    expect(json<{ textColumnsWithoutGrammar: number }>(cli(ctx, ['store', 'verify', '--format', 'json'], cache)).textColumnsWithoutGrammar).toBe(0)
    const db = new DatabaseSync(join(cache, 'store.sqlite'))
    try {
      const text = db.prepare("SELECT m.name AS t, p.name AS c FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND upper(p.type) = 'TEXT'").all()
      expect(text.length).toBeGreaterThan(40)
      for (const r of text) expect(COLUMN_GRAMMAR[String(r['t'])]?.[String(r['c'])], `${r['t']}.${r['c']}`).toBeDefined()
    } finally {
      db.close()
    }
  })
})
