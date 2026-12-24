// Exercise the request arguments and result assembly used by the desktop UI.
// Fixed clocks make dates, timestamps and the full cost payload comparable.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createBridgeHandlers, type Deps } from '../app/electron/bridge-handlers'
import { allowed } from '../src/serve.js'
import { buildHome } from './db-provider-samples.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

let root: string
let home: string
let db: string
const clock = '2026-09-22T13:00:00Z'
const range = { from: '2026-09-20', to: '2026-09-22' }
let env: Record<string, string>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'db-dashboard-'))
  home = join(root, 'home')
  db = join(root, 'usage.sqlite')
  mkdirSync(home)
  for (const [key, value] of Object.entries(isolated(home))) vi.stubEnv(key, value)
  vi.stubEnv('CODEBURN_APP_FILTER', '')
  vi.setSystemTime(new Date(clock))
  env = {
    PATH: root, TMPDIR: root, TMP: root, TEMP: root, CODEBURN_ARCHIVE: 'off',
    CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_PARITY_CLOCK: clock,
    ...isolated(home, {
      ...await buildHome('claude', home), ...await buildHome('codex', home), ...await buildHome('amp', home),
    }),
  }

  // Enough uncached work to produce an actionable optimization finding.
  const entries = Array.from({ length: 6 }, (_, index) => {
    const meta = { sessionId: 'cache-misses', cwd: '/work/app', timestamp: `2026-09-21T11:0${index}:00Z` }
    return [
      { ...meta, type: 'user', message: { role: 'user', content: 'Review the configuration' } },
      { ...meta, type: 'assistant', message: {
        id: 'cache-miss-' + index, type: 'message', role: 'assistant', model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Looks correct' }],
        usage: { input_tokens: 100_000, output_tokens: 1000 },
      } },
    ]
  })
  write(join(home, '.claude', 'projects', '-work-app', 'cache-misses.jsonl'), jsonl(...entries.flat()))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function invoke(args: string[], cache: string) {
  const cmd = ['--import', 'tsx', '--import', './scripts/db-parity-clock.mjs', 'src/cli.ts', ...args]
  const result = spawnSync(process.execPath, cmd, {
    env: { ...env, CODEBURN_CACHE_DIR: cache, ...(args[0] === 'db' ? { CODEBURN_DB_PATH: db } : {}) },
    encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

function bridge(spawnCli: Deps['spawnCli']) {
  const unused = (): never => { throw new Error('Unexpected non-report operation') }
  return createBridgeHandlers({ spawnCli, spawnCliAction: unused, getQuota: unused, resolveCodeburnPath: unused })
}

const first = { from: '2026-09-20', to: '2026-09-21' }
const second = { from: '2026-09-22', to: '2026-09-22' }
const cases: Array<[string, string, ...unknown[]]> = [
  ['today', 'getOverview', 'today', 'all'],
  ['week', 'getOverview', 'week', 'all'],
  ['30 days', 'getOverview', '30days', 'all'],
  ['calendar month', 'getOverview', 'month', 'all'],
  ['plans', 'getPlans', 'week'],
  ['custom', 'getOverview', 'week', 'all', range],
  ['week again', 'getOverview', 'week', 'all'],
  ['empty', 'getOverview', 'week', 'all', { from: '2000-01-01', to: '2000-01-02' }],
  ['PR cost breakdown', 'getOverview', 'week', 'all', range, null, false, 'local', true],
  ['heatmap', 'getTimeline', 'week', 'all', range],
  ['models by task', 'getModels', 'week', 'all', true, range],
  ['session rows', 'getSessions', 'week', 'all', range],
  ['project selector', 'getUnfilteredProjects'],
  ['provider filter', 'getOverview', 'week', 'amp', range],
  ['contribution selection', 'getSessionsContributions', 'week', 'all', range],
  ['spend flow', 'getSpendFlow', 'week', 'all', range],
  ['branches', 'getBranchSpend', 'week', 'all', range],
  ['audit', 'getAudit', 'week', 'all', range],
  ['model facets', 'getCompareCohortModels', 'week', 'all', range],
  ['compare model selection', 'getCompareModels', 'week', 'all'],
  ['model comparison', 'getCompare', 'week', 'all', 'claude-sonnet-4-5', 'claude-opus-4-6'],
  ['cohort and project filter', 'getCompareCohort', 'week', 'claude', 'claude-sonnet-4-5', 'claude-opus-4-6', range, ['/work/app'], 'coding'],
  ['period project drilldown', 'getPeriodCompareSessions', first, second, 'all', 'project', '/work/app'],
  ['period comparison', 'getPeriodCompare', first, second, 'all'],
]

it('asks for Yield, a custom range included, in a form the resident server takes', async () => {
  const asked: string[][] = []
  const handlers = bridge(async args => { asked.push(args); return {} })
  await handlers['codeburn:getYield']!('week', 'all', range)
  await handlers['codeburn:getYield']!('week', 'all')
  expect(asked.map(args => [args[0], args.includes('--from'), allowed(args)])).toEqual([['yield', true, true], ['yield', false, true]])
})

it('reconstructs the desktop reports from SQLite with the sources and writer cache removed', async () => {
  const referenceDir = mkdtempSync(join(root, 'reference-'))
  const original = bridge(async args => invoke(args, referenceDir))
  const expected = new Map<string, unknown>()
  for (const [id, channel, ...params] of cases) {
    const response = await original['codeburn:' + channel]!(...params)
    if (!response.ok) throw new Error(`${id}: ${response.error.message}`)
    expected.set(id, response.value)
  }
  const timeline = (expected.get('heatmap') as { history: { timeline: { points: Array<{ tokens: number }> } } }).history.timeline
  expect(timeline.points.some(point => point.tokens > 0)).toBe(true)
  expect(expected.get('empty')).toMatchObject({ current: { cost: 0, calls: 0 } })

  expect(expected.get('PR cost breakdown')).toMatchObject({
    current: { pullRequests: { rows: expect.arrayContaining([expect.objectContaining({
      label: 'acme/app#12', calls: expect.any(Number),
      categories: expect.arrayContaining([expect.objectContaining({ cost: expect.any(Number) })]),
    })]) } },
  })
  expect(expected.get('week')).toEqual(expected.get('week again'))
  const calls = (id: string) => (expected.get(id) as { current: { calls: number } }).current.calls
  expect(calls('provider filter')).toBe(3)
  expect(calls('custom')).toBeGreaterThan(calls('provider filter'))
  const writerCache = join(root, 'writer-cache')
  invoke(['db', 'refresh'], writerCache)
  renameSync(home, join(root, 'withheld-inputs'))
  mkdirSync(home)
  renameSync(writerCache, join(root, 'withheld-writer-cache'))
  renameSync(referenceDir, join(root, 'withheld-reference-cache'))

  const readerCache = join(root, 'reader-cache')
  // A new process for each request cannot use a prior in-memory calculation.
  const database = bridge(async args => invoke(['db', 'preview', ...args], readerCache))
  for (const [id, channel, ...params] of cases) {
    expect(await database['codeburn:' + channel]!(...params), id).toEqual({ ok: true, value: expected.get(id) })
  }
  const check = new DatabaseSync(db, { readOnly: true })
  try {
    expect(check.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    check.close()
  }
}, 180_000)
