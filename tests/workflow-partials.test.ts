import { expect, it, vi } from 'vitest'
import { getDateRange } from '../src/cli-date.js'
import { withArchiveRead } from '../src/parser.js'
import type { ProjectSummary } from '../src/types.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import * as insights from '../src/workflow-insights.js'
import { archiveFixture } from './fixtures/archive.js'
import { alignNumbers, menubarFixture, periods, shapes, statusRequest } from './helpers/menubar-equality.js'

const seen = vi.hoisted(() => ({ lists: [] as ProjectSummary[][] }))
vi.mock('../src/workflow-insights.js', async importOriginal => {
  const mod = await importOriginal<typeof import('../src/workflow-insights.js')>()
  return {
    ...mod,
    aggregateFileChurn: (projects: ProjectSummary[], limit?: number) => {
      seen.lists.push(projects)
      return mod.aggregateFileChurn(projects, limit)
    },
  }
})

const file = archiveFixture()

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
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

/// A source's sessions stay together: every slice of one transcript shares its id and sidechain flag.
const sourceKey = (session: ProjectSummary['sessions'][number]) => `${session.sessionId}\0${session.isSidechain === true}\0${session.agentId ?? ''}`

function current(projects: ProjectSummary[]) {
  const corrections = insights.scanUserCorrections(projects)
  return {
    ...corrections,
    medianTimeToFirstEditMs: insights.medianTimeToFirstEditMs(projects),
    topReworkedFiles: insights.aggregateFileChurn(projects),
  }
}

function partitioned(projects: ProjectSummary[], next: () => number) {
  const keys = [...new Set(projects.flatMap(p => p.sessions.map(sourceKey)))]
  const parts = 1 + Math.floor(next() * 4)
  const owner = new Map(keys.map(key => [key, Math.floor(next() * parts)]))
  const partials = Array.from({ length: parts }, (_, part) => insights.accumulateWorkflow(shuffled(projects, next)
    .map(p => ({ ...p, sessions: shuffled(p.sessions.filter(s => owner.get(sourceKey(s)) === part), next) }))))
  partials.push(insights.accumulateWorkflow([]))
  return shuffled(partials, next).reduce((a, b) => insights.mergeWorkflow(a, b))
}

it('merged partials over random source partitions equal the walk over every source', async () => {
  await menubarFixture(file)
  const before = seen.lists.length
  for (const period of periods) {
    for (const argv of [shapes.all, shapes.claude]) {
      const { opts } = statusRequest(argv, period)
      await buildMenubarPayloadForRange(getDateRange(period), opts)
      const read = await withArchiveRead(() => buildMenubarPayloadForRange(getDateRange(period), opts), true)
      if ('reason' in read) throw new Error(read.reason)
    }
  }
  const lists = seen.lists.slice(before)
  expect(lists.length).toBe(periods.length * 2 * 2)
  expect(lists.some(projects => projects.some(p => p.sessions.some(s => s.archive)))).toBe(true)
  expect(lists.some(projects => projects.some(p => p.sessions.some(s => !s.archive && s.turns.length > 0)))).toBe(true)

  const next = random(20261216)
  let trials = 0
  let multiPart = 0
  for (const projects of lists) {
    const expected = current(projects)
    const order = projects.map(p => p.projectPath)
    for (let i = 0; i < 4; i++) {
      const partial = partitioned(projects, next)
      const actual = insights.finishWorkflow(partial, order)
      expect(alignNumbers(expected, actual)).toEqual(expected)
      trials++
      if (partial.files.size > 0) multiPart++
    }
  }
  expect(trials).toBeGreaterThanOrEqual(50)
  expect(multiPart).toBeGreaterThan(0)
})
