import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

import { getDateRange } from '../src/cli-date.js'
import { DAILY_CACHE_VERSION, currentTzKey, loadDailyCache, toDateString, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { holdHistory } from '../src/held-history.js'
import { loadPricing } from '../src/models.js'
import { rangeOfDays, type OverviewBlock, type OverviewSplit } from '../src/overview-block.js'
import { clearSessionCache, filterProjectsByDateRange, parseAllSessions, withColdFirstPaintFloor } from '../src/parser.js'
import { buildMenubarPayloadForRange, getDailyCacheConfigHash, type AggregateOpts } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

type Period = ReturnType<typeof getDateRange>
type Call = { at: number; model?: string }
type Prompt = { asked: number; calls: Call[]; cwd?: string; branch?: string }
const CALL = 0.75 // what one call of `live` costs on Opus 4.8

let root = ''
const ago = (n: number): string => { const now = new Date(); return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)) }
const local = (day: string, time: string): number => new Date(`${day}T${time}`).getTime()
const days = (from: number, to: number): Period => ({ range: rangeOfDays(ago(from), ago(to)), label: '' })
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

/// A day whose session files are gone, as [tool, model, cost] of each tool used on it.
function gone(date: string, tools: Array<[string, string, number]>, o: { project?: string; work?: Record<string, number> } = {}): DailyEntry {
  const name = o.project ?? 'app'
  const slice = (cost: number, models: Array<[string, number]>, work: Record<string, number>) => ({
    calls: 1, cost, savingsUSD: 0, sessions: 1, ...zero, editTurns: 0, oneShotTurns: 0,
    models: Object.fromEntries(models.map(([model, c]) => [model, { calls: 1, cost: c, savingsUSD: 0, ...zero }])),
    categories: Object.fromEntries(Object.entries(work).map(([kind, c]) => [kind, { turns: 1, cost: c, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }])),
    projects: { [name]: { cost, calls: 1, savingsUSD: 0, sessions: 1, path: `/w/${name}` } },
  })
  const cost = tools.reduce((a, tool) => a + tool[2], 0)
  return {
    date, ...slice(cost, tools.map(([, model, c]) => [model, c]), o.work ?? { coding: cost }), carried: true,
    providers: Object.fromEntries(tools.map(([tool, model, c]) => [tool, slice(c, [[model, c]], tools.length === 1 && o.work ? o.work : { coding: c })])),
  }
}

