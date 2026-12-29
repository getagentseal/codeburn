import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { toDateString, type DailyEntry } from '../src/daily-cache.js'
import { setModelAliases, setPriceOverrides } from '../src/models.js'
import { buildRecap, recapOffer, recapRange } from '../src/recap.js'
import { createRecapServer, RecapProgress } from '../src/recap-page.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

const NOW = new Date(2026, 11, 20, 13)
const at = (day: number, hour = 9, minute = 0) => new Date(2026, 11, day, hour, minute)
const daysAgo = (n: number, now = NOW) => toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n))

const model = (calls: number) => ({ calls }) as DailyEntry['models'][string]
function day(date: string, models: Record<string, number> = { 'Opus 5.5': 10 }, tool = 'claude'): DailyEntry {
  const calls = Object.values(models).reduce((sum, n) => sum + n, 0)
  return {
    date,
    calls,
    editTurns: 4,
    oneShotTurns: 3,
    models: Object.fromEntries(Object.entries(models).map(([name, n]) => [name, model(n)])),
    providers: { [tool]: { calls, cost: 0, savingsUSD: 0 } },
  } as unknown as DailyEntry
}
const lastDays = (n: number, now = NOW) => Array.from({ length: n }, (_, i) => day(daysAgo(n - 1 - i, now)))

const call = (time: Date, over: Partial<ParsedApiCall> = {}) =>
  ({ provider: 'claude', model: 'claude-opus-5-5', timestamp: time.toISOString(), tools: [], bashCommands: [], costUSD: 0, ...over }) as ParsedApiCall
const turn = (userMessage: string, times: Date[], over: Partial<ParsedApiCall> = {}) => ({
  userMessage,
  timestamp: times[0]!.toISOString(),
  assistantCalls: times.map(time => call(time, over)),
})
const session = (sessionId: string, turns: ReturnType<typeof turn>[], over: Partial<SessionSummary> = {}) =>
  ({ sessionId, project: 'secret-client', title: 'Secret title', turns, ...over }) as unknown as SessionSummary
const project = (...sessions: SessionSummary[]): ProjectSummary[] =>
  [{ project: 'secret-client', projectPath: '/work/secret-client', sessions }] as unknown as ProjectSummary[]
const helper = (id: string, parent: string, times: Date[]) => session(id, [turn('do it', times)], { isSidechain: true, parentSessionId: parent })
const facts = (projects: ProjectSummary[]) => buildRecap(lastDays(30), projects, 'year', NOW)!

describe('the days of a recap', () => {
  it('are offered from a week on, as the year or the last 30 days', () => {
    expect(recapOffer([], NOW)).toBeUndefined()
    expect(recapOffer(lastDays(6), NOW)).toBeUndefined()
    expect(recapOffer(lastDays(7), NOW)).toEqual({ year: null })
    expect(recapOffer(lastDays(80), NOW)).toEqual({ year: 2026 })
  })

  it('is the year when there is more than a month of history', () => {
    const recap = buildRecap(lastDays(80), [], 'year', NOW)!
    expect(recap.facts).toMatchObject({ year: 2026, span: 80, days: 80 })
  })

  it('is the last 30 days for a short history, and when asked for', () => {
    expect(buildRecap(lastDays(12), [], 'year', NOW)!.facts.span).toBe(12)
    expect(buildRecap(lastDays(80), [], '30days', NOW)!.facts.span).toBe(30)
    expect(recapRange('30days', NOW).start).toEqual(new Date(2026, 10, 21))
  })

  it('stays with the old year until the end of January', () => {
    const now = new Date(2027, 0, 12, 13)
    expect(recapRange('year', now).start).toEqual(new Date(2026, 0, 1))
    const recap = buildRecap(lastDays(80, now), [], 'year', now)!
    expect(recap.facts.year).toBe(2026)
    expect(recap.days.at(-1)![0]).toBe('2026-12-31')
    expect(recapRange('year', new Date(2027, 1, 1)).start).toEqual(new Date(2027, 0, 1))
  })

  it('is nothing without usage', () => {
    expect(buildRecap([], [], 'year', NOW)).toBeNull()
    expect(buildRecap([day('2026-03-02'), day('2026-03-09')], [], 'year', NOW)).toBeNull()
  })

  it('counts the streak up to the last day and names the last day off', () => {
    const days = lastDays(60).filter(({ date }) => date !== daysAgo(20))
    const recap = buildRecap(days, [], 'year', NOW)!
    expect(recap.facts).toMatchObject({ span: 60, days: 59, streak: 20, lastOff: daysAgo(20) })
    expect(recap.days.find(([date]) => date === daysAgo(20))).toEqual([daysAgo(20), 0, ''])
  })

  it('does not call an old day off the last one after a break', () => {
    const days = lastDays(60).filter(({ date }) => date !== daysAgo(20) && date < daysAgo(3))
    expect(buildRecap(days, [], 'year', NOW)!.facts).toMatchObject({ streak: 16 })
    expect(buildRecap(days, [], 'year', NOW)!.facts.lastOff).toBeUndefined()
  })
})

