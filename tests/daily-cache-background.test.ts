import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { tmpdir } from 'os'

import { DAILY_CACHE_VERSION, dailyCachePath, type DailyCache, type DailyEntry, type ProviderDaySlice } from '../src/daily-cache.js'
import { calculateCost, loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { buildDurablePeriod } from '../src/usage-aggregator.js'

// A Background call is money without a call, so a saved day the logs no longer
// explain in full must still take the Background a later reading finds, once.

const SID = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const OPUS = 'claude-opus-4-8'
const HAIKU = 'claude-haiku-4-5-20251001'

type Tokens = { in?: number; out?: number; read?: number; write?: number }
const OWN = { in: 100, out: 5000, read: 100_000, write: 2000 }
const HIDDEN = { in: 900_000, out: 70_000, read: 3_000_001, write: 40_000 }
const cost = (t: Tokens, model = OPUS) => calculateCost(model, t.in ?? 0, t.out ?? 0, t.write ?? 0, t.read ?? 0, 0, 'standard', 0, 'claude')
const plus = (...all: Tokens[]): Tokens => all.reduce((a, b) => ({
  in: (a.in ?? 0) + (b.in ?? 0), out: (a.out ?? 0) + (b.out ?? 0), read: (a.read ?? 0) + (b.read ?? 0), write: (a.write ?? 0) + (b.write ?? 0),
}), {})

const daysAgo = (n: number) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n, 12) }
const dateOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const NOON = daysAgo(20)
const DAY = dateOf(NOON)
const at = (minute: number, from = NOON) => new Date(from.getTime() + minute * 60_000).toISOString()

let root: string
const ENV = ['CLAUDE_CONFIG_DIR', 'CODEBURN_CACHE_DIR', 'CODEBURN_DESKTOP_SESSIONS_DIR', 'TZ'] as const
let env: Record<string, string | undefined>

beforeEach(async () => {
  env = Object.fromEntries(ENV.map(key => [key, process.env[key]]))
  root = await mkdtemp(join(tmpdir(), 'daily-cache-background-'))
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(root, 'desktop')
  clearSessionCache()
  await loadPricing()
})

afterEach(async () => {
  clearSessionCache()
  for (const key of ENV) if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]
  await rm(root, { recursive: true, force: true })
})

const log = (id = SID, project = 'proj') => join(root, 'claude', 'projects', project, `${id}.jsonl`)
const user = (timestamp: string, text: string, sessionId = SID, cwd = '/tmp/proj') =>
  ({ type: 'user', sessionId, cwd, timestamp, message: { role: 'user', content: text } })
