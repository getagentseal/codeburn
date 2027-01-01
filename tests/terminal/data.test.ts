import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { getConfigDir } from '../../src/config.js'
import type { SessionWhy, WhyFinding } from '../../src/session-why.js'
import { agentsFrom, coreLoads, usedFromVmStat } from '../../src/terminal/data/computer.js'
import { getDateRange } from '../../src/cli-date.js'
import { type Data, dayBeside, emptyData, EVERYTHING, type Need, needs, periodNeed, type Scope } from '../../src/terminal/data/data.js'
import { insightOf } from '../../src/terminal/data/insight.js'
import { inBucket, periodView, withSessionDetails } from '../../src/terminal/data/period.js'
import { reportView } from '../../src/terminal/data/report.js'
import { limitView, modelOf, newerPlans, type PlanReading, planViews, readPlansFrom, windowSeconds, withToolsInUse } from '../../src/terminal/data/plans.js'
import { Server } from '../../src/terminal/data/server.js'
import { Store } from '../../src/terminal/data/store.js'
import { ToolStores } from '../../src/terminal/data/stores.js'
import { saveChoices, savedChoices } from '../../src/terminal/io/colors.js'
import { initialState, type State } from '../../src/terminal/state.js'
import { ALL_READ, at, fullData, LONG_AGO, NOW, payload, PLANS } from './fixture.js'

describe('what stood out in a session', () => {
  const said = (...findings: Array<Record<string, unknown>>): Array<[string, number | null, boolean]> => {
    const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 }, all = findings.map(finding => ({ id: '', usd: 1, share: 0.4, turn: 3, ...finding })) as unknown as WhyFinding[]
    return insightOf({ parts: nothing, tokens: nothing, models: [], helperCount: 0, helperCost: 0, turns: [], findings: all } as unknown as SessionWhy).notes.map(note => [note.text, note.cost, note.estimated])
  }

  it('is said in few words, with what is estimated marked as such', () => {
    expect(said({ kind: 'helpers', direct: 2, nested: 1, loose: 0 })).toEqual([['Prompt 3 started 3 helpers', 1, false]])
    expect(said({ kind: 'hotspot', usd: 6, median: 1 })).toEqual([['Prompt 3 cost 6 times a usual one', 6, false]])
    expect(said({ kind: 'hotspot', usd: 1.5, median: 1 })).toEqual([['Prompt 3 is 40% of all of it', 1.5, false]])
    expect(said({ kind: 'reread', avgTokens: 140_000 })).toEqual([['Read its own past again, 140.0K tokens in each call', 1, false]])
    expect(said({ kind: 'failed', tool: 'Bash', userStopped: false, afterCalls: 4 })).toEqual([['Bash failed, 4 calls until it worked', 1, false]])
    expect(said({ kind: 'failed', tool: 'Bash', userStopped: false, afterCalls: null, usd: null })).toEqual([['Bash failed', null, false]])
    expect(said({ kind: 'failed', tool: 'Edit', userStopped: true, afterCalls: null, usd: null })).toEqual([['You stopped Edit', null, false]])
    expect(said({ kind: 'carry', estimate: true, source: 'tool', tool: 'Read', tokens: 25_000, calls: 30 })).toEqual([['One Read result of 25.0K tokens stayed for 30 calls', 1, true]])
    expect(said({ kind: 'prefix', estimate: true, tokens: 48_000 })).toEqual([['Its first call already held 48.0K tokens', 1, true]])
    expect(said({ kind: 'idle', usd: null, timeMs: 720_000, endedBy: 'helper' })).toEqual([['Prompt 3 waited 12 min for its helpers', null, false]])
    expect(said({ kind: 'slowCall', usd: null, timeMs: 180_000 })).toEqual([['Prompt 3 had one answer that took 3 min', null, false]])
  })

  it('is not that the only prompt is all of it', () => {
    const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, turn = { ts: '2026-03-18T09:00:00Z', prompt: { kind: 'user', text: 'Draw it' }, cost: 1, wallMs: 60_000, calls: 2, helperCost: 0, helpers: [] }
    const only = insightOf({ parts: nothing, tokens: nothing, models: [], helperCount: 0, helperCost: 0, turns: [turn], findings: [{ kind: 'hotspot', turn: 1, usd: 1, share: 1, median: 0 }] } as unknown as SessionWhy)
    expect(only).toMatchObject({ notes: [], prompts: [{ text: 'Draw it' }] })
  })

  it('gives no price to what has none', () => {
    expect(said({ kind: 'coordination', usd: null, model: 'local-model' })).toEqual([['Prompt 3 used local-model mostly to run tools', null, false]])
  })

  it('starts with the dearest, and says once what is the same for many prompts', () => {
    const large = (turn: number, usd: number): Record<string, unknown> => ({ kind: 'coordination', turn, usd, model: 'Opus 5.5' })
    expect(said({ kind: 'idle', usd: null, timeMs: 720_000, endedBy: 'prompt' }, { kind: 'hotspot', usd: 4, median: 1 }, large(3, 2), large(5, 3))).toEqual([
      ['2 prompts used Opus 5.5 mostly to run tools', 5, false], ['Prompt 3 cost 4 times a usual one', 4, false], ['Prompt 3 waited 12 min', null, false],
    ])
    expect(said(large(7, 2))).toEqual([['Prompt 7 used Opus 5.5 mostly to run tools', 2, false]])
  })
})

