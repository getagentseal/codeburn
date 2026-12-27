import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'fs'
import { appendFile, mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, join } from 'path'

const reads: Array<{ file: string; start: number }> = []
vi.mock('../src/fs-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fs-utils.js')>()
  return {
    ...actual,
    readSessionLines: (filePath: string, skip?: unknown, options?: { startByteOffset?: number }) => {
      reads.push({ file: basename(filePath), start: options?.startByteOffset ?? 0 })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (actual.readSessionLines as any)(filePath, skip, options)
    },
  }
})

import { projectSessionIds, scanSelfCorrections } from '../src/compare-stats.js'
import { buildOptimizeJsonReport, detectSessionOutliers, findContextBloatCandidates, findingPricing, findLowWorthCandidates } from '../src/optimize.js'
import { clearSessionCache, isSessionHydrationComplete, parseAllSessions, withColdFirstPaintFloor } from '../src/parser.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import type { DateRange, ProjectSummary } from '../src/types.js'

const ENV = ['CLAUDE_CONFIG_DIR', 'CODEBURN_CACHE_DIR', 'CODEBURN_DESKTOP_SESSIONS_DIR', 'CODEBURN_PARSE_WORKERS', 'CODEBURN_PARSE_BURST_MS']
const SONNET = 'claude-sonnet-4-5'
const HAIKU = 'claude-haiku-4-5-20251001'
const WIDE: DateRange = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-12-31T23:59:59Z') }
const JULY: DateRange = { start: new Date('2026-07-01T00:00:00Z'), end: new Date('2026-07-31T23:59:59Z') }

let root: string
let dir: string
let savedEnv: Array<[string, string | undefined]>

beforeEach(async () => {
  savedEnv = ENV.map(key => [key, process.env[key]])
  root = await mkdtemp(join(tmpdir(), 'claude-ownership-'))
  dir = join(root, 'claude', 'projects', 'p')
  await mkdir(dir, { recursive: true })
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(root, 'desktop')
  process.env['CODEBURN_PARSE_BURST_MS'] = '0'
  delete process.env['CODEBURN_PARSE_WORKERS']
})

afterEach(async () => {
  startFromDisk()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

// What a new process starts with. clearSessionCache alone leaves the loaded
// cache in memory, where files outside the range are still visible.
function startFromDisk(): void {
  clearSessionCache()
  clearLoadCacheMemo()
  clearShardMemo()
}

const row = (entry: Record<string, unknown>) => JSON.stringify({ sessionId: 's', cwd: '/tmp/p', ...entry }) + '\n'
const prompt = (timestamp: string, text: string) => row({ type: 'user', timestamp, message: { role: 'user', content: text } })
const queued = (timestamp: string, text: string) =>
  row({ type: 'attachment', timestamp, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: text } })
const reply = (id: string, timestamp: string, output = 10, usage: Record<string, unknown> = {}) => row({
  type: 'assistant', timestamp,
  message: { id, type: 'message', role: 'assistant', model: SONNET, content: [], usage: { input_tokens: 100, output_tokens: output, ...usage } },
})
const prLink = (timestamp: string, n: number) => row({ type: 'pr-link', timestamp, prUrl: `https://github.com/o/r/pull/${n}` })
const savedTotal = (sessionId: string, models: Record<string, [input: number, output: number]>) => row({
  type: 'cost-state', sessionId, startTime: 1,
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, [inputTokens, outputTokens]]) => [model, { inputTokens, outputTokens }])),
})

const write = (name: string, ...rows: string[]) => writeFile(join(dir, `${name}.jsonl`), rows.join(''))
const append = (name: string, ...rows: string[]) => appendFile(join(dir, `${name}.jsonl`), rows.join(''))

async function load(range?: DateRange): Promise<ProjectSummary[]> {
  startFromDisk()
  reads.length = 0
  return parseAllSessions(range, 'claude')
}

async function loadFresh(): Promise<ProjectSummary[]> {
  const cache = process.env['CODEBURN_CACHE_DIR']
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache-fresh')
  try {
    return await load()
  } finally {
    process.env['CODEBURN_CACHE_DIR'] = cache
    await rm(join(root, 'cache-fresh'), { recursive: true, force: true })
  }
}

const turnsOf = (projects: ProjectSummary[]) => projects.flatMap(p => p.sessions).flatMap(s => s.turns)
const calls = (projects: ProjectSummary[]) => turnsOf(projects)
  .flatMap(t => t.assistantCalls.map(c => `${c.deduplicationKey}=${c.usage.outputTokens}`)).sort()
const prompts = (projects: ProjectSummary[]) => turnsOf(projects)
  .map(t => [t.userMessage, t.assistantCalls.map(c => c.deduplicationKey).join('+'), ...(t.prRefs ?? []).map(url => url.split('/').at(-1))])

