import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { savePlan } from '../src/config.js'
import { collectDoctorReport } from '../src/doctor.js'
import { loadPricing } from '../src/models.js'
import { aggregateModels } from '../src/models-report.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { getPlanUsages } from '../src/plan-usage.js'
import { aggregateSessions } from '../src/sessions-report.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import { buildMenubarPayloadForRange, uniqueCanonicalSessionCountFromProjects } from '../src/usage-aggregator.js'
import { writeAgentHostChat } from './helpers/agent-host-chat.js'

vi.setConfig({ testTimeout: 30_000 })

// The exported Grok provider resolves GROK_HOME once, when it first loads.
const ROOT = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/one-grok-build-${process.pid}-${Date.now()}`
  process.env['GROK_HOME'] = `${root}/home/.grok`
  return root
})
const HOME = join(ROOT, 'home')
const GROK = join(HOME, '.grok')
const DESKTOP = '019f0000-0000-7000-8000-00000000000a'
const CLI = '019f0000-0000-7000-8000-00000000000b'
const AGENT = '019f0000-0000-7000-8000-00000000000c'

const yesterdayNoon = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12).getTime() }
const range = () => { const d = new Date(); return { start: new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7), end: d } }

function asNewProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
  clearShardMemo()
}

const paths = {
  desktop: join(GROK, 'agent-host-daemon'),
  cli: join(GROK, 'agent-host'),
  agent: join(HOME, '.cursor', 'projects', 'app', 'agent-transcripts'),
}

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true })
  for (const [key, value] of Object.entries({
    HOME, USERPROFILE: HOME, GROK_HOME: GROK, XDG_CONFIG_HOME: join(HOME, '.config'), APPDATA: join(HOME, 'AppData'),
    CODEBURN_CACHE_DIR: join(ROOT, 'cache'), CODEBURN_CURSOR_SYNC: '0',
  })) process.env[key] = value
  asNewProcess()
  await loadPricing()

  const at = yesterdayNoon()
  writeAgentHostChat(paths.desktop, {
    id: DESKTOP, createdAt: at, workspace: '/Users/test/app', contextTokens: 9000,
    turns: [{ requestId: 'r1', prompt: 'desktop prompt', at, model: 'grok-4.7', steps: [{ text: 'a desktop answer', at: at + 1000 }] }],
  })
  const usage = { inputTokens: 5000, outputTokens: 700, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 1 }
  const record = join(paths.cli, 'sessions', CLI)
  mkdirSync(record, { recursive: true })
  writeFileSync(join(record, 'meta.json'), JSON.stringify({ sessionId: CLI, createdAtMs: at, workspacePaths: ['/Users/test/app'] }))
  writeFileSync(join(record, 'usage.json'), JSON.stringify({ sessionId: CLI, turns: [{
    turnId: '019f1111-0000-7000-8000-000000000001', endedAt: new Date(at + 60_000).toISOString(), primaryModelId: 'grok-4.7', ...usage,
    modelUsage: { 'grok-4.7': { ...usage, apiDurationMs: 5000 } },
  }] }))
  mkdirSync(paths.agent, { recursive: true })
  const transcript = join(paths.agent, `${AGENT}.txt`)
  writeFileSync(transcript, `user:\n<user_query>${'explain the parser output '.repeat(40)}</user_query>\nA:\n${'the answer '.repeat(80)}\n`)
  // A transcript holds no times: its calls count on the day the file was written.
  utimesSync(transcript, at / 1000, at / 1000)
})
afterEach(() => rmSync(ROOT, { recursive: true, force: true }))

const spend = async (reader: string) => {
  const sessions = (await parseAllSessions(range(), reader)).flatMap(project => project.sessions)
  return {
    sessions: sessions.map(session => session.sessionId),
    calls: sessions.reduce((sum, session) => sum + session.apiCalls, 0),
    costUSD: sessions.reduce((sum, session) => sum + session.totalCostUSD, 0),
  }
}

describe.skipIf(!isSqliteAvailable())('Grok Build, read from its three stores', () => {
  it('is one row holding what all three saved', async () => {
    const cursor = await spend('cursor')
    const agent = await spend('cursor-agent')
    // A reader's own id still names only its own usage.
    expect([cursor.sessions, agent.sessions]).toEqual([[DESKTOP], [AGENT]])
    const all = await spend('grok')
    expect([...all.sessions].sort()).toEqual([DESKTOP, CLI, AGENT])
    expect(all.costUSD).toBeGreaterThan(cursor.costUSD + agent.costUSD)

    const { current } = await buildMenubarPayloadForRange({ label: 'Last 7 days', range: range() })
    expect(current.providerDetails.map(row => [row.id, row.label, row.calls, row.sessions])).toEqual([['grok', 'Grok Build', all.calls, 3]])
    expect(current.providerDetails[0]!.cost).toBeCloseTo(all.costUSD, 9)
    expect(Object.keys(current.providers)).toEqual(['grok build'])

    const projects = await parseAllSessions(range(), 'all')
    expect(new Set((await aggregateModels(projects)).map(row => `${row.provider} ${row.providerDisplayName}`))).toEqual(new Set(['grok Grok Build']))
    expect(aggregateSessions(projects).map(row => row.provider)).toEqual(['grok', 'grok', 'grok'])
  })

  it('keeps the row whole when the sessions are gone and only the saved days are left', async () => {
    const period = { label: 'Last 7 days', range: range() }
    const before = (await buildMenubarPayloadForRange(period)).current
    for (const path of Object.values(paths)) rmSync(path, { recursive: true, force: true })
    rmSync(join(ROOT, 'cache', 'session-cache.json'), { force: true })
    asNewProcess()
    for (const provider of ['all', 'grok']) {
      const { current } = await buildMenubarPayloadForRange(period, { provider })
      expect(current.cost, provider).toBeCloseTo(before.cost, 9)
      expect(current.calls, provider).toBe(before.calls)
      expect(current.providerDetails.map(row => row.id), provider).toEqual(['grok'])
    }
  })

  it('counts only the CLI against a SuperGrok plan, and only the desktop app against a Cursor plan', async () => {
    const plan = { monthlyUsd: 30, resetDay: new Date(yesterdayNoon()).getDate() > 28 ? 1 : new Date(yesterdayNoon()).getDate(), setAt: new Date().toISOString() }
    const cursor = await spend('cursor')
    const cli = (await spend('grok')).costUSD - cursor.costUSD - (await spend('cursor-agent')).costUSD
    await savePlan({ ...plan, id: 'supergrok', provider: 'grok' })
    const [alone] = await getPlanUsages()
    expect(alone!.spentApiEquivalentUsd).toBeCloseTo(cli, 9)
    await savePlan({ ...plan, id: 'cursor-pro', provider: 'cursor' })
    const both = Object.fromEntries((await getPlanUsages()).map(usage => [usage.plan.provider, usage.spentApiEquivalentUsd]))
    expect(both['grok']).toBeCloseTo(cli, 9)
    expect(both['cursor']).toBeCloseTo(cursor.costUSD, 9)
  })

  it('is what every command answers for grok and for its former names', () => {
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { encoding: 'utf-8', env: process.env })
      expect(result.stderr, args.join(' ')).toBe('')
      return result.stdout
    }
    const totals = ['grok', 'cursor', 'cursor-agent'].map(provider => {
      const { current } = JSON.parse(run('status', '--format', 'menubar-json', '--period', 'week', '--provider', provider))
      return [current.sessions, current.calls, current.cost, current.providerDetails.map((row: { id: string }) => row.id)]
    })
    expect(totals[0]![0]).toBe(3)
    expect(totals[1]).toEqual(totals[0])
    expect(totals[2]).toEqual(totals[0])
    expect(run('models', '-p', 'week')).not.toMatch(/Cursor Agent|\bCursor\b(?! \(auto\))/)
  })

  it('shows both plans on the one tab, each with the part it pays for', async () => {
    const plan = { monthlyUsd: 30, resetDay: 1, setAt: new Date().toISOString() }
    await savePlan({ ...plan, id: 'supergrok', provider: 'grok' })
    await savePlan({ ...plan, id: 'cursor-pro', provider: 'cursor' })
    const report = (provider: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'report', '--period', 'week', '--provider', provider], { encoding: 'utf-8', env: process.env }).stdout
    for (const provider of ['grok', 'cursor']) {
      expect(report(provider), provider).toContain('SuperGrok CLI: $')
      expect(report(provider), provider).toContain('Cursor Pro app: $')
    }
    expect(report('all')).not.toContain('Cursor Pro')
  })

  it('counts a session id two stores share as the two sessions it is', async () => {
    writeAgentHostChat(paths.desktop, {
      id: CLI, createdAt: yesterdayNoon(), workspace: '/Users/test/app', contextTokens: 9000,
      turns: [{ requestId: 'r2', prompt: 'another prompt', at: yesterdayNoon(), model: 'grok-4.7', steps: [{ text: 'an answer', at: yesterdayNoon() + 1000 }] }],
    })
    expect(uniqueCanonicalSessionCountFromProjects(await parseAllSessions(range(), 'grok'))).toBe(4)
  })

  it('says in doctor which store each line is about', async () => {
    const report = await collectDoctorReport('grok')
    expect(report.providers.map(row => [row.provider, row.displayName, row.candidatesFound])).toEqual([
      ['grok', 'Grok Build', 1],
      ['cursor', 'Grok Build (cursor data)', 1],
      ['cursor-agent', 'Grok Build (cursor-agent data)', 1],
    ])
  })
})
