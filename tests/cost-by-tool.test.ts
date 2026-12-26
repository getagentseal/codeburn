import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DAILY_CACHE_VERSION, currentTzKey, toDateString, type DailyEntry } from '../src/daily-cache.js'
import type { ProjectSummary } from '../src/types.js'
import { costByTool, getDailyCacheConfigHash } from '../src/usage-aggregator.js'

vi.setConfig({ testTimeout: 120_000 })

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'cost-by-tool-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

// In the time zone of this test, or its yesterday is today for the command in the afternoon west of UTC.
const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TZ: process.env.TZ, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_CACHE_DIR: join(home, 'cache'), TMPDIR: home, TEMP: home, TMP: home },
  })
  expect({ status, stderr: status ? stderr : '' }).toEqual({ status: 0, stderr: '' })
  return stdout
}

it('adds up each tool over the days, with the part that is an estimate', () => {
  const day = (providers: object) => ({ providers }) as unknown as DailyEntry
  const call = (provider: string, costUSD: number, over: object = {}) => ({ provider, costUSD, ...over })
  const liveProjects = [{ sessions: [{ turns: [{ assistantCalls: [
    call('cursor', 3, { isEstimated: true }), call('grok', 5), call('claude', 4, { isEstimated: true, estimatedCostUSD: 0.5 }), call('gone', 9, { isEstimated: true }),
  ] }] }] }] as unknown as ProjectSummary[]
  expect(costByTool({ days: [day({ claude: { cost: 4, calls: 2 }, grok: { cost: 1, calls: 1 } }), day({ grok: { cost: 7, calls: 3 } })], liveProjects })).toEqual({
    claude: { cost: 4, calls: 2, estimated: 0.5 }, grok: { cost: 8, calls: 4, estimated: 3 },
  })
})

it('marks what is not in the total, unless only that is asked for', () => {
  const days = [{ providers: { claude: { cost: 4, calls: 2 }, 'vercel-gateway': { cost: 20, calls: 50 } } }] as unknown as DailyEntry[]
  expect(costByTool({ days, liveProjects: [] })).toEqual({ claude: { cost: 4, calls: 2, estimated: 0 }, 'vercel-gateway': { cost: 20, calls: 50, estimated: 0, excludedFromTotal: true } })
  expect(costByTool({ days, liveProjects: [] }, 'vercel-gateway')['vercel-gateway']).not.toHaveProperty('excludedFromTotal')
})

// On the first of a month it has no earlier day.
it.skipIf(new Date().getDate() === 1)('does not add up to more than the month in the status report', () => {
  const now = new Date(), date = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const zero = { savingsUSD: 0, sessions: 1, inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, projects: {} }
  mkdirSync(join(home, 'cache'), { recursive: true })
  writeFileSync(join(home, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`), JSON.stringify({
    version: DAILY_CACHE_VERSION, savingsConfigHash: getDailyCacheConfigHash(), tzKey: currentTzKey(), lastComputedDate: date, complete: true,
    days: [{ date, ...zero, cost: 24, calls: 52, carried: true, providers: { claude: { ...zero, cost: 4, calls: 2 }, 'vercel-gateway': { ...zero, cost: 20, calls: 50 } } }],
  }))
  expect(JSON.parse(run('status', '--format', 'json')).month).toMatchObject({ cost: 4, calls: 2, tools: { claude: { cost: 4, calls: 2 }, 'vercel-gateway': { cost: 20, calls: 50, excludedFromTotal: true } } })
})

it('is in the status report, adds up to the month, and agrees with the plan of a tool', () => {
  const folder = join(home, '.claude', 'projects', 'app')
  mkdirSync(folder, { recursive: true })
  const timestamp = new Date().toISOString(), sessionId = '11111111-2222-4333-8444-555555555555'
  writeFileSync(join(folder, `${sessionId}.jsonl`), [
    { type: 'user', sessionId, timestamp, cwd: '/w/app', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', sessionId, timestamp, cwd: '/w/app', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 400_000, output_tokens: 100_000 } } },
  ].map(line => JSON.stringify(line)).join('\n'))
  run('plan', 'set', 'claude-max')
  const { month, plans } = JSON.parse(run('status', '--format', 'json'))
  expect(month.tools).toEqual({ claude: { cost: month.cost, calls: 1 } })
  expect(month.cost).toBeGreaterThan(1)
  expect(plans.claude.spent).toBeCloseTo(month.tools.claude.cost, 1)
})