describe('models and tools', () => {
  afterEach(() => {
    setPriceOverrides({})
    setModelAliases({})
  })

  it('names only models that everybody knows, also when a private one has a price or an alias', () => {
    setPriceOverrides({ 'acme-internal-coder': { input: 1, output: 2 } })
    setModelAliases({ 'my-coder': 'acme-internal-coder' })
    const days = lastDays(9)
    days[8] = day(daysAgo(0), { 'acme-internal-coder': 90, 'Haiku 4.5 (Bedrock us)': 5, 'Opus 5.5': 1 })
    const recap = buildRecap(days, [], 'year', NOW)!
    expect(recap.weeks).toEqual([
      [daysAgo(8), { 'Opus 5.5': 20 }],
      [daysAgo(6), { 'Opus 5.5': 61, Others: 90, 'Haiku 4.5': 5 }],
    ])
    expect(recap.facts).toMatchObject({ model: 'Opus 5.5', modelDays: 9 })
    expect(JSON.stringify(recap)).not.toContain('acme')
  })

  it('puts the models that are used less together by family', () => {
    const days = lastDays(7)
    days[6] = day(daysAgo(0), {
      'Opus 5.5': 900, 'Sonnet 5.5': 500, 'Fable 5.2': 400, 'Opus 5': 90, 'Opus 5.6': 80, 'GPT-5.5': 70, 'GPT-5.4': 60, 'Haiku 4.5': 50, 'Gemini 2.5 Pro': 5, 'o3': 4,
    })
    const recap = buildRecap(days, [], 'year', NOW)!
    expect(recap.weeks.at(-1)![1]).toEqual({ 'Opus 5.5': 960, 'Sonnet 5.5': 500, 'Fable 5.2': 400, 'Other Opus': 170, GPT: 130, 'Haiku 4.5': 50, Others: 9 })
  })

  it('draws a long history with few points and skips the time without work', () => {
    const days = lastDays(300).filter(({ date }) => date > daysAgo(100) || date < daysAgo(200))
    const { weeks } = buildRecap(days, [], 'year', NOW)!
    expect(weeks.length).toBeLessThanOrEqual(12)
    expect(weeks.every(([, models]) => models['Opus 5.5']! > 0)).toBe(true)
  })

  it('counts the days of each tool, but not a gateway in front of them', () => {
    const days = [...lastDays(9).slice(0, 8), day(daysAgo(0), { 'GPT-5.5': 3 }, 'codex')]
    days[0]!.providers['vercel-gateway'] = { calls: 500, cost: 0, savingsUSD: 0 }
    const { tools } = buildRecap(days, [], 'year', NOW)!.facts
    expect(tools.n).toBe(2)
    expect(tools.top.map(([id, , n]) => [id, n])).toEqual([['claude', 8], ['codex', 1]])
  })

  it('counts the work of thousands of helpers', () => {
    const times = Array.from({ length: 60 }, (_, i) => at(12, 10, i))
    const many = Array.from({ length: 3500 }, (_, i) => helper(`h${i}`, 'main', times))
    expect(facts(project(session('main', [turn('go', [at(12, 9, 59)])]), ...many)).facts).toMatchObject({ helpers: 3500, oneWord: 210_001 })
  })

  it('compares days only from when no tool has deleted its logs', () => {
    const mainOf = (days: DailyEntry[]) => Object.entries(buildRecap(days, [], 'year', NOW)!.facts.tools.main)
    const cursor = lastDays(90).map(({ date }) => day(date, undefined, 'cursor'))
    expect(mainOf(cursor)).toHaveLength(90)
    expect(mainOf([...cursor.slice(0, 70), ...lastDays(20)])).toEqual(lastDays(20).map(({ date }) => [date, 'claude']))
    expect(mainOf([...cursor.slice(0, 87), ...lastDays(3)])).toEqual([])
    const both = lastDays(90)
    for (const { providers } of both.slice(-15)) providers.gemini = { calls: 1, cost: 0, savingsUSD: 0 }
    expect(mainOf(both)).toHaveLength(15)
    expect(mainOf([...both.slice(0, 75), ...lastDays(15).map((entry, i) => (i ? entry : both[75]!))])).toHaveLength(90)
  })
})

