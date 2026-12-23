// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import type { SessionRow, WhyFinding, YieldJsonReport } from '../../lib/types'
import { rowForKey, sessionRowKey } from '../../sections/Sessions'
import { timeTicks } from './PromptChart'
import { spentAt } from './Replay'
import { firstRows, groupRows, nameOf, outcomeOf, ownPrompts, readSort, resultsOf, searchRows, sortRows, sortText, typicalIn } from './rows'
import { call, helperOf, rowSample, tool, turnOf, whySample } from './sample'
import { allOf, callsOf, costByAgent, costParts, fineMoney, helperTree, LITTLE_CACHE, many, reasonsOf, roomOf, rowsOf, sizeOf, standoutsOf, sum, timeOf, timeParts, usedIn, workedIn } from './why'

beforeEach(() => { setCurrentLocale('en'); setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }) })
const T = '2026-12-21T10:12:00.000Z'

describe('what a prompt took', () => {
  it('counts time that overlaps once, and the rest as nothing running', () => {
    const turn = turnOf(1, T, 'x', [call(0, 10, [1, 1, 1, 1]), tool(5, 20, 'Bash', 'a'), tool(12, 18, 'Bash', 'b'), call(40, 50, [1, 1, 1, 1])], { helpers: [helperOf('h', 'x', 15, 30, [])], wallMs: 60_000 })
    expect(timeOf(turn)).toEqual({ model: 20_000, tools: 10_000, helpers: 10_000, idle: 20_000 })
    expect(sum(timeParts([turn]), part => part.values[0]!)).toBe(60_000)
  })
  it('never counts past the answer, where a helper in the background still runs', () => {
    const turn = turnOf(1, T, 'x', [call(0, 10, [1, 1, 1, 1])], { helpers: [helperOf('h', 'x', 5, 500, [], { background: true })] })
    expect(timeOf(turn)).toEqual({ model: 10_000, tools: 0, helpers: 0, idle: 0 })
  })
  it('does not take waiting for work', () => {
    const turn = turnOf(1, T, 'x', [call(0, 10, [1, 1, 1, 1]), call(18_000, 18_010, [1, 1, 1, 1])])
    expect(workedIn([turn])).toBe(20_000)
    const instant = turnOf(1, T, 'x', [call(0, 0, [1, 1, 1, 1]), call(600, 600, [1, 1, 1, 1])])
    expect(workedIn([instant])).toBeNull()
    expect(timeParts([instant]).map(part => part.name)).toEqual(['Time'])
    expect(workedIn([turn, { ...turn, truncatedSteps: 2 }])).toBeNull()
  })
  it('does not split the time when steps are missing', () => {
    const turn = { ...turnOf(1, T, 'x', [call(0, 10, [1, 1, 1, 1])]), truncatedSteps: 3, wallMs: 90_000 }
    expect(timeParts([turn]).map(part => part.name)).toEqual(['Time'])
    expect(sum(timeParts([turn]), part => part.values[0]!)).toBe(90_000)
  })
  it('adds up to the cost of the session without its background calls', () => {
    const why = whySample(), parts = costParts(why.turns)
    expect(sum(parts, part => sum(part.values, value => value))).toBeCloseTo(why.cost - why.backgroundCost! + why.helperCost, 6)
    expect(parts.map(part => part.name)).toEqual(['New input', 'Written to cache', 'Read from cache', 'Output', 'Helpers'])
  })
  it('shows what a tool does not split as a part of its own', () => {
    const turn = turnOf(1, T, 'x', [call(0, 1, [1, 1, 1, 1])], { cost: 5, parts: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, webSearch: 0 } })
    expect(costParts([turn]).at(-1)).toMatchObject({ hatched: true, values: [3] })
    expect(costParts([{ ...turn, cost: 2.003 }]).some(part => part.hatched)).toBe(false)
  })
  it('marks round times on the axis', () => {
    expect(timeTicks(236_000).map(tick => tick.text)).toEqual(['0', '1m', '2m', '3m', '4m'])
    expect(timeTicks(9_000).map(tick => tick.text)).toEqual(['0', '5s', '10s'])
    expect(timeTicks(20 * 86_400_000).at(-1)!.at).toBeGreaterThanOrEqual(20 * 86_400_000)
    expect(timeTicks(0).length).toBeGreaterThan(1)
  })
})