async function store(stored: DailyEntry[], lastComputedDate = ago(1)): Promise<void> {
  const cache: DailyCache = { version: DAILY_CACHE_VERSION, savingsConfigHash: getDailyCacheConfigHash(), tzKey: currentTzKey(), lastComputedDate, complete: true, days: stored.sort((a, b) => a.date.localeCompare(b.date)) }
  await writeFile(join(root, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`), JSON.stringify(cache))
}

async function live(id: string, prompts: Prompt[], o: { project?: string; config?: string } = {}): Promise<string> {
  const name = o.project ?? 'app', dir = join(root, 'home', o.config ?? '.claude', 'projects', name), file = join(dir, `${id}.jsonl`)
  let n = 0
  await mkdir(dir, { recursive: true })
  await writeFile(file, prompts.flatMap(({ asked, calls, cwd, branch }) => {
    const common = { sessionId: id, cwd: cwd ?? `/w/${name}`, ...(branch ? { gitBranch: branch } : {}) }
    return [
      JSON.stringify({ ...common, type: 'user', timestamp: new Date(asked).toISOString(), message: { role: 'user', content: 'fix it' } }),
      ...calls.map(({ at, model }) => JSON.stringify({ ...common, type: 'assistant', timestamp: new Date(at).toISOString(), message: { type: 'message', role: 'assistant', model: model ?? 'claude-opus-4-8', id: `${id}-${n++}`, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 90000, output_tokens: 12000 } } })),
    ]
  }).join('\n') + '\n')
  return file
}
const one = (day: string, time: string, model?: string): Prompt => ({ asked: local(day, time) - 1000, calls: [{ at: local(day, time), model }] })

const ask = async (period: Period, opts: AggregateOpts = {}) => {
  clearSessionCache()
  return buildMenubarPayloadForRange(period, { optimize: false, timeline: false, ...opts })
}

const sum = (split: OverviewSplit, side?: 'before' | 'recent'): number => [...split.rows, ...(split.others ? [split.others] : [])].reduce((a, row) => a + ((side ? row[side] : row)?.cost ?? 0), 0)
function expectWhole(block: OverviewBlock, headline: number, name: string): void {
  expect(block.total.cost, name).toBeCloseTo(headline, 6)
  for (const [split, { rows, cells }] of Object.entries(block.splits)) {
    expect(sum(block.splits[split as keyof OverviewBlock['splits']]), `${name}, ${split}`).toBeCloseTo(headline, 2)
    expect(cells.reduce((a, cell) => a + cell[2], 0) + (block.unplaced?.cost ?? 0), `${name}, ${split} over time`).toBeCloseTo(headline, 2)
    expect(rows.filter(row => row.cost < 0), `${name}, ${split}`).toEqual([])
    if (block.before) expect(sum(block.splits[split as keyof OverviewBlock['splits']], 'before'), `${name}, ${split} before`).toBeCloseTo(block.before.cost, 2)
  }
}
/// The earlier period is what asking for it with the same filters gives.
async function expectEarlier({ before, recent }: OverviewBlock, opts: AggregateOpts, name: string): Promise<void> {
  if (!before || before.until || recent) return
  const { current } = await ask({ range: rangeOfDays(before.from, before.to), label: '' }, opts)
  expect([before.cost, before.calls], `${name}, before`).toEqual([expect.closeTo(current.cost, 6), current.calls])
}

const PERIODS: Array<[string, () => Period]> = [
  ['today', () => getDateRange('today')], ['7 days', () => getDateRange('week')], ['30 days', () => getDateRange('30days')], ['this month', () => getDateRange('month')],
  ['6 months', () => getDateRange('all')], ['lifetime', () => getDateRange('lifetime')], ['yesterday', () => days(1, 1)], ['the day before', () => days(2, 2)],
  ['two days', () => days(2, 1)], ['own dates', () => days(12, 1)], ['since 2000', () => ({ range: rangeOfDays('2000-01-01', ago(0)), label: '' })],
]

beforeAll(async () => { await loadPricing() })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-overview-periods-'))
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

describe('status --overview in every period', () => {
  const work = async (config?: string): Promise<void> => {
    await live('several', [
      { ...one(ago(2), '09:01:00'), branch: 'main' }, { ...one(ago(2), '09:02:00', 'claude-sonnet-5'), branch: 'main' },
      { ...one(ago(2), '11:01:00', 'claude-haiku-5-5'), branch: 'fix/login' }, { ...one(ago(2), '12:01:00'), branch: 'fix/login', cwd: '/w/site' },
    ], { config })
    await live('night', [{ asked: local(ago(2), '23:50:00'), calls: [{ at: local(ago(2), '23:55:00') }, { at: local(ago(1), '00:20:00') }, { at: local(ago(1), '00:40:00') }] }], { config })
    await live('unpriced', [one(ago(1), '15:01:00', 'mystery-model-9')], { project: 'site', config })
    await live('today', [one(ago(0), '00:00:01')], { config })
  }

  it.each([
    ['everything', {}], ['one tool', { provider: 'claude' }], ['another tool', { provider: 'codex' }], ['one project', { project: ['app'] }], ['without a project', { exclude: ['app'] }], ['one project of one tool', { provider: 'claude', project: ['site'] }],
  ] as Array<[string, AggregateOpts]>)('adds up and says the same as the lists beside it: %s', async (_, opts) => {
    await store([
      gone(ago(200), [['claude', 'Opus 4.8', 4], ['codex', 'GPT-5.5', 5]]), gone(ago(80), [['claude', 'Opus 4.8', 5]]), gone(ago(40), [['codex', 'GPT-5.5', 11]], { project: 'site' }),
      gone(ago(12), [['claude', 'Opus 4.8', 20]], { work: { coding: 12, testing: 8 } }), gone(ago(10), [['claude', 'Opus 4.8', 3], ['codex', 'GPT-5.5', 5]], { project: 'site' }),
    ])
    await work()
    for (const [name, period] of PERIODS) {
      const { overview, current } = await ask(period(), { ...opts, overview: true })
      expectWhole(overview!, current.cost, name)
      await expectEarlier(overview!, opts, name)
      const same = (split: OverviewSplit, list: Array<[string, number]>): void => {
        const costs = (rows: Array<[string, number]>) => Object.fromEntries(rows.filter(row => row[1] >= 0.005).map(([key, cost]) => [key, expect.closeTo(cost, 2)]))
        expect(Object.fromEntries(split.rows.filter(row => row.name !== null && row.cost >= 0.005).map(row => [row.key ?? row.name, row.cost])), name).toEqual(costs(list))
      }
      same(overview!.splits.project, current.topProjects.map(p => [p.id, p.cost]))
      if (opts.project || opts.exclude) {
        // A stored day does not say which model a project used, so only its sessions can.
        const named = overview!.splits.model.rows.filter(row => row.name !== null)
        if (name === 'two days') expect(named.map(row => [row.name, row.tokens! > 0])).toContainEqual(['Opus 4.8', true])
        continue
      }
      same(overview!.splits.model, current.topModels.map(m => [m.name, m.cost]))
      same(overview!.splits.tool, Object.entries(current.providers))
    }
  })

  it('adds up for one Claude account, and compares it with itself', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
    vi.stubEnv('CLAUDE_CONFIG_DIRS', [join(root, 'home', '.claude'), join(root, 'home', 'work')].join(delimiter))
    await store([gone(ago(80), [['claude', 'Opus 4.8', 5]]), gone(ago(12), [['claude', 'Opus 4.8', 20]])])
    await work('work')
    await live('older', [one(ago(9), '10:01:00'), one(ago(9), '10:02:00')], { config: 'work' })
    await live('mine', [one(ago(9), '09:01:00'), one(ago(2), '09:01:00')])
    const { claudeConfigs } = await ask(getDateRange('week'))
    const claudeConfigSourceId = claudeConfigs!.options.find(option => option.path.endsWith('work'))!.id
    for (const [name, period] of PERIODS) {
      const { overview, current } = await ask(period(), { claudeConfigSourceId, overview: true })
      expectWhole(overview!, current.cost, name)
      await expectEarlier(overview!, { claudeConfigSourceId }, name)
    }
    // The account is known from its oldest session on.
    expect((await ask(getDateRange('week'), { claudeConfigSourceId, overview: true })).overview).toMatchObject({ firstDay: ago(9), before: null })
    await live('oldest', [one(ago(35), '10:01:00')], { config: 'work' })
    // Days whose files are gone do not say whose they were.
    expect((await ask(getDateRange('week'), { claudeConfigSourceId, overview: true })).overview).toMatchObject({ firstDay: ago(35), before: null })
    await store([gone(ago(80), [['claude', 'Opus 4.8', 5]]), gone(ago(17), [['claude', 'Opus 4.8', 20]])])
    const { overview } = await ask(getDateRange('week'), { claudeConfigSourceId, overview: true })
    expect(overview).toMatchObject({ firstDay: ago(35), before: { cost: 2 * CALL } })
    expect(Object.values(overview!.splits).flatMap(split => split.rows).filter(row => row.isNew)).toEqual([])
  })

  it.each([['everything', {}, 4], ['one project', { project: ['app'] }, 4], ['the gateway alone', { provider: 'vercel-gateway' }, 40]] as Array<[string, AggregateOpts, number]>)('leaves out of the tools what is left out of the total: %s', async (name, opts, cost) => {
    await store([gone(ago(3), [['claude', 'Opus 4.8', 4], ['vercel-gateway', 'GPT-5.5', 40]]), gone(ago(10), [['claude', 'Opus 4.8', 3], ['vercel-gateway', 'GPT-5.5', 30]])])
    const { overview, current } = await ask(getDateRange('week'), { ...opts, overview: true })
    expectWhole(overview!, current.cost, name)
    expect(overview!.splits.tool.rows.map(row => row.cost)).toEqual([cost])
  })

  it.each([
    ['go back', '2026-11-01', ['2026-11-01T07:30:00Z', '2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z', '2026-11-02T07:45:00Z'], [[0, CALL], [1, 2 * CALL], [23, CALL]]],
    ['go forward', '2026-03-08', ['2026-03-08T09:30:00Z', '2026-03-08T10:30:00Z', '2026-03-09T06:30:00Z'], [[1, CALL], [3, CALL], [23, CALL]]],
  ])('knows the hours of the day the clocks %s', async (_, day, at, hours) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    await store([], '2026-02-01')
    await live('clocks', at.map(iso => ({ asked: Date.parse(iso) - 1000, calls: [{ at: Date.parse(iso) }] })))
    const { overview, current } = await ask({ range: rangeOfDays(day, day), label: '' }, { overview: true })
    expect(overview!.splits.model.cells.map(cell => [cell[0], cell[2]])).toEqual(hours)
    expectWhole(overview!, current.cost, day)
  })
})

describe('status --overview against the time before', () => {
  const noon = (): void => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 22, 12, 30))
  }

  it('holds a day that is still running against the same hours of the day before', async () => {
    noon()
    await store([gone(ago(5), [['claude', 'Opus 4.8', 1]])], ago(2))
    await live('now', [one(ago(0), '09:00:00')])
    await live('then', [one(ago(1), '08:00:00'), one(ago(1), '12:29:00'), one(ago(1), '12:31:00', 'claude-sonnet-5'), one(ago(1), '22:00:00')])
    await live('night', [{ asked: local(ago(2), '23:50:00'), calls: [{ at: local(ago(2), '23:55:00') }, { at: local(ago(1), '00:20:00') }] }])
    const { overview, current } = await ask(getDateRange('today'), { overview: true })
    expect(overview!.before).toMatchObject({ from: ago(1), to: ago(1), until: '12:30', cost: 3 * CALL, calls: 3, sessions: 2 })
    expectWhole(overview!, current.cost, 'today')
    expect(overview!.splits.model.rows).toEqual([expect.objectContaining({ cost: CALL, before: expect.objectContaining({ cost: 3 * CALL }) })])
    const whole = (await ask(days(1, 1), { overview: true })).overview!
    expect(whole.total.cost).toBeGreaterThan(4 * CALL)
    expect(whole.before).toMatchObject({ cost: CALL })
    expect(whole.before).not.toHaveProperty('until')
  })

  it('holds this month against the last one, and 7 days that begin with the month against the 7 before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 8, 12))
    await store([gone('2026-10-01', [['claude', 'Opus 4.8', 1]]), gone('2026-11-02', [['claude', 'Opus 4.8', 100]]), gone('2026-11-24', [['claude', 'Opus 4.8', 70]]), gone('2026-12-03', [['claude', 'Opus 4.8', 20]])])
    expect((await ask(getDateRange('week'), { overview: true })).overview!.before).toMatchObject({ from: '2026-11-23', to: '2026-11-30', cost: 70 })
    expect((await ask(getDateRange('month'), { overview: 'month' })).overview!.before).toMatchObject({ from: '2026-11-01', to: '2026-11-08', cost: 100 })
  })

  it('compares a project with nothing over days that never stored projects', async () => {
    const without = gone(ago(9), [['claude', 'Opus 4.8', 300]])
    delete without.projects
    for (const slice of Object.values(without.providers)) delete slice.projects
    const days = [gone(ago(60), [['claude', 'Opus 4.8', 1]]), gone(ago(12), [['claude', 'Opus 4.8', 2]]), gone(ago(3), [['claude', 'Opus 4.8', 100]])]
    await store(days)
    for (const opts of [{}, { provider: 'claude' }]) expect((await ask(getDateRange('week'), { ...opts, project: ['app'], overview: true })).overview!.before).toMatchObject({ cost: 2 })
    await store([...days, without])
    for (const opts of [{}, { provider: 'claude' }]) expect((await ask(getDateRange('week'), { ...opts, project: ['app'], overview: true })).overview!.before).toBeNull()
    expect((await ask(getDateRange('week'), { overview: true })).overview!.before).toMatchObject({ cost: 302 })
  })

  it('knows no day from a broken clock', async () => {
    await store([gone('1970-01-01', [['claude', 'Opus 4.8', 1]]), gone('2018-01-01', [['claude', 'Opus 4.8', 1]]), gone(ago(3), [['claude', 'Opus 4.8', 5]])])
    expect((await ask(getDateRange('lifetime'), { overview: true })).overview).toMatchObject({ firstDay: ago(3), before: null })
  })

  it('says nothing about yesterday so far once its sessions are gone', async () => {
    noon()
    await store([gone(ago(5), [['claude', 'Opus 4.8', 1]]), gone(ago(1), [['claude', 'Opus 4.8', 9]])])
    await live('now', [one(ago(0), '09:00:00')])
    expect((await ask(getDateRange('today'), { overview: true })).overview!.before).toBeNull()
  })

  it('compares with a day before on which nothing happened', async () => {
    noon()
    await store([gone(ago(5), [['claude', 'Opus 4.8', 1]])])
    await live('now', [one(ago(0), '09:00:00')])
    expect((await ask(getDateRange('today'), { overview: true })).overview!.before).toMatchObject({ cost: 0, until: '12:30' })
  })

  it('waits for no older day that a process still reads', async () => {
    const day = (n: number) => gone(ago(n), [['claude', 'claude-opus-4-8', n]])
    await store([1, 2, 8, 9, 40].map(day))
    const asked: Date[] = [], begin = local(ago(7), '00:00'), dailyCache = await loadDailyCache()
    const read = (from: number) => holdHistory({
      sessions: async range => { asked.push(range!.start); return [] }, dailyCache: async () => dailyCache, covers: since => since !== undefined && since.getTime() >= from,
      hydration: () => ({ complete: true, deferredForFirstPaint: false }), standsBack: () => false,
    })
    try {
      read(begin)
      expect((await ask(days(6, 0), { overview: true })).overview!.before).toBeNull()
      expect(asked.every(start => start.getTime() >= begin)).toBe(true)
      read(0)
      expect((await ask(days(6, 0), { overview: true })).overview!.before!.cost).toBeCloseTo(17, 6)
    } finally { holdHistory(null) }
  })

  it('shows today before the days around it are read', async () => {
    noon()
    await store([gone(ago(9), [['claude', 'Opus 4.8', 1]])])
    await live('now', [one(ago(0), '09:00:00'), one(ago(1), '09:00:00'), one(ago(3), '09:00:00')])
    const sessions = await parseAllSessions(getDateRange('lifetime').range, 'all'), dailyCache = await loadDailyCache(), asked: Date[] = []
    const read = (from: number) => holdHistory({
      sessions: async range => { asked.push(range!.start); return filterProjectsByDateRange(sessions, range!) }, dailyCache: async () => dailyCache,
      covers: since => since !== undefined && since.getTime() >= from, hydration: () => ({ complete: true, deferredForFirstPaint: false }), standsBack: () => false,
    })
    try {
      const { range } = getDateRange('today'), today = async () => (await ask({ range, label: '' }, { overview: true })).overview!
      read(range.start.getTime())
      expect(await today()).toMatchObject({ total: { cost: CALL }, before: null, hours: { days: [ago(0)] } })
      expect(asked.every(start => start >= range.start)).toBe(true)
      read(0)
      expect(await today()).toMatchObject({ total: { cost: CALL }, before: { cost: CALL, until: '12:30' }, hours: { days: [6, 5, 4, 3, 2, 1, 0].map(ago) } })
    } finally { holdHistory(null) }
  })

  it('compares with nothing while older files are still being read', async () => {
    const stamp = async (file: Promise<string>, day: string): Promise<void> => { const at = local(day, '23:00:00') / 1000; await utimes(await file, at, at) }
    await stamp(live('before', [one(ago(12), '10:00:00'), one(ago(12), '11:00:00')]), ago(12))
    await stamp(live('long', [one(ago(21), '10:00:00'), one(ago(1), '10:00:00')]), ago(1))
    vi.stubEnv('CODEBURN_SERVE_HYDRATION', '1')
    clearSessionCache()
    const period = getDateRange('week'), read = () => buildMenubarPayloadForRange(period, { optimize: false, timeline: false, overview: true })
    const { result, deferredFiles } = await withColdFirstPaintFloor(period.range.start, read)
    expect(deferredFiles).toBeGreaterThan(0)
    expect(result.overview).toMatchObject({ firstDay: null, before: null })
    expect((await ask(period, { overview: true })).overview).toMatchObject({ firstDay: ago(21), before: { cost: 2 * CALL } })
  })
})
