import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { buildBranchSpendReport } from '../src/branch-spend.js'
import type { BreakdownBlock } from '../src/breakdown-block.js'
import { getDateRange } from '../src/cli-date.js'
import { DAILY_CACHE_VERSION, currentTzKey, toDateString, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { loadPricing, setLocalModelSavings, setPriceOverrides } from '../src/models.js'
import { aggregateModels } from '../src/models-report.js'
import { rangeOfDays } from '../src/overview-block.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { buildMenubarPayloadForRange, getDailyCacheConfigHash, type AggregateOpts } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

const ENV_KEYS = ['HOME', 'CODEBURN_CACHE_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS', 'CODEX_HOME'] as const
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
let root = ''
const ago = (n: number): string => { const now = new Date(); return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)) }
const at = (day: string, time: string): number => new Date(`${day}T${time}`).getTime()
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

type Use = { name: string; input?: Record<string, unknown> }
type Prompt = { at: number; model?: string; uses?: Use[]; cwd?: string; branch?: string; calls?: number; tokens?: number }

async function live(id: string, prompts: Prompt[], o: { config?: string; project?: string; title?: string; helper?: { of: string; type: string } } = {}): Promise<void> {
  const name = o.project ?? 'app', base = join(root, 'home', o.config ?? '.claude', 'projects', `-w-${name}`)
  const dir = o.helper ? join(base, o.helper.of, 'subagents') : base
  await mkdir(dir, { recursive: true })
  const sessionId = o.helper?.of ?? id
  await writeFile(join(dir, `${o.helper ? `agent-${id}` : id}.jsonl`), [
    ...(o.title ? [JSON.stringify({ type: 'ai-title', aiTitle: o.title, sessionId })] : []),
    ...prompts.flatMap((prompt, i) => {
      const common = { sessionId, cwd: prompt.cwd ?? `/w/${name}`, ...(prompt.branch ? { gitBranch: prompt.branch } : {}), ...(o.helper ? { isSidechain: true, agentId: id } : {}) }
      return [
        JSON.stringify({ ...common, type: 'user', timestamp: new Date(prompt.at - 1000).toISOString(), message: { role: 'user', content: `fix number ${i}` } }),
        ...Array.from({ length: prompt.calls ?? 1 }, (_, n) => JSON.stringify({ ...common, type: 'assistant', timestamp: new Date(prompt.at + n * 1000).toISOString(), message: {
          type: 'message', role: 'assistant', model: prompt.model ?? 'claude-opus-4-8', id: `${id}-${i}-${n}`,
          content: [{ type: 'text', text: 'ok' }, ...(n ? [] : prompt.uses ?? []).map((use, k) => ({ type: 'tool_use', id: `t-${id}-${i}-${k}`, name: use.name, input: use.input ?? {} }))],
          usage: { input_tokens: prompt.tokens ?? 90000, output_tokens: prompt.tokens ? 0 : 12000 },
        } })),
      ]
    }),
  ].join('\n') + '\n')
  if (o.helper) await writeFile(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: o.helper.type }))
}

/// A day whose session files are gone.
function gone(date: string, cost: number, projects: Record<string, number>): DailyEntry {
  const split = Object.fromEntries(Object.entries(projects).map(([path, value]) => [path.split('/').pop()!, { cost: value, calls: 2, savingsUSD: 0, sessions: 1, path }]))
  const models = { 'Opus 4.8': { calls: 4, cost, savingsUSD: 0, ...zero, inputTokens: 1000 } }, categories = { coding: { turns: 4, cost, savingsUSD: 0, editTurns: 2, oneShotTurns: 1 } }
  const slice = { calls: 4, cost, savingsUSD: 0, sessions: 2, ...zero, inputTokens: 1000, editTurns: 2, oneShotTurns: 1, models, categories, projects: split }
  return { date, ...slice, carried: true, providers: { claude: slice } }
}

function enter(): void {
  setHome(join(root, 'home'))
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'home', '.claude')
  delete process.env['CLAUDE_CONFIG_DIRS']
  delete process.env['CODEX_HOME']
}
beforeAll(async () => { await loadPricing() })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-breakdown-'))
  await mkdir(join(root, 'cache'), { recursive: true })
  await mkdir(join(root, 'home', '.claude', 'projects'), { recursive: true })
  enter()
})
afterAll(async () => {
  clearSessionCache()
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
  await rm(root, { recursive: true, force: true })
})

