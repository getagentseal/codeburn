import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { buildArchivedTools } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { resetTripwire } from '../src/archive/only.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { feedArchivedTools } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { archiveFixture, at, codexRollout } from './fixtures/archive.js'

// The Codex provider resolves its folder from HOME once, at import, as the fixture does.
const codexHome = join(process.env.HOME!, '.codex')
const codexDir = () => join(codexHome, 'sessions', ...toDateString(new Date(at(0, 0, 1))).split('-'))
const tick = () => new Promise(resolve => setTimeout(resolve, 5))

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

const toolSteps = () => readSnapshot(archivePath(), db => Object.fromEntries(db.prepare("SELECT provider, step_started_at FROM state WHERE provider<>'claude'")
  .all().map(row => [String(row.provider), String(row.step_started_at)])))

describe('a tool whose log is gone', () => {
  archiveFixture()

  it('is not copied again while nothing of it moved, though the gone log was stored under an older filter', async () => {
    await loadPricing()
    codexRollout('kept', at(0, 0, 1), process.env.HOME!, 'kept prompt')
    codexRollout('gone', at(0, 0, 2), process.env.HOME!, 'gone prompt')
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name)).toEqual(['codex'])
    rmSync(join(codexDir(), readdirSync(codexDir()).find(name => name.includes('gone'))!))
    await tick()
    await feedArchivedTools()
    expect((await buildArchivedTools()).map(built => built.name)).toEqual(['codex'])
    // The gone log's lines were stored before the last filter change, which no copy reads again: its session left
    // the stored sessions, and its entry is noted as removed.
    const db = new DatabaseSync(archivePath())
    try {
      db.prepare(`UPDATE frames SET filter_version=filter_version-1 WHERE source_id IN (SELECT id FROM sources
        WHERE provider='codex' AND path LIKE '%gone%')`).run()
    } finally { db.close() }
    const before = toolSteps()
    for (let step = 0; step < 2; step++) {
      await tick()
      await feedArchivedTools()
      expect(await buildArchivedTools()).toEqual([])
    }
    expect(toolSteps()).toEqual(before)
  }, 60_000)
})