// Files are read in name order here, so each case runs with both.
const ORDERS = [['1-first', '2-second'], ['2-second', '1-first']] as const
const WORKERS = ['0', '2'] as const
const VARIANTS = ORDERS.flatMap(([older, newer]) => WORKERS.map(workers => ({ older, newer, workers })))

describe.each(VARIANTS)('a message two files hold counts once ($older older, $newer newer, $workers workers)', ({ older, newer, workers }) => {
  beforeEach(() => { process.env['CODEBURN_PARSE_WORKERS'] = workers })

  const M1 = reply('m1', '2026-05-01T10:00:01Z')
  const START = [prompt('2026-05-01T10:00:00Z', 'one'), M1]

  it('when a session grows in the refresh that first sees its fork', async () => {
    await write(older, ...START)
    await load()
    await append(older, prompt('2026-05-01T11:00:00Z', 'two'), reply('m2', '2026-05-01T11:00:01Z'))
    await write(newer, ...START, prompt('2026-05-01T11:30:00Z', 'fork'), reply('f1', '2026-05-01T11:30:01Z'))

    expect(calls(await load())).toEqual(['f1=10', 'm1=10', 'm2=10'])
    expect(calls(await load())).toEqual(['f1=10', 'm1=10', 'm2=10'])
  })

  it('when that growth makes the session be read in full', async () => {
    const advisor = { iterations: [{ type: 'advisor_message', model: SONNET, input_tokens: 5, output_tokens: 7 }] }
    const start = (output: number) => [prompt('2026-05-01T10:00:00Z', 'one'), reply('m1', '2026-05-01T10:00:01Z', output, advisor)]
    const total = (output: number) => savedTotal(older, { [SONNET]: [105, output + 7], [HAIKU]: [900, 9] })
    const as = (sessionId: string, rows: string[]) => rows.map(r => JSON.stringify({ ...JSON.parse(r), sessionId }) + '\n')
    await write(older, ...as(older, start(10)), total(10))
    expect(calls(await load())).toHaveLength(3)
    await append(older, ...as(older, start(40).slice(1)), total(40))
    await write(newer, ...as(newer, start(10)), prompt('2026-05-01T11:30:00Z', 'fork'), reply('f1', '2026-05-01T11:30:01Z'))

    const after = calls(await load())
    expect(after).toEqual([expect.stringMatching(/^claude-background:.*=9$/), 'f1=10', 'm1:advisor:0=7', 'm1=40'])
    expect(calls(await load())).toEqual(after)
  })

  const X = [prompt('2026-05-01T10:00:00Z', 'may'), reply('x', '2026-05-01T10:00:01Z')]
  it.each([
    ['a second row of its last message', () => reply('n', '2026-07-10T10:00:02Z', 40)],
    ['a saved running total', () => savedTotal(newer, { [SONNET]: [100, 10] })],
  ])('when a resumed session gets %s while the older one is outside the range', async (_what, tail) => {
    await write(older, ...X)
    await load(WIDE)
    await write(newer, ...X, prompt('2026-07-10T10:00:00Z', 'july'), reply('n', '2026-07-10T10:00:01Z'))
    expect(calls(await load(JULY))).toEqual(['n=10'])
    await append(newer, tail())
    const july = calls(await load(JULY))
    expect(july).toEqual([expect.stringMatching(/^n=/)])
    expect(calls(await load(WIDE))).toEqual([...july, 'x=10'])
  })

  it('when the older one cannot be parsed any more after it grew', async () => {
    const broken = (id: string, timestamp: string) => row({
      type: 'assistant', timestamp,
      message: { id, type: 'message', role: 'assistant', model: SONNET, content: [{ type: 'tool_use', id: 't' }], usage: { input_tokens: 1, output_tokens: 1 } },
    })
    await write(older, ...START, prompt('2026-05-01T10:30:00Z', 'two'), reply('m2', '2026-05-01T10:30:01Z'))
    await load()
    await append(older, broken('z', '2026-05-01T11:00:01Z'))
    await write(newer, ...START, prompt('2026-05-01T11:30:00Z', 'fork'), reply('f1', '2026-05-01T11:30:01Z'))
    expect(calls(await load())).toEqual(['f1=10', 'm1=10', 'm2=10'])
    await append(older, reply('m2', '2026-05-01T10:30:02Z', 40))
    expect(calls(await load())).toEqual(['f1=10', 'm1=10', 'm2=10'])
  })

  it('and usage only the older one has stays when the fork holds all its messages', async () => {
    const as = (sessionId: string, rows: string[]) => rows.map(r => JSON.stringify({ ...JSON.parse(r), sessionId }) + '\n')
    await write(older, ...as(older, START), savedTotal(older, { [SONNET]: [100, 10], [HAIKU]: [900, 9] }))
    await write(newer, ...as(newer, START), prompt('2026-05-01T11:30:00Z', 'fork'), reply('f1', '2026-05-01T11:30:01Z'))
    expect(calls(await load())).toEqual([expect.stringMatching(/^claude-background:.*=9$/), 'f1=10', 'm1=10'])
  })

  it('and optimize does not judge a session left with only background usage', async () => {
    const as = (sessionId: string, rows: string[]) => rows.map(r => JSON.stringify({ ...JSON.parse(r), sessionId }) + '\n')
    await write(newer, ...as(newer, START))
    await load()
    await write(older, ...as(older, START), savedTotal(older, { [SONNET]: [100, 10], [HAIKU]: [4_000_000, 9] }))
    for (const n of [1, 2, 3, 4, 5, 6]) await write(`peer-${n}`, ...as(`peer-${n}`, [prompt(`2026-05-01T12:0${n}:00Z`, 'hi'), reply(`p${n}`, `2026-05-01T12:0${n}:01Z`)]))
    const projects = await load()
    const costly = projects.flatMap(p => p.sessions).filter(s => s.totalCostUSD > 3)
    expect(costly.map(s => s.apiCalls)).toEqual([0])
    expect(findLowWorthCandidates(projects)).toHaveLength(0)
    expect(findContextBloatCandidates(projects)).toHaveLength(0)
    expect(detectSessionOutliers(projects)).toBeNull()
    const report = buildOptimizeJsonReport(projects, '', { findings: [], costRate: 0, healthScore: 100, healthGrade: 'A', modelRecommendations: [] })
    expect(report.summary.sessions).toBe(projects.flatMap(p => p.sessions).length)
  })

  it('when the older one is outside the range and only its saved entry is left', async () => {
    await write(older, ...X, prLink('2026-05-01T10:00:02Z', 3))
    await load(WIDE)
    await rm(join(dir, `${older}.jsonl`))
    await write(newer, ...X, prompt('2026-07-10T10:00:00Z', 'july'), reply('n', '2026-07-10T10:00:01Z'))
    expect(calls(await load(JULY))).toEqual(['n=10'])
    expect(calls(await load(WIDE))).toEqual(['n=10', 'x=10'])
  })
})

