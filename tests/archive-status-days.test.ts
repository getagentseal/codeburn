import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { buildStatusDays, mergeStatusDays, rangeTurnFacts } from '../src/archive/status-days.js'
import { aggregateModelEfficiency } from '../src/model-efficiency.js'
import { aggregateModelTaskTurns } from '../src/telemetry-snapshot.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { currentArchiveDays, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { HEADLINE_PERIODS } from '../src/usage-aggregator.js'
import { openWriter } from '../src/archive/database.js'
import { dayWriter, readStatusDays } from '../src/archive/status-facts.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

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
  dayWriter(db)(1, 0, [day])
  const [read] = readStatusDays(db, new Set([1]), new Map(), day.date, day.date)
  db.close()
  expect(Object.keys(read.projects!)).toEqual(Object.keys(day.projects!))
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
