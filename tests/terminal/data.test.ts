import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentsFrom, coreLoads, usedFromVmStat } from '../../src/terminal/data/computer.js'
import { type Data, emptyData, type Need, needs, periodNeed, type Scope } from '../../src/terminal/data/data.js'
import { inBucket, periodView, withSessionDetails } from '../../src/terminal/data/period.js'
import { limitView, newerPlans, type PlanReading, planViews, windowSeconds } from '../../src/terminal/data/plans.js'
import { Server } from '../../src/terminal/data/server.js'
import { Store } from '../../src/terminal/data/store.js'
import { initialState, type State } from '../../src/terminal/state.js'
import { at, fullData, NOW, payload, PLANS } from './fixture.js'

const SCOPE: Scope = { provider: 'all', project: [], exclude: [], custom: null, refreshSeconds: 30 }

describe('a period', () => {
  it('counts a session and its helpers once', () => {
    const answer = payload()
    answer.current.sessions = 9
    answer.overview!.sessions.helpers = 5
    expect(periodView('today', answer)!.sessions).toBe(4)
    // Three more expired: they are in the total only.
    answer.current.sessions = 12
    expect(periodView('today', answer)!.sessions).toBe(7)
  })

  it('knows the difference between free and without a price', () => {
    const answer = payload({ unpriced: ['local-model'] })
    answer.overview!.splits.tool.rows.push({ name: 'Antigravity', key: 'antigravity', cost: 0, tokens: 9_000 })
    const view = periodView('today', answer)!
    expect(view.sessionList.find(session => session.id === 'd')!.cost).toBeNull()
    expect(view.rows.tool.find(row => row.name === 'Antigravity')!.cost).toBeNull()
    expect(view.atLeast).toBe(true)
    expect(periodView('today', payload())!.sessionList.find(session => session.id === 'd')!.cost).toBe(0)
  })

  it('compares nothing while files are still being read', () => {
    expect(periodView('today', payload())!.change).toEqual({ from: 7, to: 10, than: 'yesterday by now', since: '' })
    expect(periodView('today', payload({ hydration: { indexedFiles: 1, totalFiles: 9 } }))).toMatchObject({ change: null, atLeast: true, isPartial: true })
  })

  it('takes the end of a session from the session report', () => {
    const view = periodView('today', payload())!, row = { sessionId: 'c', title: 'Found later', endedAt: at(18, 15, 10).toISOString(), durationMs: 100 * 60_000, cacheHitPercent: null }
    const session = withSessionDetails(view, [row]).sessionList.find(other => other.id === 'c')!
    expect(session).toMatchObject({ title: 'Found later', minutes: 100, cacheHit: null })
    expect([12, 13, 14, 15, 16].map(hour => inBucket(session, hour, '2026-03-18'))).toEqual([false, true, true, true, false])
  })
})

describe('plans', () => {
  const reading = (label: string, usedPct: number, resetsAt: Date): PlanReading => ({ id: 'x', name: 'X', tool: 'x', readAt: NOW, windows: [{ label, usedPct, resetsAt: resetsAt.toISOString() }], problem: null, price: null })

  it('reads the length of a limit from its name', () => {
    expect(['5-hour', '30-day', 'Weekly', 'Monthly', '7 days', 'Daily', 'API'].map(windowSeconds)).toEqual([18_000, 2_592_000, 604_800, 2_592_000, 604_800, 86_400, null])
  })

  it('says unknown where nobody can say more', () => {
    const view = (window: PlanReading, now = NOW) => limitView(window.windows[0]!, window.readAt!, now)
    expect(view(reading('Weekly', 100, at(20, 9)))).toMatchObject({ outlook: 'usedUp', used: 1 })
    expect(view(reading('Weekly', 40, at(18, 9)))).toMatchObject({ outlook: 'reset', used: null })
    expect(view(reading('API', 40, at(25, 9)))).toMatchObject({ outlook: 'unknown', projected: null })
    expect(view(reading('Weekly', 90, at(22, 9)))).toMatchObject({ outlook: 'runsOut' })
    // A forecast from an old reading would be a guess.
    expect(view(reading('Weekly', 90, at(24, 9)), at(20, 9))).toMatchObject({ outlook: 'unknown' })
  })

  it('puts what runs out first and what was not read last', () => {
    expect(planViews(PLANS, NOW).map(plan => plan.id)).toEqual(['codex', 'claude', 'kimi'])
  })

  it('lets a newer reading replace an older one, and any reading a plan known by its price only', () => {
    const own: PlanReading = { id: 'plan:codex', name: 'Codex Plus', tool: 'codex', readAt: null, windows: [], problem: 'limits not read yet', price: 20 }
    const codex = PLANS[1]!, later = { ...codex, readAt: NOW }
    expect(newerPlans([codex], [later])).toEqual([later])
    expect(newerPlans([later], [codex])).toEqual([later])
    expect(newerPlans([own], [codex]).map(plan => plan.id)).toEqual(['codex'])
    expect(newerPlans([codex], [own]).map(plan => plan.id)).toEqual(['codex'])
    expect(newerPlans([], [own]).map(plan => plan.id)).toEqual(['plan:codex'])
  })
})

