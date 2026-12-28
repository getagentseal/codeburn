import { expect, it } from 'vitest'
import { numbers, presets, type Report } from '../../src/sharing/sync-types.js'
import { viewReports } from '../../src/sharing/sync-view.js'
import { projectDays } from '../../src/sharing/sync-source.js'
import { aggregateProjectsIntoDays } from '../../src/day-aggregator.js'
import type { ProjectSummary } from '../../src/types.js'
const date = '2026-12-15',
  range = { from: date, to: date },
  timestamp = date + 'T09:32:00Z'
const session = {
  sessionId: 'demo',
  project: '/client-a/api',
  title: 'Titre test',
  firstTimestamp: timestamp,
  lastTimestamp: timestamp,
  totalInputTokens: 10,
  totalOutputTokens: 5,
  totalCostUSD: 5,
  apiCalls: 1,
  totalSavingsUSD: 0,
  totalCacheReadTokens: 0,
  totalCacheWriteTokens: 0,
  modelBreakdown: { 'LabA/Alpha': {} },
  turns: [
    {
      timestamp,
      category: 'coding',
      hasEdits: true,
      retries: 0,
      userMessage: 'Bonjour',
      gitBranch: 'main',
      prRefs: ['https://github.com/demo/repo/pull/42'],
      assistantCalls: [
        {
          provider: 'codex',
          deduplicationKey: 'test-call',
          timestamp,
          model: 'LabA/Alpha',
          costUSD: 5,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
          tools: ['Bash', 'Edit', 'mcp__demo__list'],
          bashCommands: ['pwd'],
        },
      ],
    },
  ],
}
const projects = [{ sessions: [session], projectPath: session.project, project: session.project }] as unknown as ProjectSummary[]
const project = (items: ProjectSummary[]) => projectDays(aggregateProjectsIntoDays(items), items, [...presets.complete])
const peer: Report = { id: 'a', name: 'A', saved: 1, local: false, categories: [...presets.complete], days: project(projects) }
it('keeps homonyms separate without transferring paths, text or shell arguments', () => {
  const second = JSON.parse(
    JSON.stringify(projects[0])
      .replaceAll('client-a', 'client-b')
      .replaceAll('LabA', 'LabB')
      .replaceAll('test-call', 'test-call-2')
      .replaceAll('"demo"', '"demo2"'),
  )
  const rows = project([...projects, second])[0].rows
  expect(JSON.stringify(rows)).not.toMatch(/client-a|client-b|Bonjour|pwd/)
  for (const kind of ['projects', 'branches', 'models'])
    expect(new Set(rows.filter((r) => r.kind === kind).map((r) => r.name)).size).toBe(2)
  expect(rows.find((r) => r.kind === 'models')).toMatchObject({ name: 'LabA/Alpha', tool: 'codex' })
  expect(rows.find((r) => r.kind === 'sessions')?.actions?.map((a) => a.name)).toEqual(['Bash', 'Edit', 'demo'])
  expect(JSON.stringify(projectDays([], projects, ['sessions']))).not.toMatch(/Bash|Edit|Alpha|coding|api|codex|Bonjour/)
})
it('only deducts proven copies and keeps unattributed usage', () => {
  const copy = structuredClone(peer)
  copy.id = 'b'
  expect(viewReports([peer, copy])[1].days).toHaveLength(0)
  const total = copy.days[0].rows.find((r) => r.kind === 'usage')!
  total.calls++
  total.cost += 4
  expect(viewReports([peer, copy])[1].days[0].rows.find((r) => r.kind === 'usage')).toMatchObject({ cost: 4, calls: 1 })
  expect(viewReports([peer], 'codex', 'api')[0].days[0].rows.find((r) => r.kind === 'usage')).toMatchObject({ cost: 5, calls: 1 })
  expect(viewReports([peer], 'claude')[0].days).toHaveLength(0)
  expect(viewReports([peer, copy])[0].days[0].rows.find((r) => r.kind === 'usage')?.cost).toBe(5)
})

import { exportReports } from '../../src/sharing/sync-view.js'
it('exports numeric observations and deduplicated totals without raw IDs or arguments', () => {
  const out = exportReports([peer, { ...peer, id: 'b' }])
  expect(out.totals).toMatchObject({ calls: 1, cost: 5, listedSessions: 1, tokens: 15 })
  const row = out.devices[0].days[0].rows.find((r) => r.kind === 'sessions')
  expect(row?.promptsMeasured).toEqual([['LabA/Alpha', 'coding', 5, 0]])
  expect(row?.editsMeasured).toEqual([['LabA/Alpha', 'coding', 5, true, 0, 10, 5, 0, 0]])
  expect(JSON.stringify(out)).not.toMatch(/localId|Bonjour|pwd|client-a/)
})
it('sends one-word flags and pseudonymous account keys without message content', () => {
  const items = structuredClone(projects)
  Object.assign(items[0].sessions[0], { source: { id: 'private-account' } })
  const rows = projectDays(aggregateProjectsIntoDays(items), items, [
    'usage',
    'sessions',
    'models',
    'hours',
    'stories',
    'actions',
    'accounts',
    'projects',
  ])[0].rows
  const row = rows.find((r) => r.kind === 'sessions')!
  expect(row.account).toMatch(/^[a-f0-9]{16}$/)
  expect(row.projectKey).toMatch(/^[a-f0-9]{16}$/)
  expect(row.story?.prompts).toEqual([[Date.parse(timestamp), true, false]])
  expect(JSON.stringify(rows)).not.toMatch(/private-account|Bonjour|client-a|pwd/)
})
