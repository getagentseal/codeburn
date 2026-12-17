import { expect, vi } from 'vitest'
import { clearSessionCache, withArchiveRead } from '../../src/parser.js'
import { buildMenubarPayloadForRange } from '../../src/usage-aggregator.js'
import { alignNumbers, periods, rounded, shapes, statusRequest, turnless, type Period } from './menubar-equality.js'

const menubar = ['--no-optimize', '--no-timeline']
const desktop = ['--no-timeline', '--no-optimize', '--no-pull-requests']

/// The argv the menu bar and the desktop send for one tool and for all tools.
export function toolShapes(tool: string) {
  return {
    menubar: ['--provider', tool, ...menubar],
    menubarAll: shapes.all,
    desktop: [...desktop, '--provider', tool],
    desktopAll: shapes.desktop,
  } satisfies Record<string, string[]>
}

export type ToolRead = { argv: string[]; period: Period }

/// Every read a tool joining the archive must answer equally: both shapes for
/// the tool and for all over the six periods, then one day and a day list.
export function toolReads(tool: string, day: string, days: string[]): ToolRead[] {
  const reads: ToolRead[] = []
  for (const argv of Object.values(toolShapes(tool))) for (const period of periods) reads.push({ argv, period })
  for (const provider of [tool, 'all']) {
    reads.push({ argv: ['--provider', provider, '--day', day, ...menubar], period: 'today' })
    reads.push({ argv: ['--provider', provider, '--days', days.join(','), ...menubar], period: 'today' })
  }
  return reads
}

type Options = {
  day: string
  days: string[]
  now?: number
  /// Wraps each archive read, to measure what it loads.
  aroundArchive?: <T>(read: () => Promise<T>) => Promise<T>
  /// Lets an archived tool the archive cannot answer read its own sessions.
  fallback?: boolean
}

/// Compares the normal payload with the archive payload for every read of `toolReads`,
/// numbers under the payload rule (`sameNumber`). An archive read that declines fails, and so does one
/// where the tool fell back, or another tool for any reason but never having been built.
export async function equalToolPayloads(tool: string, { day, days, now = Date.now(), aroundArchive = read => read(), fallback = false }: Options) {
  const reads = toolReads(tool, day, days)
  for (const { argv, period } of reads) {
    const label = `${argv.join(' ')} --period ${period}`
    vi.useFakeTimers({ now, toFake: ['Date'] })
    try {
      const { periodInfo, opts } = statusRequest(argv, period)
      // A fresh process answers each poll; a parse memo from an earlier request would hide a change.
      clearSessionCache()
      const expected = rounded(await buildMenubarPayloadForRange(periodInfo, opts))
      const actual = await aroundArchive(() => withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), turnless(argv)))
      if ('reason' in actual) throw new Error(`archive read declined for ${label}: ${actual.reason}`)
      // Another tool with no logs is never built and reads its own empty sessions, as a tool outside the set does.
      const fellBack = Object.entries(actual.toolFallbacks ?? {}).filter(([name, reason]) => name === tool || reason !== 'tool-not-built')
      if (fellBack.length && !fallback) throw new Error(`archive read fell back for ${label}: ${JSON.stringify(Object.fromEntries(fellBack))}`)
      expect(alignNumbers(expected, rounded(actual.value)), label).toEqual(expected)
    } finally {
      vi.useRealTimers()
    }
  }
  return reads.length
}