describe('what to ask for', () => {
  const ask = (state: Partial<State>, data: Data = emptyData(), scope = SCOPE): Need[] => needs({ ...initialState(), ...state }, data, scope, { small: false, wide: false, session: null, now: NOW })
  const keys = (list: Need[]): string[] => list.map(need => need.key)

  it('starts with what is on screen and asks for each thing once', () => {
    expect(keys(ask({ page: 'optimize', period: 'week' })).slice(0, 3)).toEqual(['period:today', 'period:week', 'findings'])
    for (const page of ['overview', 'plans', 'compare', 'sessions'] as const) { const all = keys(ask({ page, period: 'month' }, fullData())); expect(new Set(all).size, page).toBe(all.length) }
    expect(keys(ask({ page: 'compare' }, fullData()))).toContain('pair:claude-opus-4-8:gpt-5.5')
  })

  it('reads nothing ahead while older files are still being read, and asks again soon', () => {
    const data = { ...emptyData(), reading: { done: 1, total: 9 }, periods: { today: periodView('today', payload({ hydration: { indexedFiles: 1, totalFiles: 9 } }))! } }
    expect(ask({}, data).map(({ key, soon }) => [key, soon])).toEqual([['period:today', true], ['period:month', undefined]])
  })

  it('asks a part again even where a whole answer would be good for ever', () => {
    const part = periodView('week', payload({ hydration: { indexedFiles: 0, totalFiles: 0 } }))!, age = (data: Data): number => ask({}, data).find(need => need.key === 'period:week')!.maxAge
    expect(age({ ...emptyData(), periods: { week: part } })).toBeLessThan(60_000)
    expect(age({ ...emptyData(), periods: { week: { ...part, isPartial: false } } })).toBe(Infinity)
  })

  it('passes on what the command line limits, and stays quiet with --refresh 0', () => {
    const scope = { ...SCOPE, provider: 'claude', project: ['atlas'], exclude: ['old'], custom: { from: '2026-03-01', to: '2026-03-04', name: '1 to 4 March' }, refreshSeconds: 0 }
    expect(periodNeed('custom', scope, 1).args.join(' ')).toContain('--from 2026-03-01 --to 2026-03-04')
    for (const need of ask({ period: 'custom' }, fullData(), scope)) expect(need.args.join(' '), need.key).toContain('--provider claude --project atlas --exclude old')
    expect(ask({ page: 'live' }, fullData(), scope)[0]!.maxAge).toBe(Infinity)
  })
})

describe('the store', () => {
  type Call = { args: string[]; resolve: (text: string) => void; reject: (error: Error) => void }
  const setup = () => {
    const calls: Call[] = [], clock = { now: 0 }, ask = (args: string[]): Promise<string> => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }) })
    return { calls, clock, store: new Store({ ask, once: ask }, emptyData(), () => {}, () => clock.now) }
  }
  const need = (key: string, more: Partial<Need> = {}): Need => ({ key, args: [key], maxAge: 1_000, take: (_, answer) => ({ customName: String(answer) }), ...more })
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  it('asks one question at a time, the first one due', async () => {
    const { calls, store } = setup(), list = [need('a'), need('b'), need('c', { alone: true })]
    store.update(list)
    store.update(list)
    expect(calls.map(call => call.args[0])).toEqual(['a', 'c'])
    calls[0]!.resolve('"one"')
    await settle()
    expect(store.data.customName).toBe('one')
    store.update(list)
    expect(calls.map(call => call.args[0])).toEqual(['a', 'c', 'b'])
  })

  it('rests ten times as long as the last answer took', async () => {
    const { calls, clock, store } = setup()
    store.update([need('a')])
    clock.now = 3_000
    calls[0]!.resolve('1')
    await settle()
    clock.now = 32_000
    store.update([need('a')])
    expect(calls).toHaveLength(1)
    store.update([need('a', { soon: true })])
    expect(calls).toHaveLength(2)
  })

  it('keeps the old answer when a question fails, says why, and tries again later', async () => {
    const { calls, clock, store } = setup()
    store.set({ customName: 'before' })
    store.update([need('a')])
    calls[0]!.reject(new Error('no answer'))
    await settle()
    expect(store.data).toMatchObject({ customName: 'before', failures: { a: 'no answer' } })
    clock.now = 29_000
    store.update([need('a')])
    expect(calls).toHaveLength(1)
    clock.now = 31_000
    store.update([need('a')])
    calls[1]!.resolve('not JSON')
    await settle()
    expect(store.data.failures['a']).toMatch(/JSON/)
  })
})

