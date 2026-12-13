// A Copilot session's recorded folder must not move another tool's session to
// another project row, so the other tool's yield row stays what it was.
import { afterAll, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ProjectSummary, SessionSummary } from '../src/types.js'

const { parseAllSessionsMock } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn() }))
vi.mock('../src/parser.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/parser.js')>()
  return {
    parseAllSessions: parseAllSessionsMock,
    filterProjectsByName: (projects: unknown[]) => projects,
    unmatchedRootedPatterns: () => [],
    isInteractiveScanUI: () => false,
    beatProgressIfDue: () => {},
    mergeProjectsByCrossProviderKey: actual.mergeProjectsByCrossProviderKey,
  }
})

const { mergeProjectsByCrossProviderKey } = await import('../src/parser.js')
const { computeYield } = await import('../src/yield.js')

const dirs: string[] = []
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }) })

function session(id: string, provider: string, tools: Array<{ tool: string; file?: string }>, workingDirectory?: string): SessionSummary {
  return {
    sessionId: id, project: 'proj', firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    ...(workingDirectory ? { workingDirectory } : {}),
    turns: [{
      userMessage: 'look', timestamp: '2026-01-01T10:00:00.000Z', sessionId: id, category: 'exploration', retries: 0, hasEdits: false,
      assistantCalls: [{ provider, timestamp: '2026-01-01T10:00:00.000Z', tools: tools.map(t => t.tool), toolSequence: tools.map(t => [t]) }],
    }] as unknown as SessionSummary['turns'],
  }
}

const project = (name: string, projectPath: string, sessions: SessionSummary[]): ProjectSummary => ({
  project: name, projectPath, sessions, totalCostUSD: sessions.length, totalApiCalls: sessions.length,
} as ProjectSummary)

it('keeps another tool\'s read-only session in the row and with the reason it had, beside a Copilot session whose folder is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-copilot-project-'))
  dirs.push(root)
  const claudeFolder = join(root, 'work', 'proj')
  const inputs = [
    project('proj', claudeFolder, [session('cl1', 'claude', [], claudeFolder)]),
    project('proj', 'proj', [session('ca1', 'cursor-agent', [{ tool: 'Grep' }])]),
    project('proj', 'proj', [session('cp1', 'copilot', [{ tool: 'Grep' }], join(root, 'gone', 'proj'))]),
  ]
  const rows = [...mergeProjectsByCrossProviderKey(structuredClone(inputs)).values()]
  expect(rows.find(r => r.sessions.some(s => s.sessionId === 'ca1'))!.projectPath).toBe(claudeFolder)

  parseAllSessionsMock.mockResolvedValue(rows)
  const summary = await computeYield({ start: new Date('2025-12-31T00:00:00Z'), end: new Date('2026-01-02T00:00:00Z') })
  const byId = new Map(summary.details.map(d => [d.sessionId, d]))
  expect(byId.get('ca1')).toMatchObject({ category: 'untracked', reason: 'no-edits' })
})
