import type { LiveSession, MenubarPayload, OverviewBlock } from '../../lib/types'
import { sampleBlock, samplePayload, totals } from '../overview/sample'

// Invented numbers for the tests of this folder: Tuesday, December 22, at noon.

export const NOW = new Date(2026, 11, 22, 12)
export const TODAY = '2026-12-22'
export const YESTERDAY = '2026-12-21'
/** Minutes since 1970. */
export const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime() / 60_000

type Sessions = OverviewBlock['sessions']

/** $44 in three sessions, two of them in api, against $22 by noon the day before. */
export function dayBlock(over: Partial<OverviewBlock> = {}, sessions: Partial<Sessions> = {}): OverviewBlock {
  const base = sampleBlock()
  const block = sampleBlock({
    bucket: 'hour', buckets: Array.from({ length: 13 }, (_, hour) => hour),
    total: totals({ from: TODAY, to: TODAY, cost: 44, sessions: 3, calls: 60, tokens: 600_000 }), before: totals({ from: YESTERDAY, to: YESTERDAY, until: '12:00', cost: 22, sessions: 2, calls: 30, tokens: 300_000 }),
    splits: { ...base.splits, model: { rows: [{ name: 'Opus 5.5', cost: 36 }, { name: 'Sonnet 5', cost: 8 }], cells: [] } },
    sessions: {
      ...base.sessions, count: 3, cost: 44, half: 1,
      list: [['s1', 0, 0, 0, at(22, 9), 30, 12, 0, 0, 'Fix the login'], ['s2', 1, 1, 1, at(22, 10), 8, 1, 1, 1], ['s3', 0, 0, 0, at(22, 11, 30), 6, 4, 0, 0, 'Write the tests']],
      course: [{ at: [at(22, 9), at(22, 9, 40), at(22, 10, 30), at(22, 11)], call: [0.1, 0.2] }, { at: [at(22, 10), at(22, 10, 20)] }, { at: [at(22, 11, 30), at(22, 11, 55)], call: [0.1, 0.12] }],
      ...sessions,
    },
  })
  return { ...block, splits: { ...block.splits, project: projectsOf(block.sessions) }, ...over }
}

/** Every session worked in the project where it began. */
function projectsOf({ list, projects }: Sessions): OverviewBlock['splits']['project'] {
  const names = [...new Set(list.map(row => projects[row[2]] ?? null))]
  return { rows: names.map(name => {
    const own = list.filter(row => (projects[row[2]] ?? null) === name), cost = (rows: typeof own) => rows.reduce((sum, row) => sum + row[5], 0)
    return { name, key: `/w/${name}`, cost: cost(own), ...(own.some(row => row[7]) ? { estimated: cost(own.filter(row => row[7])) } : {}) }
  }).sort((a, b) => b.cost - a.cost), cells: [] }
}

/** $20 in two sessions, against $10 on the day before. */
export function pastBlock(over: Partial<OverviewBlock> = {}, sessions: Partial<Sessions> = {}): OverviewBlock {
  return dayBlock({
    total: totals({ from: YESTERDAY, to: YESTERDAY, cost: 20, sessions: 2, calls: 30, tokens: 300_000 }), before: totals({ from: '2026-12-20', to: '2026-12-20', cost: 10, sessions: 1, calls: 12, tokens: 100_000 }), ...over,
  }, {
    count: 2, cost: 20, half: 1,
    list: [['y1', 0, 0, 0, at(21, 14), 15, 9, 0, 0, 'Move the queue'], ['y2', 0, 1, 1, at(21, 19), 5, 2, 0, 1, 'Fix the footer']],
    course: [{ at: [at(21, 14), at(21, 15, 30)] }, { at: [at(21, 19), at(21, 19, 20)] }],
    ...sessions,
  })
}

export const liveOne = (over: Partial<LiveSession> = {}): LiveSession => ({
  id: 's3', provider: 'claude', project: 'api', branch: 'main', model: 'Opus 5.5', contextTokens: 78_000, contextWindow: 200_000,
  startedAt: new Date(2026, 11, 22, 11, 30).toISOString(), lastActivityAt: new Date(2026, 11, 22, 11, 55).toISOString(), idleSeconds: 300, ...over,
})

export function dayPayload(block: OverviewBlock | undefined = dayBlock(), over: Partial<MenubarPayload> = {}): MenubarPayload {
  return {
    ...samplePayload(block, { cost: block?.total.cost ?? 44, sessions: block?.total.sessions ?? 3, calls: block?.total.calls ?? 60, providers: { claude: 36, codex: 8 }, retryTax: { totalUSD: 0 } as never }),
    generated: NOW.toISOString(), liveSessions: { windowSeconds: 600, tools: ['claude', 'kimicode'], sessions: [liveOne()] }, ...over,
  }
}
