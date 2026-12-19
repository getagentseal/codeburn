import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { buildStatusDays, mergeStatusDays, rangeTurnFacts } from '../src/archive/status-days.js'
import { aggregateModelEfficiency } from '../src/model-efficiency.js'
import { aggregateModelTaskTurns } from '../src/telemetry-snapshot.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { currentArchiveDays, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange, HEADLINE_PERIODS } from '../src/usage-aggregator.js'
import { dailyCachePath, loadDailyCache, type DailyEntry } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { openWriter } from '../src/archive/database.js'
import { dayWriter, readStatusDays } from '../src/archive/status-facts.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('adds tool, category and project dimensions without counting a continued session twice', async () => {
  const now = new Date().toISOString()
  const tool = { type: 'tool_use', name: 'Edit', input: { file_path: 'demo.ts' }, id: 'tool' }
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 50, now, [tool])))
  const projects = await parseAllSessions(undefined, 'claude')
  const prefix = buildStatusDays(projects)
  const continuation = buildStatusDays(projects, true)
  const [day] = mergeStatusDays(JSON.parse(JSON.stringify([...prefix, ...continuation])))
  expect(day).toMatchObject({ calls: 2, sessions: 1, outputTokens: 100, providers: { claude: { calls: 2, sessions: 1 } } })
  expect(day.byTool.Edit).toMatchObject({ calls: 2, outputTokens: 100, inputTokens: 2400 })
  expect(Object.values(day.byProject)).toEqual([day.byTool.Edit])
  expect(Object.values(day.byCategory)).toEqual([day.byTool.Edit])
  expect(Object.values(day.projects!)[0].sessions).toBe(1)
  expect(prefix[0]).toMatchObject(aggregateProjectsIntoDays(projects)[0])
})

it('reads back stored day names that join their parts with a NUL', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 50, now)))
  const [day] = buildStatusDays(await parseAllSessions(undefined, 'claude'))
  expect(Object.keys(day.projects!)[0]).toContain('\0')
  const { db } = openWriter(':memory:')
  db.exec(`INSERT INTO sources (id, provider, path, ordinal, cursor) VALUES (1, 'claude', 'first', 0, '{}')`)
  dayWriter(db, 'claude')(1, 0, [day])
  const [read] = readStatusDays(db, new Set([1]), new Map(), day.date, day.date)
  db.close()
  expect(Object.keys(read.projects!)).toEqual(Object.keys(day.projects!))
})

it("reads only Claude's day rows, whatever other tools stored on the same days", async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('first', 50, now)))
  const [day] = buildStatusDays(await parseAllSessions(undefined, 'claude'))
  const { db } = openWriter(':memory:')
  db.exec(`INSERT INTO sources (id, provider, path, ordinal, cursor) VALUES (1, 'claude', 'first', 0, '{}')`)
  dayWriter(db, 'claude')(1, 0, [day])
  const tool = dayWriter(db, 'qwen')
  for (let id = 2; id < 52; id++) {
    db.exec(`INSERT INTO sources (id, provider, path, ordinal, cursor) VALUES (${id}, 'qwen', 'qwen:entry:${id}', ${id}, '{}')`)
    tool(id, 0, [day])
  }
  // Rows the read is handed, counted as SQLite gives them.
  let handed = 0
  const counting = new Proxy(db, { get: (target, key) => key !== 'prepare' ? Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key)
    : (sql: string) => {
      const statement = target.prepare(sql)
      return new Proxy(statement, { get: (inner, name) => name !== 'iterate' ? Reflect.get(inner, name).bind(inner)
        : function* (params: Record<string, string>) { for (const row of inner.iterate(params)) { handed++; yield row } } })
    } })
  const [read] = readStatusDays(counting, new Set([1]), new Map(), day.date, day.date)
  const own = Number(db.prepare(`SELECT count(*) AS n FROM status_days WHERE provider='claude'`).get()!.n)
  db.close()
  expect(read).toEqual(day)
  expect(handed).toBe(own)
})

it('reads a turn that crosses midnight once for both days it is stored under', async () => {
  const late = new Date()
  late.setDate(late.getDate() - 2)
  late.setHours(23, 50, 0, 0)
  const early = new Date(late.getTime() + 20 * 60 * 1000)
  writeFileSync(file(), jsonl(prompt('p', late.toISOString()), reply('a1', 10, late.toISOString()), reply('a2', 20, early.toISOString())))
  const days = buildStatusDays(await parseAllSessions(undefined, 'claude'))
  expect(days.map(day => Object.keys(day.spans).length)).toEqual([1, 1])
  const { db } = openWriter(':memory:')
  db.exec(`INSERT INTO sources (id, provider, path, ordinal, cursor) VALUES (1, 'claude', 'first', 0, '{}')`)
  dayWriter(db, 'claude')(1, 0, days)
  const read = readStatusDays(db, new Set([1]), new Map(), days[0].date, days[1].date)
  db.close()
  const [first, second] = read.map(day => Object.values(day.spans)[0])
  expect(first).toEqual(Object.values(days[0].spans)[0])
  expect(second).toBe(first)
})

