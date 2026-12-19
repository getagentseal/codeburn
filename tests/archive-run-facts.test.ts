import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { behavioralCallCount, behavioralCallWeight } from '../src/behavioral-weight.js'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { parseAllSessions } from '../src/parser.js'
import { openArchiveStatus } from '../src/archive/status.js'
import { mergeParts, type SessionRun } from '../src/archive/status-sessions.js'
import { callCommands, ghPrCommands, pushes } from '../src/pr-signals.js'
import type { SessionSummary } from '../src/types.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const long = 'Please review the failing pipeline for the payments service and fix the flaky retry test before the release.'

function expectedFacts(session: SessionSummary) {
  const branches: { branch: string | null; cost: number; calls: number }[] = []
  let current: string | null = null
  for (const turn of session.turns) {
    if (turn.gitBranch) current = turn.gitBranch
    if (turn.assistantCalls.length === 0) continue
    const row = branches.find(entry => entry.branch === current) ?? branches[branches.push({ branch: current, cost: 0, calls: 0 }) - 1]!
    row.cost += turn.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0)
    row.calls += behavioralCallCount(turn.assistantCalls)
  }
  const calls = session.turns.flatMap(turn => turn.assistantCalls)
  const cmds = calls.some(call => callCommands(call).some(cmd => pushes(cmd).length || ghPrCommands(cmd).length))
  const refs = session.turns.some(turn => turn.prRefs?.length)
  const urls = [...new Set(session.turns.flatMap(turn => turn.prRefs ?? []))].sort()
  return {
    branches, cost: calls.reduce((sum, call) => sum + call.costUSD, 0), calls: calls.reduce((sum, call) => sum + behavioralCallWeight(call), 0),
    pr: { ...(refs ? { refs: true } : {}), ...(cmds ? { cmds: true } : {}), ...(urls.length ? { urls } : {}) },
  }
}

it('keeps branch spend, PR signals and run spans on each stored session run', async () => {
  await loadPricing()
  const bash = (id: string, command: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command } })
  const on = (entry: Record<string, unknown>, gitBranch?: string) => ({ ...entry, cwd: process.env.HOME, ...(gitBranch ? { gitBranch } : {}) })
  writeFileSync(file('branched'), jsonl(
    on(prompt('a', at(3, 9))), on(reply('a1', 10, at(3, 9, 1))),
    on(prompt('b', at(3, 10)), 'main'), on(reply('b1', 20, at(3, 10, 1))), on(reply('b2', 25, at(3, 10, 2))),
    on({ ...prompt('c', at(2, 9)), message: { role: 'user', content: long } }, 'fix/x'),
    on(reply('c1', 30, at(2, 9, 1), [bash('t1', 'git push origin fix/x')])),
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/9', timestamp: at(2, 9, 2) },
    on(prompt('d', at(1, 9))), on(reply('d1', 40, at(1, 9, 1))),
    on(prompt('e', at(1, 10)), 'main'), on(reply('e1', 5, at(1, 10, 1))),
  ))
  // Another folder, so PR correlation by folder leaves its turns as they were.
  const elsewhere = (entry: Record<string, unknown>) => ({ ...entry, cwd: '/elsewhere' })
  writeFileSync(file('plain'), jsonl(elsewhere(prompt('p', at(2, 11))), elsewhere(reply('p1', 12, at(2, 11, 1)))))
  expect((await buildArchive()).complete).toBe(true)
  const range = getDateRange('week').range
  const normal = (await parseAllSessions(range, 'claude')).flatMap(project => project.sessions)
  // The stored facts, as a turnless read merges them (a PR-linked session is decoded instead).
  const status = await openArchiveStatus([file('branched'), file('plain')])
  if ('reason' in status) throw new Error(status.reason)
  const stored = status.sessions(range)
  status.close()
  const archived = ['branched', 'plain'].map(sessionId => ({ sessionId, archive: mergeParts((stored.get(file(sessionId)) as SessionRun[][]).flat())!.archive }))
  for (const session of archived) {
    const turns = normal.find(entry => entry.sessionId === session.sessionId)!
    const expected = expectedFacts(turns)
    const facts = session.archive!
    expect(facts.branches, session.sessionId).toEqual(expected.branches)
    expect(facts.pr ?? {}, session.sessionId).toEqual(expected.pr)
    const runs = facts.runs!
    expect(runs[0]!.firstTs).toBe(turns.firstTimestamp)
    expect(runs.at(-1)!.lastTs).toBe(turns.lastTimestamp)
    expect(runs.reduce((sum, run) => sum + run.calls, 0)).toBe(expected.calls)
    expect(runs.reduce((sum, run) => sum + run.cost, 0)).toBeCloseTo(expected.cost, 12)
  }
  const branched = archived.find(session => session.sessionId === 'branched')!.archive!
  // A run never spans days; the day's last open turn may be stored as a run of its own.
  const day = (iso: string) => new Date(iso).toDateString()
  expect(branched.runs!.every(run => day(run.firstTs) === day(run.lastTs) && run.firstTs <= run.lastTs)).toBe(true)
  expect([...new Set(branched.runs!.map(run => day(run.firstTs)))]).toEqual([at(3, 9), at(2, 9), at(1, 9)].map(day))
  expect(branched.runs![0]).toMatchObject({ firstTs: at(3, 9, 1), lastTs: at(3, 10, 2), calls: 3 })
  expect(branched.branches!.map(entry => entry.branch)).toEqual([null, 'main', 'fix/x'])
  expect(branched.runs!.flatMap(run => run.signals?.pushes ?? [])).toEqual([{ ms: Date.parse(at(2, 9, 1)), branches: ['fix/x'] }])
  expect(branched.runs!.every(run => run.signals && Object.keys(run.signals.models).length === 1)).toBe(true)
  expect(branched.pr).toEqual({ refs: true, cmds: true, urls: ['https://github.com/example/demo/pull/9'] })
})
