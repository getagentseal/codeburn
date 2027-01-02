import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      HOME: home, USERPROFILE: home,
      TZ: 'UTC',
    },
    encoding: 'utf-8',
  })
}

function userLine(sessionId: string, timestamp: string): string {
  return JSON.stringify({
    type: 'user',
    sessionId,
    timestamp,
    message: { role: 'user', content: 'add feature' },
  })
}

function assistantLine(sessionId: string, timestamp: string, messageId: string, inputTokens: number): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp,
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: inputTokens, output_tokens: 100 },
    },
  })
}

// Two sessions on two consecutive local days (UTC runner): 'a-side' on
// 2026-04-16, 'b-side' on 2026-04-17. Session 'straddle' has one call on
// EACH day, proving the drill-down joins its two sliced halves.
async function writeFixture(home: string): Promise<void> {
  const projectDir = join(home, '.claude', 'projects', 'work')
  await mkdir(projectDir, { recursive: true })
  await writeFile(
    join(projectDir, 'a-side.jsonl'),
    [
      userLine('a-side', '2026-04-16T10:00:00Z'),
      assistantLine('a-side', '2026-04-16T10:01:00Z', 'msg-a', 1000),
    ].join('\n'),
  )
  await writeFile(
    join(projectDir, 'b-side.jsonl'),
    [
      userLine('b-side', '2026-04-17T10:00:00Z'),
      assistantLine('b-side', '2026-04-17T10:01:00Z', 'msg-b', 3000),
    ].join('\n'),
  )
  await writeFile(
    join(projectDir, 'straddle.jsonl'),
    [
      userLine('straddle', '2026-04-16T20:00:00Z'),
      assistantLine('straddle', '2026-04-16T20:01:00Z', 'msg-s1', 1000),
      userLine('straddle', '2026-04-17T09:00:00Z'),
      assistantLine('straddle', '2026-04-17T09:01:00Z', 'msg-s2', 2000),
    ].join('\n'),
  )
}

const ARGS_A = ['--from-a', '2026-04-16', '--to-a', '2026-04-16', '--from-b', '2026-04-17', '--to-b', '2026-04-17']

