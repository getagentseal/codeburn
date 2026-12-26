import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

import { getDateRange } from '../src/cli-date.js'
import { DAILY_CACHE_VERSION, currentTzKey, toDateString, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { rangeOfDays } from '../src/overview-block.js'
import { clearSessionCache } from '../src/parser.js'
import { buildMenubarPayloadForRange, getDailyCacheConfigHash, type AggregateOpts } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

let root = ''
const ago = (n: number): string => { const now = new Date(); return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)) }
const local = (day: string, time: string): number => new Date(`${day}T${time}`).getTime()
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

/// A day whose session files are gone. A project without a path is one stored before paths were.
function gone(date: string, cost: number, name = 'app', path?: string): DailyEntry {
  const models = { 'Opus 4.8': { calls: 1, cost, savingsUSD: 0, ...zero } }, categories = { coding: { turns: 1, cost, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } }
  const projects = { [name]: { cost, calls: 1, savingsUSD: 0, sessions: 1, ...(path ? { path } : {}) } }
  const slice = { calls: 1, cost, savingsUSD: 0, sessions: 1, ...zero, editTurns: 0, oneShotTurns: 0, models, categories, projects }
  return { date, ...slice, carried: true, providers: { claude: slice } }
}

async function store(days: DailyEntry[]): Promise<void> {
  const cache: DailyCache = {
    version: DAILY_CACHE_VERSION, savingsConfigHash: getDailyCacheConfigHash(), tzKey: currentTzKey(), lastComputedDate: ago(1), complete: true,
    days: days.sort((a, b) => a.date.localeCompare(b.date)),
  }
  await writeFile(join(root, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`), JSON.stringify(cache))
}

async function live(id: string, prompts: Array<{ asked: number; answered: number; text?: string }>, config = '.claude', cwd = '/w/app'): Promise<void> {
  const dir = join(root, 'home', config, 'projects', cwd.slice(1).replaceAll('/', '-'))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${id}.jsonl`), prompts.flatMap(({ asked, answered, text }, i) => [
    JSON.stringify({ sessionId: id, cwd, type: 'user', timestamp: new Date(asked).toISOString(), message: { role: 'user', content: text ?? 'fix it' } }),
    JSON.stringify({ sessionId: id, cwd, type: 'assistant', timestamp: new Date(answered).toISOString(), message: { type: 'message', role: 'assistant', model: 'claude-opus-4-8', id: `${id}-${i}`, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 90000, output_tokens: 12000 } } }),
  ]).join('\n') + '\n')
}

const ask = async (period: ReturnType<typeof getDateRange>, opts: AggregateOpts = {}) => {
  clearSessionCache()
  const payload = await buildMenubarPayloadForRange(period, Object.defineProperties({ optimize: false, timeline: false, overview: true }, Object.getOwnPropertyDescriptors(opts)))
  return { ...payload, overview: payload.overview! }
}
const days = (from: number, to: number) => ({ range: rangeOfDays(ago(from), ago(to)), label: '' })

beforeAll(async () => { await loadPricing() })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-overview-edges-'))
  await mkdir(join(root, 'cache'), { recursive: true })
  await mkdir(join(root, 'home', '.claude', 'projects'), { recursive: true })
  setHome(join(root, 'home'))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'home', '.claude'))
  vi.stubEnv('CLAUDE_CONFIG_DIRS', undefined)
  vi.stubEnv('CODEX_HOME', undefined)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  clearSessionCache()
  await rm(root, { recursive: true, force: true })
})

