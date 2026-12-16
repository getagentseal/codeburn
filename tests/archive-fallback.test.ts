import { appendFileSync, chmodSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { archiveReadiness } from '../src/archive/status.js'
import { loadPricing } from '../src/models.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { equalPayloads, periods, shapes } from './helpers/menubar-equality.js'

const file = archiveFixture()

const readiness = () => readSnapshot(archivePath(), db => archiveReadiness(db, true), 0)

it('skips a dangling link and an unreadable transcript like the session path and keeps answering', async () => {
  await loadPricing()
  writeFileSync(file(), jsonl(prompt('a', at(1, 10)), reply('a', 20, at(1, 10, 1)), prompt('b', at(0, 0, 5)), reply('b', 9, at(0, 0, 6))))
  symlinkSync(join(process.env.HOME!, 'gone.jsonl'), file('dangling'))
  writeFileSync(file('locked'), jsonl(prompt('c', at(0, 0, 5)), reply('c', 30, at(0, 0, 6))))
  chmodSync(file('locked'), 0o000)
  try {
    expect((await buildArchive()).complete).toBe(true)
    expect(readiness()).toHaveProperty('version')
    for (const period of periods) await equalPayloads(shapes.all, period)
    appendFileSync(file(), jsonl(prompt('d', new Date().toISOString()), reply('d', 11, new Date().toISOString())))
    await equalPayloads(shapes.all, 'today')
    await equalPayloads(shapes.claude, 'week')
    expect((await buildArchive()).complete).toBe(true)
    await equalPayloads(shapes.all, 'month')
  } finally { chmodSync(file('locked'), 0o600) }
}, 120_000)
