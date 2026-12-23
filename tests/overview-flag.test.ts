import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { DAILY_CACHE_VERSION, currentTzKey, toDateString, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { rangeOfDays, type OverviewSplit } from '../src/overview-block.js'
import { clearSessionCache } from '../src/parser.js'
import { buildMenubarPayloadForRange, getDailyCacheConfigHash, type AggregateOpts } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

const ENV_KEYS = ['HOME', 'CODEBURN_CACHE_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS', 'CODEX_HOME'] as const
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
let root = ''

function enter(): void {
  setHome(join(root, 'home'))
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'home', '.claude')
  delete process.env['CLAUDE_CONFIG_DIRS']
  delete process.env['CODEX_HOME']
}

const ago = (n: number): string => { const now = new Date(); return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)) }
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

/// A day whose session files are gone. `projects` null is a day stored before projects were.
function gone(date: string, cost: number, projects: Record<string, number> | null): DailyEntry {
  const split = projects && Object.fromEntries(Object.entries(projects).map(([name, value]) => [name, { cost: value, calls: 2, savingsUSD: 0, sessions: 1, path: `/Users/gone/${name}` }]))
  const models = { 'Opus 4.8': { calls: 4, cost, savingsUSD: 0, ...zero, inputTokens: 1000 } }, categories = { coding: { turns: 4, cost: cost / 2, savingsUSD: 0, editTurns: 2, oneShotTurns: 1 } }
  return {
    date, cost, savingsUSD: 0, calls: 4, sessions: 2, ...zero, inputTokens: 1000, editTurns: 2, oneShotTurns: 1, models, categories, carried: true, ...(split ? { projects: split } : {}),
    providers: { claude: { calls: 4, cost, savingsUSD: 0, sessions: 2, ...zero, inputTokens: 1000, editTurns: 2, oneShotTurns: 1, models, categories, ...(split ? { projects: split } : {}) } },
  }
}

async function live(name: string, id: string, at: number[], branch: string): Promise<void> {
  const dir = join(root, 'home', '.claude', 'projects', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${id}.jsonl`), at.flatMap((ms, i) => {
    const common = { sessionId: id, cwd: `/Users/gone/${name}`, gitBranch: branch }
    return [
      JSON.stringify({ ...common, type: 'user', timestamp: new Date(ms - 1000).toISOString(), message: { role: 'user', content: `fix number ${i}` } }),
      JSON.stringify({ ...common, type: 'assistant', timestamp: new Date(ms).toISOString(), message: { type: 'message', role: 'assistant', model: 'claude-opus-4-8', id: `${id}-${i}`, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 90000, output_tokens: 12000 } } }),
    ]
  }).join('\n') + '\n')
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-overview-flag-'))
  await mkdir(join(root, 'cache'), { recursive: true })
  enter()
  const cache: DailyCache = {
    version: DAILY_CACHE_VERSION, savingsConfigHash: getDailyCacheConfigHash(), tzKey: currentTzKey(), lastComputedDate: ago(1), complete: true,
    days: [gone(ago(80), 5, null), gone(ago(12), 20, null), gone(ago(10), 8, { app: 8 }), gone(ago(3), 40, null), gone(ago(2), 100, { app: 30, site: 70 })],
  }
  await writeFile(join(root, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`), JSON.stringify(cache))
  const midnight = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).getTime(), now = Date.now()
  await live('app', 'today', [Math.max(midnight + 1000, now - 600_000), Math.max(midnight + 1000, now - 300_000)], 'main')
  await loadPricing()
})
beforeEach(enter)
afterAll(async () => {
  clearSessionCache()
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
  await rm(root, { recursive: true, force: true })
})

const ask = async (period: ReturnType<typeof getDateRange>, opts: AggregateOpts = {}) => {
  clearSessionCache()
  return buildMenubarPayloadForRange(period, { optimize: false, timeline: false, ...opts })
}
const sum = (split: OverviewSplit, side?: 'before'): number => [...split.rows, ...(split.others ? [split.others] : [])].reduce((a, row) => a + ((side ? row[side] : row)?.cost ?? 0), 0)

