import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { DailyEntry } from '../src/daily-cache.js'
import type { ProjectSummary } from '../src/types.js'
import { costByTool } from '../src/usage-aggregator.js'

vi.setConfig({ testTimeout: 120_000 })

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'cost-by-tool-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_CACHE_DIR: join(home, 'cache'), TMPDIR: home, TEMP: home, TMP: home },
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