const store = (days: DailyEntry[]): Promise<void> => writeFile(join(root, 'cache', `daily-cache.v${DAILY_CACHE_VERSION}.json`), JSON.stringify({
  version: DAILY_CACHE_VERSION, savingsConfigHash: getDailyCacheConfigHash(), tzKey: currentTzKey(), lastComputedDate: ago(1), complete: true, days,
} satisfies DailyCache))
const ask = async (period = getDateRange('week'), opts: AggregateOpts = {}) => {
  clearSessionCache()
  const payload = await buildMenubarPayloadForRange(period, { optimize: false, timeline: false, overview: true, breakdown: true, ...opts })
  return { payload, block: payload.overview!, down: payload.overview!.breakdown! }
}
const named = (down: BreakdownBlock, pairs: Array<[number, number]> | undefined): Array<[string | undefined, number]> => (pairs ?? []).map(([index, value]) => [down.names[index], value])
const CALL = 0.75 // 90,000 tokens in and 12,000 out on Opus 4.8

describe('status --overview --breakdown', () => {
  it('leaves the answer without it as it is', async () => {
    await live('a', [{ at: at(ago(1), '10:00') }])
    const { payload } = await ask(), { payload: plain } = await ask(undefined, { breakdown: false })
    expect(plain.overview).not.toHaveProperty('breakdown')
    const steady = (all: typeof payload): string => JSON.stringify({ ...all, generated: '', overview: { ...all.overview, breakdown: undefined } }).replace(/"idleSeconds":\d+/g, '')
    expect(steady(payload)).toBe(steady(plain))
  })

  it('adds up to the headline in every split, with days whose sessions are gone', async () => {
    await store([gone(ago(3), 40, { '/w/app': 30, '/w/site': 10 })])
    await live('a', [{ at: at(ago(1), '10:00'), branch: 'main' }, { at: at(ago(1), '11:00'), branch: 'fix', model: 'claude-sonnet-4-5' }])
    await live('b', [{ at: at(ago(0), '00:00') + 60_000 }], { project: 'site' })
    const { payload, block, down } = await ask()
    for (const [by, split] of Object.entries(down.splits)) {
      expect(split.rows.reduce((a, row) => a + row.cost, 0), by).toBeCloseTo(payload.current.cost, 4)
      expect(split.rows.reduce((a, row) => a + row.over.reduce((b, [, value]) => b + value, 0), 0), `${by} over time`).toBeCloseTo(payload.current.cost, 4)
    }
    // The same names and amounts as the Overview.
    for (const by of ['model', 'project', 'tool', 'work', 'branch'] as const) expect(down.splits[by]!.rows.map(row => [row.name, row.cost, row.before]), by).toEqual(block.splits[by].rows.filter(row => row.cost > 0).map(row => [row.name, row.cost, row.before]))
  })

  it('gives a folder what the old page gave each checkout', async () => {
    await store([gone(ago(3), 40, { '/w/app': 30, '/w/site': 10 })])
    await live('a', [{ at: at(ago(1), '10:00') }])
    const { payload, down } = await ask()
    const checkouts = payload.current.topProjects.flatMap(project => project.checkouts ?? [{ id: project.id, cost: project.cost }])
    expect(down.splits.folder!.rows.map(row => [row.name, row.cost])).toEqual(checkouts.sort((a, b) => b.cost - a.cost).map(row => [row.id, expect.closeTo(row.cost, 5)]))
    expect(down.splits.folder!.rows[0]).toMatchObject({ name: '/w/app', project: 'app' })
  })

  it('gives a branch what the branch report does', async () => {
    await live('a', [{ at: at(ago(1), '10:00'), branch: 'main', calls: 2 }, { at: at(ago(1), '11:00'), branch: 'fix' }])
    await live('b', [{ at: at(ago(1), '10:00'), branch: 'main', calls: 3 }], { project: 'site' })
    await live('c', [{ at: at(ago(1), '12:00') }])
    const { down } = await ask(), { range } = getDateRange('week')
    const report = buildBranchSpendReport(await parseAllSessions(range, 'all'), range)
    const old = report.projects.flatMap(project => project.branches.map(row => [row.projectLabel, row.branch, expect.closeTo(row.cost, 5), row.calls, row.sessions]))
    const rows = down.splits.branch!.rows
    expect(old).toHaveLength(3)
    expect(rows.filter(row => row.name !== null).map(row => [row.project, row.name, row.cost, row.calls, row.sessions])).toEqual(expect.arrayContaining(old))
    expect(rows.find(row => row.name === null)!.cost).toBeCloseTo(report.totals.branchUnknownCost + report.totals.noBranchDataCost, 5)
  })

  it('takes a day without folders for the one folder of that name', async () => {
    const old = gone(ago(3), 40, { '/w/app': 40 })
    for (const slice of [old, old.providers['claude']!]) slice.projects = { '-w-app': { cost: 40, calls: 2, savingsUSD: 0, sessions: 1 } }
    await store([old])
    await live('a', [{ at: at(ago(1), '10:00') }])
    expect((await ask()).down.splits.folder!.rows.map(row => [row.name, row.cost])).toEqual([['/w/app', 40 + CALL]])
  })

  it('takes temporary folders as one', async () => {
    await live('a', [{ at: at(ago(1), '10:00'), cwd: '/private/tmp/one' }], { project: 'one' })
    await live('b', [{ at: at(ago(1), '10:00'), cwd: '/private/tmp/two' }], { project: 'two' })
    const { down } = await ask()
    expect(down.splits.folder!.rows.map(row => [row.name, row.project, row.cost, row.sessions])).toEqual([['@temp', 'Temporary folders', 2 * CALL, 2]])
  })

  it('says what is in a name, only as far as its sessions still exist', async () => {
    await store([gone(ago(3), 40, { '/w/app': 40 })])
    await live('a', [{ at: at(ago(1), '10:00'), branch: 'main', calls: 2 }, { at: at(ago(1), '11:00'), branch: 'fix', model: 'claude-sonnet-4-5' }], { title: 'Fix the cart' })
    await live('b', [{ at: at(ago(1), '12:00'), branch: 'main' }])
    const { down, block } = await ask(), app = down.splits.project!.rows[0]!
    const sonnet = down.splits.model!.rows.find(row => row.name === 'Sonnet 4.5')!.cost
    expect(app).toMatchObject({ name: 'app', sessions: 2, calls: 4, known: expect.closeTo(3 * CALL + sonnet, 5) })
    expect(app.cost).toBeCloseTo(40 + 3 * CALL + sonnet, 5)
    expect(app).not.toHaveProperty('tokens')
    expect(named(down, app.in.model?.top)).toEqual([['Opus 4.8', 3 * CALL], ['Sonnet 4.5', sonnet]])
    expect(named(down, app.in.branch?.top)).toEqual([['main', 3 * CALL], ['fix', sonnet]])
    expect(named(down, app.in.folder?.top)).toEqual([['/w/app', expect.closeTo(3 * CALL + sonnet, 5)]])
    expect(app.top.map(([index, value]) => [down.sessions[index]![0], value])).toEqual([['a', expect.closeTo(2 * CALL + sonnet, 5)], ['b', CALL]])
    expect(down.sessions[app.top[0]![0]]).toEqual(['a', 'claude', '-w-app', down.names.indexOf('app'), down.names.indexOf('Opus 4.8'), at(ago(1), '10:00') / 60_000, expect.closeTo(2 * CALL + sonnet, 5), 'Fix the cart'])
    // A branch counts only its own part of a session.
    const fix = down.splits.branch!.rows.find(row => row.name === 'fix')!
    expect(fix).toMatchObject({ sessions: 1, calls: 1, over: [[block.buckets.indexOf(ago(1)), sonnet]] })
    expect(fix.top.map(([, value]) => value)).toEqual([sonnet])
  })

  it('names the four largest parts, or all five, and what the others add up to', async () => {
    const prompts = (n: number): Prompt[] => Array.from({ length: n }, (_, i) => ({ at: at(ago(1), `1${i}:00`), branch: `b${i}`, calls: n - i }))
    await live('a', prompts(5))
    await live('b', prompts(6), { project: 'site' })
    const { down } = await ask(), of = (name: string) => down.splits.project!.rows.find(row => row.name === name)!.in.branch!
    expect(named(down, of('app').top)).toEqual([5, 4, 3, 2, 1].map((n, i) => [`b${i}`, n * CALL]))
    expect(of('app')).not.toHaveProperty('more')
    expect(of('site').top).toHaveLength(4)
    expect(of('site').more).toEqual([2, 3 * CALL])
  })

  it('knows the tokens of a project while all of its sessions are here', async () => {
    await live('a', [{ at: at(ago(1), '10:00') }])
    const { down } = await ask()
    expect(down.splits.project!.rows[0]).toMatchObject({ tokens: 102_000 })
    expect(down.splits.work!.rows[0]).toMatchObject({ tokens: 102_000 })
  })

  it('keeps a name whose model has no price, by its tokens', async () => {
    await live('a', [{ at: at(ago(1), '10:00') }])
    await live('c', [{ at: at(ago(1), '10:00'), model: 'acme-large-9', tokens: 5000 }], { project: 'lab' })
    const { down } = await ask(), lab = down.splits.project!.rows.find(row => row.name === 'lab')!
    expect(lab).toMatchObject({ cost: 0, tokens: 5000, sessions: 1, known: 5000 })
    expect(lab.over.map(([, value]) => value)).toEqual([5000])
    expect(named(down, lab.in.model?.top)).toEqual([['acme-large-9', 5000]])
    expect(down.models.find(model => model.name === 'acme-large-9')).toMatchObject({ unpriced: true })
    expect(down.models.find(model => model.name === 'acme-large-9')).not.toHaveProperty('parts')
  })

  it('splits no cost of a model whose price was set to nothing', async () => {
    setPriceOverrides({ 'acme-large-9': { input: 0, output: 0 } })
    try {
      await live('a', [{ at: at(ago(1), '10:00'), model: 'acme-large-9' }])
      const { payload, down } = await ask()
      expect([payload.current.unpricedModels, down.models[0]!.cost]).toEqual([[], 0])
      for (const key of ['parts', 'unpriced']) expect(down.models[0]).not.toHaveProperty(key)
    } finally { setPriceOverrides({}) }
  })

  it('says what a model on this computer saved, and splits no cost it never had', async () => {
    setLocalModelSavings({ 'acme-large-9': 'claude-opus-4-8' })
    try {
      await live('a', [{ at: at(ago(1), '10:00'), model: 'acme-large-9' }])
      const [local] = (await ask()).down.models
      expect(local).toMatchObject({ name: 'acme-large-9', cost: 0, saved: CALL })
      for (const key of ['parts', 'unpriced']) expect(local).not.toHaveProperty(key)
    } finally { setLocalModelSavings({}) }
  })

  it('counts every command, skill, server and helper as the lists of ten do, without their limit', async () => {
    const names = Array.from({ length: 14 }, (_, i) => `Tool${String(i).padStart(2, '0')}`)
    await live('a', [
      { at: at(ago(1), '10:00'), uses: names.flatMap((name, i) => Array.from({ length: 20 - i }, () => ({ name }))) },
      { at: at(ago(1), '11:00'), uses: [{ name: 'Skill', input: { skill: 'release-notes' } }, { name: 'mcp__linear__get_issue' }, { name: 'mcp__linear__list' }, { name: 'Agent', input: { subagent_type: 'Explore' } }], calls: 3 },
    ])
    await live('h1', [{ at: at(ago(1), '11:01'), calls: 2 }], { helper: { of: 'a', type: 'Explore' } })
    const { payload, down } = await ask(), { tools, skills, mcpServers, subagents } = payload.current
    expect(tools).toHaveLength(10)
    expect(down.uses.command.rows).toHaveLength(16)
    expect(down.uses.command.rows.slice(0, 10).map(row => ({ name: row.name, calls: row.uses }))).toEqual(tools)
    expect(down.uses.server.rows.map(row => ({ name: row.name, calls: row.uses }))).toEqual(mcpServers)
    expect(down.uses.skill.rows.map(row => ({ name: row.name, turns: row.uses, cost: row.cost }))).toEqual(skills.map(({ name, turns, cost }) => ({ name, turns, cost: expect.closeTo(cost, 5) })))
    expect(down.uses.helper.rows.map(row => ({ name: row.name, calls: row.uses }))).toEqual(subagents.map(({ name, calls }) => ({ name, calls })))
    // What a helper cost is the work of its own session, not the call that started it.
    expect(down.uses.helper.rows[0]).toMatchObject({ name: 'Explore', uses: 1, cost: 2 * CALL, sessions: 1 })
    expect(down.uses.server.rows[0]).not.toHaveProperty('cost')
    expect(down.uses.command.rows[0]).toMatchObject({ known: 20, sessions: 1 })
    // Its helper is part of the session, not one more.
    expect(down.splits.project!.rows[0]).toMatchObject({ sessions: 1, calls: 6, top: [[0, 6 * CALL]] })
  })

  it('sends three hundred names at most, and what the others add up to', async () => {
    await live('a', [{ at: at(ago(1), '10:00'), uses: Array.from({ length: 303 }, (_, i) => ({ name: `Tool${i}` })) }])
    const { command } = (await ask()).down.uses
    expect(command.rows).toHaveLength(300)
    expect(command.others).toEqual({ count: 3, uses: 3 })
  })

  it('splits by account when there are two, and follows the chosen one', async () => {
    process.env['CLAUDE_CONFIG_DIRS'] = [join(root, 'home', '.claude'), join(root, 'home', '.claude-work')].join(':')
    delete process.env['CLAUDE_CONFIG_DIR']
    await live('a', [{ at: at(ago(1), '10:00'), uses: [{ name: 'Read' }] }])
    expect((await ask()).down.splits).not.toHaveProperty('account')
    await live('w', [{ at: at(ago(1), '10:00'), calls: 3, model: 'claude-sonnet-4-5', uses: [{ name: 'Edit' }] }], { config: '.claude-work', project: 'site' })
    const { payload, down } = await ask(), rows = down.splits.account!.rows
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.key).sort()).toEqual(payload.claudeConfigs!.options.map(option => option.id).sort())
    expect(rows.reduce((a, row) => a + row.cost, 0)).toBeCloseTo(payload.current.cost, 5)
    const work = rows.find(row => named(down, row.in.project?.top)[0]![0] === 'site')!
    const scoped = (await ask(undefined, { claudeConfigSourceId: work.key! })).down
    expect(scoped.splits.project!.rows.map(row => row.name)).toEqual(['site'])
    expect(scoped.uses.command.rows.map(row => row.name)).toEqual(['Edit'])
    expect(scoped.models.map(row => [row.name, row.calls])).toEqual([['Sonnet 4.5', 3]])
    expect(scoped.work.reduce((a, row) => a + row.cost, 0)).toBeCloseTo(work.cost, 5)
  })

  it('gives the models as the models report does', async () => {
    await live('a', [{ at: at(ago(1), '10:00') }, { at: at(ago(1), '11:00'), model: 'claude-sonnet-4-5' }])
    const { down } = await ask()
    const report = await aggregateModels(await parseAllSessions(getDateRange('week').range, 'all'))
    expect(down.models.map(row => [row.name, row.calls, row.input, row.output, row.cacheRead, row.cost])).toEqual(report.map(row => [row.modelDisplayName, row.calls, row.inputTokens, row.outputTokens, row.cacheReadTokens, expect.closeTo(row.costUSD, 5)]))
    for (const row of down.models) expect(row.parts!.reduce((a, part) => a + part, 0)).toBeCloseTo(row.cost, 4)
    expect(down.models[0]!.parts).toEqual([0.45, 0, 0, 0.3, 0])
  })

  it('puts a single day in hours', async () => {
    await live('a', [{ at: at(ago(1), '10:05') }, { at: at(ago(1), '15:05'), uses: [{ name: 'Read' }] }])
    const { down } = await ask({ range: rangeOfDays(ago(1), ago(1)), label: '' })
    expect(down.splits.project!.rows[0]!.over).toEqual([[10, CALL], [15, CALL]])
    expect(down.uses.command.rows[0]!.over).toEqual([[15, 1]])
  })

  it('follows a project and a tool', async () => {
    await live('a', [{ at: at(ago(1), '10:00') }])
    await live('b', [{ at: at(ago(1), '10:00'), uses: [{ name: 'Read' }] }], { project: 'site' })
    const one = (await ask(undefined, { project: ['site'] })).down
    expect(one.splits.folder!.rows.map(row => row.name)).toEqual(['/w/site'])
    expect(one.splits.model!.rows[0]).toMatchObject({ cost: CALL, sessions: 1 })
    expect((await ask(undefined, { provider: 'codex' })).down.splits.project!.rows).toEqual([])
  })
})
