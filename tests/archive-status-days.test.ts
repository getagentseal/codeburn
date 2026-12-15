import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { buildStatusDays, mergeStatusDays } from '../src/archive/status-days.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { currentArchiveDays, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { HEADLINE_PERIODS } from '../src/usage-aggregator.js'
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
    expect(actual.value?.map(({ byTool, byProject, byCategory, ...day }) => day), period).toEqual(expected)
    if (period === 'today') {
      expect(actual.value).toMatchObject([{ calls: 1, sessions: 1, byTool: { Edit: { calls: 1 } } }])
    }
  }
})