describe('what happened in the sessions', () => {
  it('counts helpers that work at the same moment and ends one after a long pause', () => {
    const recap = facts(project(
      session('main', [turn('go', [at(10)])]),
      helper('a', 'main', [at(10, 9, 1), at(10, 9, 5), at(10, 9, 50)]),
      helper('b', 'main', [at(10, 9, 2), at(10, 9, 4)]),
      helper('c', 'main', [at(10, 9, 30), at(10, 9, 31)]),
    ))
    expect(recap.facts.helpers).toBe(2)
    expect(recap.helperDay).toBe('2026-12-10')
  })

  it('joins a helper that worked in two projects', () => {
    const parts = [helper('a', 'main', [at(10, 9, 1), at(10, 9, 5)]), helper('a', 'main', [at(10, 9, 2), at(10, 9, 4)])]
    expect(facts([...project(parts[0]!), ...project(parts[1]!)]).facts.helpers).toBe(1)
  })

  it('credits a prompt of one word with its own steps and those of the helpers it started', () => {
    const { word, oneWord } = facts(project(
      session('main', [
        turn('Please plan the work', [at(10, 8)]),
        turn('Continue.', [at(10, 9), at(10, 9, 10)]),
        turn('<task-notification>done</task-notification>', [at(10, 10, 5)]),
        turn('This session is being continued from a previous conversation.', [at(10, 10, 20)]),
        turn('Now something else', [at(10, 11), at(10, 11, 1), at(10, 11, 2)]),
      ]),
      helper('before', 'main', [at(10, 8, 30), at(10, 9, 5)]),
      helper('started', 'main', [at(10, 9, 20), at(10, 11, 40)]),
    )).facts
    expect(oneWord).toBe(6)
    expect(word).toEqual({ date: '2026-12-10', steps: 6, half: [3, 0, 2, 0, 0, 1] })
  })

  it('finds days around the clock, the busiest hour and shell commands', () => {
    const everyHour = Array.from({ length: 24 }, (_, hour) => at(12, hour))
    const recap = facts(project(session('main', [turn('go', everyHour), turn('more', [at(12, 15, 30), at(13, 15)], { tools: ['Bash', 'Read', 'Bash'] })])))
    expect(recap.roundDays).toEqual(['2026-12-12'])
    expect(recap.facts).toMatchObject({ round: 1, peak: 15, commands: 4 })
    expect(recap.hours[15]).toBe(3)
  })

  it('says who the person talks to only when helpers of another kind do most of the work', () => {
    const minutes = [1, 2, 3, 4, 5, 6].map(minute => at(10, 9, minute))
    const talk = session('main', minutes.slice(1).map((time, i) => turn(`prompt ${i}`, [time], { model: 'claude-fable-5-2' })))
    const scripts = minutes.map((time, i) => session(`script-${i}`, [turn('run', [time], { provider: 'codex', model: 'gpt-5.5' })]))
    const work = [helper('a', 'main', minutes), helper('b', 'main', minutes)]
    expect(facts(project(talk, ...scripts, ...work)).facts.boss).toEqual({ talk: 'Fable', work: 'Opus' })
    expect(facts(project(talk, ...scripts)).facts.boss).toBeUndefined()
  })

  it('leaves out sessions before the first day of the recap', () => {
    const recap = buildRecap(lastDays(5), project(session('old', [turn('go', [at(2)])])), 'year', NOW)!
    expect(recap.hours.every(n => n === 0)).toBe(true)
  })

  it('never carries a project, a title, a path or a prompt', () => {
    const recap = facts(project(session('main', [turn('Codename', [at(10), at(10, 9, 5)])])))
    expect(recap.facts.oneWord).toBe(2)
    expect(JSON.stringify(recap)).not.toMatch(/secret|codename|\/work|title|main-session/i)
  })
})