describe('a period', () => {
  it('has the dearest skill or agent first, and with one price the one used most', () => {
    const answer = payload()
    Object.assign(answer.current, { skills: [{ name: 'review', turns: 4, cost: 1 }, { name: 'plan', turns: 2, cost: 3 }], subagents: [{ name: 'explorer', calls: 9, cost: 1 }] })
    expect(periodView('today', answer)!.skills.map(({ name }) => name)).toEqual(['plan', 'explorer', 'review'])
  })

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
    const view = periodView('today', payload())!, row = { sessionId: 'c', project: 'atlas', models: ['Sonnet 5'], title: 'Found later', endedAt: at(18, 15, 10).toISOString(), durationMs: 100 * 60_000, cacheHitPercent: null }
    const session = withSessionDetails(view, [row]).sessionList.find(other => other.id === 'c')!
    expect(session).toMatchObject({ title: 'Found later', minutes: 100, cacheHit: null })
    expect([12, 13, 14, 15, 16].map(hour => inBucket(session, hour, '2026-03-18'))).toEqual([false, true, true, true, false])
  })

  it('takes the tokens and the sessions beyond the costliest ones from the session report', () => {
    const view = periodView('today', payload())!, [first] = fullData().details.today!, more = { ...first!, sessionId: 'z', provider: 'codex', title: 'A small one', cost: 0.02, turns: 5, subagents: [{ turns: 3 }] as never }
    const { sessionList, rows } = withSessionDetails(view, [first!, more, { ...more, sessionId: 'y', project: '/w/quiet/place', models: ['local-model'], cost: 0 }])
    expect(sessionList).toHaveLength(6)
    expect(sessionList.find(session => session.id === 'z')).toMatchObject({ title: 'A small one', tool: 'codex', project: 'atlas', cost: 0.02, prompts: 2, tokens: { sum: 1_980_000 } })
    expect(sessionList.find(session => session.id === 'y')).toMatchObject({ project: 'place', cost: 0 })
    expect(rows.project.find(row => row.name === 'atlas')!.tokens!.sum).toBe(2 * 1_980_000)
    expect(rows.project.find(row => row.name !== 'atlas')!.tokens).toBeNull()
  })

  it('takes the languages, the tips, the speed and the overhead from the full report, also from one that has none', () => {
    const report = { shellCommands: [{ name: 'git', calls: 4 }], tools: [{ name: 'Bash', calls: 9 }, { name: 'lang:css', calls: 2 }], models: [{ name: 'GPT-5.5', tokensPerSecond: 41.3 }, { name: 'Opus 4.8', tokensPerSecond: null }], projects: [{ path: '/w/atlas', contextTokens: 10_400 }, { path: 'x' }] }
    expect(reportView({ ...report, coachingNotes: ['Read first.'] })).toEqual({ shell: report.shellCommands, languages: [{ name: 'css', calls: 2 }], tips: ['Read first.'], speed: new Map([['GPT-5.5', 41.3]]), overhead: new Map([['/w/atlas', 10_400]]) })
    expect(reportView({ shellCommands: [], tools: [], models: [{ name: 'Opus 4.8' }], projects: [{ path: '/w/atlas' }] })).toEqual({ shell: [], languages: [], tips: [], speed: new Map(), overhead: new Map() })
  })

  it('names a session without a title by its first prompt, also beyond the costliest ones', () => {
    const view = periodView('today', payload({ sessions: [{ id: 'a', project: 'atlas', cost: 1 }, { id: 'b', title: 'Prompt and answer', project: 'atlas', cost: 1 }, { id: 'c', title: 'Kept', project: 'atlas', cost: 1 }] }))!, [first] = fullData().details.today!
    const details = [{ ...first!, id: 'a', title: '', opening: 'Typed first' }, { ...first!, sessionId: 'b', title: 'Its own title' }, { ...first!, sessionId: 'c', title: '' }, { ...first!, sessionId: 'z', title: '', opening: 'Typed last' }]
    expect(withSessionDetails(view, details).sessionList.map(({ id, title }) => [id, title])).toEqual([['a', 'Typed first'], ['b', 'Its own title'], ['c', 'Kept'], ['z', 'Typed last']])
  })

  it('keeps the two parts of a session apart that worked in two folders', () => {
    const view = periodView('today', payload({ sessions: [{ id: 'a', project: 'atlas', model: 'Opus 4.8', cost: 1 }, { id: 'a', project: 'harbor', model: 'Opus 4.8', cost: 9 }] }))!
    const row = { sessionId: 'a', project: 'harbor', models: ['Opus 4.8', 'Sonnet 5'], title: 'Only the second', endedAt: at(18, 15).toISOString(), durationMs: 60_000, cacheHitPercent: null }
    expect(new Set(view.sessionList.map(session => session.key)).size).toBe(2)
    expect(withSessionDetails(view, [row]).sessionList.map(({ project, title, models }) => [project, title, models])).toEqual([['atlas', null, null], ['harbor', 'Only the second', ['Opus 4.8', 'Sonnet 5']]])
  })

  it('lists a session once that the two reports file under different folders', () => {
    const view = periodView('today', payload({ sessions: [{ id: 'a', project: 'atlas', model: 'Opus 4.8', cost: 4 }, { id: 'b', project: 'atlas', model: 'Opus 4.8', cost: 1 }] }))!, [first] = fullData().details.today!
    const moved = { ...first!, sessionId: 'a', provider: view.sessionList[0]!.toolKey, project: '-w-harbor', title: 'Worked in two folders', cost: 4 }
    expect(withSessionDetails(view, [moved]).sessionList.map(({ id, project, title, cost }) => [id, project, title, cost])).toEqual([['a', 'atlas', 'Worked in two folders', 4], ['b', 'atlas', null, 1]])
    // The same id of another tool is another session, and so is a copy that is there besides the listed one.
    const other = { ...moved, provider: 'another-tool', title: 'Not that one' }, own = { ...moved, project: 'atlas', title: 'The listed one' }
    expect(withSessionDetails(view, [other]).sessionList.map(session => session.title)).toEqual([null, null, 'Not that one'])
    expect(withSessionDetails(view, [own, moved]).sessionList.map(session => session.title)).toEqual(['The listed one', null, 'Worked in two folders'])
  })

  it('names the project of a session beyond the costliest ones as the sessions report does', () => {
    const view = periodView('today', payload())!, [first] = fullData().details.today!
    const beyond = { ...first!, sessionId: 'z', project: '-Users-ada-Projects-quiet-place', place: { key: 'k', name: 'quiet-place' } }
    expect(withSessionDetails(view, [beyond]).sessionList.find(session => session.id === 'z')!.project).toBe('quiet-place')
  })

  it('marks what a model without a price leaves out, and names a project that has no price at all', () => {
    const sessions = [{ id: 'a', project: 'atlas', model: 'Opus 4.8', cost: 2 }, { id: 'b', project: 'harbor', model: 'mystery', cost: 0 }], view = periodView('today', payload({ sessions, projects: { atlas: 2 }, unpriced: ['mystery'] }))!
    expect(view.rows.project.map(({ name, cost }) => [name, cost])).toEqual([['atlas', 2], ['harbor', null]])
    const mixed = withSessionDetails(view, [{ sessionId: 'a', project: 'atlas', models: ['Opus 4.8', 'mystery'], title: '', endedAt: '', durationMs: 0, cacheHitPercent: null }])
    expect([mixed.sessionList[0]!.atLeast, mixed.rows.project[0]!.atLeast, mixed.rows.project[1]!.atLeast]).toEqual([true, true, undefined])
  })

  it('marks a project for a session without any price, and every kind of work, because nobody knows which', () => {
    const sessions = [{ id: 'a', project: 'atlas', model: 'Opus 4.8', cost: 2 }, { id: 'b', project: 'atlas', model: 'mystery', cost: 0 }, { id: 'c', project: 'harbor', model: 'Opus 4.8', cost: 3 }]
    const { rows } = periodView('today', payload({ sessions, projects: { atlas: 2, harbor: 3 }, unpriced: ['mystery'] }))!
    expect(rows.project.map(row => row.atLeast ?? false)).toEqual([true, false])
    expect(rows.work.every(row => row.atLeast)).toBe(true)
    expect(rows.model.some(row => row.atLeast)).toBe(false)
  })

  it('does not name a project as unpriced whose cost is among "more"', () => {
    const sessions = [{ id: 'a', project: 'atlas', model: 'Opus 4.8', cost: 2 }, { id: 'b', project: 'zoo', model: 'mystery', cost: 0 }, { id: 'c', project: 'zoo', model: 'Opus 4.8', cost: 0.1 }], answer = payload({ sessions, projects: { atlas: 2 }, unpriced: ['mystery'] })
    answer.overview!.splits.project.others = { count: 4, cost: 0.4 } as never
    expect(periodView('today', answer)!.rows.project.map(({ name, cost, atLeast }) => [name, cost, atLeast ?? false])).toEqual([['atlas', 2, false], ['4 more', 0.4, true]])
  })

  it('takes a request that failed for no model of its own', () => {
    const row = { sessionId: 'c', project: 'atlas', models: ['Sonnet 5', '<synthetic>'], title: '', endedAt: '', durationMs: 0, cacheHitPercent: null }
    expect(withSessionDetails(periodView('today', payload())!, [row]).sessionList.find(session => session.id === 'c')!.models).toEqual(['Sonnet 5'])
  })

  it('counts both hours when the clocks go back', () => {
    const zone = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      const session = (iso: string) => ({ ...periodView('today', payload())!.sessionList[0]!, start: new Date(iso), end: new Date(Date.parse(iso) + 600_000) })
      expect(['05:20', '06:20'].map(time => [0, 1, 2].map(hour => inBucket(session(`2026-11-01T${time}:00Z`), hour, '2026-11-01')))).toEqual([[false, true, false], [false, true, false]])
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })
})

