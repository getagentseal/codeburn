import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ARCHIVED_TOOLS } from '../src/archive/tools.js'
import { localDateKey, serveRoute } from '../src/serve.js'
import { captureDays } from '../src/shadow/capture.js'

// Which ways in read the archive in this release. Only a served status in a
// shape the real-data equality matrix proves reads it, for more than the
// current day; everything else stays on the normal path. A new way in must be
// added here on purpose.
const menubar = ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline']
const today = localDateKey()

describe('served status routing', () => {
  it.each([
    ...['week', '30days', 'month', 'all', 'lifetime'].map(period => [[...menubar, '--provider', 'all', '--period', period], 'archive-in-process']),
    [[...menubar, '--provider', 'claude', '--period=week'], 'archive-in-process'],
    [[...menubar, '--scope', 'combined', '--period', 'month'], 'archive-in-process'],
    [['status', '--format', 'menubar-json', '--period', 'all', '--no-timeline', '--no-optimize', '--no-pull-requests'], 'archive-in-process'],
    [[...menubar, '--provider', 'all', '--day', '2026-12-01'], 'archive-in-process'],
    [[...menubar, '--provider', 'all', '--days', '2026-12-01,2026-12-03'], 'archive-child'],
    [[...menubar, '--provider', 'all', '--claude-config-source', 'abc', '--period', 'month'], 'archive-child'],
    [[...menubar, '--provider', 'all', '--days', `2026-12-01,${today}`], 'archive-child'],
  ] as [string[], string][])('reads the archive for the proven shape %j', (args, route) => {
    expect(serveRoute(args)).toBe(route)
  })

  it.each([
    [['status']],
    [['status', '--format', 'terminal', '--period', 'week']],
    [['status', '--format', 'json']],
    [['status', '--format', 'menubar-json', '--provider', 'all', '--no-optimize']],
    [['status', '--format', 'menubar-json', '--provider', 'all', '--no-timeline']],
    [[...menubar, '--provider', 'codex']],
    [[...menubar, '--provider', 'all', '--period', 'yesterday']],
    [[...menubar, '--provider', 'all', '--project', 'app']],
    [[...menubar, '--provider', 'all', '--exclude', 'app']],
    [[...menubar, '--from', '2026-12-01', '--to', '2026-12-03', '--no-pull-requests']],
    [[...menubar, '--to', '2026-12-03']],
    [[...menubar, '--scope', 'combined', '--combined-details']],
  ])('keeps the unproven shape %j on the normal path', args => {
    expect(serveRoute(args)).toBe('normal')
  })

  // Warm, the normal path answers the current day in a quarter of the archive's time, with equal numbers.
  it.each([
    [[...menubar, '--provider', 'all']],
    [[...menubar, '--provider', 'all', '--period', 'today']],
    [[...menubar, '--provider', 'claude', '--period=today', '--no-pull-requests']],
    [[...menubar, '--scope', 'combined', '--period', 'today']],
    [[...menubar, '--provider', 'all', '--claude-config-source', 'abc']],
    [[...menubar, '--provider', 'all', '--day', today]],
    [[...menubar, '--provider', 'all', '--day', 'today']],
    [[...menubar, '--provider', 'all', '--days', today]],
    [[...menubar, '--provider', 'all', '--day', today, '--period', 'month']],
  ])('answers the current day alone %j on the normal path', args => {
    expect(serveRoute(args)).toBe('normal')
  })

  it.each(['report', 'today', 'month', 'overview', 'models', 'sessions', 'export', 'optimize', 'compare', 'yield', 'spend', 'audit', 'web', 'mcp'])(
    'leaves %s on the normal path', command => {
      expect(serveRoute([command, '--format', 'json'])).toBe('other')
    })
})

describe('the archived tools set', () => {
  const week = [...menubar, '--provider', 'synthetic', '--period', 'week']
  const skip = () => captureDays([], '2026-12-01', '2026-12-07', { provider: 'synthetic', project: [], exclude: [] }, true).skipReason

  it('routes a tool to the archive while it is in the set, and back when it leaves', () => {
    expect(serveRoute(week)).toBe('normal')
    expect(skip()).toBe('unsupported-provider')
    ARCHIVED_TOOLS.add('synthetic')
    try {
      expect(serveRoute(week)).toBe('archive-in-process')
      // The shadow compares Claude's days, which a read of the tool alone does not hold.
      expect(skip()).toBe('tool-provider')
    } finally { ARCHIVED_TOOLS.delete('synthetic') }
    expect(serveRoute(week)).toBe('normal')
    expect(skip()).toBe('unsupported-provider')
  })
})

describe('archive read call sites', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? sources(path) : /\.tsx?$/.test(entry.name) ? [path] : []
    })
  }
  const root = join(import.meta.dirname, '..')
  const calls = (pattern: RegExp) => sources(join(root, 'src')).flatMap(path =>
    [...readFileSync(path, 'utf8').matchAll(pattern)].map(() => relative(root, path).split('\\').join('/')))

  it('decides which tools read the archive from the one set', () => {
    // main.ts twice: the status route and its notebook-only twin.
    expect(calls(/readsArchive\(/g).sort()).toEqual(['src/archive/tools.ts', 'src/main.ts', 'src/main.ts', 'src/serve.ts', 'src/serve.ts', 'src/shadow/capture.ts'])
  })

  it('enters an archive read only from the status command, and in notebook-only or auto mode from every parse', () => {
    expect(calls(/withArchiveRead\(\(\)/g).sort()).toEqual(['src/main.ts', 'src/main.ts', 'src/mcp/server.ts', 'src/parser.ts'])
    // MCP: the payload's notebook read runs in auto mode inside its fallback to the old way, else only in notebook-only.
    expect(readFileSync(join(root, 'src', 'mcp', 'server.ts'), 'utf8')).toMatch(
      /const notebook = \(\) => answerFromArchive\(\(\) => withArchiveRead\([^]*?if \(archiveAuto\(\) && !autoAnswering\(\)\) \{\s*return autoNotebook\([^]*?if \(!archiveOnly\(\)\) return aggregate\([^]*?return notebook\(\)/)
    const parser = readFileSync(join(root, 'src', 'parser.ts'), 'utf8')
    expect(parser).toMatch(/if \(archiveOnly\(\) && !oldPathPurpose\(\)\) \{\s*const read = await notebookParse\([^]*?\} else if \(archiveAuto\(\) && !autoAnswering\(\) && !oldPathPurpose\(\)\) \{[^}]*?const answer = await autoNotebook\(\(\) => notebookParse\(/)
    expect(parser).toMatch(/async function notebookParse\([^]*?const read = await answerFromArchive\(\(\) => withArchiveRead\(/)
    expect(calls(/notebookParse\(/g).sort()).toEqual(['src/parser.ts', 'src/parser.ts', 'src/parser.ts'])
  })

  it('hands a shadow capture, which enables the read, only to served programs', () => {
    expect(calls(/buildProgram\(shadow\)/g).sort()).toEqual(['src/serve.ts', 'src/serve.ts'])
    expect(readFileSync(join(root, 'src', 'main.ts'), 'utf8')).toMatch(/if \(!shadow\?\.readEnabled\) return renderStatus\(opts, shadow\)/)
  })
})
