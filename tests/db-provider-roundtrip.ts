// Exercise the shared report calculations using the legacy parser result and
// the SQLite reconstruction. Publish only after capturing replay checksums:
// snapshot timestamps legitimately change even when no calls changed.
import { comparePayload } from '../scripts/db-parity-compare.js'
import { homedir } from 'node:os'
import type { ProjectSummary } from '../src/types.js'
import type { DailyCache } from '../src/daily-cache.js'
import { database, closeDbWriter, openReadDatabase } from '../src/db/connection.js'
import { readHistory } from '../src/db/history.js'
import { publishSnapshot } from '../src/db/refresh.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { buildPeriodData, buildBreakdowns, buildPayloadProjects } from '../src/usage-aggregator.js'
import { excludeAggregateOnlyProjects, parseAllSessions, clearSessionCache } from '../src/parser.js'

// The CLI serializes these records, so symbol keys, undefined fields and
// object prototypes are irrelevant. Preserve array ordering and exact values.
function compare(scope: string, actual: unknown, expected: unknown) {
  const diff = comparePayload(JSON.parse(JSON.stringify(expected)), JSON.parse(JSON.stringify(actual)))
  if (diff.different || diff.rounding) {
    throw new Error(
      `${scope}: ${diff.different} mismatches and ${diff.rounding} rounding differences in ${diff.checked} checks\n${diff.examples.join('\n')}`,
    )
  }
}

export function report(projects: ProjectSummary[], cache: DailyCache) {
  return {
    period: buildPeriodData('test', projects),
    breakdowns: buildBreakdowns(projects, undefined),
    projectRows: buildPayloadProjects(projects, cache.days, homedir()),
    daily: aggregateProjectsIntoDays(projects),
    projects: projects.map(({ sessions, subagentAnchors, ...totals }) => ({
      ...totals,
      anchors: subagentAnchors?.map(s => s.sessionId),
      // Tool call details are verified against the writer tables separately.
      // Compare all the session-level totals and breakdowns plus turn count.
      sessions: sessions.map(({ turns, agentMetaPath: _, ...summary }) => ({
        ...summary,
        turnCount: turns.length,
      })),
    })),
  }
}

export async function roundtrip(tool: string, projects: ProjectSummary[], cache: DailyCache) {
  try {
    publishSnapshot(database(), projects, cache)
  } finally {
    closeDbWriter()
  }
  const path = process.env.CODEBURN_DB_PATH!
  const db = openReadDatabase(path)
  // Run independent day queries through the legacy parser, with writing
  // disabled in this isolated worker. Using filterProjectsByDateRange here
  // would compare SQLite against the very same slicer it calls.
  delete process.env.CODEBURN_DB_PATH
  try {
    const history = readHistory(db)
    compare('history', history, cache)
    const { readProjects } = await import('../src/db/projects.js')
    const restored = readProjects(db, undefined, tool, true)
    compare('all', report(restored, history), report(projects, cache))
    const combined = readProjects(db, undefined, 'all')
    compare('combined', report(combined, history), report(excludeAggregateOnlyProjects(projects, 'all'), cache))
    for (const { date } of cache.days) {
      const range = { start: new Date(date + 'T00:00:00'), end: new Date(date + 'T23:59:59.999') }
      clearSessionCache()
      const expected = await parseAllSessions(range, tool, { includeAggregateOnly: true })
      const actual = readProjects(db, range, tool, true)
      compare(date, report(actual, history), report(expected, cache))
    }
  } finally {
    process.env.CODEBURN_DB_PATH = path
    db.close()
  }
}