describe('status --overview at the edges', () => {
  it('names and joins projects as the list beside it does, whatever the time before held', async () => {
    await store([gone(ago(2), 10, 'app', '/w/one/app'), gone(ago(3), 5, 'app'), gone(ago(10), 4, 'app', '/w/two/app'), gone(ago(30), 1)])
    const { overview, current } = await ask(getDateRange('week'))
    expect(current.topProjects.map(p => [p.name, p.cost])).toEqual([['app', 15]])
    expect(overview.splits.project.rows).toEqual([{ name: 'app', key: '/w/one/app', cost: 15 }, expect.objectContaining({ key: '/w/two/app', cost: 0, before: { cost: 4 } })])
  })

  it('tells two projects of one name apart, everywhere the same way', async () => {
    await store([gone(ago(2), 10, 'app', '/w/one/app'), gone(ago(3), 5, 'app', '/v/one/app'), gone(ago(10), 4, 'app', '/u/one/app'), gone(ago(30), 1)])
    const at = local(ago(1), '10:00')
    await live('mine', [{ asked: at, answered: at }], '.claude', '/w/one/app')
    await live('theirs', [{ asked: at, answered: at }], '.claude', '/v/one/app')
    const { overview } = await ask(getDateRange('week'))
    expect(overview.splits.project.rows.map(row => [row.name, row.key])).toEqual([['w/one/app', '/w/one/app'], ['v/one/app', '/v/one/app'], ['u/one/app', '/u/one/app']])
    expect([...overview.flow.projects].sort()).toEqual(['v/one/app', 'w/one/app'])
    expect([...overview.sessions.projects].sort()).toEqual(['v/one/app', 'w/one/app'])
  })

  it('reads one Claude folder whose prompt began before the period', async () => {
    await store([])
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
    vi.stubEnv('CLAUDE_CONFIG_DIRS', [join(root, 'home', '.claude'), join(root, 'home', 'work')].join(delimiter))
    const first = toDateString(getDateRange('week').range.start), start = local(first, '00:00:20')
    await live('night', [{ asked: start - 60_000, answered: start }], 'work')
    await live('other', [{ asked: start, answered: start }])
    const { claudeConfigs } = await ask(getDateRange('week'))
    const claudeConfigSourceId = claudeConfigs!.options.find(option => option.path.endsWith('work'))!.id
    for (const period of [getDateRange('week'), { range: rangeOfDays(first, first), label: '' }]) {
      const { overview, current } = await ask(period, { claudeConfigSourceId })
      expect(current.cost).toBeGreaterThan(0)
      expect(overview.total.cost).toBe(current.cost)
      expect(overview.splits.work.rows.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(current.cost, 6)
    }
  })

  it('knows of days more than a year back', async () => {
    await store([gone(ago(500), 10), gone(ago(420), 7), gone(ago(2), 1)])
    expect((await ask(days(410, 391))).overview).toMatchObject({ firstDay: ago(500), before: { cost: 7 } })
  })

  it('calls a session the same on its second day', async () => {
    await store([])
    await live('two-days', [{ asked: local(ago(3), '10:00:00'), answered: local(ago(3), '10:01:00'), text: 'Build the login page' }, { asked: local(ago(1), '10:00:00'), answered: local(ago(1), '10:01:00'), text: 'yes' }])
    expect((await ask(days(1, 1))).overview.sessions.list.map(session => session[9])).toEqual(['Build the login page'])
  })

  it('names sessions of other tools the same way', async () => {
    await store([])
    vi.stubEnv('CODEX_HOME', join(root, 'codex'))
    const dir = join(root, 'codex', 'sessions', '2026', '12', '01'), entry = (day: string, time: string, type: string, payload: object) => JSON.stringify({ type, timestamp: new Date(local(day, time)).toISOString(), payload })
    await mkdir(dir, { recursive: true })
    const prompt = (day: string, text: string, total: number) => [
      entry(day, '10:00:00', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
      entry(day, '10:01:00', 'event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 50_000, output_tokens: 9_000, total_tokens: 59_000 }, total_token_usage: { input_tokens: 50_000 * total, output_tokens: 9_000 * total, total_tokens: 59_000 * total } } }),
    ]
    await writeFile(join(dir, 'rollout-a.jsonl'), [
      entry(ago(3), '09:59:00', 'session_meta', { session_id: 'codex-a', cwd: '/w/app', originator: 'codex_cli_rs', model: 'gpt-5.2-codex' }),
      ...prompt(ago(3), 'Move the parser', 1), ...prompt(ago(1), 'go on', 2),
    ].join('\n') + '\n')
    // Codex's folder is read once, when its module is first loaded.
    vi.resetModules()
    await (await import('../src/models.js')).loadPricing()
    const { buildMenubarPayloadForRange: build } = await import('../src/usage-aggregator.js')
    const { overview } = await build(days(1, 1), { optimize: false, timeline: false, overview: true })
    expect(overview!.sessions.list.map(session => session[9])).toEqual(['Move the parser'])
  })

  it('does not count today twice when midnight passes between the reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 22, 23, 59, 58))
    await store([gone(ago(1), 3)])
    await live('s1', [{ asked: local(ago(0), '10:00:00'), answered: local(ago(0), '10:01:00') }])
    const { overview, current } = await ask(getDateRange('today'), { get overview() { vi.setSystemTime(new Date(2026, 11, 23, 0, 0, 1)); return true } })
    expect(overview.hours.cells.reduce((sum, cell) => sum + cell[2], 0)).toBeCloseTo(current.cost, 6)
    expect(overview.hours.missing).toBe(3)
  })
})
