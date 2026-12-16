import { appendFileSync, chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { archiveReadiness } from '../src/archive/status.js'
import { loadPricing } from '../src/models.js'
import { parseAllSessions, withArchiveRead } from '../src/parser.js'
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

it('answers a PR-linked session whose transcript the tool removed from the archive copy, as the session path keeps it', async () => {
  await loadPricing()
  const app = join(process.env.HOME!, 'work', 'app')
  const line = (entry: Record<string, unknown>) => ({ ...entry, cwd: app })
  writeFileSync(file(), jsonl(line(prompt('a', at(9, 10))), line(reply('a', 40, at(9, 10, 1))),
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/3', timestamp: at(9, 10, 2) }, line(reply('b', 25, at(2, 11)))))
  writeFileSync(file('plain'), jsonl(line(prompt('c', at(9, 12))), line(reply('c', 30, at(9, 12, 1)))))
  writeFileSync(file('kept'), jsonl(line(prompt('d', at(1, 9))), line(reply('d', 12, at(1, 9, 1))), line(prompt('e', at(0, 0, 5))), line(reply('e', 8, at(0, 0, 6)))))
  expect((await buildArchive()).complete).toBe(true)
  for (const period of periods) await equalPayloads(shapes.all, period)
  rmSync(file())
  rmSync(file('plain'))
  for (const shape of [shapes.all, shapes.claude, shapes.desktop]) {
    for (const period of periods) await equalPayloads(shape, period)
  }
  const read = await withArchiveRead(() => parseAllSessions(undefined, 'claude'))
  if ('reason' in read) throw new Error(read.reason)
  const sessions = read.value.flatMap(project => project.sessions)
  expect(sessions.map(session => [session.sessionId, !!session.retained, session.prLinks ?? []]).sort()).toEqual([
    ['first', true, ['https://github.com/example/demo/pull/3']], ['kept', false, []],
  ])
  expect((await buildArchive()).complete).toBe(true)
  for (const period of periods) await equalPayloads(shapes.all, period)
  appendFileSync(file('kept'), jsonl(line(prompt('f', new Date().toISOString())), line(reply('f', 6, new Date().toISOString()))))
  for (const period of periods) await equalPayloads(shapes.all, period)
}, 120_000)