describe('the conversation', () => {
  it('knows what was there from the start until it is shortened', () => {
    const why = whySample()
    expect(roomOf(why)).toEqual({ used: 32_200, start: null, shortened: 1 })
    why.turns.forEach(turn => { delete turn.compactions })
    expect(roomOf(why)).toMatchObject({ start: null, shortened: 0 })
    why.turns.pop()
    expect(roomOf(why)).toEqual({ used: 74_200, start: 48_000, shortened: 0 })
  })
  it('skips a last call that was refused', () => {
    const why = whySample(), full = roomOf(why)!.used
    why.turns.at(-1)!.steps.push(call(900, 901, [0, 0, 0, 0]))
    expect(roomOf(why)!.used).toBe(full)
  })
  it('says nothing when the last call may be missing', () => {
    const why = whySample()
    why.turns[4]!.truncatedSteps = 1
    expect(roomOf(why)).toBeNull()
    expect(roomOf({ ...why, turns: [] })).toBeNull()
  })
  it('is as large as its largest call', () => {
    expect(sizeOf(whySample().turns[4]!)).toBe(77_400)
    expect(sizeOf(turnOf(1, T, 'x', []))).toBeNull()
  })
})

describe('steps and helpers', () => {
  const third = () => whySample().turns[2]!
  it('puts each helper in the place of the step that sent it out, in the order they began', () => {
    expect(rowsOf(third()).map(row => row.key)).toEqual(['0', '1', '2', 'helper h4', 'helper h3', '3', '4', '5'])
    expect(rowsOf(third()).filter(row => row.helper && row.inside).map(row => row.key)).toEqual(['helper h3'])
  })
  it('lists a helper once when the details of its step are missing', () => {
    const turn = third(), names = (rows: ReturnType<typeof rowsOf>) => rows.map(row => row.helper?.id ?? row.key)
    const whole = names(rowsOf(turn)), time = timeOf(turn)
    for (const step of turn.steps) if (step.kind === 'tool') step.detail = null
    expect(names(rowsOf(turn))).toEqual(whole)
    expect(timeOf(turn)).toEqual(time)
  })
  it('keeps a step that sent out a helper nobody knows', () => {
    const turn = third()
    turn.steps.push(tool(140, 141, 'Task', 'Never began', { detail: null }))
    turn.helpers.push(helperOf('late', 'Another one', 160, 170, [call(161, 169, [1, 1, 1, 1])]))
    expect(rowsOf(turn).filter(row => row.step?.kind === 'tool' && row.step.label === 'Never began').map(row => row.helper)).toEqual([undefined])
  })
  it('puts a helper behind the one that sent it out, however they are listed', () => {
    const { helpers } = third()
    expect(helperTree([helpers[2]!, helpers[3]!, helpers[1]!]).map(({ helper, depth }) => [helper.id, depth])).toEqual([['h4', 0], ['h2', 0], ['h3', 1]])
    expect(helperTree([{ ...helpers[2]!, parentId: 'gone' }])).toHaveLength(1)
  })
  it('splits a prompt between agents without counting a report twice', () => {
    const turn = third(), by = costByAgent(turn)
    expect(by.main + sum([...by.helpers.values()], value => value) + by.reports).toBeCloseTo(turn.cost + turn.helperCost, 9)
    expect(by.main).toBeCloseTo(turn.cost - 2 * 0.0095, 9)
    expect(by.reports).toBeCloseTo(0.021, 9)
  })
  it('counts the calls of helpers', () => { expect(callsOf(third())).toBe(10) })
  it('names what stands out and the step it belongs to', () => {
    expect(standoutsOf(whySample().turns[1]!)).toEqual([
      { key: 'problems', value: '1 step failed', note: 'npm test -- src/webhooks', k: 1, alert: true },
      { key: 'slowest', value: '22s', note: 'Call 2', k: 2 },
      { key: 'costliest', value: '$0.06 (37%)', note: 'Call 2', k: 2 },
      { key: 'added', value: '~2.3K tokens', note: 'npm test -- src/webhooks', k: 1 },
      { key: 'commands', value: '3, one after another', note: '', k: 1 },
    ])
    expect(standoutsOf(whySample().turns[0]!).at(-1)!.value).toBe('3 in 2 batches')
    expect(standoutsOf(whySample().turns[3]!)).toEqual([])
    expect(standoutsOf(whySample().turns[4]!).map(line => line.key)).toEqual(['slowest', 'costliest', 'commands'])
  })
  it('fills in money as calls and helpers finish', () => {
    const turn = third(), first = (turn.steps[0] as { cost: number }).cost
    expect(spentAt(turn, 13_999)).toBe(0)
    expect(spentAt(turn, 14_000)).toBeCloseTo(first, 9)
    expect(spentAt(turn, 74_000)).toBeCloseTo(first + turn.helpers[1]!.cost + turn.helpers[2]!.cost, 9)
    expect(spentAt(turn, 1e9)).toBeCloseTo(turn.cost + turn.helperCost, 9)
  })
})

