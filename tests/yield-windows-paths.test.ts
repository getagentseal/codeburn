import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, expect, it, vi } from 'vitest'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

const { parseAllSessionsMock } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn() }))

// Windows makes edited paths relative with backslashes; git prints forward slashes.
vi.mock('path', async () => {
  const actual = await vi.importActual<typeof import('path')>('path')
  return { ...actual, relative: actual.win32.relative, sep: actual.win32.sep }
})

vi.mock('../src/parser.js', () => ({
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
  beatProgressIfDue: () => {},
}))

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...env } }).trim()
}

const dirs: string[] = []
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

it('(E2) matches a file it edited in a subfolder to the path git printed, with Windows path separators', async () => {
  const target = await mkdtemp(join(tmpdir(), 'codeburn-yield-win-'))
  dirs.push(target)
  git(target, ['init', '-q', '-b', 'main'])
  git(target, ['config', 'user.email', 't@example.com'])
  git(target, ['config', 'user.name', 'T'])
  await writeFile(join(target, 'base.txt'), 'base\n')
  git(target, ['add', '-A'])
  git(target, ['commit', '-q', '-m', 'chore: base'], { GIT_AUTHOR_DATE: '2025-06-01T09:00:00Z', GIT_COMMITTER_DATE: '2025-06-01T09:00:00Z' })
  await mkdir(join(target, 'src'))
  await writeFile(join(target, 'src', 'edited.txt'), 'x\n')
  git(target, ['add', '-A'])
  git(target, ['commit', '-q', '-m', 'feat: someone committed it'], { GIT_AUTHOR_DATE: '2026-01-01T10:45:00Z', GIT_COMMITTER_DATE: '2026-01-01T10:45:00Z' })

  const editor = {
    sessionId: 'editor', project: 'app', firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {}, skillBreakdown: {}, subagentBreakdown: {},
    turns: [{
      userMessage: 'work', timestamp: '2026-01-01T10:20:00.000Z', sessionId: 's', category: 'coding', retries: 0, hasEdits: true,
      assistantCalls: [{ provider: 'claude', timestamp: '2026-01-01T10:20:00.000Z', toolSequence: [[{ tool: 'Edit', file: join(target, 'src', 'edited.txt') }]] }],
    }],
  } as unknown as SessionSummary
  parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: undefined, sessions: [editor] }] as unknown as ProjectSummary[])
  const summary = await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })

  expect(summary.details[0]).toMatchObject({ sessionId: 'editor', category: 'productive', evidence: 'edited-files' })
})
