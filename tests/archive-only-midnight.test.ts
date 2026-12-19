import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { answerFromArchive, resetTripwire } from '../src/archive/only.js'
import { SCHEMA_VERSION } from '../src/archive/schema.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

const file = archiveFixture()
afterEach(() => resetTripwire())

const { periodInfo, opts } = statusRequest(['--provider', 'all', '--no-optimize', '--no-timeline'], 'week')

/// The old way's week from its own cache, against notebook-only's one day-facts read, as the status command reads it.
async function weekPair() {
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
  clearSessionCache()
  const old = rounded(await buildMenubarPayloadForRange(periodInfo, opts))
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_ARCHIVE', 'only')
  try {
    clearSessionCache()
    const read = await answerFromArchive(() => withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), true, true))
    return { old, only: alignNumbers(old, rounded(read.value)) }
  } finally {
    vi.stubEnv('CODEBURN_ARCHIVE', '')
  }
}

// A turn asked before midnight whose only call lands after it: the old way fills its saved history up to yesterday,
// which cuts that call, and takes today's activity by the day each turn was asked, so the turn is in neither day's
// activity while its cost still counts. The notebook drops it the same way.
it('leaves a turn asked before midnight and answered after it out of a week\'s activity, as the old way does', async () => {
  await loadPricing()
  menubarSessions(file)
  const { old, only } = await weekPair()
  expect(only).toEqual(old)
}, 120_000)

it('refills the day facts of a notebook written before this, then answers as the old way does', async () => {
  await loadPricing()
  menubarSessions(file)
  expect((await buildArchive()).complete).toBe(true)
  const db = new DatabaseSync(archivePath())
  db.exec(`DELETE FROM status_days; PRAGMA user_version = ${SCHEMA_VERSION - 1}`)
  db.close()
  const { old, only } = await weekPair()
  expect(only).toEqual(old)
  const after = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    expect(after.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(Number(after.prepare('SELECT count(*) AS n FROM status_days').get()!.n)).toBeGreaterThan(0)
  } finally { after.close() }
}, 120_000)