describe.each(VARIANTS)('a message belongs to the session it was written in ($older older, $newer newer, $workers workers)', ({ older, newer, workers }) => {
  beforeEach(() => { process.env['CODEBURN_PARSE_WORKERS'] = workers })

  const as = (sessionId: string, rows: string[], more: object = {}) => rows.map(r => JSON.stringify({ ...JSON.parse(r), sessionId, ...more }) + '\n')
  const ROWS = [prompt('2026-05-01T10:00:00Z', 'one'), reply('m1', '2026-05-01T10:00:01Z')]
  const FORKED = [prompt('2026-05-01T11:30:00Z', 'fork'), reply('f1', '2026-05-01T11:30:01Z')]
  const bySession = (projects: ProjectSummary[]) => Object.fromEntries(projects.flatMap(p => p.sessions).map(s => [s.sessionId, s.turns.flatMap(t => t.assistantCalls.map(c => c.deduplicationKey))]))

  // Two files written at once can get the same time: Linux and Windows know it to some milliseconds only.
  const settle = () => new Promise(resolve => setTimeout(resolve, 40))

  it('when the fork kept its id on the copied rows, although the fork file is the older one', async () => {
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await write(older, ...as(older, ROWS))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
  })

  it('when the fork wrote its own id on the copied rows', async () => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(newer, [...ROWS, ...FORKED]))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
  })

  // A first start shows the days asked for and reads the older files after that, those a dashboard has saved already included.
  const JUNE: DateRange = { start: new Date('2026-06-12T00:00:00Z'), end: new Date('2026-06-30T00:00:00Z') }
  it.each<[string, { own?: true; text?: string; saved?: true; grown?: true; growing?: true }]>([
    ['names it', {}],
    ['has its own id on the copied rows', { own: true }],
    ['has its own id on them and grows before the rest is read', { own: true, growing: true }],
    ['starts with a long prompt', { text: 'x'.repeat(70_000) }],
    ['names it, and it is saved', { saved: true }],
    ['has its own id on the copied rows, and it is saved', { own: true, saved: true }],
    ['has its own id on them, and it is saved but grew', { own: true, saved: true, grown: true }],
  ])('once the rest is read when a first start puts off the old session and its fork %s', async (_what, { own, text = 'one', saved, grown, growing }) => {
    const at = (name: string, iso: string) => utimes(join(dir, `${name}.jsonl`), new Date(iso), new Date(iso))
    // The session id last, as after a long text it can't be seen in time.
    const start = (sessionId: string) => [prompt('2026-05-01T10:00:00Z', text), ROWS[1]!].map(r => { const { sessionId: _, ...rest } = JSON.parse(r); return JSON.stringify({ ...rest, sessionId }) + '\n' })
    const more = grown ? [prompt('2026-05-01T11:00:00Z', 'two'), reply('m2', '2026-05-01T11:00:01Z')] : []
    await write(older, ...start(older))
    await settle()
    await at(older, '2026-05-20T00:00:00Z')
    await write('other', ...as('other', [prompt('2026-04-01T10:00:00Z', 'other'), reply('o1', '2026-04-01T10:00:01Z')]))
    await at('other', '2026-04-01T10:00:01Z')
    if (saved) expect((await withColdFirstPaintFloor(new Date('2026-04-20T00:00:00Z'), () => load())).deferredFiles).toBe(1)
    await append(older, ...as(older, more))
    await at(older, '2026-05-20T00:00:00Z')
    await write(newer, ...start(own ? newer : older), ...as(own ? newer : older, more), ...as(newer, [prompt('2026-06-20T10:00:00Z', 'fork'), reply('f1', '2026-06-20T10:00:01Z')]))

    const paint = await withColdFirstPaintFloor(JUNE.start, () => load(JUNE), saved, saved)
    expect([bySession(paint.result), paint.deferredFiles, isSessionHydrationComplete()]).toEqual([{ [newer]: ['f1'] }, 2, false])
    if (growing) await append(newer, ...as(newer, [reply('f2', '2026-06-20T10:00:02Z')]))
    expect(bySession(await load())).toEqual({ [older]: grown ? ['m1', 'm2'] : ['m1'], [newer]: growing ? ['f1', 'f2'] : ['f1'], other: ['o1'] })
    expect(existsSync(join(root, 'cache', 'history-rescue'))).toBe(false)
    await load()
    expect(reads).toEqual([])
  })

  // Claude Code deletes old transcripts itself.
  const MAY: DateRange = { start: new Date('2026-05-28T00:00:00Z'), end: new Date('2026-05-31T00:00:00Z') }
  it.each<[string, { own?: true; fork?: string; range?: DateRange; dashboard?: true }]>([
    ['is deleted', {}],
    ['is deleted, and the fork has its own id on the copied rows', { own: true }],
    ['is deleted, and a refresh for the end of the month sees it first', { range: MAY }],
    ['is deleted, and a refresh for the month before the fork went on sees it first', { range: MAY, fork: '2026-06-20T10:00:01Z' }],
    ['is deleted, and a dashboard sees it first', { dashboard: true }],
  ])('until that one %s: then it counts for its fork', async (_what, { own, fork = '2026-05-01T11:30:01Z', range, dashboard }) => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(own ? newer : older, ROWS), ...as(newer, [prompt(fork, 'fork'), reply('f1', fork)]))
    await write('4-other', ...as('4-other', [prompt('2026-05-02T10:00:00Z', 'other'), reply('o1', '2026-05-02T10:00:01Z')]))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'], '4-other': ['o1'] })
    await rm(join(dir, `${older}.jsonl`))
    if (range) await load(range)
    if (dashboard) expect((await withColdFirstPaintFloor(new Date('2100-01-01'), () => load(), true)).deferredFiles).toBe(1)
    const left = await load()
    expect(bySession(left)).toEqual({ [newer]: ['m1', 'f1'], '4-other': ['o1'] })
    const byId = (projects: ProjectSummary[]) => projects.map(p => ({ ...p, sessions: [...p.sessions].sort((a, b) => a.sessionId < b.sessionId ? -1 : 1) }))
    expect(byId(left)).toEqual(byId(await loadFresh()))
    await rm(join(dir, '4-other.jsonl'))
    expect(calls(await load())).toEqual(['f1=10', 'm1=10'])
    expect(reads).toEqual([])
  })

  it('until that one is deleted, also when the fork grew in between', async () => {
    await write(older, ...as(older, ROWS))
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await load()
    await append(newer, ...as(newer, [reply('f2', '2026-05-01T11:40:00Z')]))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1', 'f2'] })
    await rm(join(dir, `${older}.jsonl`))
    expect(bySession(await load())).toEqual({ [newer]: ['m1', 'f1', 'f2'] })
  })

  // A dashboard opens with all that is saved, a deleted session included until its fork is read again.
  const AUGUST: DateRange = { start: new Date('2026-08-12T00:00:00Z'), end: new Date('2026-08-31T00:00:00Z') }
  const first = (range?: DateRange) => withColdFirstPaintFloor(AUGUST.start, () => load(range), true)
  it.each<[string, { own?: true; then: Array<() => Promise<unknown>> }]>([
    ['by a first start that puts something off', { then: [async () => { await first(); if (workers === '0') expect(reads.map(r => r.file)).toEqual([`${newer}.jsonl`]) }, () => load(AUGUST)] }],
    ['by a first start that finds another fork', { then: [() => fork('5-second'), () => first()] }],
    ['by a first start for a few months that finds another fork', { then: [() => fork('5-second'), () => first({ ...AUGUST, start: new Date('2026-05-20T00:00:00Z') })] }],
    ['by a refresh of a later month, in which one more was deleted', { own: true, then: [() => rm(join(dir, '6-august.jsonl')), () => load(AUGUST)] }],
    ['by a refresh of a later month that finds another fork', { then: [() => fork('5-second'), () => load(AUGUST)] }],
  ])('until that one is deleted, and never for both, when that is seen %s', async (_what, { own, then }) => {
    await write(older, ...as(older, ROWS))
    await settle()
    await fork(newer, own)
    await write('4-other', ...as('4-other', [prompt('2026-04-01T10:00:00Z', 'other'), reply('o1', '2026-04-01T10:00:01Z')]))
    await write('6-august', ...as('6-august', [prompt('2026-08-21T10:00:00Z', 'august'), reply('a1', '2026-08-21T10:00:01Z')]))
    for (const name of [older, '4-other']) await utimes(join(dir, `${name}.jsonl`), new Date('2026-04-01T10:00:01Z'), new Date('2026-04-01T10:00:01Z'))
    await load()
    await rm(join(dir, `${older}.jsonl`))
    for (const step of then) await step()
    const saved = calls((await withColdFirstPaintFloor(AUGUST.start, () => load(), true, true)).result)
    expect(saved.filter(call => call === 'm1=10')).toHaveLength(1)
    expect(saved).toEqual([...new Set(saved)])
    expect(bySession(await load())).toMatchObject({ [newer]: ['m1', `${newer}-1`], '4-other': ['o1'] })
  })
  const fork = (name: string, own?: true) => write(name, ...as(own ? name : older, ROWS), ...as(name, [prompt('2026-08-20T10:00:00Z', 'fork'), reply(`${name}-1`, '2026-08-20T10:00:01Z')]))

  it('also when that one is deleted but kept for its pull request', async () => {
    await write(older, ...as(older, [...ROWS, prLink('2026-05-01T10:00:02Z', 7)]))
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await load()
    await rm(join(dir, `${older}.jsonl`))
    for (const _ of [1, 2]) {
      expect(calls(await load())).toEqual(['f1=10', 'm1=10'])
      expect(reads).toEqual([])
    }
  })

  it.each([
    ['is deleted', true],
    ['was never there', false],
  ])('until that one %s and its first fork is deleted: then it counts for the next one', async (_what, there) => {
    if (there) await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await settle()
    await write('3-third', ...as(older, ROWS), ...as('3-third', LAST))
    await load()
    await rm(join(dir, `${older}.jsonl`), { force: true })
    expect(bySession(await load())).toEqual({ [newer]: ['m1', 'f1'], '3-third': ['g1'] })
    await rm(join(dir, `${newer}.jsonl`))
    expect(bySession(await load())).toEqual({ '3-third': ['m1', 'g1'] })
  })

  it.each([['named it', undefined], ['has its own id on the copied rows', true]])('again once that one is back, when its fork %s', async (_what, own) => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(own ? newer : older, ROWS), ...as(newer, FORKED))
    await load()
    await rename(join(dir, `${older}.jsonl`), join(root, 'trash'))
    expect(bySession(await load())).toEqual({ [newer]: ['m1', 'f1'] })
    await rename(join(root, 'trash'), join(dir, `${older}.jsonl`))
    for (const _ of [1, 2]) expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
    expect(reads).toEqual([])
  })

  it('until that one is deleted, also when the fork was first seen before its copy was complete', async () => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(newer, ROWS.slice(0, 1)))
    await load()
    await append(newer, ...as(newer, [ROWS[1]!, ...FORKED]))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
    await rm(join(dir, `${older}.jsonl`))
    expect(bySession(await load())).toEqual({ [newer]: ['m1', 'f1'] })
  })

  it.each([['', undefined], [' while the days shown are others', JULY]])('until that one is rewritten without it%s', async (_what, range) => {
    await write(older, ...as(older, [...ROWS, reply('m2', '2026-05-01T10:00:09Z')]))
    await settle()
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await load()
    await write(older, ...as(older, [ROWS[0]!, reply('m2', '2026-05-01T10:00:09Z')]))
    if (range) await load(range)
    expect(bySession(await load())).toEqual({ [older]: ['m2'], [newer]: ['m1', 'f1'] })
  })

  // The third left it to the second while the first was away, and the second gave it back since.
  it.each([
    ['rewritten without it', [prompt('2026-05-01T11:30:00Z', 'fork')]],
    ['emptied', []],
    ['deleted but kept for its pull request', undefined],
  ])('until that one is deleted, also when the fork the next one knows was %s', async (_what, rows) => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(older, ROWS), ...as(newer, [prLink('2026-05-01T11:30:00Z', 7)]))
    await load()
    await rename(join(dir, `${older}.jsonl`), join(root, 'trash'))
    await load()
    await settle()
    await write('3-third', ...as(older, ROWS), ...as('3-third', LAST))
    expect(bySession(await load())).toEqual({ [newer]: ['m1'], '3-third': ['g1'] })
    await rename(join(root, 'trash'), join(dir, `${older}.jsonl`))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], '3-third': ['g1'] })
    if (rows) await write(newer, ...as(newer, rows))
    else await rm(join(dir, `${newer}.jsonl`))
    await load()
    await rm(join(dir, `${older}.jsonl`))
    expect(bySession(await load())).toEqual({ '3-third': ['m1', 'g1'] })
  })

  it('also when the copied rows start with a long prompt and name it only at their end', async () => {
    const long = [JSON.stringify({ ...JSON.parse(prompt('2026-05-01T10:00:00Z', 'x'.repeat(300_000))), sessionId: undefined }), ROWS[1]!]
    await write(newer, ...as(older, long), ...as(newer, FORKED))
    await settle()
    await write(older, ...as(older, long))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
  })

  it('also when a tool in it printed the id of its fork', async () => {
    const lists = JSON.stringify({ type: 'user', timestamp: '2026-05-01T10:00:02Z', toolUseResult: { sessions: [{ sessionId: newer }] }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: `{"sessionId":"${newer}"}` }] }, sessionId: older }) + '\n'
    await write(older, ...as(older, ROWS), lists)
    await settle()
    await write(newer, ...as(newer, [...ROWS, ...FORKED]))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
  })

  it.each([['', []], [', with a pull request', [prLink('2026-05-01T10:00:02Z', 7)]]])('and once when its folder is renamed%s', async (_what, links) => {
    await write(older, ...as(older, [...ROWS, ...links]))
    await write('other', ...as('other', [prompt('2026-04-01T10:00:00Z', 'other'), reply('o1', '2026-04-01T10:00:01Z')]))
    await utimes(join(dir, 'other.jsonl'), new Date('2026-04-01T10:00:01Z'), new Date('2026-04-01T10:00:01Z'))
    await load()
    await mkdir(join(dir, '..', 'q'))
    await rename(join(dir, `${older}.jsonl`), join(dir, '..', 'q', `${older}.jsonl`))
    const paint = await withColdFirstPaintFloor(MAY.start, () => load({ start: new Date('2026-05-01T00:00:00Z'), end: MAY.end }), true)
    expect([bySession(paint.result), paint.deferredFiles]).toEqual([{ [older]: ['m1'] }, 1])
    await append(join('..', 'q', older), ...as(older, [reply('m2', '2026-05-01T10:00:09Z')]))
    const all = await load()
    expect(all.flatMap(p => p.sessions).map(s => s.sessionId).sort()).toEqual([older, 'other'])
    expect(calls(all)).toEqual(['m1=10', 'm2=10', 'o1=10'])
  })

  it('and once when a dashboard read its fork first, and the fork is deleted but kept for its pull request', async () => {
    await write(older, ...as(older, ROWS))
    await utimes(join(dir, `${older}.jsonl`), new Date('2026-05-01T10:00:01Z'), new Date('2026-05-01T10:00:01Z'))
    await write('other', ...as('other', [prompt('2026-04-01T10:00:00Z', 'other'), reply('o1', '2026-04-01T10:00:01Z')]))
    await utimes(join(dir, 'other.jsonl'), new Date('2026-04-01T10:00:01Z'), new Date('2026-04-01T10:00:01Z'))
    await withColdFirstPaintFloor(new Date('2026-04-20T00:00:00Z'), () => load())
    await write(newer, ...as(newer, [...ROWS, prompt('2026-06-20T10:00:00Z', 'fork'), reply('f1', '2026-06-20T10:00:01Z'), prLink('2026-06-20T10:00:02Z', 7)]))
    await withColdFirstPaintFloor(JUNE.start, () => load(JUNE), true, true)
    await rm(join(dir, `${newer}.jsonl`))
    expect(calls(await load())).toEqual(['f1=10', 'm1=10', 'o1=10'])
  })

  it('and once in what is saved when a first start puts it off and finds a fork', async () => {
    await write(older, ...as(older, ROWS))
    await utimes(join(dir, `${older}.jsonl`), new Date('2026-05-01T10:00:01Z'), new Date('2026-05-01T10:00:01Z'))
    await load()
    await fork(newer, true)
    await first()
    expect(calls((await withColdFirstPaintFloor(AUGUST.start, () => load(), true, true)).result)).toEqual([`${newer}-1=10`, 'm1=10'])
  })

  it('and only the forks of a deleted session are read again', async () => {
    for (const [name, message] of [[older, 'm1'], ['4-other', 'o1']] as const) {
      await write(name, ...as(name, [ROWS[0]!, reply(message, '2026-05-01T10:00:01Z')]))
      await settle()
      await write(`${name}-fork`, ...as(`${name}-fork`, [ROWS[0]!, reply(message, '2026-05-01T10:00:01Z'), reply(`${message}-next`, '2026-05-01T11:30:01Z')]))
    }
    await load()
    await rm(join(dir, `${older}.jsonl`))
    expect(bySession(await load())).toEqual({ [`${older}-fork`]: ['m1', 'm1-next'], '4-other': ['o1'], '4-other-fork': ['o1-next'] })
    if (workers === '0') expect(reads.map(r => r.file)).toEqual([`${older}-fork.jsonl`])
  })

  it('and a session that never had it can go without the fork being read', async () => {
    await write(older, ...as(older, ROWS))
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await write('4-other', ...as('4-other', [prompt('2026-05-02T10:00:00Z', 'other'), reply('o1', '2026-05-02T10:00:01Z')]))
    await load()
    await rm(join(dir, '4-other.jsonl'))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'] })
    expect(reads).toEqual([])
  })

  it('and nothing is read twice when a first start puts nothing off', async () => {
    await write(newer, ...as(newer, ROWS))
    expect((await withColdFirstPaintFloor(JUNE.start, () => load())).deferredFiles).toBe(0)
    await load()
    expect(reads).toEqual([])
  })

  // `third` is a fork of `newer`, which is a fork of `older`.
  const third = '3-third'
  const LAST = [prompt('2026-05-01T12:30:00Z', 'again'), reply('g1', '2026-05-01T12:30:01Z')]
  it.each([
    ['named its original on the copied rows', older, newer],
    ['put its own id on the copied rows', third, third],
  ])('through a fork of a fork that %s', async (_what, first, second) => {
    await write(older, ...as(older, ROWS))
    await settle()
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await settle()
    await write(third, ...as(first, ROWS), ...as(second, FORKED), ...as(third, LAST))
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'], [third]: ['g1'] })
  })

  it('through a fork of a fork whose files were restored in the other order', async () => {
    for (const rows of [[third, as(older, ROWS), as(newer, FORKED), as(third, LAST)], [newer, as(older, ROWS), as(newer, FORKED)], [older, as(older, ROWS)]] as const) {
      await write(rows[0], ...rows.slice(1).flat())
      await settle()
    }
    expect(bySession(await load())).toEqual({ [older]: ['m1'], [newer]: ['f1'], [third]: ['g1'] })
  })

  it('and a fork nothing was said in is no session', async () => {
    await write(newer, ...as(older, ROWS))
    await write(older, ...as(older, ROWS))
    expect(bySession(await load())).toEqual({ [older]: ['m1'] })
  })

  it('and so does a helper copied with the fork', async () => {
    const launch = [
      prompt('2026-05-01T10:00:00Z', 'one'),
      row({ type: 'assistant', timestamp: '2026-05-01T10:00:01Z', message: { id: 'm1', type: 'message', role: 'assistant', model: SONNET, content: [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'look' } }], usage: { input_tokens: 100, output_tokens: 10 } } }),
      row({ type: 'user', timestamp: '2026-05-01T10:00:02Z', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'x1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'started' }] } }),
    ]
    const helper = (n: number) => as(older, Array.from({ length: n }, (_, i) => reply(`h${i + 1}`, `2026-05-01T10:01:0${i}Z`)), { isSidechain: true, agentId: 'x1' })
    for (const id of [newer, older]) await mkdir(join(dir, id, 'subagents'), { recursive: true })
    await write(join(newer, 'subagents', 'agent-x1'), ...helper(2))
    await write(newer, ...as(older, launch), ...as(newer, FORKED))
    await write(older, ...as(older, launch))
    await write(join(older, 'subagents', 'agent-x1'), ...helper(3))
    const projects = await load()
    expect(bySession(projects)).toEqual({ [older]: ['m1'], [newer]: ['f1'], 'agent-x1': ['h1', 'h2', 'h3'] })
  })

  it('and what a helper did on in the fork stays with the fork when the original is deleted', async () => {
    const side = { isSidechain: true, agentId: 'x1' }, HELPER = as(older, [prompt('2026-05-01T10:01:00Z', 'look'), reply('h1', '2026-05-01T10:01:01Z')], side)
    const wrong = JSON.parse(reply('h2', '2026-07-02T10:00:00Z')) as { message: { content: unknown[] } }
    wrong.message.content = [{ type: 'text', text: 'I was wrong.' }]
    for (const id of [newer, older]) await mkdir(join(dir, id, 'subagents'), { recursive: true })
    await write(older, ...as(older, ROWS))
    await write(join(older, 'subagents', 'agent-x1'), ...HELPER)
    await settle()
    await write(newer, ...as(older, ROWS), ...as(newer, FORKED))
    await write(join(newer, 'subagents', 'agent-x1'), ...HELPER, ...as(newer, [prompt('2026-07-02T09:59:00Z', 'go on'), JSON.stringify(wrong)], side))
    const helpers = (projects: ProjectSummary[]) => projects.flatMap(p => p.sessions).filter(s => s.isSidechain).map(s => [s.sessionId, s.parentSessionId, s.lineage?.parentSessionId]).sort()
    const both = [['agent-x1', older, older], [`agent-x1@${newer}`, newer, newer]]
    expect(helpers(await load())).toEqual(both)
    startFromDisk()
    expect(helpers((await withColdFirstPaintFloor(WIDE.start, () => parseAllSessions(undefined, 'claude'), true, true)).result)).toEqual(both)
    const july = await load(JULY)
    expect(helpers(july)).toEqual(both.slice(1))
    expect((await scanSelfCorrections([dir], projectSessionIds(july), JULY)).get(SONNET)).toBe(1)
    expect(findingPricing(july, 0).sessionModels.get('agent-x1')).toBe(SONNET)
    await rm(join(dir, older), { recursive: true })
    await rm(join(dir, `${older}.jsonl`))
    for (const projects of [await load(), await load(), await loadFresh()]) {
      expect(helpers(projects)).toEqual([['agent-x1', newer, newer]])
      expect(bySession(projects)).toEqual({ [newer]: ['m1', 'f1'], 'agent-x1': ['h1', 'h2'] })
    }
  })
})