describe('status --overview', () => {
  it.each([
    ['today', getDateRange('today'), {}, 0.01],
    ['7 days', getDateRange('week'), {}, 140],
    ['30 days', getDateRange('30days'), {}, 168],
    ['this month', getDateRange('month'), {}, 0.01],
    ['6 months', getDateRange('all'), {}, 173],
    ['lifetime', getDateRange('lifetime'), {}, 173],
    ['one past day', { range: rangeOfDays(ago(2), ago(2)), label: '' }, {}, 100],
    ['own dates', { range: rangeOfDays(ago(12), ago(3)), label: '' }, {}, 68],
    ['one tool', getDateRange('30days'), { provider: 'claude' }, 168],
    ['a tool with nothing', getDateRange('30days'), { provider: 'codex' }, 0],
    ['one project', getDateRange('30days'), { project: ['app'] }, 38],
    ['without a project', getDateRange('30days'), { exclude: ['app'] }, 70],
    ['one project of one tool', getDateRange('week'), { provider: 'claude', project: ['app'] }, 30],
  ] as const)('adds up to the headline: %s', async (_, period, opts, least) => {
    const { overview, current } = await ask(period, { ...opts, overview: true } as AggregateOpts)
    expect(current.cost).toBeGreaterThanOrEqual(least)
    expect(overview!.total.cost).toBeCloseTo(current.cost, 6)
    expect(overview!.total.tokens).toBe(current.inputTokens + current.outputTokens + current.cacheReadTokens! + current.cacheWriteTokens!)
    expect(overview!.total.calls).toBe(current.calls)
    expect(overview!.total.sessions).toBe(current.sessions)
    for (const [name, split] of Object.entries(overview!.splits)) {
      expect(sum(split), name).toBeCloseTo(current.cost, 2)
      if (overview!.before) expect(sum(split, 'before'), `${name} before`).toBeCloseTo(overview!.before.cost, 2)
    }
  })

  it('says how much has no project, and names the projects as the list beside it does', async () => {
    const { overview, current } = await ask(getDateRange('week'), { overview: true })
    const rows = overview!.splits.project.rows
    expect(rows.find(row => row.name === null)?.cost).toBe(40)
    expect(rows.filter(row => row.name).map(row => [row.name, row.key])).toEqual(current.topProjects.map(p => [p.name, p.id]))
    expect(rows.map(row => row.name)).toEqual(['site', 'app', null])
    expect(overview!.before!.cost).toBe(28)
    expect(rows.find(row => row.name === 'app')?.before?.cost).toBe(8)
  })

  it('gives the earlier period the same total as asking for it', async () => {
    const { overview } = await ask(getDateRange('week'), { overview: true })
    const { from, to } = overview!.before!
    const { current } = await ask({ range: rangeOfDays(from, to), label: '' })
    expect(overview!.before).toMatchObject({ cost: current.cost, calls: current.calls, sessions: current.sessions })
  })

  it('compares a project with the time before it by what the machine has seen, not the project', async () => {
    const { overview } = await ask({ range: rangeOfDays(ago(9), ago(8)), label: '' }, { overview: true, project: ['app'] })
    expect(overview!.firstDay).toBe(ago(80))
    expect(overview!.before!.cost).toBe(8)
  })

  it('leaves everything else in the answer as it is', async () => {
    const steady = (payload: Awaited<ReturnType<typeof ask>>): string => JSON.stringify({ ...payload, generated: '', overview: undefined }).replace(/"idleSeconds":\d+/g, '')
    const plain = await ask(getDateRange('30days')), full = await ask(getDateRange('30days'), { overview: true })
    expect('overview' in plain).toBe(false)
    expect(full.overview).toBeDefined()
    expect(steady(full)).toBe(steady(plain))
  })
})