describe('the whole session', () => {
  it('counts what helpers used', () => {
    const used = usedIn(whySample())!
    expect(used.commands).toEqual([['Bash', 3], ['Grep', 3], ['Edit', 2], ['Task', 2], ['Read', 1], ['Glob', 1]])
    expect([used.skills, used.servers, used.firstEdit]).toEqual([[['ship', 1]], [['linear', 1]], 39_000])
  })
  it('counts nothing when steps are missing, also in a helper', () => {
    const why = whySample()
    why.turns[2]!.helpers[0]!.truncatedSteps = 2
    expect(usedIn(why)).toBeNull()
  })
  it('does not take a failed edit for the first one', () => {
    const why = whySample();
    (why.turns[0]!.steps[4] as { isError: boolean }).isError = true
    expect(usedIn(why)!.firstEdit).toBe(4 * 60_000 + 71_000)
  })
  it('takes the first edit from a helper too, and from tools with other names for it', () => {
    const why = whySample(), helper = why.turns[2]!.helpers[0]!
    for (const turn of why.turns) turn.steps = turn.steps.filter(step => step.kind !== 'tool' || !/Edit|Write/.test(step.name))
    helper.steps.push(tool(3, 4, 'apply_patch', 'a.ts'))
    expect(usedIn(why)!.firstEdit).toBe(Date.parse(helper.delegatedAt!) + 4000 - Date.parse(why.startedAt))
  })
  it('adds the tokens of helpers', () => {
    const why = whySample()
    expect(allOf(why).output).toBe(why.tokens.output + sum(why.turns[2]!.helpers, helper => helper.tokens.output))
  })
  it('never shows an amount that is there as nothing', () => {
    expect([fineMoney(0.001), fineMoney(0), fineMoney(0.02)]).toEqual(['under $0.01', '$0.00', '$0.02'])
  })
})

