import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter, readSnapshot } from '../src/archive/database.js'
import { summedStatusDays } from '../src/archive/day-sums.js'
import { mergeStatusDays, type StatusDay } from '../src/archive/status-days.js'
import { readStatusDays } from '../src/archive/status-facts.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { sameNumber } from '../src/payload-equality.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const EVERY = ['', '9999-12-31'] as const

/// Logs over several days: one session resumed days later, a turn across midnight, two folders.
function logs() {
  const edit = (id: string) => ({ type: 'tool_use', name: 'Edit', id, input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' } })
  const late = new Date(at(4, 23, 50))
  const early = new Date(late.getTime() + 20 * 60_000).toISOString()
  writeFileSync(file('a'), jsonl(
    prompt('a1', at(9, 10)), reply('a1r', 30, at(9, 10, 1), [edit('e1')]),
    prompt('a2', late.toISOString()), reply('a2r', 20, late.toISOString()), reply('a2s', 25, early),
    prompt('a3', at(1, 9)), reply('a3r', 40, at(1, 9, 1)),
  ))
  writeFileSync(file('b'), jsonl(prompt('b1', at(6, 11)), reply('b1r', 10, at(6, 11, 1))))
  const other = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'other')
  mkdirSync(other, { recursive: true })
  const c = join(other, 'c.jsonl')
  writeFileSync(c, jsonl(prompt('c1', at(4, 12)), reply('c1r', 15, at(4, 12, 1), [edit('e2')]), prompt('c2', at(3, 8)), reply('c2r', 5, at(3, 8, 1))))
  for (const [path, daysAgo] of [[file('a'), 1], [file('b'), 6], [c, 3]] as const) {
    const time = new Date(at(daysAgo, 12))
    utimesSync(path, time, time)
  }
}

/// `actual` with numbers equal to `expected`'s under the payload rule replaced by those.
function aligned(expected: unknown, actual: unknown): unknown {
  if (typeof expected === 'number' && typeof actual === 'number') return sameNumber(expected, actual) ? expected : actual
  if (Array.isArray(expected) && Array.isArray(actual)) return actual.map((inner, i) => aligned(expected[i], inner))
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    return Object.fromEntries(Object.entries(actual).map(([key, inner]) => [key, aligned((expected as Record<string, unknown>)[key], inner)]))
  }
  return actual
}
const plain = (days: StatusDay[]) => JSON.parse(JSON.stringify(days)) as unknown

const ids = (db: DatabaseSync) => new Set(db.prepare("SELECT id FROM sources WHERE provider='claude' ORDER BY id").all().map(row => Number(row.id)))
const marks = (db: DatabaseSync) => Number(db.prepare('SELECT count(*) AS n FROM status_day_marks').get()!.n)
const sums = (db: DatabaseSync) => new Map(db.prepare('SELECT date, day FROM status_day_sums').all()
  .map(row => [String(row.date), JSON.parse(String(row.day)) as StatusDay]))

it('keeps each day summed over its sources, as a read of every day counts them, in the commit that stores the rows', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  readSnapshot(archivePath(), db => {
    expect(marks(db)).toBe(0)
    const whole = readStatusDays(db, ids(db), new Map(), ...EVERY)
    expect(whole.length).toBeGreaterThan(4)
    const held = sums(db)
    expect([...held.keys()].sort()).toEqual(whole.map(day => day.date))
    for (const day of whole) expect(aligned(plain([day]), plain([held.get(day.date)!]))).toEqual(plain([day]))
  })
})

it('an appended line moves its day\'s sum in the same commit', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  const today = toDateString(new Date())
  const before = readSnapshot(archivePath(), db => sums(db).get(today))
  appendFileSync(file('a'), jsonl(prompt('a4', at(0, 0, 1)), reply('a4r', 70, at(0, 0, 2))))
  expect((await buildArchive()).complete).toBe(true)
  readSnapshot(archivePath(), db => {
    expect(marks(db)).toBe(0)
    const day = sums(db).get(today)!
    expect(day.calls).toBe((before?.calls ?? 0) + 1)
    const read = readStatusDays(db, ids(db), new Map(), ...EVERY).find(each => each.date === today)!
    expect(aligned(plain([read]), plain([day]))).toEqual(plain([read]))
  })
})

it('answers every range as the rows do: a source that starts before the range, a turn across its edge, a source left out', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  readSnapshot(archivePath(), db => {
    const all = ids(db)
    const some = new Set([...all].slice(1))
    for (const settled of [all, some]) {
      for (const daysAgo of [12, 9, 6, 5, 4, 3, 1, 0]) {
        const from = toDateString(new Date(at(daysAgo, 12)))
        for (const to of [toDateString(new Date(at(3, 12))), toDateString(new Date())]) {
          if (to < from) continue
          const expected = plain(mergeStatusDays(readStatusDays(db, settled, new Map(), from, to), from, to))
          const actual = summedStatusDays(db, settled, from, to)
          expect(aligned(expected, plain(actual!)), `${from}..${to} of ${settled.size}`).toEqual(expected)
        }
      }
    }
  })
})

it('reads a marked day from the rows, never from its sum', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  const date = toDateString(new Date(at(4, 12)))
  const { db } = openWriter(archivePath())
  // A sum gone wrong under a mark, committed past the writer's own commit: the read must not take it.
  const held = sums(db).get(date)!
  db.prepare('UPDATE status_day_sums SET day=$day WHERE date=$date').run({ date, day: JSON.stringify({ ...held, calls: 999 }) })
  db.prepare('INSERT INTO status_day_marks (date, source_id) VALUES ($date, 1)').run({ date })
  db.exec('COMMIT')
  db.close()
  readSnapshot(archivePath(), db => {
    const expected = plain(readStatusDays(db, ids(db), new Map(), ...EVERY))
    expect(aligned(expected, plain(summedStatusDays(db, ids(db), ...EVERY)!))).toEqual(expected)
  })
})

it('marks and sums every day of a notebook stored without sums at its next step', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  // A notebook an earlier CodeBurn wrote: no sums, no triggers.
  const { db } = openWriter(archivePath())
  db.exec(`DROP TRIGGER status_days_mark_insert; DROP TRIGGER status_days_mark_delete; DROP TRIGGER status_days_mark_update;
    DROP TABLE status_day_sums; DROP TABLE status_day_marks; COMMIT`)
  db.close()
  readSnapshot(archivePath(), db => expect(summedStatusDays(db, ids(db), ...EVERY)).toBeUndefined())
  expect((await buildArchive()).complete).toBe(true)
  readSnapshot(archivePath(), db => {
    expect(marks(db)).toBe(0)
    const whole = readStatusDays(db, ids(db), new Map(), ...EVERY)
    expect([...sums(db).keys()].sort()).toEqual(whole.map(day => day.date))
  })
})
