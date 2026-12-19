import { expect, it } from 'vitest'
import type { StatusDay } from '../src/archive/status-days.js'
import { getDateRange } from '../src/cli-date.js'
import { accModels, aggregateModels, finishModels, mergeModels, sessionOrder } from '../src/models-report.js'
import { withArchiveRead } from '../src/parser.js'
import { inferSessionProvider } from '../src/session-output.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import {
  accBreakdowns, accConfigs, accPeriod, accProjects, buildBreakdowns, buildDurablePeriod, buildPayloadProjects, buildPeriodData,
  finishBreakdowns, finishConfigs, finishPeriod, finishProjects, mergeBreakdowns, mergeConfigs, mergePeriod, mergeProjects,
  projectOrder, sessionKeyCount, uniqueCanonicalSessionCountForProvider, uniquePeriodSessionCount, uniquePeriodSessionCountOf,
  type DurablePeriod,
} from '../src/usage-aggregator.js'
import { archiveFixture } from './fixtures/archive.js'
import { alignNumbers, menubarFixture } from './helpers/menubar-equality.js'

const file = archiveFixture()

function random(seed: number) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(items: T[], next: () => number): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

const sourceOf = (s: SessionSummary) => [inferSessionProvider(s), s.sessionId, s.agentId ?? '', s.source?.id ?? ''].join('\0')

function summarize(p: ProjectSummary, sessions: SessionSummary[]): ProjectSummary {
  if (sessions === p.sessions) return p
  return {
    ...p, sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0),
    totalSavingsUSD: sessions.reduce((s, x) => s + x.totalSavingsUSD, 0),
    totalEstimatedCostUSD: sessions.reduce((s, x) => s + (x.totalEstimatedCostUSD ?? 0), 0),
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
  }
}

/// Three sessions with equal counts under different names, one in a project of
/// its own and two inside the busiest real project, so ties and split projects
/// are in every partition.
function withTies(projects: ProjectSummary[]): ProjectSummary[] {
  const base = projects.flatMap(p => p.sessions)[0]!
  const tie = (tag: string, slug = `tie-${tag}`): SessionSummary => ({
    ...base, sessionId: `tie-${tag}`, project: slug, turns: [], archive: undefined,
    totalCostUSD: 0.5, totalSavingsUSD: 0, totalEstimatedCostUSD: 0, apiCalls: 2,
    toolBreakdown: { [`Tie${tag}`]: { calls: 4 } }, mcpBreakdown: { [`tie-${tag}`]: { calls: 2 } },
    skillBreakdown: { [`tie-${tag}`]: { turns: 1, costUSD: 0.5, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } },
    subagentBreakdown: { [`tie-${tag}`]: { calls: 1, costUSD: 0.5, savingsUSD: 0 } },
    modelBreakdown: { [`tie-model-${tag}`]: { calls: 2, costUSD: 0.5, savingsUSD: 0, tokens: base.modelBreakdown[Object.keys(base.modelBreakdown)[0]!]!.tokens } },
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
  })
  const busiest = projects.reduce((a, b) => b.sessions.length > a.sessions.length ? b : a)
  return [
    ...projects.map(p => p === busiest ? summarize(p, [...p.sessions, tie('a'), tie('c', 'tie-a')]) : p),
    summarize({ ...busiest, project: 'tie-own', projectPath: busiest.projectPath + '/tie-own' }, [tie('b')]),
  ]
}

/// Sources dealt into `parts` random parts, each walked in a shuffled order.
function partition(projects: ProjectSummary[], days: StatusDay[] | undefined, parts: number, next: () => number, only?: number) {
  const pick = new Map<string, number>()
  const partOf = (key: string) => {
    if (!pick.has(key)) pick.set(key, only ?? Math.floor(next() * parts))
    return pick.get(key)!
  }
  return Array.from({ length: parts }, (_, part) => ({
    projects: shuffled(projects, next).flatMap(p => {
      if (p.sessions.length === 0) return partOf(`empty\0${p.project}\0${p.projectPath}`) === part ? [p] : []
      const sessions = shuffled(p.sessions.filter(s => partOf(sourceOf(s)) === part), next)
      return sessions.length ? [summarize(p, sessions)] : []
    }),
    // Day rows only add tool counts, so any split of them works.
    days: days && days.filter((_, i) => partOf(`day\0${i}`) === part),
  }))
}

async function inputs(): Promise<Array<[string, DurablePeriod]>> {
  const out: Array<[string, DurablePeriod]> = []
  for (const period of ['lifetime', 'week']) {
    const info = { range: getDateRange(period).range, label: period }
    out.push([`normal ${period}`, await buildDurablePeriod(info, { provider: 'all' })])
    const read = await withArchiveRead(() => buildDurablePeriod(info, { provider: 'all' }), true)
    if ('reason' in read) throw new Error(read.reason)
    out.push([`archive ${period}`, read.value])
  }
  return out
}

