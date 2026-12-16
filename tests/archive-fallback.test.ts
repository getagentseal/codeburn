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

it('answers an append that carries a record stamped on an earlier day, as a session across midnight writes', async () => {
  await loadPricing()
  const now = () => new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', at(2, 9)), reply('a', 12, at(2, 9, 1)), prompt('b', at(1, 23, 50)), reply('b', 20, at(1, 23, 51))))
  writeFileSync(file('second'), jsonl(prompt('c', at(1, 8)), reply('c', 30, at(1, 8, 1))))
  expect((await buildArchive()).complete).toBe(true)
  // A reply begun before midnight lands after the step, beside today's turn.
  appendFileSync(file(), jsonl(reply('late', 15, at(1, 23, 59)), prompt('d', now()), reply('d', 9, now())))
  for (const shape of [shapes.all, shapes.claude, shapes.desktop]) {
    for (const period of periods) await equalPayloads(shape, period)
  }
  appendFileSync(file('second'), jsonl({ ...prompt('e', at(1, 23, 58)), type: 'attachment', attachment: { type: 'queued_command', prompt: 'later' } }, reply('e', 7, now())))
  for (const period of periods) await equalPayloads(shapes.all, period)
  expect((await buildArchive()).complete).toBe(true)
  for (const period of periods) await equalPayloads(shapes.all, period)
}, 120_000)
