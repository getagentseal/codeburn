import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { archiveFixture, at, codexRollout } from './fixtures/archive.js'
import { toDateString } from '../src/daily-cache.js'
import { getDateRange } from '../src/cli-date.js'
import { archivePath } from '../src/archive/database.js'
import { resetTripwire, tripwireCounts } from '../src/archive/only.js'
import { clearSessionCache, parseAllSessions, rescueGoneTools } from '../src/parser.js'

function entries(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name)
      if (name.isDirectory()) { if (name.name !== 'ids') walk(p) } else out.push(p)
    }
  }
  if (existsSync(dir)) walk(dir)
  // time fields and the fixture file's own identity differ between the two runs
  return out.map(p => readFileSync(p, 'utf8')
    .replace(/"(rescuedAt|at|time|writtenAt)":"[^"]*"/g, '')
    .replace(/"(ino|dev|mtimeMs|ctimeMs|birthtimeMs)":[0-9.]+,?/g, '')).sort()
}

// The fixture writes rollouts under the HOME this worker started with; the helper processes get it as CODEX_HOME.
const codexHome = join(process.env.HOME!, '.codex')

describe('history rescue in notebook-only', () => {
  archiveFixture()

  it.each([
    ['report', ['report', '--format', 'json', '--period', 'all', '--provider', 'codex']],
    ['status', ['status', '--format', 'menubar-json', '--period', 'all', '--provider', 'codex', '--no-timeline', '--no-optimize']],
  ])('writes the same rescue entries as the old way when a Codex rollout is removed (%s)', (_name, args) => {
    const home = process.env.HOME!
    codexRollout('r1', at(5, 11), home, 'first')
    codexRollout('r2', at(2, 11), home, 'second')
    const day = toDateString(new Date(at(5, 11)))
    const gone = join(codexHome, 'sessions', ...day.split('-'), `rollout-${day}T00-00-00-r1.jsonl`)
    expect(existsSync(gone)).toBe(true)
    const run = (mode: string, cache: string) => {
      const out = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        encoding: 'utf8', timeout: 90_000, env: { ...process.env, CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: cache, CODEX_HOME: codexHome },
      })
      expect(out.status, out.stderr).toBe(0)
    }
    const caches = { off: join(home, 'cache-off'), only: join(home, 'cache-only') }
    for (const [mode, cache] of Object.entries(caches)) run(mode, cache)
    unlinkSync(gone)
    for (const [mode, cache] of Object.entries(caches)) run(mode, cache)
    const off = entries(join(caches.off, 'history-rescue'))
    expect(off.length).toBeGreaterThan(0)
    expect(entries(join(caches.only, 'history-rescue'))).toEqual(off)
  }, 300_000)
})

describe('the history rescue and the writer lock', () => {
  archiveFixture()
  afterEach(() => resetTripwire())

  it('runs the old read only while holding the writer lock: a process that cannot get it reads no log', async () => {
    const home = process.env.HOME!
    codexRollout('r1', at(5, 11), home, 'first')
    codexRollout('r2', at(2, 11), home, 'second')
    const day = toDateString(new Date(at(5, 11)))
    const gone = join(codexHome, 'sessions', ...day.split('-'), `rollout-${day}T00-00-00-r1.jsonl`)
    vi.stubEnv('CODEBURN_ARCHIVE', 'only')
    clearSessionCache()
    await parseAllSessions(getDateRange('all').range, 'codex')
    unlinkSync(gone)
    const rescued = () => entries(join(process.env.CODEBURN_CACHE_DIR!, 'history-rescue'))
    expect(rescued()).toEqual([])

    // Another process building holds the lock.
    const builder = new DatabaseSync(archivePath())
    builder.exec('BEGIN IMMEDIATE')
    resetTripwire()
    // Each surface answers in a fresh process: no parse memo from the build above.
    clearSessionCache()
    try {
      await rescueGoneTools(new Map([['codex', [gone]]]))
    } finally {
      builder.exec('ROLLBACK')
      builder.close()
    }
    expect(tripwireCounts().feed).toEqual({})
    expect(rescued()).toEqual([])

    // The lock free, the same call takes it and rescues the removed rollout as the old way does.
    await rescueGoneTools(new Map([['codex', [gone]]]))
    expect(rescued().length).toBeGreaterThan(0)
  }, 120_000)
})