describe('reasons', () => {
  it('name little context reused by the rule Optimize lists sessions by', () => {
    const of = (calls: number, cacheRead: number, input: number) => reasonsOf({ ...whySample(), findings: [], calls, tokens: { input, output: 9000, cacheRead, cacheWrite: 0 } }).map(reason => [reason.title, reason.line, reason.amount])
    expect(of(5, 58_000, 42_000)).toEqual([['It reused little of its context', '58% of its own input came from the cache, where the same text costs less.', null]])
    expect([of(5, 80_000, 20_000), of(4, 58_000, 42_000), of(5, 40_000, 34_000), of(5, 0, 0)]).toEqual([[], [], [], []])
    const source = readFileSync(join(__dirname, '../../../../src/optimize.ts'), 'utf8'), rule = (name: string) => new RegExp(`const ${name} = ([\\w_]+)`).exec(source)![1]!.replace(/_(?=\d)/g, '')
    expect([rule('LOW_CACHE_HIT_TARGET_PERCENT'), rule('LOW_CACHE_HIT_MIN_CALLS'), rule(rule('LOW_CACHE_HIT_MIN_INPUT_TOKENS'))].map(Number)).toEqual([LITTLE_CACHE.share * 100, LITTLE_CACHE.calls, LITTLE_CACHE.tokens])
  })
  const only = (finding: Partial<WhyFinding> & { kind: WhyFinding['kind'] }) => reasonsOf({ ...whySample(), findings: [{ id: 'x', turn: 1, usd: 1, share: 0.5, ...finding } as WhyFinding] })[0]!
  it('say what happened, in the order the tool gave them', () => {
    expect(reasonsOf(whySample()).map(reason => [reason.title, reason.line])).toEqual([
      ['One prompt cost 3 times the typical $0.13', '27% of the session, in 3 calls.'],
      ['The first call already carried 48K tokens', 'Instructions, tools and memory files. 12 later calls read them again.'],
      ['4 helpers did part of the work', 'Find every retry timeout cost the most, $0.05, and took 1m 22s.'],
      ['One result added about 13K tokens', 'retry.ts was sent again with each of 12 later calls.'],
      ['A command failed', 'Run the webhook tests: AssertionError: expected 6 to be 5 (src/webhooks/retry.test.ts:88)'],
      ['One call took 1m 35s', 'Opus 5.5 wrote 6.2K tokens in it.'],
      ['1m 23s with nothing running', 'The wait ended with a message to the agent.'],
    ])
  })
  it('do not call the costliest prompt a multiple of the typical one when it is close to it', () => {
    const hot = { kind: 'hotspot' as const, calls: 1, toolCalls: 0, models: [], alt: null }
    expect(only({ ...hot, median: 0.6 }).title).toBe('One prompt cost more than any other')
    expect(only({ ...hot, median: 0 }).title).toBe('One prompt cost more than any other')
    expect(only({ ...hot, median: 0.5 }).title).toBe('One prompt cost 2 times the typical $0.50')
    expect(only({ ...hot, median: 0.5 }).more).toEqual([])
  })
  it('say when a result was never sent again', () => {
    expect(only({ kind: 'carry', source: 'tool', tool: 'Read', label: 'a.ts', tokens: 11_000, calls: 1, writeUsd: 1, readUsd: 0 }).line).not.toMatch(/0|again with/)
  })
  it('take their share from the cost with helpers', () => {
    const why = whySample(), hot = { id: 'x', kind: 'hotspot', turn: 1, usd: 1, share: 0.9, calls: 3, toolCalls: 0, models: [], median: 0.5, alt: null } as unknown as WhyFinding
    expect(reasonsOf({ ...why, cost: 2, helperCost: 2, findings: [hot] })[0]!.line).toBe('25% of the session, in 3 calls.')
    expect(reasonsOf({ ...why, cost: 0, helperCost: 0, findings: [{ ...hot, usd: 0 } as WhyFinding] })[0]!.line).toContain('0% of the session')
  })
  it('do not compare with a typical cost that rounds to nothing', () => {
    expect(only({ kind: 'hotspot', calls: 1, toolCalls: 0, models: [], alt: null, usd: 0.1, median: 0.002 }).title).toBe('One prompt cost more than any other')
  })
  it('do not call the only prompt the costliest', () => {
    const why = whySample(), one = { ...why, turns: why.turns.slice(0, 1) }, hot = { id: 'x', kind: 'hotspot', turn: 1, usd: 1, share: 1, calls: 3, toolCalls: 2, models: [], median: 1, alt: null } as unknown as WhyFinding
    expect(reasonsOf({ ...one, findings: [hot] })).toEqual([])
    expect(reasonsOf({ ...one, findings: [{ ...hot, alt: { model: 'Sonnet 5', cost: 0.5 } } as WhyFinding] })[0]!.title).toBe('The whole session is one prompt')
  })
  it('have no amount when nothing was paid', () => {
    expect(only({ kind: 'failed', usd: 0, tool: 'Bash', label: 'x', description: '', userStopped: false, afterCalls: 0, error: { exitCode: null, cause: null, location: null, secondary: [] } }).amount).toBeNull()
  })
  it('speak of one helper as one, and of its reading only when it is known', () => {
    const none = { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 }, base = { kind: 'helpers' as const, turn: 3, loose: 0, nested: 0, models: [], descriptions: [], alt: null }
    expect(only({ ...base, direct: 1, calls: 1, minCalls: 1, maxCalls: 1, tokens: none } as never).more).toEqual(['It made 1 call.'])
    expect(only({ ...base, direct: 2, calls: 4, minCalls: 1, maxCalls: 3, tokens: { ...none, input: 1000, cacheRead: 3000 } } as never).more).toEqual(['They made 1 to 3 calls each. Each call read 1K tokens on average.'])
  })
  it('do not split a single call', () => {
    const hot = { kind: 'hotspot' as const, models: [], alt: null, usd: 0.1, median: 0.002 }
    expect(only({ ...hot, calls: 1, toolCalls: 1 } as never).more).toEqual([])
    expect(only({ ...hot, calls: 2, toolCalls: 1 } as never).more).toEqual(['1 of its 2 calls asked for commands or files.'])
  })
  it('do not blame a command someone stopped', () => {
    const reason = only({ kind: 'failed', tool: 'Bash', label: 'npm run dev', description: '', userStopped: true, afterCalls: 1, error: { exitCode: 137, cause: 'killed', location: null, secondary: [] } })
    expect([reason.line, reason.more]).toEqual(['npm run dev', []])
    expect(reason.title).not.toContain('failed')
  })
})