describe('plans', () => {
  const reading = (label: string, usedPct: number, resetsAt: Date): PlanReading => ({ id: 'x', name: 'X', tool: 'x', readAt: NOW, windows: [{ label, usedPct, resetsAt: resetsAt.toISOString() }], problem: null, price: null })

  it('reads the length of a limit from its name', () => {
    expect(['5-hour', '30-day', 'Weekly', 'Monthly', '7 days', 'Daily', 'API'].map(label => windowSeconds(label))).toEqual([18_000, 2_592_000, 604_800, 2_592_000, 604_800, 86_400, null])
  })

  it('says unknown where nobody can say more', () => {
    const view = (window: PlanReading, now = NOW) => limitView(window.windows[0]!, window.readAt!, now)
    expect(view(reading('Weekly', 100, at(20, 9)))).toMatchObject({ outlook: 'usedUp', used: 1 })
    expect(view(reading('Weekly', 40, at(18, 9)))).toMatchObject({ outlook: 'reset', used: null })
    expect(view(reading('API', 40, at(25, 9)))).toMatchObject({ outlook: 'unknown', projected: null })
    expect(view(reading('Weekly', 90, at(22, 9)))).toMatchObject({ outlook: 'runsOut' })
    // A forecast from an old reading would be a guess.
    expect(view(reading('Weekly', 90, at(24, 9)), at(20, 9))).toMatchObject({ outlook: 'nearly', outAt: null })
    expect(view(reading('Weekly', 70, at(24, 9)), at(20, 9))).toMatchObject({ outlook: 'unknown' })
    // February is short, March is not.
    expect(['2026-03-01', '2026-04-01', '2026-03-31', '2026-03-29', '2026-05-31', '2026-01-31'].map(end => windowSeconds('Premium requests', new Date(`${end}T00:00:00Z`))! / 86_400)).toEqual([28, 31, 31, 29, 31, 31])
  })

  it('puts what runs out first and what was not read last', () => {
    expect(planViews(PLANS, NOW).map(plan => plan.id)).toEqual(['codex', 'claude', 'kimi'])
    // A plan that lasts, with a model that doesn't, comes before one that is only being used fast.
    const plan = (id: string, windows: Array<[string, number]>): PlanReading => ({ ...PLANS[0]!, id, windows: windows.map(([label, usedPct]) => ({ label, usedPct, resetsAt: at(21, 9).toISOString() })) })
    const calm = plan('calm', [['Weekly', 20], ['Weekly · Opus', 95]]), busy = plan('busy', [['Weekly', 58]])
    expect(planViews([busy, calm], NOW).map(({ id, limits }) => [id, limits[0]!.label])).toEqual([['calm', 'Weekly'], ['busy', 'Weekly']])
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

  it('does not bring back a plan the tools left out when they were last asked, but takes a new price', () => {
    const [claude, codex] = [{ ...PLANS[0]!, readAt: NOW }, PLANS[1]!]
    expect(newerPlans([claude], [claude, codex], NOW).map(plan => plan.id)).toEqual(['claude'])
    expect(newerPlans([claude], [claude, { ...codex, readAt: new Date(NOW.getTime() + 1) }], NOW).map(plan => plan.id)).toEqual(['claude', 'codex'])
    expect(newerPlans([claude], [{ ...claude, price: 100 }], NOW)[0]!.price).toBe(100)
  })
})

describe('what is said about a plan', () => {
  const reading = (id: string, windows: Array<[string, number]>, change: Partial<PlanReading> = {}): PlanReading => ({ id, name: id, tool: id, readAt: NOW, problem: null, price: null, windows: windows.map(([label, usedPct]) => ({ label, usedPct, resetsAt: at(21, 9).toISOString() })), ...change })
  const first = (...windows: Array<[string, number]>) => planViews([reading('claude', windows)], NOW)[0]!.limits[0]!

  it('is said about the limits of the whole plan, never about a part', () => {
    expect(first(['API', 100], ['Monthly', 36])).toMatchObject({ label: 'Monthly', used: 0.36 })
    expect(first(['Weekly · Opus', 100], ['Weekly', 40])).toMatchObject({ label: 'Weekly' })
    expect(first(['Spark · 5-hour', 100], ['5-hour', 4])).toMatchObject({ label: '5-hour' })
    expect(first(['Weekly', 40], ['Monthly · 9 / 9 credits · limit reached', 100])).toMatchObject({ outlook: 'usedUp' })
    expect(planViews([reading('cursor', [['API', 100], ['Monthly', 36]])], NOW)[0]!.limits[1]).toMatchObject({ label: 'API', used: 1, outlook: 'unknown' })
    expect(['Weekly · Opus', 'Spark · 5-hour', '5-hour · Opus', 'Monthly'].map(modelOf)).toEqual(['Opus', 'Spark', 'Opus', 'Monthly'])
    // Nothing but parts: then the fullest one counts.
    expect(first(['Flash', 20], ['Pro', 100])).toMatchObject({ label: 'Pro', outlook: 'usedUp' })
  })

  const month = { ...fullData().periods.month!, cost: 100, rows: { ...fullData().periods.month!.rows, tool: [['Claude', 'claude', 90], ['Grok Build', 'grok', 6], ['Codex', 'codex', 4]].map(([name, key, cost]) => ({ ...fullData().periods.month!.rows.tool[0]!, name: name as string, key: key as string, cost: cost as number })) } }
  const shown = (...plans: PlanReading[]): Array<[string, boolean]> => withToolsInUse(plans, month).map(plan => [plan.name, plan.isIdle === true])

  it('names a tool somebody works with whose limits were never read', () => {
    expect(shown()).toEqual([['Claude', false], ['Grok Build', false]])
    // Two readers are one tool, and 4% of a month is no plan to miss.
    expect(shown(reading('cursor', [['Monthly', 36]], { tool: 'grok' }))).toEqual([['cursor', false], ['Claude', false]])
    expect(withToolsInUse([], undefined)).toEqual([])
  })

  it('sets a plan apart that is only a price beside the one that is read', () => {
    const price = reading('plan:grok', [], { tool: 'grok', readAt: null, price: 300 }), claude = reading('claude', [['Weekly', 1]])
    expect(shown(claude, price, reading('cursor', [['Monthly', 36]], { tool: 'grok' }))).toEqual([['claude', false], ['plan:grok', true], ['cursor', false]])
    expect(shown(claude, price)).toEqual([['claude', false], ['plan:grok', false]])
  })

  it('says that a tool could not answer only where somebody works with it', () => {
    for (const away of ['signedOut', 'notRunning'] as const) {
      const out = (tool: string): PlanReading => reading(tool, [], { readAt: null, away })
      expect(shown(out('claude'), out('codex'), out('grok'))).toEqual([['claude', false], ['grok', false]])
    }
  })

  it('keeps the reason of a tool that was asked while its app was closed', async () => {
    const row = { id: 'antigravity', name: 'Antigravity', available: false, windows: [], state: 'appNotRunning', message: 'Open Antigravity.' }
    const [plan] = await readPlansFrom({ providers: [row] } as unknown as Parameters<typeof readPlansFrom>[0], NOW)
    expect(plan).toMatchObject({ name: 'Antigravity', problem: 'Open Antigravity.', away: 'notRunning' })
    const old = { at: '2026-03-10T10:00:00Z', windows: [{ label: 'Weekly', usedPct: 4, resetsAt: null }] }
    expect((await readPlansFrom({ providers: [{ ...row, lastReading: old }] } as unknown as Parameters<typeof readPlansFrom>[0], NOW))[0]!.away).toBeUndefined()
  })

  it('takes the tokens of a tool without a price for its share', () => {
    const tool = (tokens: number) => ({ ...month, tokens: { input: 1_000, output: 0, read: 0, written: 0 }, rows: { ...month.rows, tool: [{ ...month.rows.tool[2]!, cost: null, tokens: { sum: tokens, kinds: null } }] } })
    expect(withToolsInUse([], tool(400)).map(plan => plan.name)).toEqual(['Codex'])
    expect(withToolsInUse([], tool(10))).toEqual([])
  })
})

it('knows the days beside a day: none before the first, none after today', () => {
  const data = fullData({ firstDay: '2026-03-16' })
  expect([dayBeside(data, '2026-03-17', -1), dayBeside(data, '2026-03-16', -1), dayBeside(data, '2026-03-17', 1), dayBeside(data, '2026-03-18', 1)]).toEqual(['day:2026-03-16', null, 'today', null])
})

describe('what to ask for', () => {
  const nothingYet = { ...emptyData(), history: ALL_READ }
  const ask = (state: Partial<State>, data: Data = nothingYet, scope = EVERYTHING): Need[] => needs({ ...initialState(), ...state }, { ...data, scope }, { small: false, session: null, now: NOW })
  const keys = (list: Need[]): string[] => list.map(need => need.key)

  it('starts with what is on screen and asks for each thing once', () => {
    expect(keys(ask({ page: 'optimize', period: 'week' })).slice(0, 3)).toEqual(['period:today', 'period:week', 'findings'])
    for (const page of ['overview', 'plans', 'compare', 'sessions'] as const) { const all = keys(ask({ page, period: 'month' }, fullData())); expect(new Set(all).size, page).toBe(all.length) }
    expect(keys(ask({ page: 'compare' }, fullData()))).toContain('pair:claude-opus-4-8:gpt-5.5')
  })

  it('leaves out what is not read yet, so that nothing on screen waits behind it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    onTestFinished(() => { vi.useRealTimers() })
    const { start } = getDateRange('week').range, asked = keys(ask({ page: 'overview' }, { ...nothingYet, history: { ...ALL_READ, from: start.getTime() } }))
    expect(asked).toEqual(expect.arrayContaining(['period:today', 'details:today']))
    expect(asked).not.toContain('period:month')
  })

  it('takes the findings with the largest saving first', () => {
    const need = ask({ page: 'optimize' }).find(({ key }) => key === 'findings')!, report = { ...fullData().findings!, findings: [1, 79.77, 0, 32].map(estimatedSavingsUSD => ({ estimatedSavingsUSD })) }
    expect(need.take(emptyData(), report, NOW).findings!.findings.map(finding => finding.estimatedSavingsUSD)).toEqual([79.77, 32, 1, 0])
  })

  it('asks for one day by its date, and only once', () => {
    const list = ask({ period: 'day:2026-03-17' }, fullData()), own = list.filter(need => need.key.endsWith('day:2026-03-17'))
    expect(own.map(need => need.key)).toEqual(['period:day:2026-03-17', 'details:day:2026-03-17', 'report:day:2026-03-17'])
    for (const need of own) { expect(need.args.join(' ')).toContain('--from 2026-03-17 --to 2026-03-17'); expect(need.maxAge).toBe(Infinity) }
    const taken = own[0]!.take(emptyData(), payload(), NOW)
    expect(taken.periods!['day:2026-03-17']).toMatchObject({ id: 'day:2026-03-17', change: { than: 'the day before' } })
  })

  it('reads a day again that was only a part, with its sessions', () => {
    const day = 'day:2026-03-17' as const, view = periodView(day, payload({ hydration: { indexedFiles: 0, totalFiles: 0 } }))!, own = ask({ period: day }, fullData({ periods: { ...fullData().periods, [day]: view } })).filter(need => need.key.endsWith(day))
    expect(own).toHaveLength(3)
    for (const need of own) expect(need.maxAge, need.key).toBeLessThan(60_000)
  })

  it('knows no tokens of a day whose tokens nobody kept', () => {
    const answer = payload(), [first, last] = answer.history.daily
    answer.history.daily = [{ ...first!, cost: 8, calls: 12, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, last!]
    const { daily } = periodNeed('today', EVERYTHING, 1).take(emptyData(), answer, NOW)
    expect(daily!.get('2026-03-17')).toMatchObject({ cost: 8, tokens: null })
    expect(daily!.get('2026-03-18')!.tokens!.sum).toBeGreaterThan(0)
  })

  it('reads all of the past for the menu that lists every tool', () => {
    const asked = (overlay: State['overlay'], scope: Partial<Scope> = {}): boolean => needs({ ...initialState(), overlay }, { ...nothingYet, scope: { ...EVERYTHING, ...scope } }, { small: false, session: null, now: NOW }).some(need => need.key === 'period:lifetime')
    expect(asked({ kind: 'menu', menu: 'tool' })).toBe(true)
    expect(asked({ kind: 'menu', menu: 'theme' })).toBe(false)
    expect(asked({ kind: 'menu', menu: 'tool' }, { provider: 'claude' })).toBe(false)
    expect(asked({ kind: 'menu', menu: 'tool' }, { custom: { from: '2026-03-01', to: '2026-03-02', name: '1 to 2 Mar' } })).toBe(false)
  })

  it('asks only for times that are read', () => {
    const read = (from: number | null): Data => ({ ...emptyData(), history: { from, version: 1, reading: null, isFirstTime: true } }), month = getDateRange('30days').range.start.getTime() - 86_400_000
    expect(keys(ask({ page: 'compare', period: 'all' }, emptyData()))).toEqual(['period:today'])
    expect(keys(ask({ page: 'compare', period: 'all' }, read(null)))).toEqual(['period:today'])
    expect(keys(ask({ period: 'all' }, read(month)))).toEqual(['period:today', 'period:month', 'period:week', 'period:30days'])
    expect(keys(ask({ page: 'optimize' }, read(month)))).toContain('findings')
    expect(keys(ask({}, read(LONG_AGO))).at(-1)).toBe('findings')
    expect(keys(ask({ page: 'compare' }, read(month)))).not.toContain('models')
    expect(keys(ask({ page: 'compare' }, read(LONG_AGO)))).toContain('models')
  })

  it('asks again for what is on screen when more was read, and not for what was read ahead', () => {
    const asked = ask({ period: '30days' }, { ...nothingYet, history: { ...ALL_READ, version: 7 } }), version = (key: string): number | undefined => asked.find(need => need.key === key)!.version
    expect(['period:today', 'period:30days', 'details:30days'].map(version)).toEqual([7, 7, 7])
    expect(['period:week', 'period:all'].map(version)).toEqual([undefined, undefined])
  })

  it('asks a part again even where a whole answer would be good for ever', () => {
    const part = periodView('week', payload({ hydration: { indexedFiles: 0, totalFiles: 0 } }))!, age = (data: Data): number => ask({}, data).find(need => need.key === 'period:week')!.maxAge
    expect(age({ ...nothingYet, periods: { week: part } })).toBeLessThan(60_000)
    expect(age({ ...nothingYet, periods: { week: { ...part, isPartial: false } } })).toBe(Infinity)
  })

  it('passes on what the command line limits, and stays quiet with --refresh 0', () => {
    const scope: Scope = { ...EVERYTHING, provider: 'claude', project: ['atlas'], exclude: ['old'], exactProject: true, custom: { from: '2026-03-01', to: '2026-03-04', name: '1 to 4 March' }, refreshSeconds: 0 }
    expect(periodNeed('custom', scope, 1).args.join(' ')).toContain('--from 2026-03-01 --to 2026-03-04')
    for (const need of ask({ period: 'custom' }, fullData(), scope)) expect(need.args.join(' '), need.key).toContain('--provider claude --project atlas --exclude old --exact-project')
    expect(ask({ page: 'live' }, fullData(), scope)[0]!.maxAge).toBe(Infinity)
  })

  it('reads the week again while it stands in for an empty today', () => {
    const idle = payload()
    idle.current.calls = idle.overview!.total.calls = 0
    const data = fullData({ periods: { ...fullData().periods, today: periodView('today', idle)! } }), week = ask({}, data).find(need => need.key === 'period:week')!
    expect(week.maxAge).toBeLessThan(Infinity)
    expect(needs(initialState(), data, { small: true, session: null, now: NOW }).find(need => need.key === 'period:week')!.maxAge).toBeLessThan(Infinity)
    expect(keys(needs(initialState(), data, { small: false, session: null, now: NOW }))).toContain('report:week')
  })
})

describe('the store', () => {
  type Call = { args: string[]; resolve: (text: string) => void; reject: (error: Error) => void }
  const setup = () => {
    const calls: Call[] = [], clock = { now: 0 }, ask = (args: string[]): Promise<string> => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }) })
    return { calls, clock, store: new Store({ ask, once: ask }, emptyData(), () => {}, () => clock.now) }
  }
  const need = (key: string, more: Partial<Need> = {}): Need => ({ key, args: [key], maxAge: 1_000, take: (_, answer) => ({ yesterday: { day: String(answer), costs: [] } }), ...more })
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  it('asks one question at a time, the first one due', async () => {
    const { calls, store } = setup(), list = [need('a'), need('b'), need('c', { alone: true })]
    store.update(list)
    store.update(list)
    expect(calls.map(call => call.args[0])).toEqual(['a', 'c'])
    calls[0]!.resolve('"one"')
    await settle()
    expect(store.data.yesterday?.day).toBe('one')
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
    store.update([need('a', { version: 2 })])
    expect(calls).toHaveLength(2)
  })

  it('asks again for what was forgotten while its answer was on the way', async () => {
    const { calls, store } = setup()
    store.update([need('a', { maxAge: Infinity })])
    store.forget()
    calls[0]!.resolve('"of the day before"')
    await settle()
    store.update([need('a', { maxAge: Infinity })])
    expect(calls).toHaveLength(2)
  })

  it('keeps the old answer when a question fails, says why, and tries again later', async () => {
    const { calls, clock, store } = setup()
    store.set({ yesterday: { day: 'before', costs: [] } })
    store.update([need('a')])
    calls[0]!.reject(new Error('no answer'))
    await settle()
    expect(store.data).toMatchObject({ yesterday: { day: 'before' }, failures: { a: 'no answer' } })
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

describe('one tool after another', () => {
  const setup = (): ToolStores => new ToolStores(provider => new Store({ ask: () => Promise.reject(new Error()), once: () => Promise.reject(new Error()) }, emptyData({ ...EVERYTHING, provider }), () => {}), 'all')

  it('keeps what was read about each, and carries over what is the same for all', () => {
    const stores = setup(), all = stores.current, { plans, computer, firstDay, periods } = fullData({ firstDay: '2026-01-05' })
    all.set({ plans, computer, firstDay, periods })
    stores.show('codex')
    expect(stores.current.data).toMatchObject({ scope: { provider: 'codex' }, plans, computer, firstDay: '2026-01-05', periods: {} })
    expect(stores.current.data.tools?.map(tool => tool.key)).toEqual(expect.arrayContaining(['claude', 'codex']))
    // Its own first day, once it has answered, and the same tools to choose from.
    stores.current.set({ firstDay: '2026-03-01', periods })
    stores.show('claude')
    expect(stores.current.data.tools?.map(tool => tool.key)).toEqual(expect.arrayContaining(['claude', 'codex']))
    stores.current.set({ firstDay: '2026-02-01' })
    stores.show('codex')
    expect(stores.current.data).toMatchObject({ scope: { provider: 'codex' }, firstDay: '2026-03-01', periods: { today: {} } })
    stores.show('all')
    expect(stores.current).toBe(all)
  })

  it('tells every tool how much is read, and asks again once older days are there', () => {
    const stores = setup(), forgotten: Array<string | undefined> = []
    stores.show('codex')
    stores.current.forget = key => { forgotten.push(key) }
    stores.hear({ ...ALL_READ, from: 5 })
    stores.hear({ ...ALL_READ, from: 5, version: 2 })
    expect(forgotten).toEqual([undefined])
    stores.show('all')
    expect(stores.current.data.history).toMatchObject({ from: 5, version: 2 })
  })

  it('forgets an answer for every tool, not only for the one on screen', () => {
    const stores = setup(), forgotten: Array<[string, string | undefined]> = []
    for (const tool of ['all', 'codex']) { stores.show(tool); stores.current.forget = key => { forgotten.push([tool, key]) } }
    stores.forget('findings')
    expect(forgotten).toEqual([['all', 'findings'], ['codex', 'findings']])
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

  it('asks for every time of a CodeBurn that says nothing about its history', async () => {
    const server = new Server(await command(`console.log(JSON.stringify({ ready: true })); process.stdin.once('data', data => console.log(JSON.stringify({ id: JSON.parse(data).id, ok: true, output: '{}' })))`)), heard: Array<number | null> = []
    server.onHistory = history => { heard.push(history.from) }
    await server.ask(['status'])
    expect(heard).toEqual([-Infinity])
    server.close()
  })

  it('passes on how far the history is read', async () => {
    const server = new Server(await command(`
      console.log(JSON.stringify({ history: { from: null, version: 0 } }))
      process.stdin.once('data', data => { console.log(JSON.stringify({ history: { from: 1, version: 1 } })); console.log(JSON.stringify({ id: JSON.parse(data).id, ok: true, output: 'done' })) })`)), heard: Array<number | null> = []
    server.onHistory = history => { heard.push(history.from) }
    await server.ask(['one'])
    expect(heard).toEqual([null, 1])
    server.close()
  })

  it('gives up on a process that is silent, not on one that is busy, and starts another', async () => {
    const server = new Server(await command(`
      import { createInterface } from 'node:readline'
      createInterface({ input: process.stdin }).on('line', line => {
        const { id, args } = JSON.parse(line), done = () => console.log(JSON.stringify({ id, ok: true, output: args[0] }))
        if (args[0] === 'slow') { const busy = setInterval(() => console.log(JSON.stringify({ id, progress: 1 })), 100); setTimeout(() => { clearInterval(busy); done() }, 1500) }
        else if (args[0] === 'quick') done()
      })`), { first: 1_000, silence: 600, command: 1_000, grace: 300 })
    await expect(server.ask(['slow'])).resolves.toBe('slow')
    await expect(server.ask(['frozen'])).rejects.toThrow('stopped answering')
    await expect(server.ask(['quick'])).resolves.toBe('quick')
    server.close()
  })

  it('waits longer for the first answer, and a little longer than it must for any', async () => {
    const server = new Server(await command(`
      import { createInterface } from 'node:readline'
      createInterface({ input: process.stdin }).on('line', line => { const { id, args } = JSON.parse(line); setTimeout(() => console.log(JSON.stringify({ id, ok: true, output: args[0] })), Number(args[0])) })`), { first: 1_500, silence: 200, command: 1_000, grace: 700 })
    await expect(server.ask(['1000'])).resolves.toBe('1000')
    await expect(server.ask(['500'])).resolves.toBe('500')
    server.close()
  })

  it('leaves no process behind that hangs when it closes', async () => {
    const mark = join(folder, 'pid'), server = new Server(await command(`import { writeFileSync } from 'node:fs'; process.stdin.once('data', () => writeFileSync(${JSON.stringify(mark)}, String(process.pid))); setInterval(() => {}, 1000)`), { first: 5_000, silence: 500, command: 1_000, grace: 1_000 })
    const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    void server.ask(['frozen'])
    await pause(700)
    server.close()
    await pause(50)
    const pid = Number(await readFile(mark, 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('ends a command that takes too long, and every one still running when it closes', async () => {
    const server = new Server(await command('setInterval(() => {}, 1000)'), { first: 1_000, silence: 1_000, command: 200, grace: 100 })
    await expect(server.once(['hang'])).rejects.toThrow('too long')
    const patient = new Server(await command('setInterval(() => {}, 1000)')), waiting = patient.once(['hang'])
    patient.close()
    await expect(waiting).rejects.toThrow('too long')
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

describe('what was chosen', () => {
  it('is kept for the next time, and nothing else in that file is believed', async () => {
    expect(await savedChoices()).toEqual({ theme: 'ember', unit: 'cost', hidden: [] })
    await saveChoices({ ...initialState(), theme: 'forest', unit: 'tokens', hidden: ['plans', 'skills'] })
    expect(await savedChoices()).toEqual({ theme: 'forest', unit: 'tokens', hidden: ['plans', 'skills'] })
    for (const [text, hidden] of [['{"hidden":["gone","shell","shell",7]}', ['shell']], ['{"hidden":"plans"}', []], ['{"theme":"toString"}', []], ['not json', []]] as const) {
      await writeFile(join(getConfigDir(), 'terminal.json'), text)
      expect(await savedChoices(), text).toEqual({ theme: 'ember', unit: 'cost', hidden })
    }
  })
})