it('matches parsed days in each menu period when the first session turn predates the range', async () => {
  const now = new Date().toISOString()
  const old = new Date(Date.now() - 40 * 86400_000).toISOString()
  const tool = { type: 'tool_use', name: 'Edit', input: { file_path: 'file.ts' }, id: 'tool' }
  writeFileSync(file(), jsonl(
    prompt('first', old), reply('old', 10, old),
    prompt('last', now), reply('new', 20, now, [tool]),
  ))
  expect((await buildArchive()).complete).toBe(true)
  for (const period of HEADLINE_PERIODS) {
    const { range } = getDateRange(period)
    const expected = aggregateProjectsIntoDays(await parseAllSessions(range, 'claude'))
    const actual = await withArchiveRead(async () => currentArchiveDays(range))
    if ('reason' in actual) throw new Error(actual.reason)
    expect(actual.value?.map(({ byTool, byProject, byCategory, efficiency, modelTasks, spans, ...day }) => day), period).toEqual(expected)
    if (period === 'today') {
      expect(actual.value).toMatchObject([{ calls: 1, sessions: 1, byTool: { Edit: { calls: 1 } } }])
    }
  }
})

it('sums model efficiency and model tasks from day facts like the session path, slicing turns that cross midnight', async () => {
  const day = (offset: number, hour: number) => {
    const at = new Date()
    at.setDate(at.getDate() - offset)
    at.setHours(hour, 0, 0, 0)
    return at.toISOString()
  }
  const edit = (id: string) => ({ type: 'tool_use', name: 'Edit', input: { file_path: `${id}.ts` }, id })
  const bash = (id: string) => ({ type: 'tool_use', name: 'Bash', input: { command: 'npm test' }, id })
  const other = (id: string, output: number, at: string, content: unknown[]) => {
    const line = reply(id, output, at, content)
    return { ...line, message: { ...line.message, model: 'claude-opus-4-5' } }
  }
  writeFileSync(file(), jsonl(
    prompt('a', day(40, 10)), reply('a1', 10, day(40, 10), [edit('e1')]),
    prompt('b', day(8, 23)), reply('b1', 10, day(8, 23), [edit('e2')]), other('b2', 30, day(7, 1), [bash('b'), edit('e3')]),
    reply('b3', 5, day(7, 2), [edit('e4')]),
    prompt('c', day(1, 9)), other('c1', 20, day(1, 9), [edit('e5')]),
    prompt('d', day(0, 0)), reply('d1', 7, day(0, 0)),
  ))
  expect((await buildArchive()).complete).toBe(true)
  const sums = (facts: Map<string, Record<string, unknown>>) => Object.fromEntries([...facts].map(([model, stats]) =>
    [model, Object.fromEntries(['editTurns', 'oneShotTurns', 'retries', 'retriedTurns', 'editCostUSD', 'retriedEditCostUSD'].map(key => [key, stats[key]]))]))
  for (const period of [...HEADLINE_PERIODS, 'all']) {
    const { range } = getDateRange(period)
    const projects = await parseAllSessions(range, 'claude')
    const result = await withArchiveRead(async () => rangeTurnFacts(currentArchiveDays(range)!, range))
    if ('reason' in result) throw new Error(result.reason)
    const tasks = Object.fromEntries(aggregateModelTaskTurns(projects).map(row => [`${row.model}\u0000${row.category}`, row]))
    expect(result.value.modelTasks, period).toEqual(tasks)
    const actual = result.value.efficiency
    for (const row of Object.values(actual)) for (const key of ['editCostUSD', 'retriedEditCostUSD']) row[key] = Math.round(Number(row[key]) * 1e9)
    const expected = sums(aggregateModelEfficiency(projects))
    for (const row of Object.values(expected)) for (const key of ['editCostUSD', 'retriedEditCostUSD']) row[key] = Math.round(Number(row[key]) * 1e9)
    expect(actual, period).toEqual(expected)
  }
})

it('hydrates the daily cache from day facts with the project rows the session path stores', async () => {
  const app = join(process.env.HOME!, 'work', 'app')
  const other = join(process.env.HOME!, 'work', 'other')
  for (const dir of [join(app, '.git'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  const logs = join(process.env.CLAUDE_CONFIG_DIR!, 'projects')
  const said = (uuid: string, time: string, cwd: string) => ({ ...prompt(uuid, time), cwd })
  const answer = (id: string, output: number, time: string, cwd: string) => ({ ...reply(id, output, time), cwd })
  // The app folder is named by its own log's folder; a call from another log that
  // moves into it takes that name, which only a walk over both logs can see.
  const own = join(logs, 'a-app', 'own.jsonl')
  const away = join(logs, 'b-other', 'away.jsonl')
  for (const path of [own, away]) mkdirSync(dirname(path), { recursive: true })
  writeFileSync(own, jsonl(said('a', at(5, 10), app), answer('a1', 10, at(5, 10, 1), app)))
  writeFileSync(away, jsonl(
    said('b', at(5, 11), other), answer('b1', 20, at(5, 11, 1), other),
    said('c', at(5, 12), app), answer('c1', 30, at(5, 12, 1), app),
  ))
  await loadPricing()
  expect((await buildArchive()).complete).toBe(true)
  const info = getDateRange('30days')
  const opts = { provider: 'all', optimize: false, timeline: false, pullRequests: false }
  const rows = (days: DailyEntry[]) => days.map(day => ({ date: day.date, projects: day.projects, claude: day.providers.claude?.projects }))
  const read = await withArchiveRead(() => buildMenubarPayloadForRange(info, opts), true)
  if ('reason' in read) throw new Error(read.reason)
  const archived = rows((await loadDailyCache()).days)
  rmSync(dailyCachePath())
  await buildMenubarPayloadForRange(info, opts)
  const normal = rows((await loadDailyCache()).days)
  expect(Object.keys(normal[0]!.projects!)).toHaveLength(2)
  expect(archived).toEqual(normal)
})
