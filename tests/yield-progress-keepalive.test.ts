import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

import { PROGRESS_LINE_PREFIX, startProgressKeepalive, stopProgressKeepalive } from '../src/parser.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'

// Yield's git phase is a long run of synchronous calls. The keepalive timer
// cannot fire through it, and the app's watchdog kills a child silent for 45s.
const GIT_CALL_MS = 4_000
const { parseAllSessionsMock, clock } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn(), clock: { events: [] as string[], slow: false, callMs: 0, beatTimes: [] as number[], startedAt: 0 } }))

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process')
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: object) => {
      const out = actual.execFileSync(file, args, options)
      if (clock.slow && file === 'git') {
        vi.setSystemTime(Date.now() + clock.callMs)
        clock.events.push('git')
      }
      return out
    },
  }
})

vi.mock('../src/parser.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/parser.js')>(),
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
}))

function git(cwd: string, args: string[], iso?: string): void {
  execFileSync('git', args, { cwd, env: { ...process.env, ...(iso ? { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } : {}) } })
}

let root = ''
let repo = ''
const original = process.env['CODEBURN_PROGRESS']
const originalCacheDir = process.env['CODEBURN_CACHE_DIR']

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-yield-keepalive-'))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(repo, `f${i}.txt`), `${i}\n`)
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', `feat: ${i}`], `2026-01-01T10:${10 + i * 10}:00Z`)
  }
  parseAllSessionsMock.mockResolvedValue([{ project: 'app', projectPath: repo, sessions: [{
    sessionId: 's1', project: 'app', firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, turns: [], modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {}, skillBreakdown: {}, subagentBreakdown: {},
  } as unknown as SessionSummary] }] as ProjectSummary[])
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
  if (originalCacheDir === undefined) delete process.env['CODEBURN_CACHE_DIR']
  else process.env['CODEBURN_CACHE_DIR'] = originalCacheDir
})

afterEach(() => {
  stopProgressKeepalive()
  vi.useRealTimers()
  clock.slow = false
  if (original === undefined) delete process.env['CODEBURN_PROGRESS']
  else process.env['CODEBURN_PROGRESS'] = original
})

/** Runs a yield whose every git call takes GIT_CALL_MS of clock, with the keepalive timer frozen, and returns git calls and beats in order. */
let lastSummary: unknown
async function slowYield(failWrites = false, callMs = GIT_CALL_MS): Promise<string[]> {
  // A fresh git cache, so every run does the whole git phase.
  process.env['CODEBURN_CACHE_DIR'] = await mkdtemp(join(root, 'cache-'))
  // Date moves only when git runs; the interval never fires, so any beat came from between the calls.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  clock.events = []
  clock.beatTimes = []
  clock.callMs = callMs
  clock.startedAt = Date.now()
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    if (String(chunk).startsWith(PROGRESS_LINE_PREFIX)) clock.events.push(String(chunk).includes('"keepalive"') ? 'beat' : 'other')
    if (String(chunk).includes('"keepalive"')) clock.beatTimes.push(Date.now())
    if (failWrites) throw new Error('EPIPE')
    return true
  }) as typeof process.stderr.write)
  try {
    startProgressKeepalive()
    clock.slow = true
    lastSummary = await computeYield({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') })
  } finally {
    clock.slow = false
    spy.mockRestore()
  }
  return clock.events
}

it('beats between git calls when the git phase outlasts the keepalive interval', async () => {
  process.env['CODEBURN_PROGRESS'] = '1'
  const events = await slowYield()
  const gitCalls = events.filter(e => e === 'git').length
  expect(gitCalls * GIT_CALL_MS).toBeGreaterThan(30_000)
  expect(events).not.toContain('other')
  // No stretch of git calls longer than the interval goes without a beat.
  const longestSilence = Math.max(...events.join(',').split('beat').map(run => run.split('git').length - 1))
  expect(longestSilence * GIT_CALL_MS).toBeLessThanOrEqual(10_000 + GIT_CALL_MS)
  expect(events.filter(e => e === 'beat').length).toBeGreaterThanOrEqual(Math.floor(gitCalls * GIT_CALL_MS / 10_000) - 1)
})

it('emits nothing when progress mode is off', async () => {
  delete process.env['CODEBURN_PROGRESS']
  const events = await slowYield()
  expect(events.filter(e => e === 'git').length).toBeGreaterThan(5)
  expect(events.filter(e => e !== 'git')).toEqual([])
})

it('gives the same yield when every progress write throws as with progress off', async () => {
  delete process.env['CODEBURN_PROGRESS']
  await slowYield()
  const quiet = lastSummary
  stopProgressKeepalive()
  process.env['CODEBURN_PROGRESS'] = '1'
  const events = await slowYield(true)
  expect(events).toContain('beat')
  expect(lastSummary).toEqual(quiet)
})

it('stops beating once a yield run has gone on for 240s, and gives the same result', async () => {
  delete process.env['CODEBURN_PROGRESS']
  await slowYield(false, 30_000)
  const quiet = lastSummary
  stopProgressKeepalive()
  process.env['CODEBURN_PROGRESS'] = '1'
  const events = await slowYield(false, 30_000)
  expect(events.filter(e => e === 'git').length * 30_000).toBeGreaterThan(300_000)
  expect(clock.beatTimes.length).toBeGreaterThan(0)
  expect(clock.beatTimes.every(t => t - clock.startedAt < 240_000)).toBe(true)
  expect(lastSummary).toEqual(quiet)
})