it('merged partials over any split of the sources equal one pass over all of them', async () => {
  await menubarFixture(file)
  const home = process.env.HOME!
  let checked = 0
  for (const [name, durable] of await inputs()) {
    const all = withTies(durable.liveProjects)
    const days = durable.archiveDays
    const scd = durable.sessionCountCacheDays
    const sources = new Set(all.flatMap(p => p.sessions.map(sourceOf)))
    expect(sources.size, name).toBeGreaterThan(5)
    if (name.startsWith('archive')) expect(all.some(p => p.sessions.some(s => s.archive)), name).toBe(true)

    const period = buildPeriodData('p', all)
    const insights = { workflow: period.workflow, topReworkedFiles: period.topReworkedFiles }
    const expected = {
      period,
      sessions: uniquePeriodSessionCount(all, scd),
      byProvider: Object.fromEntries([...new Set(all.flatMap(p => p.sessions.map(inferSessionProvider)))]
        .map(provider => [provider, uniqueCanonicalSessionCountForProvider(all, provider)])),
      breakdowns: buildBreakdowns(all, days),
      configs: await finishConfigs(accConfigs(all), null),
      projects: buildPayloadProjects(all, durable.days, home, scd),
      projectsLive: buildPayloadProjects(all, null, home),
      models: await aggregateModels(all),
    }
    expect(expected.breakdowns.tools!.map(t => t.name)).toEqual(expect.arrayContaining(['Tiea', 'Tieb']))

    const next = random(name.length * 7919 + 17)
    for (let round = 0; round < 60; round++) {
      const parts = round < 2 ? 2 : 2 + Math.floor(next() * 3)
      const split = partition(all, days, parts, next, round < 2 ? round : undefined)
      const partials = shuffled(split, next).map(part => ({
        period: accPeriod(part.projects),
        breakdowns: accBreakdowns(part.projects, part.days),
        configs: accConfigs(part.projects),
        projects: accProjects(part.projects),
        models: accModels(part.projects),
      }))
      const merged = partials.reduce((a, b) => ({
        period: mergePeriod(a.period, b.period),
        breakdowns: mergeBreakdowns(a.breakdowns, b.breakdowns),
        configs: mergeConfigs(a.configs, b.configs),
        projects: mergeProjects(a.projects, b.projects),
        models: mergeModels(a.models, b.models),
      }))
      const order = sessionOrder(all)
      const actual = {
        period: finishPeriod('p', merged.period, insights),
        sessions: uniquePeriodSessionCountOf(merged.period.sessions, scd),
        byProvider: Object.fromEntries(Object.keys(expected.byProvider).map(provider => [provider, sessionKeyCount(merged.period.sessions, provider)])),
        breakdowns: finishBreakdowns(merged.breakdowns, order),
        configs: await finishConfigs(merged.configs, null),
        projects: finishProjects(merged.projects, projectOrder(all), durable.days, home, scd),
        projectsLive: finishProjects(merged.projects, projectOrder(all), null, home),
        models: await finishModels(merged.models, order),
      }
      expect(alignNumbers(expected, actual), `${name} round ${round} (${parts} parts)`).toEqual(expected)
      checked++
    }
  }
  expect(checked).toBe(240)
}, 300_000)

it('merging leaves both inputs unchanged', async () => {
  await menubarFixture(file)
  const [[, durable]] = await inputs()
  const all = withTies(durable!.liveProjects)
  const [a, b] = partition(all, undefined, 2, random(3))
  const before = { period: accPeriod(a!.projects), breakdowns: accBreakdowns(a!.projects, undefined), projects: accProjects(a!.projects), models: accModels(a!.projects) }
  const snapshot = (x: typeof before) => JSON.stringify(x, (_, v) => v instanceof Map ? [...v] : v instanceof Set ? [...v] : v && typeof v === 'object' && 'turns' in v ? v.sessionId : v)
  const held = snapshot(before)
  mergePeriod(before.period, accPeriod(b!.projects))
  mergeBreakdowns(before.breakdowns, accBreakdowns(b!.projects, undefined))
  mergeProjects(before.projects, accProjects(b!.projects))
  mergeModels(before.models, accModels(b!.projects))
  mergePeriod(accPeriod(b!.projects), before.period)
  mergeBreakdowns(accBreakdowns(b!.projects, undefined), before.breakdowns)
  mergeProjects(accProjects(b!.projects), before.projects)
  mergeModels(accModels(b!.projects), before.models)
  expect(snapshot(before)).toBe(held)
}, 120_000)