describe('the work of other computers', () => {
  const elsewhere = (date: string, calls: number, topModels = [{ name: 'Opus 5.5', calls }]) => ({ date, calls, topModels })

  it('makes a year of it when only the other computer has worked that long', () => {
    const old = Array.from({ length: 200 }, (_, i) => elsewhere(daysAgo(202 - i), 20))
    expect(buildRecap(lastDays(3), [], 'year', NOW)!.facts).toMatchObject({ span: 3, days: 3 })
    const { facts, days } = buildRecap(lastDays(3), [], 'year', NOW, old)!
    expect(facts).toMatchObject({ span: 203, days: 203, streak: 203, model: 'Opus 5.5', modelDays: 203 })
    expect([days[0], days.at(-1)]).toEqual([[daysAgo(202), 20, 'Opus 5.5'], [daysAgo(0), 10, 'Opus 5.5']])
  })

  it('adds up a day of several computers, with the steps whose model nobody named', () => {
    const { days, weeks } = buildRecap([day(daysAgo(0))], [], 'year', NOW, [elsewhere(daysAgo(0), 30, [{ name: 'GPT-5.5', calls: 12 }, { name: 'secret-deployment', calls: 3 }]), { date: daysAgo(0), calls: 5, topModels: [] }])!
    expect(days).toEqual([[daysAgo(0), 45, 'Others']])
    expect(weeks).toEqual([[daysAgo(0), { 'Opus 5.5': 10, 'GPT-5.5': 12, Others: 23 }]])
  })

  it('counts the steps a computer says it took, whatever its models add up to', () => {
    expect(buildRecap([day(daysAgo(0))], [], 'year', NOW, [elsewhere(daysAgo(1), 1, [{ name: 'Opus 5.5', calls: 4 }])])!.days.map(([, steps]) => steps)).toEqual([1, 10])
  })

  it('leaves out a day that has only begun where the other computer is', () => {
    expect(buildRecap([day(daysAgo(29))], [], '30days', NOW, [elsewhere(daysAgo(-1), 5)])!.facts).toMatchObject({ span: 1, days: 1 })
  })

  it('leaves out what only this computer knows, unless nearly all of the work was here', () => {
    const work = project(session('a', [turn('go', [at(20, 9), at(20, 10)], { tools: ['Bash'] })]), helper('b', 'a', [at(20, 9)]))
    const alone = buildRecap(lastDays(30), work, 'year', NOW)!
    expect(buildRecap(lastDays(30), work, 'year', NOW, [elsewhere(daysAgo(1), 30)])!.facts).toMatchObject({ tools: alone.facts.tools, edits: 120, commands: 2, peak: 9 })
    const shared = buildRecap(lastDays(30), work, 'year', NOW, [elsewhere(daysAgo(1), 40)])!
    expect(shared.facts).toMatchObject({ tools: { n: 0, top: [], main: {} }, edits: 0, firstTime: 0, commands: 0, peak: -1, round: 0, merged: 0, bestMerge: null, helpers: 1, oneWord: alone.facts.oneWord })
    expect(shared.facts.boss).toBeUndefined()
    expect([shared.hours.some(Boolean), shared.merges, shared.roundDays]).toEqual([false, [], []])
  })
})

describe('the page', () => {
  let server: Server | undefined
  afterEach(() => server?.close())
  const get = (path: string, host: string) => new Promise<[number, string]>((resolve, reject) => {
    const { port } = server!.address() as AddressInfo
    request({ host: '127.0.0.1', port, path, headers: { host } }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk }).on('end', () => resolve([res.statusCode!, body]))
    }).on('error', reject).end()
  })

  it('is served to this computer and not to a website that points its name here', async () => {
    const progress = new RecapProgress()
    server = createRecapServer('<p>recap</p>', () => ({ reading: progress.reading }))
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    expect(await get('/', '127.0.0.1')).toEqual([200, '<p>recap</p>'])
    expect(await get('/state', '127.0.0.1')).toEqual([200, '{"reading":{"done":0,"total":0,"tools":[]}}'])
    expect(await get('/?style=city', '127.0.0.1')).toEqual([200, '<p>recap</p>'])
    expect(await get('/', 'evil.example')).toEqual([403, ''])
    expect(await get('/state', 'evil.example')).toEqual([403, ''])
    expect(await get('/other', 'localhost')).toEqual([404, ''])
  })

  it('shows each tool once and keeps it read when the history is looked through again', () => {
    const progress = new RecapProgress()
    const look = (bytes: Record<string, number>) => progress.hear({ kind: 'providers', providers: ['claude', 'cursor', 'grok'], bytes })
    look({ claude: 900, grok: 100 })
    progress.hear({ kind: 'tick', provider: 'claude', done: 1, total: 2, bytes: { done: 450, total: 900 } })
    progress.hear({ kind: 'provider', provider: 'grok', state: 'done' })
    const tools = [{ id: 'claude', name: 'Claude', isRead: false }, { id: 'grok', name: 'Grok Build', isRead: true }]
    expect(progress.reading).toEqual({ done: 550, total: 1000, tools })
    look({})
    expect(progress.reading).toEqual({ done: 0, total: 0, tools })
  })
})