describe('amounts in other languages', () => {
  it('say none as French does', () => {
    setCurrentLocale('fr')
    expect([0, 1, 2].map(count => many('commands', count))).toEqual(['0 commande', '1 commande', '2 commandes'])
    setCurrentLocale('ja')
    expect(many('why.hint', 1)).not.toContain('1')
  })
})

describe('the list', () => {
  const row = (over: Partial<SessionRow>) => ({ ...rowSample(), contributions: undefined, ...over }) as SessionRow
  const entry = (over: Partial<SessionRow>) => { const one = row(over); return { row: one, cost: one.cost, calls: one.calls, tokens: 0 } }
  const tool = (id: string) => id === 'claude' ? 'Claude' : id
  it('names a session by its title, its first prompt, or where it ran', () => {
    expect([nameOf(row({ title: 'A', opening: 'b' }), tool), nameOf(row({ title: '', opening: 'b' }), tool), nameOf(row({ title: undefined, opening: undefined }), tool)]).toEqual(['A', 'b', 'Claude in api'])
  })
  it('counts the prompts someone typed, not those of helpers', () => {
    expect(ownPrompts(row({ turns: 9, subagents: [{ turns: 3 }, { turns: 2 }] as SessionRow['subagents'] }))).toBe(4)
  })
  it('gives a typical cost from five sessions on, and skips the free ones', () => {
    const rows = [1, 2, 3, 4, 0].map((cost, i) => row({ sessionId: String(i), cost }))
    expect(typicalIn(rows, rows[0]!)).toBeNull()
    expect(typicalIn([...rows, row({ sessionId: 'x', cost: 10 })], rows[0]!)).toBe(3)
    expect(typicalIn([...rows, row({ cost: 10 }), row({ cost: 5 })], rows[0]!)).toBe(3.5)
    expect(typicalIn([...rows, row({ cost: 10, place: { key: 'other', name: 'other' } })], rows[0]!)).toBeNull()
  })
  it('takes the result of its own project, and lists the unknown ones last', () => {
    const detail = (project: string, category: string) => ({ sessionId: 'a', project, category }) as YieldJsonReport['details'][number]
    const results = resultsOf({ details: [detail('one', 'productive'), detail('two', 'reverted')] } as YieldJsonReport)!
    const list = [entry({ sessionId: 'b' }), entry({ sessionId: 'a', project: 'two' }), entry({ sessionId: 'a', project: 'one' })]
    expect(list.map(({ row: one }) => outcomeOf(results, one))).toEqual([null, 'reverted', 'committed'])
    expect(sortRows(list, readSort('result:up'), results, tool).map(({ row: one }) => one.project)).toEqual(['one', 'two', '-Users-alex-code-api'])
  })
  it('finds every word anywhere in a session', () => {
    const list = [entry({ title: 'Fix login', sessionId: 'a' }), entry({ title: 'Other', sessionId: 'b', branches: ['feat/login'] }), entry({ title: 'None', sessionId: 'c', branches: [] })]
    expect(searchRows(list, ' LOGIN  api ', tool).map(({ row: one }) => one.sessionId)).toEqual(['a', 'b'])
    expect(searchRows(list, '  ', tool)).toBe(list)
  })
  it('sorts names from A and numbers from the largest, and turns around on a second click', () => {
    expect([sortText(readSort('cost'), 'title'), sortText(readSort('title:up'), 'title'), sortText(readSort('title'), 'tokens'), sortText(readSort('tokens'), 'tokens')]).toEqual(['title:up', 'title', 'tokens', 'tokens:up'])
    expect(readSort('calls')).toEqual({ by: 'cost', up: false })
    const list = [entry({ sessionId: 'a', cost: 1, title: 'b' }), entry({ sessionId: 'b', cost: 3, title: 'C' }), entry({ sessionId: 'c', cost: 2, title: 'a', startedAt: 'broken' })]
    const ids = (sort: string) => sortRows(list, readSort(sort), null, tool).map(({ row: one }) => one.sessionId).join('')
    expect([ids('cost'), ids('cost:up'), ids('title:up'), ids('recent'), ids('result:up')]).toEqual(['bca', 'acb', 'cab', 'bac', 'bca'])
  })
  it('groups days from the newest and everything else from the costliest', () => {
    const list = [entry({ sessionId: 'a', cost: 1, startedAt: new Date(2026, 11, 20, 9).toISOString() }), entry({ sessionId: 'b', cost: 3, startedAt: new Date(2026, 11, 18, 9).toISOString(), provider: 'codex' }), entry({ sessionId: 'c', cost: 1, startedAt: 'broken' })]
    expect(groupRows(list, 'day').map(group => group.key)).toEqual(['2026-12-20', '2026-12-18', ''])
    expect(groupRows(list, 'tool').map(group => [group.key, group.cost])).toEqual([['codex', 3], ['claude', 2]])
    expect(firstRows(groupRows(list, 'tool'), 2).map(({ group, entries }) => [group.key, entries.length])).toEqual([['codex', 1], ['claude', 1]])
    expect(firstRows(groupRows(list, 'tool'), 1)).toHaveLength(1)
  })
  it('opens the session a helper belongs to', () => {
    const child = row({ sessionId: 'child' }), parent = row({ sessionId: 'p', subagents: [child] as SessionRow['subagents'] })
    expect(rowForKey([parent], `claude\0${child.project}\0child`)).toBe(parent)
    expect(rowForKey([parent], 'claude\0x\0child')).toBeUndefined()
  })
  it('opens the session of the right account, and one of them when nobody said which', () => {
    const [work, home, alone] = [row({ sessionId: 'a', account: 'work' }), row({ sessionId: 'a', account: 'home' }), row({ sessionId: 'b' })], rows = [work, home, alone]
    expect(rows.map(one => rowForKey(rows, sessionRowKey(one)))).toEqual([work, home, alone])
    expect(new Set(rows.map(sessionRowKey)).size).toBe(3)
    expect(rowForKey(rows, sessionRowKey({ ...work, account: undefined }))).toBe(work)
    expect(rowForKey([alone], sessionRowKey({ ...alone, account: 'home' }))).toBe(alone)
  })
})
