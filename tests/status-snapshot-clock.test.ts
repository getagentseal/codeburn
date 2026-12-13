import { cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { noonTz } from './fixtures/clock.js'

// Every CLI spawn here is a real tsx start plus parse: about 3 s each on a
// loaded Windows runner. The hook spawns 7, a comparison case 14.
vi.setConfig({ testTimeout: 300_000 })

const T0 = Math.floor(Date.now() / 1000) * 1000
const TZ = noonTz(new Date(T0))
const FROZEN_CLOCK = pathToFileURL(join(process.cwd(), 'tests', 'fixtures', 'frozen-clock.ts')).href
const SNAPSHOT_RE = /^status-snapshot\.[0-9a-f]+\.json$/

let home: string
let warmCache: string

function runAt(nowMs: number, cacheDir: string, args: string[]): string {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', FROZEN_CLOCK, 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: cacheDir,
      HOME: home, USERPROFILE: home,
      TZ,
      CODEBURN_TEST_NOW_MS: String(nowMs),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
      CODEBURN_CURSOR_SYNC: '0',
      CODEBURN_PARSE_WORKERS: '0',
    },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  if (result.status !== 0) throw new Error(`status exited ${result.status}: ${result.stderr}`)
  return result.stdout
}

async function snapshotBytes(cacheDir: string): Promise<string> {
  const names = (await readdir(cacheDir)).filter(name => SNAPSHOT_RE.test(name)).sort()
  return (await Promise.all(names.map(async name => `${name}\n${await readFile(join(cacheDir, name), 'utf-8')}`))).join('\n')
}

let freshCounter = 0
async function freshAt(nowMs: number, args: string[]): Promise<string> {
  const dir = join(home, `fresh-${freshCounter++}`)
  await cp(warmCache, dir, { recursive: true })
  for (const name of await readdir(dir)) if (SNAPSHOT_RE.test(name)) await rm(join(dir, name))
  return runAt(nowMs, dir, args)
}

function differences(a: unknown, b: unknown, path = ''): string[] {
  if (path === '.generated') return []
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].flatMap(key => differences((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`))
  }
  return Object.is(a, b) ? [] : [path]
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
const day = (ms: number) => {
  const d = new Date(new Date(ms).toLocaleString('en-US', { timeZone: TZ }))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function session(id: string, calls: number[]): string {
  return calls.flatMap((at, i) => [
    JSON.stringify({ type: 'user', sessionId: id, timestamp: iso(at - 30_000), cwd: '/work/app', gitBranch: 'main', message: { role: 'user', content: 'go' } }),
    JSON.stringify({
      type: 'assistant', sessionId: id, timestamp: iso(at), cwd: '/work/app', gitBranch: 'main',
      message: { id: `${id}-${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 500, output_tokens: 50 } },
    }),
  ]).join('\n') + '\n'
}

async function writeSession(dir: string, id: string, calls: number[], mtimeMs: number): Promise<void> {
  const file = join(dir, `${id}.jsonl`)
  await writeFile(file, session(id, calls))
  await utimes(file, mtimeMs / 1000, mtimeMs / 1000)
}

const base = ['status', '--format', 'menubar-json', '--no-optimize']
const queries: Record<string, string[]> = {
  today: [...base, '--period', 'today', '--provider', 'all'],
  week: [...base, '--period', 'week', '--provider', 'all'],
  '30days': [...base, '--period', '30days', '--provider', 'all'],
  month: [...base, '--period', 'month', '--provider', 'all'],
  all: [...base, '--period', 'all', '--provider', 'all'],
  'today claude': [...base, '--period', 'today', '--provider', 'claude'],
  custom: [...base, '--from', day(T0 - 3 * 86_400_000), '--to', day(T0), '--provider', 'all'],
}

type Payload = {
  generated: string
  liveSessions?: { sessions: Array<{ id: string; idleSeconds: number }> }
  history: { timeline?: { bucketMinutes: number; points: Array<{ timestamp: string }> } }
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-snapshot-clock-'))
  warmCache = join(home, 'cache')
  const projects = join(home, '.claude', 'projects', 'app')
  await mkdir(projects, { recursive: true })
  await writeSession(projects, 'busy', [T0 - 2 * 3_600_000, T0 - 90_000], T0 - 30_000)
  await writeSession(projects, 'waiting', [T0 - 3_600_000], T0 - 300_000)
  await writeSession(projects, 'older', [T0 - 3 * 86_400_000], T0 - 3 * 86_400_000 + 60_000)
  for (const args of Object.values(queries)) runAt(T0, warmCache, args)
}, 180_000)

afterAll(async () => {
  if (home) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}, 120_000)

describe('status snapshot hit with no session file changed', () => {
  for (const [label, advanceMs] of [['5 s', 5_000], ['10 min', 600_000], ['3 h', 3 * 3_600_000]] as const) {
    it(`answers like a fresh computation ${label} later, for every period and a tool filter`, async () => {
      const now = T0 + advanceMs
      const diffs: string[] = []
      for (const [name, args] of Object.entries(queries)) {
        const before = await snapshotBytes(warmCache)
        const hit = JSON.parse(runAt(now, warmCache, args)) as unknown
        expect(await snapshotBytes(warmCache), `${name}: served from the snapshot`).toBe(before)
        diffs.push(...differences(hit, JSON.parse(await freshAt(now, args))).map(path => `${name} ${path}`))
      }
      expect(diffs).toEqual([])
    })
  }

  it('drops a session from the live list once its idle limit has passed', () => {
    const at5s = JSON.parse(runAt(T0 + 5_000, warmCache, queries.today!)) as Payload
    expect(at5s.liveSessions?.sessions.map(s => [s.id, s.idleSeconds])).toEqual([['busy', 35], ['waiting', 305]])
    const at10m = JSON.parse(runAt(T0 + 600_000, warmCache, queries.today!)) as Payload
    expect(at10m.liveSessions?.sessions).toEqual([])
  })

  it("reaches the current time on today's timeline", () => {
    const now = T0 + 3 * 3_600_000
    const payload = JSON.parse(runAt(now, warmCache, queries.today!)) as Payload
    expect(payload.generated).toBe(new Date(now).toISOString())
    const timeline = payload.history.timeline!
    const last = Date.parse(timeline.points.at(-1)!.timestamp)
    expect(last).toBeLessThanOrEqual(now)
    expect(now).toBeLessThan(last + timeline.bucketMinutes * 60_000)
  })

  it('answers like a fresh computation past local midnight', async () => {
    const now = T0 + 13 * 3_600_000
    expect(day(now)).not.toBe(day(T0))
    const diffs: string[] = []
    for (const name of ['custom', 'today']) {
      const args = queries[name]!
      const hit = JSON.parse(runAt(now, warmCache, args)) as unknown
      diffs.push(...differences(hit, JSON.parse(await freshAt(now, args))).map(path => `${name} ${path}`))
    }
    expect(diffs).toEqual([])
  })
})
