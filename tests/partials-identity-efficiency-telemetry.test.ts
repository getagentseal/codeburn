import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it } from 'vitest'
import {
  accumulateIdentities, applyClaudeIdentities, finishIdentities, identityLogPath, identitySplit, mergeIdentities, readIdentityLog, type IdentityLog,
} from '../src/claude-identity.js'
import { getDateRange } from '../src/cli-date.js'
import {
  accumulateModelEfficiency, aggregateModelEfficiency, buildRetryTax, buildRoutingWaste, finishEfficiency, mergeModelEfficiency,
} from '../src/model-efficiency.js'
import { clearSessionCache, parseAllSessions, withArchiveRead } from '../src/parser.js'
import { inferSessionProvider } from '../src/session-output.js'
import {
  accumulateTelemetry, aggregateModelTaskTurns, buildTelemetrySnapshot, finishTelemetry, mergeTelemetry, sessionDurationMinutes,
} from '../src/telemetry-snapshot.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary } from '../src/types.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, shapes, statusRequest } from './helpers/menubar-equality.js'

const file = archiveFixture()

/// Equal under the payload number rule: relative 1e-9, integers exact.
const same = (actual: unknown, expected: unknown, label: string) => expect(alignNumbers(expected, actual), label).toEqual(expected)

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
}

const sessionsOf = (projects: ProjectSummary[]) => projects.flatMap(project => project.sessions)