describe('codeburn compare-periods (CLI)', () => {
  it('reports the B − A difference with reconciling lenses on a real fixture', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-'))
    try {
      await writeFixture(home)
      const run = runCli(['compare-periods', '--format', 'json', ...ARGS_A], home)
      expect(run.status).toBe(0)
      const report = JSON.parse(run.stdout)

      expect(report.schema).toBe(1)
      expect(report.rangeA).toMatchObject({ from: '2026-04-16', to: '2026-04-16', days: 1 })
      expect(report.rangeB).toMatchObject({ from: '2026-04-17', to: '2026-04-17', days: 1 })

      const totalA = report.totals.A.cost
      const totalB = report.totals.B.cost
      expect(totalA).toBeGreaterThan(0)
      expect(totalB).toBeGreaterThan(totalA)
      expect(report.totals.diff.cost).toBeCloseTo(totalB - totalA, 10)

      const lensSum = (rows: Array<{ diff: number }>) => rows.reduce((s, r) => s + r.diff, 0)
      expect(report.projects).toHaveLength(1)
      expect(report.projects[0].key.endsWith('work') || report.projects[0].key.includes('work')).toBe(true)
      expect(lensSum(report.projects)).toBeCloseTo(report.totals.diff.cost, 10)
      expect(lensSum(report.models)).toBeCloseTo(report.totals.diff.cost, 10)
      for (const rows of [report.tools, report.branches, report.work, report.agents]) expect(lensSum(rows)).toBeCloseTo(report.totals.diff.cost, 10)
      expect(report.tools).toMatchObject([{ key: 'claude', name: 'Claude' }])
      expect(report.agents).toMatchObject([{ key: '(main)' }])
      expect(report.firstDay).toBe('2026-04-16')

      // The boundary-straddling session must be visible in the drill-down
      // with a cost on BOTH sides, joined into one canonical row.
      const drill = runCli(
        ['compare-periods', '--format', 'sessions', '--dimension', 'project', '--key', report.projects[0].key, ...ARGS_A],
        home,
      )
      expect(drill.status).toBe(0)
      const sessions = JSON.parse(drill.stdout)
      const straddle = sessions.sessions.find((s: { sessionId: string }) => s.sessionId === 'straddle')
      expect(straddle).toBeDefined()
      expect(straddle.costA).toBeGreaterThan(0)
      expect(straddle.costB).toBeGreaterThan(0)
      const work = runCli(['compare-periods', '--format', 'sessions', '--dimension', 'work', '--key', report.work[0].key, ...ARGS_A], home)
      expect(JSON.parse(work.stdout)).toMatchObject({ dimension: 'work', key: report.work[0].key })
      expect(JSON.parse(work.stdout).sessions.length).toBeGreaterThan(0)
      const wrong = runCli(['compare-periods', '--format', 'sessions', '--dimension', 'day', '--key', 'x', ...ARGS_A], home)
      expect(wrong.status).toBe(1)
      expect(wrong.stderr).toContain('--dimension must be one of project, model, tool, branch, work, agent')
      // Same-session drill rows must not duplicate the straddler.
      expect(sessions.sessions.filter((s: { sessionId: string }) => s.sessionId === 'straddle')).toHaveLength(1)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('defaults to the last seven complete days vs the seven before', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-default-'))
    try {
      await writeFixture(home)
      const run = runCli(['compare-periods', '--format', 'json'], home)
      expect(run.status).toBe(0)
      const report = JSON.parse(run.stdout)
      expect(report.rangeB.days).toBe(7)
      expect(report.rangeA.days).toBe(7)
      // Today (Apr 18 in the fixture's world, but really the runner's today)
      // must not be inside either range: both are complete days only.
      const today = new Date()
      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
      expect(report.rangeB.to).not.toBe(todayKey)
      expect(report.rangeB.to < todayKey).toBe(true)
      expect(report.rangeA.to < report.rangeB.from).toBe(true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('rejects partial explicit ranges loudly', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-bad-'))
    try {
      await writeFixture(home)
      const run = runCli(['compare-periods', '--from-a', '2026-04-16'], home)
      expect(run.status).not.toBe(0)
      expect(run.stderr).toContain('must be provided together')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('rejects an impossible date instead of rolling it forward', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-bad2-'))
    try {
      await writeFixture(home)
      const run = runCli(['compare-periods', '--from-a', '2026-02-31', '--to-a', '2026-03-05', '--from-b', '2026-04-16', '--to-b', '2026-04-17'], home)
      expect(run.status).not.toBe(0)
      // One readable line, like every other date-flag command — not a stack trace.
      expect(run.stderr).toContain('is not a real calendar date')
      expect(run.stderr).not.toContain('at parseLocalDate')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('honours the project filter in the session drill-down, not only in the report', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-filter-'))
    try {
      await writeFixture(home)
      const report = JSON.parse(runCli(['compare-periods', '--format', 'json', ...ARGS_A], home).stdout)
      const key = report.projects[0].key
      const unfiltered = runCli(['compare-periods', '--format', 'sessions', '--dimension', 'project', '--key', key, ...ARGS_A], home)
      expect(JSON.parse(unfiltered.stdout).sessions.length).toBeGreaterThan(0)
      // An excluded project must not surface behind a contribution either.
      const filtered = runCli(['compare-periods', '--format', 'sessions', '--dimension', 'project', '--key', key, '--exclude', 'work', ...ARGS_A], home)
      expect(filtered.status).toBe(0)
      expect(JSON.parse(filtered.stdout).sessions).toEqual([])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('marks coverage.costComparable false when a period has mostly unpriced calls', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-unpriced-'))
    try {
      const projectDir = join(home, '.claude', 'projects', 'work')
      await mkdir(projectDir, { recursive: true })
      const lines = (sid: string, day: string, model: string, calls: number) => [
        userLine(sid, `${day}T10:00:00Z`),
        ...Array.from({ length: calls }, (_, i) => JSON.stringify({
          type: 'assistant',
          sessionId: sid,
          timestamp: `${day}T10:${String(i).padStart(2, '0')}:30Z`,
          message: {
            id: `${sid}-${i}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1000, output_tokens: 1000 },
          },
        })),
      ].join('\n')
      await writeFile(join(projectDir, 'a.jsonl'), lines('a', '2026-04-16', 'claude-sonnet-4-5', 10))
      await writeFile(join(projectDir, 'b1.jsonl'), lines('b1', '2026-04-17', 'example-new-model', 10))
      await writeFile(join(projectDir, 'b2.jsonl'), lines('b2', '2026-04-17', 'claude-sonnet-4-5', 1))

      const run = runCli(['compare-periods', '--provider', 'claude', '--format', 'json', ...ARGS_A], home)
      expect(run.status).toBe(0)
      const report = JSON.parse(run.stdout)
      expect(report.coverage.pricingCoverageA).toBe(1)
      expect(report.coverage.pricingCoverageB).toBeCloseTo(1 / 11, 6)
      expect(report.coverage.unpricedModelsB).toMatchObject([{ model: 'example-new-model', calls: 10 }])
      expect(report.coverage.costComparable).toBe(false)
      expect(report.totals.pct.cost).toBeLessThan(-80)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('splits and drills down by agent matching models --by-agent names', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-agent-'))
    try {
      await writeAgentFixture(home)

      const run = runCli(['compare-periods', '--provider', 'claude', '--format', 'json', ...ARGS_A], home)
      expect(run.status).toBe(0)
      const report = JSON.parse(run.stdout)

      const byKey = new Map<string, { costA: number; costB: number; diff: number; status: string; pct: number | null }>(
        report.agents.map((row: { key: string; costA: number; costB: number; diff: number; status: string; pct: number | null }) => [row.key, row]),
      )
      expect([...byKey.keys()].sort()).toEqual(['(main)', 'Explore', 'Plan', 'main'])
      expect(byKey.get('Plan')).toMatchObject({ costA: 0, status: 'new', pct: null })
      expect(byKey.get('main')).toMatchObject({ costA: 0, status: 'new', pct: null })
      expect(byKey.get('Explore')!.costA).toBeGreaterThan(0)
      expect(byKey.get('Explore')!.costB).toBeGreaterThan(byKey.get('Explore')!.costA)

      const lensSum = report.agents.reduce((s: number, r: { diff: number }) => s + r.diff, 0)
      expect(lensSum).toBeCloseTo(report.totals.diff.cost, 10)

      // Compare agent names and period-B costs against `models --by-agent --format json`.
      const modelsRun = runCli(['models', '--provider', 'claude', '--by-agent', '--format', 'json', '--from', '2026-04-17', '--to', '2026-04-17', '--min-cost', '0'], home)
      expect(modelsRun.status).toBe(0)
      const modelRows = JSON.parse(modelsRun.stdout) as Array<{ agentType: string; costUSD: number }>
      const modelByAgent = new Map<string, number>()
      for (const row of modelRows) modelByAgent.set(row.agentType, (modelByAgent.get(row.agentType) ?? 0) + row.costUSD)
      expect([...modelByAgent.keys()].sort()).toEqual([...byKey.keys()].sort())
      for (const [agent, cost] of modelByAgent) expect(byKey.get(agent)!.costB).toBeCloseTo(cost, 10)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('drills down by agent across straddlers and keeps (main) separate from literal main', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-cli-periods-agent-drill-'))
    try {
      await writeAgentFixture(home)

      // Drill-down for Explore joins the boundary-straddling subagent into one row.
      const exploreRun = runCli(['compare-periods', '--provider', 'claude', '--format', 'sessions', '--dimension', 'agent', '--key', 'Explore', ...ARGS_A], home)
      expect(exploreRun.status).toBe(0)
      const explore = JSON.parse(exploreRun.stdout)
      expect(explore).toMatchObject({ dimension: 'agent', key: 'Explore' })
      expect(explore.sessions).toHaveLength(1)
      expect(explore.sessions[0].costA).toBeGreaterThan(0)
      expect(explore.sessions[0].costB).toBeGreaterThan(explore.sessions[0].costA)
      expect(explore.listed).toHaveLength(1)
      expect(explore.listed[0]).toMatchObject({
        sessionId: 'main-a',
        costA: explore.sessions[0].costA,
        costB: explore.sessions[0].costB,
      })

      // Drill-down for (main) returns only main sessions, separate from literal 'main'.
      const mainRun = runCli(['compare-periods', '--provider', 'claude', '--format', 'sessions', '--dimension', 'agent', '--key', '(main)', ...ARGS_A], home)
      expect(mainRun.status).toBe(0)
      const mainRows = JSON.parse(mainRun.stdout).sessions as Array<{ sessionId: string }>
      expect(mainRows.map(r => r.sessionId).sort()).toEqual(['main-a', 'main-b'])

      const literalMainRun = runCli(['compare-periods', '--provider', 'claude', '--format', 'sessions', '--dimension', 'agent', '--key', 'main', ...ARGS_A], home)
      expect(literalMainRun.status).toBe(0)
      const literalMainRows = JSON.parse(literalMainRun.stdout).sessions as Array<{ costA: number; costB: number }>
      expect(literalMainRows).toHaveLength(1)
      expect(literalMainRows[0]!.costA).toBe(0)
      expect(literalMainRows[0]!.costB).toBeGreaterThan(0)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

async function writeAgentFixture(home: string): Promise<void> {
  const projectDir = join(home, '.claude', 'projects', 'work')
  const subDirA = join(projectDir, 'main-a', 'subagents')
  const subDirB = join(projectDir, 'main-b', 'subagents')
  await mkdir(subDirA, { recursive: true })
  await mkdir(subDirB, { recursive: true })

  const subUser = (sessionId: string, agentId: string, timestamp: string) => JSON.stringify({
    type: 'user',
    sessionId,
    isSidechain: true,
    agentId,
    timestamp,
    message: { role: 'user', content: 'search codebase' },
  })
  const subAssistant = (sessionId: string, agentId: string, timestamp: string, messageId: string, inputTokens: number) => JSON.stringify({
    type: 'assistant',
    sessionId,
    isSidechain: true,
    agentId,
    timestamp,
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: inputTokens, output_tokens: 100 },
    },
  })

  await writeFile(join(projectDir, 'main-a.jsonl'), [
    userLine('main-a', '2026-04-16T10:00:00Z'),
    assistantLine('main-a', '2026-04-16T10:01:00Z', 'msg-ma', 2000),
    userLine('main-a', '2026-04-17T10:00:00Z'),
    assistantLine('main-a', '2026-04-17T10:01:00Z', 'msg-ma2', 2500),
  ].join('\n'))
  await writeFile(join(projectDir, 'main-b.jsonl'), [
    userLine('main-b', '2026-04-17T10:00:00Z'),
    assistantLine('main-b', '2026-04-17T10:01:00Z', 'msg-mb', 3000),
  ].join('\n'))
  await writeFile(join(subDirA, 'agent-e1.jsonl'), [
    subUser('main-a', 'e1', '2026-04-16T10:02:00Z'),
    subAssistant('main-a', 'e1', '2026-04-16T10:03:00Z', 'msg-e1a', 1000),
    subUser('main-a', 'e1', '2026-04-17T10:02:00Z'),
    subAssistant('main-a', 'e1', '2026-04-17T10:03:00Z', 'msg-e1b', 4000),
  ].join('\n'))
  await writeFile(join(subDirA, 'agent-e1.meta.json'), JSON.stringify({ agentType: 'Explore' }))
  await writeFile(join(subDirB, 'agent-p1.jsonl'), [
    subUser('main-b', 'p1', '2026-04-17T10:04:00Z'),
    subAssistant('main-b', 'p1', '2026-04-17T10:05:00Z', 'msg-p1', 1500),
  ].join('\n'))
  await writeFile(join(subDirB, 'agent-p1.meta.json'), JSON.stringify({ agentType: 'Plan' }))
  await writeFile(join(subDirB, 'agent-m1.jsonl'), [
    subUser('main-b', 'm1', '2026-04-17T10:06:00Z'),
    subAssistant('main-b', 'm1', '2026-04-17T10:07:00Z', 'msg-m1', 500),
  ].join('\n'))
  await writeFile(join(subDirB, 'agent-m1.meta.json'), JSON.stringify({ agentType: 'main' }))
}
