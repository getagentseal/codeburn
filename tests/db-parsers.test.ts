import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { parserOf } from '../src/db/parsers.js'
import { clearSessionCache, refreshDbSessions } from '../src/parser.js'
import { allProviderNames } from '../src/providers/index.js'
import { PROVIDER_ID_RULES, PROVIDER_PARSE_VERSIONS } from '../src/session-cache.js'
import seed from './fixtures/served/copilot.js'

const FIRST = PROVIDER_PARSE_VERSIONS.copilot!
let home: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-parsers-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  // Copilot keeps the usage of a deleted log for 90 days.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-20T12:00:00Z') })
  clearSessionCache()
})

afterEach(() => {
  PROVIDER_PARSE_VERSIONS.copilot = FIRST
  PROVIDER_ID_RULES.copilot = 1
  clearSessionCache()
  closeDbWriter()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

async function update() {
  clearSessionCache()
  await refreshDbSessions('copilot')
}

/// The stamps of each session's calls.
const stamps = () => Object.fromEntries(database().prepare(`SELECT s.native_id AS id, group_concat(DISTINCT r.version || ' rule ' || r.id_rule) AS made
  FROM calls c JOIN sessions s ON s.id = c.session_id JOIN parsers r ON r.id = c.parser_id AND r.provider_id = c.provider_id
  GROUP BY s.id ORDER BY s.native_id`).all().map(row => [String(row.id), row.made]))
const rows = () => database().prepare('SELECT id, turn_id, dedup_key FROM calls ORDER BY id').all()

it('has a number for the id rule of every tool', () => {
  expect(Object.keys(PROVIDER_ID_RULES).sort()).toEqual([...allProviderNames()])
  for (const tool of allProviderNames()) expect(parserOf(tool)).toEqual({ version: expect.stringMatching(/\w/), idRule: PROVIDER_ID_RULES[tool] })
  expect(parserOf('codex').version).toMatch(/, results \d+$/)
  expect(parserOf('a tool this build does not have')).toEqual({ version: 'base', idRule: 1 })
})

it('names the reader of every call, and the new one once a new version has read the logs', async () => {
  await update()
  expect(stamps()).toEqual({ 'sess-a': `${FIRST} rule 1`, 'sess-b': `${FIRST} rule 1` })
  const before = rows()
  const changes = () => database().prepare('SELECT total_changes() AS n').get()!.n
  const steady = changes()
  await update()
  expect(changes()).toBe(steady)

  PROVIDER_PARSE_VERSIONS.copilot = `${FIRST}-next-v1`
  await update()
  expect(stamps()).toEqual({ 'sess-a': `${FIRST}-next-v1 rule 1`, 'sess-b': `${FIRST}-next-v1 rule 1` })
  PROVIDER_ID_RULES.copilot = 2
  await update()
  expect(stamps()).toEqual({ 'sess-a': `${FIRST}-next-v1 rule 2`, 'sess-b': `${FIRST}-next-v1 rule 2` })
  expect(rows()).toEqual(before)
})

it('leaves the stamp of a session whose log is gone, until the log is back', async () => {
  await update()
  const log = join(home, 'copilot-state', 'sess-b')
  renameSync(log, join(home, 'moved'))
  await update()
  expect(database().prepare('SELECT native_id FROM sessions WHERE retained_since IS NOT NULL').all()).toEqual([{ native_id: 'sess-b' }])

  PROVIDER_PARSE_VERSIONS.copilot = `${FIRST}-next-v1`
  await update()
  const kept = { 'sess-a': `${FIRST}-next-v1 rule 1`, 'sess-b': `${FIRST} rule 1` }
  expect(stamps()).toEqual(kept)

  // Its rows are written again for another reason.
  database().exec("UPDATE calls SET cwd = 'old row'; DELETE FROM state WHERE key = 'session:copilot' || char(0) || 'sess-b'")
  await update()
  expect(database().prepare(`SELECT DISTINCT s.native_id AS id FROM calls c JOIN sessions s ON s.id = c.session_id WHERE c.cwd = 'old row'`).all())
    .toEqual([{ id: 'sess-a' }])
  expect(stamps()).toEqual(kept)

  renameSync(join(home, 'moved'), log)
  await update()
  expect(stamps()).toEqual({ 'sess-a': `${FIRST}-next-v1 rule 1`, 'sess-b': `${FIRST}-next-v1 rule 1` })
})