/// Splits the sessions into parts by source (provider and session id), so every slice of a source lands in one part.
function partition(sessions: SessionSummary[], parts: number, next: () => number) {
  const keys = [...new Set(sessions.map(s => `${inferSessionProvider(s)}\0${s.sessionId}`))]
  const owner = new Map(keys.map(key => [key, Math.floor(next() * parts)]))
  const out: SessionSummary[][] = Array.from({ length: parts }, () => [])
  for (const session of sessions) out[owner.get(`${inferSessionProvider(session)}\0${session.sessionId}`)!]!.push(session)
  // Each part walks its sources in its own shuffled order.
  return out.map(part => part.map(s => [next(), s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s))
}

function current(sessions: SessionSummary[]) {
  const projects = [{ project: 'all', sessions }] as unknown as ProjectSummary[]
  const models = aggregateModelEfficiency(projects)
  return {
    identities: identitySplit(projects),
    efficiency: {
      modelEfficiency: [...models.entries()].map(([name, eff]) => ({ name, costPerEdit: eff.costPerEditUSD, oneShotRate: eff.oneShotRate })),
      retryTax: buildRetryTax(models.values()),
      routingWaste: buildRoutingWaste(models.values()),
    },
    telemetry: { modelTasks: aggregateModelTaskTurns(projects), sessionMinutes: sessionDurationMinutes(projects) },
  }
}

function merged(parts: SessionSummary[][]) {
  const identities = parts.map(part => accumulateIdentities(part)).reduce(mergeIdentities)
  const efficiency = parts.map(part => accumulateModelEfficiency(part)).reduce(mergeModelEfficiency)
  const telemetry = parts.map(part => accumulateTelemetry(part)).reduce(mergeTelemetry)
  const { models: _models, ...fields } = finishEfficiency(efficiency)
  return { identities: finishIdentities(identities), efficiency: fields, telemetry: finishTelemetry(telemetry) }
}

const rowKey = (row: { model: string; category: string }) => `${row.model}\0${row.category}`
const byKey = <T extends { model: string; category: string }>(rows: T[]) => [...rows].sort((a, b) => rowKey(a) < rowKey(b) ? -1 : rowKey(a) > rowKey(b) ? 1 : 0)

it('merges identity, model efficiency and telemetry partials of any source split into the whole output', async () => {
  await menubarFixture(file)
  const range = getDateRange('all')
  clearSessionCache()
  const payload = await buildMenubarPayloadForRange(range, statusRequest(shapes.all).opts)
  clearSessionCache()
  const normal = sessionsOf(await parseAllSessions(range.range, 'all'))
  const read = await withArchiveRead(() => parseAllSessions(range.range, 'all'), true)
  if ('reason' in read) throw new Error(read.reason)
  const archived = sessionsOf(read.value)
  expect(archived.some(s => s.turns.length === 0 && s.archive?.runs?.length)).toBe(true)

  // The whole output is the payload the normal path sends.
  const whole = current(normal)
  expect(whole.identities).toHaveLength(5)
  same(whole.identities, payload.current.identities, 'identities')
  same(whole.efficiency, { modelEfficiency: payload.current.modelEfficiency, retryTax: payload.current.retryTax, routingWaste: payload.current.routingWaste }, 'efficiency')
  same(buildTelemetrySnapshot(payload, finishTelemetry(accumulateTelemetry(normal))), payload.telemetrySnapshot, 'telemetry')
  // The run whose account switched between its two calls is credited to both accounts.
  expect(whole.identities!.map(row => row.label)).toEqual(expect.arrayContaining(['Lab', 'Side']))

  for (const [name, sessions] of [['normal', normal], ['archive', archived]] as const) {
    const expected = current(sessions)
    expected.telemetry = { modelTasks: byKey(expected.telemetry.modelTasks), sessionMinutes: [...expected.telemetry.sessionMinutes].sort((a, b) => a - b) }
    const next = random(name === 'normal' ? 7 : 11)
    for (let i = 0; i < 60; i++) {
      const parts = partition(sessions, i % 7 === 0 ? 1 : 2 + (i % 3), next)
      if (i % 10 === 0) parts.push([])
      if (i % 10 === 5) parts.unshift([])
      same(merged(parts), expected, `${name} split ${i}`)
    }
  }
}, 120_000)

it('a label rename changes identity labels, never costs, calls or sessions', async () => {
  await menubarFixture(file)
  clearSessionCache()
  const sessions = sessionsOf(await parseAllSessions(getDateRange('all').range, 'all'))
  const partial = accumulateIdentities(sessions)
  const log = (await readIdentityLog())!
  const before = finishIdentities(partial, log)!
  const renamed: IdentityLog = { ...log, labels: { ['eeeeeeeeeeee']: 'Renamed' } }
  const after = finishIdentities(partial, renamed)!
  expect(after.map(({ label: _label, ...row }) => row)).toEqual(before.map(({ label: _label, ...row }) => row))
  expect(after.map(row => row.label)).toEqual(before.map(row => row.label === 'Side' ? 'Renamed' : row.label))
  // On the normal path the next request reads the edited log.
  writeFileSync(identityLogPath(), JSON.stringify(renamed))
  expect(JSON.parse(readFileSync(identityLogPath(), 'utf8')).labels).toEqual(renamed.labels)
  clearSessionCache()
  const reread = identitySplit(await parseAllSessions(getDateRange('all').range, 'all'))!
  expect(reread.map(({ label: _label, ...row }) => row)).toEqual(before.map(({ label: _label, ...row }) => row))
  expect(reread.map(row => row.label)).toContain('Renamed')
}, 60_000)

function edit(model: string, costUSD: number, retries: number, at: string): ClassifiedTurn {
  return {
    userMessage: '', timestamp: at, sessionId: 's', category: 'coding', retries, hasEdits: true,
    assistantCalls: [{ provider: 'claude', model, costUSD, timestamp: at, tools: ['Edit'], usage: {}, mcpTools: [], skills: [] }],
  } as unknown as ClassifiedTurn
}

function session(id: string, configDir: string, turns: ClassifiedTurn[]): SessionSummary {
  return {
    sessionId: id, project: 'p', source: { kind: 'claude-config', path: configDir }, firstTimestamp: turns[0]!.timestamp, lastTimestamp: turns.at(-1)!.timestamp,
    totalCostUSD: turns.reduce((sum, turn) => sum + turn.assistantCalls[0]!.costUSD, 0), apiCalls: turns.length, modelBreakdown: {}, turns,
  } as unknown as SessionSummary
}

it('T-ties: equal identities, retry tax and routing savings rank by name in every walk order', async () => {
  const t = (h: number) => `2026-11-01T${String(h).padStart(2, '0')}:00:00.000Z`
  const tieLog: IdentityLog = { version: 1, labels: {}, entries: [
    { accountHash: 'zzzzzzzzzzzz', label: 'Zed', observedAt: t(0), configDir: '/z' },
    { accountHash: 'aaaaaaaaaaaa', label: 'Ann', observedAt: t(0), configDir: '/a' },
  ] }
  mkdirSync(dirname(identityLogPath()), { recursive: true })
  writeFileSync(identityLogPath(), JSON.stringify(tieLog))
  // Two models of equal edit cost both above a cheap reliable baseline, and equal retry tax.
  const reliable = Array.from({ length: 5 }, (_, i) => edit('claude-haiku-4-5', 0.125, 0, t(i + 1)))
  const sessions = [
    session('zed', '/z', [edit('model-b', 1, 1, t(1))]),
    session('ann', '/a', [edit('model-a', 1, 1, t(1))]),
    session('base', '/a', reliable),
  ]
  // Balance the identities: Ann gets the baseline, so Zed needs the same spend.
  sessions.push(session('zed-2', '/z', reliable.map(turn => ({ ...turn, assistantCalls: turn.assistantCalls.map(call => ({ ...call, model: 'claude-haiku-4-5' })) }))))
  const orders = [sessions, [...sessions].reverse(), [sessions[2]!, sessions[0]!, sessions[3]!, sessions[1]!]]
  const outputs = await Promise.all(orders.map(async order => {
    clearSessionCache()
    const projects = await applyClaudeIdentities([{ project: 'p', sessions: order }] as never, true)
    return { normal: current(sessionsOf(projects)), merged: merged(partition(sessionsOf(projects), 2, random(3))) }
  }))
  for (const output of outputs) {
    expect(output.normal.identities!.map(row => row.label)).toEqual(['Ann', 'Zed'])
    expect(output.normal.efficiency.retryTax.byModel.map(row => row.name)).toEqual(['model-a', 'model-b'])
    expect(output.normal.efficiency.routingWaste.byModel.map(row => row.name)).toEqual(['model-a', 'model-b'])
    expect(output.normal.efficiency.modelEfficiency.map(row => row.name)).toEqual(['Haiku 4.5', 'model-a', 'model-b'])
    same(output.merged.identities, output.normal.identities, 'identities')
    same(output.merged.efficiency, output.normal.efficiency, 'efficiency')
    same({ identities: output.normal.identities, efficiency: output.normal.efficiency }, { identities: outputs[0]!.normal.identities, efficiency: outputs[0]!.normal.efficiency }, 'walk order')
  }
})