describe('the server', () => {
  let folder: string
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'codeburn-terminal-')) })
  afterEach(() => rm(folder, { recursive: true, force: true }))
  const command = async (script: string): Promise<{ bin: string; args: string[] }> => { const path = join(folder, 'fake.mjs'); await writeFile(path, script); return { bin: process.execPath, args: [path] } }

  it('gives each question its own answer, in any order', async () => {
    const server = new Server(await command(`
      import { createInterface } from 'node:readline'
      console.log(JSON.stringify({ ready: true }))
      const asked = []
      createInterface({ input: process.stdin }).on('line', line => { asked.push(JSON.parse(line)); if (asked.length === 3) for (const { id, args } of asked.reverse()) { console.log(JSON.stringify({ id, progress: 1 })); console.log(JSON.stringify(args[0] === 'bad' ? { id, ok: false, error: 'no such command' } : { id, ok: true, output: args[0] })) } })`))
    const answers = await Promise.allSettled([server.ask(['one']), server.ask(['bad']), server.ask(['two'])])
    expect(answers.map(answer => answer.status === 'fulfilled' ? answer.value : (answer.reason as Error).message)).toEqual(['one', 'no such command', 'two'])
    server.close()
  })

  it('starts again after it was lost, and tells who was waiting', async () => {
    const server = new Server(await command(`process.stdin.once('data', data => { const { id, args } = JSON.parse(data); if (args[0] === 'die') process.exit(3); console.log(JSON.stringify({ id, ok: true, output: 'here' })) })`))
    await expect(server.ask(['die'])).rejects.toThrow('3')
    await expect(server.ask(['live'])).resolves.toBe('here')
    server.close()
  })

  it('runs a command of its own and passes on its last word when it fails', async () => {
    const server = new Server(await command(`if (process.argv[2] === 'bad') { console.error('first\\nno such session'); process.exit(1) } console.log('[]')`))
    await expect(server.once(['good'])).resolves.toBe('[]\n')
    await expect(server.once(['bad'])).rejects.toThrow('no such session')
  })
})

describe('this computer', () => {
  it('adds up an agent and everything it started, once', () => {
    const use = agentsFrom('  1 0 100 0.0 /sbin/launchd\n 10 1 1000 50.0 claude\n 11 10 500 25,0 node\n 12 11 500 0.0 claude\n 20 1 9000 90.0 /Applications/Claude.app/Contents/MacOS/Claude\n 30 1 200 0.0 /opt/bin/codex\nnonsense')
    expect(use).toEqual({ names: ['claude', 'codex'], cores: 0.75, memory: 2200 * 1024 })
  })

  it('measures the load between two looks', () => {
    expect(coreLoads([{ busy: 10, total: 100 }, { busy: 0, total: 100 }], [{ busy: 60, total: 200 }, { busy: 0, total: 100 }])).toEqual([0.5, 0])
  })

  it('counts used memory as the system does, or not at all', () => {
    expect(usedFromVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nAnonymous pages:   100.\nPages purgeable:    10.\nPages wired down:  50.\nPages occupied by compressor:  5.')).toBe(145 * 16384)
    expect(usedFromVmStat('something else')).toBeNull()
  })
})

it('says how long the time before a chosen range is', () => {
  const answer = payload()
  expect(periodView('custom', answer)!.change!.than).toBe('the day before')
  answer.overview!.total.from = '2026-03-09'
  expect(periodView('custom', answer)!.change!.than).toBe('the 10 days before')
})
