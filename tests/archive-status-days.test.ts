import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildStatusDays, mergeStatusDays } from '../src/archive/status-days.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { parseAllSessions } from '../src/parser.js'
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