it('a chain of forks can be longer than the stack is deep', async () => {
  process.env['CODEBURN_PARSE_WORKERS'] = '0'
  const name = (i: number) => `f${String(i).padStart(4, '0')}`
  const rowOf = (i: number) => JSON.stringify({ ...JSON.parse(reply(`m${i}`, '2026-05-01T10:00:01Z')), sessionId: name(i) }) + '\n'
  // The newest first, so that the first file placed waits for all the others.
  for (let i = 2999; i >= 0; i--) await write(name(i), ...(i > 0 ? [rowOf(i - 1)] : []), rowOf(i))
  const sessions = (await load()).flatMap(p => p.sessions)
  expect(sessions.filter(s => s.apiCalls === 1)).toHaveLength(3000)
}, 60_000)

describe('a refresh between a prompt and its reply', () => {
  const FIRST = [prompt('2026-05-01T10:00:00Z', 'first'), reply('m1', '2026-05-01T10:00:01Z')]

  it.each([
    ['typed', prompt],
    ['queued', queued],
  ])('keeps a %s prompt and its PR links', async (_kind, ask) => {
    await write('1', ...FIRST, ask('2026-05-01T10:05:00Z', 'second https://github.com/o/r/pull/7'), prLink('2026-05-01T10:05:01Z', 8))
    expect(prompts(await load())).toEqual([['first', 'm1']])
    await append('1', reply('m2', '2026-05-01T10:05:02Z'))

    const grown = await load()
    expect(prompts(grown)).toEqual([['first', 'm1'], ['second https://github.com/o/r/pull/7', 'm2', '7', '8']])
    expect(grown).toEqual(await loadFresh())
  })

  it('reads only the new rows each time', async () => {
    const start = [...FIRST, prompt('2026-05-01T10:05:00Z', 'second')].join('')
    const note = row({ type: 'system', timestamp: '2026-05-01T10:05:01Z' })
    const answer = reply('m2', '2026-05-01T10:05:02Z')
    await write('1', start)
    await load()
    await append('1', note)
    await load()
    expect(reads).toEqual([{ file: '1.jsonl', start: start.length }])
    await append('1', answer)
    expect(prompts(await load())).toEqual([['first', 'm1'], ['second', 'm2']])
    expect(reads).toEqual([{ file: '1.jsonl', start: start.length + note.length }])
    await append('1', reply('m3', '2026-05-01T10:05:03Z'))
    expect(prompts(await load())).toEqual([['first', 'm1'], ['second', 'm2+m3']])
    expect(reads).toEqual([{ file: '1.jsonl', start: start.length + note.length + answer.length }])
  })

  it.each(ORDERS)('keeps the prompt when its first reply is counted in a fork (%s, fork %s)', async (older, newer) => {
    await write(older, ...FIRST, prompt('2026-05-01T10:05:00Z', 'second'), reply('m2', '2026-05-01T10:05:01Z'))
    await write(newer, ...FIRST, prompt('2026-05-01T10:05:00Z', 'second'), reply('m2', '2026-05-01T10:05:01Z'))
    await load()
    await append(older, reply('m3', '2026-05-01T10:05:03Z'))
    const grown = await load()
    expect(prompts(grown).filter(([, ids]) => ids!.includes('m3')).map(([text]) => text)).toEqual(['second'])
    expect(calls(grown)).toEqual(['m1=10', 'm2=10', 'm3=10'])
  })
})