const reply = (id: string, timestamp: string, t: Tokens, sessionId = SID, cwd = '/tmp/proj') => ({
  type: 'assistant', sessionId, cwd, timestamp,
  message: {
    id, type: 'message', role: 'assistant', model: OPUS, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: t.in ?? 0, output_tokens: t.out ?? 0, cache_read_input_tokens: t.read ?? 0, cache_creation_input_tokens: t.write ?? 0 },
  },
})
const total = (models: Record<string, Tokens>, sessionId = SID) => ({
  type: 'cost-state', sessionId, totalCostUSD: 1, startTime: NOON.getTime(),
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, t]) => [model, {
    inputTokens: t.in ?? 0, outputTokens: t.out ?? 0, cacheReadInputTokens: t.read ?? 0, cacheCreationInputTokens: t.write ?? 0,
  }])),
})
async function write(file: string, rows: object[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}
const add = (file: string, row: object) => appendFile(file, JSON.stringify(row) + '\n')

/// The session that stays, and one whose log is deleted later.
const kept = () => write(log(), [user(at(0), 'fix the parser'), reply('m1', at(1), OWN), reply('m2', at(2), OWN)])
const goes = (rows: object[] = []) => write(log(OTHER, 'gone'), [user(at(5), 'add a test', OTHER, '/tmp/gone'), reply('o1', at(6), OWN, OTHER, '/tmp/gone'), ...rows])
const hiddenTotal = () => total({ [OPUS]: plus(OWN, OWN, HIDDEN), [HAIKU]: { in: 50_000, out: 900 } })
const HIDDEN_COST = () => cost(HIDDEN) + cost({ in: 50_000, out: 900 }, HAIKU)

async function lifetime(opts: Parameters<typeof buildDurablePeriod>[1] = {}): Promise<DailyEntry> {
  clearSessionCache()
  const { days } = await buildDurablePeriod({ range: { start: new Date(0), end: new Date() }, label: 'Lifetime' }, opts)
  return days.find(day => day.date === DAY)!
}
const file = async (): Promise<DailyCache> => JSON.parse(await readFile(dailyCachePath(), 'utf-8'))
const savedDay = async () => (await file()).days.find(day => day.date === DAY)!

/// What an update meets: the days as an older version left them.
async function fromOlderVersion(edit: (cache: DailyCache) => void = () => {}): Promise<void> {
  const cache = await file()
  edit(cache)
  await rm(dailyCachePath())
  await writeFile(join(root, 'cache', 'daily-cache.v112.json'), JSON.stringify({ ...cache, version: 112 }))
}

const FIELDS = ['cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
function expectAddsUp(day: DailyEntry): void {
  const sum = (rows: object[], field: string) => rows.reduce((s: number, row) => s + ((row as Record<string, number>)[field] ?? 0), 0)
  const slices = Object.values(day.providers)
  for (const field of FIELDS) {
    expect(sum(slices, field)).toBeCloseTo(day[field], 6)
    for (const part of [day, ...slices] as ProviderDaySlice[]) expect(sum(Object.values(part.models!), field)).toBeCloseTo(part[field]!, 6)
  }
  for (const part of [day, ...slices] as ProviderDaySlice[]) {
    expect(sum(Object.values(part.categories!), 'cost')).toBeCloseTo(part.cost, 6)
    expect(sum(Object.values(part.projects!), 'cost')).toBeCloseTo(part.cost, 6)
    expect(sum(Object.values(part.models!), 'calls')).toBe(part.calls)
    expect(sum(Object.values(part.projects!), 'calls')).toBe(part.calls)
  }
  expect(slices.some(slice => 'background' in slice)).toBe(false)
}

describe('Claude Background on a saved day', () => {
  it('is added to a day that holds more calls than the logs still do, and only once', async () => {
    await kept()
    await goes()
    const before = await lifetime()
    expect(before.cost).toBeCloseTo(3 * cost(OWN), 8)

    await rm(log(OTHER, 'gone'))
    await add(log(), hiddenTotal())
    await fromOlderVersion()
    const after = await lifetime()
    expect(after.cost).toBeCloseTo(before.cost + HIDDEN_COST(), 8)
    expect(after.categories['background']).toMatchObject({ turns: 0, cost: expect.closeTo(HIDDEN_COST(), 8) })
    expect(after).toMatchObject({
      calls: 3, sessions: before.sessions, editTurns: before.editTurns,
      inputTokens: before.inputTokens + HIDDEN.in + 50_000, outputTokens: before.outputTokens + HIDDEN.out + 900,
      cacheReadTokens: before.cacheReadTokens + HIDDEN.read, cacheWriteTokens: before.cacheWriteTokens + HIDDEN.write,
    })
    const { background: _background, ...asked } = after.categories
    expect(asked).toEqual(before.categories)
    const saved = await savedDay()
    expect(saved).toEqual(after)
    expectAddsUp(saved)

    await fromOlderVersion()
    await lifetime()
    expect(await savedDay()).toEqual(saved)
    expect(await lifetime()).toEqual(saved)
  })

  it('is added when the day was saved with one call more of the same cost', async () => {
    await kept()
    const before = await lifetime()
    await add(log(), hiddenTotal())
    // An empty copy of a message was a call once.
    await fromOlderVersion(cache => {
      for (const day of cache.days) for (const part of [day, day.providers['claude']!]) {
        part.calls++
        Object.values(part.models!)[0]!.calls++
        Object.values(part.projects!)[0]!.calls++
      }
    })
    const after = await lifetime()
    expect(after.calls).toBe(before.calls + 1)
    expect(after.cost).toBeCloseTo(before.cost + HIDDEN_COST(), 8)
    expectAddsUp(await savedDay())
  })

  it('stays as it is on a day that counts it already', async () => {
    await kept()
    await goes()
    await add(log(), hiddenTotal())
    const before = await lifetime()
    expect(before.cost).toBeCloseTo(3 * cost(OWN) + HIDDEN_COST(), 8)
    const saved = await savedDay()
    await rm(log(OTHER, 'gone'))
    await fromOlderVersion()
    expect({ ...await lifetime(), carried: undefined }).toEqual({ ...before, carried: undefined })
    expect({ ...await savedDay(), carried: undefined }).toEqual({ ...saved, carried: undefined })
  })

  it('grows by what the day does not count yet', async () => {
    const other = { in: 400_000, out: 3333 }
    await kept()
    await goes()
    await write(log(OTHER), [user(at(8), 'read it', OTHER), reply('p1', at(9), OWN, OTHER), total({ [OPUS]: plus(OWN, other) }, OTHER)])
    const before = await lifetime()
    expect(before.categories['background']!.cost).toBeCloseTo(cost(other), 8)

    await rm(log(OTHER, 'gone'))
    await add(log(), hiddenTotal())
    await fromOlderVersion()
    const after = await lifetime()
    expect(after.cost).toBeCloseTo(4 * cost(OWN) + cost(other) + HIDDEN_COST(), 8)
    const saved = await savedDay()
    expectAddsUp(saved)
    expect(Object.values(saved.models).every(row => FIELDS.slice(1).every(field => Number.isInteger(row[field])))).toBe(true)
    await fromOlderVersion()
    await lifetime()
    expect(await savedDay()).toEqual(saved)
  })

  describe('when the log of a subagent arrives after the day was saved', () => {
    const agent = () => write(join(root, 'claude', 'projects', 'proj', SID, 'subagents', 'agent-a1234567890abcdef.jsonl'), [reply('s1', at(3), HIDDEN)])

    it('is counted once on a day that is read again', async () => {
      await kept()
      await add(log(), hiddenTotal())
      const before = await lifetime()
      await agent()
      await fromOlderVersion()
      const after = await lifetime()
      expect(after.calls).toBe(before.calls + 1)
      expect(after.cost).toBeCloseTo(before.cost, 8)
      expect(after.categories['background']!.cost).toBeCloseTo(cost({ in: 50_000, out: 900 }, HAIKU), 8)
    })

    it('is counted once on a day that is kept', async () => {
      await kept()
      await goes([reply('o2', at(7), OWN, OTHER, '/tmp/gone')])
      await add(log(), hiddenTotal())
      const before = await lifetime()
      await rm(log(OTHER, 'gone'))
      await agent()
      await fromOlderVersion()
      expect((await lifetime()).cost).toBeCloseTo(before.cost, 8)
      expectAddsUp(await savedDay())
    })
  })

  it('leaves another tool of the same day alone', async () => {
    await kept()
    await goes()
    await lifetime()
    await rm(log(OTHER, 'gone'))
    await add(log(), hiddenTotal())
    const codex: ProviderDaySlice = {
      calls: 7, cost: 4, savingsUSD: 0, sessions: 1, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0, editTurns: 2, oneShotTurns: 1,
      models: { 'GPT-6': { calls: 7, cost: 4, savingsUSD: 0, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 } },
      categories: { coding: { turns: 2, cost: 4, savingsUSD: 0, editTurns: 2, oneShotTurns: 1 } },
      projects: { codexproj: { cost: 4, calls: 7, savingsUSD: 0, sessions: 1 } },
    }
    await fromOlderVersion(cache => {
      const day = cache.days.find(d => d.date === DAY)!
      day.providers['codex'] = structuredClone(codex)
      for (const key of ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'editTurns', 'oneShotTurns', 'sessions'] as const) day[key] += codex[key]!
      Object.assign(day.models, structuredClone(codex.models))
      Object.assign(day.projects!, structuredClone(codex.projects))
      const coding = day.categories['coding'] ??= { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
      for (const key of ['turns', 'cost', 'editTurns', 'oneShotTurns'] as const) coding[key] += codex.categories!['coding']![key]
    })
    await lifetime()
    const saved = await savedDay()
    expect(saved.providers['codex']).toEqual(codex)
    expect(saved.models['GPT-6']).toEqual(codex.models!['GPT-6'])
    expect(saved.cost).toBeCloseTo(3 * cost(OWN) + HIDDEN_COST() + 4, 8)
    expectAddsUp(saved)
  })

  it('shows at once in a report for one tool, before any day is saved again', async () => {
    await kept()
    await goes()
    const before = await lifetime()
    await rm(log(OTHER, 'gone'))
    await add(log(), hiddenTotal())
    await fromOlderVersion()
    expect((await lifetime({ provider: 'claude' })).cost).toBeCloseTo(before.cost + HIDDEN_COST(), 8)
  })

  it('shows on a day no run saves again, with the same calls, and is not counted twice under a project filter', async () => {
    await kept()
    const before = await lifetime()
    // The session was left open and closed weeks later: the total is dated on its last reply.
    await add(log(), hiddenTotal())
    const after = await lifetime()
    expect(after.cost).toBeCloseTo(before.cost + HIDDEN_COST(), 8)
    expectAddsUp(after)
    expect((await lifetime({ provider: 'claude' })).cost).toBeCloseTo(after.cost, 8)

    await fromOlderVersion()
    await lifetime()
    expect((await lifetime({ project: ['proj'] })).cost).toBeCloseTo(after.cost, 8)
    expect((await lifetime({ project: ['proj'], provider: 'claude' })).cost).toBeCloseTo(after.cost, 8)
  })

  it('does not take the usage of deleted logs with it when the time zone changed as well', async () => {
    process.env['TZ'] = 'America/New_York'
    await kept()
    await goes()
    const before = await lifetime()
    await rm(log(OTHER, 'gone'))
    await add(log(), hiddenTotal())
    await fromOlderVersion()
    process.env['TZ'] = 'America/Chicago'
    expect((await lifetime()).cost).toBeCloseTo(before.cost + HIDDEN_COST(), 8)
    expectAddsUp(await savedDay())
  })

  it('reaches a day the last version saved as complete', () => {
    expect(DAILY_CACHE_VERSION).toBeGreaterThan(114)
  })
})
