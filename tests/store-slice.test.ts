import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { noonTz } from './fixtures/clock.js'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

const TZ = noonTz()
let home: string
let projectDir: string

function env(cacheDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    HOME: home, USERPROFILE: home,
    CODEBURN_CACHE_DIR: cacheDir,
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
    CODEBURN_CURSOR_SYNC: '0',
    TZ,
  }
}

function cli(args: string[], cacheDir: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(cacheDir), encoding: 'utf-8' })
}

function cliAsync(args: string[], cacheDir: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env: env(cacheDir) })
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
function turn(sessionId: string, at: string, model = 'claude-sonnet-4-5', id = `m-${++msgSeq}`, usage: Record<string, unknown> = {}): string {
  const user = JSON.stringify({ type: 'user', sessionId, timestamp: at, message: { role: 'user', content: 'do it' } })
  const callAt = new Date(new Date(at).getTime() + 30_000).toISOString()
  const assistant = JSON.stringify({
    type: 'assistant', sessionId, timestamp: callAt,
    message: {
      id, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000 + msgSeq, output_tokens: 100 + msgSeq, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700, ...usage },
    },
  })
  return `${user}\n${assistant}\n`
}

type ReportJson = { daily: { date: string; calls: number; cost: number }[] }
type DaysJson = { days: { date: string; calls: number; cost: number; inputTokens: number; state: string }[]; totals: { calls: number; cost: number }; store: { path: string; calls: number } }
type BuildJson = { path: string; created: boolean; calls: number; days: number; mode: string }

function expectSameDays(cacheDir: string, reportCache: string, rangeArgs: string[]): void {
  const report = json<ReportJson>(cli(['report', '--format', 'json', '--provider', 'claude', ...rangeArgs], reportCache))
  const days = json<DaysJson>(cli(['store', 'days', '--provider', 'claude', '--format', 'json', ...rangeArgs], cacheDir))
  const expected = report.daily.filter(d => d.calls > 0 || d.cost > 0)
  expect(days.days.map(d => d.date)).toEqual(expected.map(d => d.date))
  for (const [i, d] of days.days.entries()) {
    expect(d.state).toBe('current')
    expect(d.calls).toBe(expected[i]!.calls)
    expect(Math.abs(d.cost - expected[i]!.cost)).toBeLessThan(1e-9)
  }
  expect(expected.length).toBeGreaterThan(0)
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-store-slice-'))
  projectDir = join(home, '.claude', 'projects', 'app')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'a.jsonl'),
    turn('s1', '2026-04-10T09:00:00Z')
    + turn('s1', '2026-04-10T23:50:00Z', 'claude-opus-4-1')
    + turn('s1', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', { cache_creation: { ephemeral_1h_input_tokens: 300 } })
    + turn('s1', '2026-04-13T08:00:00Z', 'claude-haiku-4-5'))
  await writeFile(join(projectDir, 'b.jsonl'),
    turn('s2', '2026-04-11T12:00:00Z', 'claude-sonnet-4-5', 'shared-msg', { cache_creation: { ephemeral_1h_input_tokens: 300 } })
    + turn('s2', '2026-04-12T15:00:00Z', 'claude-opus-4-1', undefined, { speed: 'fast' }))
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn store (experimental)', () => {
  it('builds, then store days equals report day by day for several ranges, counting a shared call once', async () => {
    const cache = join(home, 'c1')
    const build = json<BuildJson>(cli(['store', 'build', '--provider', 'claude', '--format', 'json'], cache))
    expect(build).toMatchObject({ path: join(cache, 'store.sqlite'), created: true, mode: 'full', calls: 5 })
    const reportCache = join(home, 'r1')
    expectSameDays(cache, reportCache, ['--from', '2026-04-01', '--to', '2026-04-30'])
    expectSameDays(cache, reportCache, ['--from', '2026-04-11', '--to', '2026-04-12'])
    expectSameDays(cache, reportCache, ['--period', 'lifetime'])
    const days = json<DaysJson>(cli(['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache))
    expect(days.totals.calls).toBe(5)
    expect(days.store.calls).toBe(5)
  })

  it('a second build with no changes changes nothing', () => {
    const cache = join(home, 'c1')
    const before = cli(['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache).stdout
    const build = json<BuildJson>(cli(['store', 'build', '--provider', 'claude', '--format', 'json'], cache))
    expect(build).toMatchObject({ created: false, mode: 'incremental' })
    const after = cli(['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache).stdout
    expect(JSON.parse(after).days).toEqual(JSON.parse(before).days)
    const status = json<{ tables: { calls: number }; pendingDays: number; schemaVersion: number }>(cli(['store', 'status', '--format', 'json'], cache))
    expect(status).toMatchObject({ tables: { calls: 5 }, pendingDays: 0, schemaVersion: 1 })
  })

  it('an incremental build after appending calls equals a fresh full build', async () => {
    const cache = join(home, 'c1')
    await appendFile(join(projectDir, 'a.jsonl'), turn('s1', new Date().toISOString()) + turn('s1', new Date().toISOString(), 'claude-opus-4-1'))
    const inc = json<BuildJson>(cli(['store', 'build', '--provider', 'claude', '--format', 'json'], cache))
    expect(inc.mode).toBe('incremental')
    const fresh = join(home, 'c2')
    expect(json<BuildJson>(cli(['store', 'build', '--provider', 'claude', '--format', 'json'], fresh)).mode).toBe('full')
    const a = json<DaysJson>(cli(['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], cache))
    const b = json<DaysJson>(cli(['store', 'days', '--provider', 'claude', '--format', 'json', '--period', 'lifetime'], fresh))
    expect(a.days).toEqual(b.days)
    expect(a.totals.calls).toBe(7)
    expectSameDays(cache, join(home, 'r2'), ['--period', 'lifetime'])
  })

  it('two builds at once both finish and leave a correct store', async () => {
    const cache = join(home, 'c3')
    const [x, y] = await Promise.all([
      cliAsync(['store', 'build', '--provider', 'claude', '--format', 'json'], cache),
      cliAsync(['store', 'build', '--provider', 'claude', '--format', 'json'], cache),
    ])
    expect([x.status, y.status, x.stderr + y.stderr]).toEqual([0, 0, expect.not.stringContaining('Error')])
    const created = [json<BuildJson>(x).created, json<BuildJson>(y).created]
    expect(created.filter(Boolean)).toHaveLength(1)
    expectSameDays(cache, join(home, 'r3'), ['--period', 'lifetime'])
  })

  it('refuses a corrupt or foreign store.sqlite and leaves it untouched', async () => {
    const corrupt = join(home, 'c4')
    await mkdir(corrupt, { recursive: true })
    await writeFile(join(corrupt, 'store.sqlite'), 'not a database at all, just text that is long enough to look like a file header')
    const before = await readFile(join(corrupt, 'store.sqlite'))
    const r = cli(['store', 'build', '--provider', 'claude', '--format', 'json'], corrupt)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not a CodeBurn store')
    expect(await readFile(join(corrupt, 'store.sqlite'))).toEqual(before)

    const foreign = join(home, 'c5')
    await mkdir(foreign, { recursive: true })
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } }
    const db = new DatabaseSync(join(foreign, 'store.sqlite'))
    db.exec('CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES (\'mine\')')
    db.close()
    const foreignBefore = await readFile(join(foreign, 'store.sqlite'))
    const f = cli(['store', 'build', '--provider', 'claude', '--format', 'json'], foreign)
    expect(f.status).toBe(1)
    expect(f.stderr).toContain('is not a CodeBurn store (application id 0)')
    expect(await readFile(join(foreign, 'store.sqlite'))).toEqual(foreignBefore)
    expect(existsSync(join(foreign, 'store.sqlite-wal'))).toBe(false)
  })

  it('reprice recomputes costs from stored fields: no change on the same prices, report figures after a price change', () => {
    const cache = join(home, 'c7')
    json<BuildJson>(cli(['store', 'build', '--provider', 'claude', '--format', 'json'], cache))
    const same = json<{ calls: number; changed: number }>(cli(['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
    expect(same.calls).toBe(7)
    expect(same.changed).toBe(0)
    expect(cli(['price-override', 'claude-sonnet-4-5', '--input', '9', '--output', '99'], cache).status).toBe(0)
    try {
      const moved = json<{ changed: number }>(cli(['store', 'reprice', '--provider', 'claude', '--format', 'json'], cache))
      expect(moved.changed).toBeGreaterThan(0)
      expectSameDays(cache, join(home, 'r7'), ['--period', 'lifetime'])
    } finally {
      expect(cli(['price-override', '--remove', 'claude-sonnet-4-5'], cache).status).toBe(0)
    }
  })

  it('no other command opens or creates the store, and store is hidden from help', () => {
    const cache = join(home, 'c6')
    for (const args of [
      ['report', '--format', 'json', '--provider', 'claude', '--period', 'lifetime'],
      ['today', '--format', 'json'],
      ['models', '--format', 'json', '--period', 'lifetime'],
      ['export', '--format', 'json', '--period', 'all', '--output', join(home, 'export.json')],
      ['doctor', '--format', 'json'],
    ]) {
      cli(args, cache)
      expect(existsSync(join(cache, 'store.sqlite')), args.join(' ')).toBe(false)
    }
    expect(cli(['--help'], cache).stdout).not.toMatch(/^\s+store\b/m)
    expect(cli(['store', 'days', '--format', 'json'], cache).stderr).toContain('no store at')
    expect(existsSync(join(cache, 'store.sqlite'))).toBe(false)
  })
})
