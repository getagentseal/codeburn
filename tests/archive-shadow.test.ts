import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, openWriter } from '../src/archive/database.js'
import { toDateString } from '../src/daily-cache.js'
import { parseApiCall, parseJsonlLine } from '../src/parser.js'
import { compareStatus } from '../src/shadow/compare.js'
import { flushComparisons, flushComparisonsUntil, readShadowStatus, recordBuild, recordComparison, tryStartBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
afterEach(() => {
  flushComparisons()
  vi.useRealTimers()
})
const key = 'a'.repeat(64)
const range = { from: '2020-01-01', to: '2020-01-31' }
const first = { date: range.from, calls: 1, cost: 0, inputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5 }

function seed(dates: string[], complete = true) {
  const { db } = openWriter(archivePath())
  try {
    db.prepare("INSERT INTO state (provider, complete, derivation_key, step_started_at, step_completed_at) VALUES ('claude', $complete, $key, $time, $time)")
      .run({ complete: Number(complete), key, time: new Date().toISOString() })
    const insert = db.prepare("INSERT INTO days VALUES ('claude', $date, 1, 0, 2, 3, 4, 5)")
    for (const date of dates) insert.run({ date })
    db.exec("INSERT INTO days VALUES ('other', '2020-01-02', 10, 20, 0, 0, 0, 0); COMMIT")
  } finally {
    db.close()
  }
}

it('reports an empty disabled shadow without creating the archive', () => {
  expect(archive('shadow')).toEqual({
    enabled: false, requestsCompared: 0, daysCompared: 0, daysSkippedByReason: {}, daysMoving: 0,
    mismatches: 0, firstMismatchTime: null, lastMismatchTime: null, firstComparedTime: null, lastComparedTime: null,
    droppedRecords: 0, incomplete: false, lastTenLines: [], lastBuild: null,
    movingFromDay: null, lastCompletedStepTime: null,
  })
  expect(existsSync(dirname(archivePath()))).toBe(false)
})

it('keeps an unread pre-midnight reply moving until the next step reads it', async () => {
  vi.stubEnv('TZ', 'America/Los_Angeles')
  vi.setSystemTime(new Date('2026-04-10T12:00:00-07:00'))
  const adapter = { ...defaultAdapter, discover: async () => [file()] }
  writeFileSync(file(), jsonl(prompt('p', new Date().toISOString())))
  await buildArchive(Infinity, adapter)

  const written = new Date('2026-04-10T23:59:59-07:00')
  const late = jsonl(reply('late', 4, written.toISOString()))
  vi.setSystemTime(new Date('2026-04-10T23:59:58-07:00'))
  const step = await buildArchive(Infinity, { ...adapter, async plan(sources) {
    const plan = await adapter.plan(sources)
    vi.setSystemTime(written)
    appendFileSync(file(), late)
    vi.setSystemTime(new Date('2026-04-11T00:00:01-07:00'))
    return plan
  } })
  expect(step).toMatchObject({ complete: true, filesRead: 0 })
  const date = '2026-04-10'
  const cost = parseApiCall(parseJsonlLine(late)!)!.costUSD
  const sample = { from: date, to: date, productDays: [{ date, calls: 1, cost }] }
  compareStatus(sample)
  expect(readShadowStatus()).toMatchObject({ daysCompared: 1, daysMoving: 1, mismatches: 0 })
  expect(archive('shadow')).toMatchObject({ movingFromDay: date, lastCompletedStepTime: '2026-04-11T07:00:01.000Z' })

  expect(await buildArchive(Infinity, adapter)).toMatchObject({ complete: true, filesRead: 1 })
  compareStatus(sample)
  expect(readShadowStatus()).toMatchObject({ daysCompared: 2, daysMoving: 1, mismatches: 0 })
  expect(archive('shadow').movingFromDay).toBe('2026-04-11')
})

it('reports a real difference on the day before the last step started', () => {
  vi.setSystemTime(new Date('2020-01-02T00:00:01Z'))
  seed([first.date])
  compareStatus({ ...range, productDays: [{ ...first, calls: 2 }] })
  expect(readShadowStatus()).toMatchObject({
    daysCompared: 1, daysMoving: 0, mismatches: 1,
    lastTenLines: [{ date: first.date, field: 'calls', archive: 1, product: 2 }],
  })
})

it('skips a carried product day instead of reporting it as a difference', () => {
  vi.setSystemTime(new Date('2020-01-03T00:00:01Z'))
  seed([first.date, '2020-01-02'])
  compareStatus({ ...range, productDays: [{ ...first, calls: 2, carried: true }, { ...first, date: '2020-01-02' }] })
  expect(readShadowStatus()).toMatchObject({
    daysCompared: 1, mismatches: 0, daysSkippedByReason: { 'product-carried': 1 },
  })
})

it('keeps days moving while the helper is off until another step commits', async () => {
  vi.setSystemTime(new Date('2020-01-01T10:00:00Z'))
  const productDays = ['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-04'].map(date => ({ date, calls: 1, cost: 0 }))
  const sample = { ...range, productDays }
  const adapter = { ...defaultAdapter, discover: async () => {
    compareStatus(sample)
    return []
  } }
  await buildArchive(Infinity, adapter)
  expect(readShadowStatus()).toMatchObject({ daysCompared: 0, daysMoving: 0, mismatches: 0 })
  vi.setSystemTime(new Date('2020-01-04T10:00:00Z'))
  await buildArchive(Infinity, adapter)
  expect(readShadowStatus()).toMatchObject({ daysCompared: 4, daysMoving: 4, mismatches: 0 })
  compareStatus(sample)
  expect(readShadowStatus()).toMatchObject({ daysCompared: 8, daysMoving: 5, mismatches: 3 })
})

it('compares exact calls and available token fields, allowing cost differences through 1e-9', () => {
  seed([first.date])
  compareStatus({ ...range, productDays: [{ date: first.date, calls: 1, cost: 1e-9 }] })
  expect(readShadowStatus()).toMatchObject({ daysCompared: 1, mismatches: 0 })
  compareStatus({ ...range, productDays: [{ ...first, calls: 2, cost: 1.1e-9, inputTokens: 1, cacheReadTokens: 0 }] })
  const status = readShadowStatus()
  expect(status).toMatchObject({ requestsCompared: 2, daysCompared: 2, mismatches: 4 })
  expect(status.lastTenLines.map(row => row.field)).toEqual(['calls', 'cost', 'inputTokens', 'cacheReadTokens'])
})

it('uses the committed snapshot while a writer is active, compares both sides and counts today once as moving', () => {
  const today = toDateString(new Date())
  seed([first.date, '2020-01-02', today])
  const { db } = openWriter(archivePath())
  try {
    db.exec('DELETE FROM days')
    compareStatus({
      from: first.date, to: today, selected: new Set([first.date, '2020-01-03', today, '1999-12-31']),
      productDays: [{ ...first, date: '1999-12-31' }, { ...first, date: '2020-01-03' }],
    })
  } finally {
    db.close()
  }
  const status = readShadowStatus()
  expect(status).toMatchObject({ requestsCompared: 1, daysCompared: 3, daysMoving: 1, mismatches: 10 })
  expect(status.lastTenLines.filter(row => row.field === 'calls')).toMatchObject([
    { date: first.date, archive: 1, product: 0 }, { date: '2020-01-03', archive: 0, product: 1 },
  ])
})

it('counts skipped days by reason without counting a comparison', () => {
  const sample = { ...range, productDays: [first] }
  compareStatus(sample)
  seed([first.date, '2020-01-03'], false)
  compareStatus(sample)
  compareStatus({ ...sample, skipReason: 'product-incomplete' })
  writeFileSync(archivePath(), 'invalid')
  compareStatus(sample)
  expect(readShadowStatus()).toMatchObject({
    requestsCompared: 0, daysCompared: 0, mismatches: 0,
    daysSkippedByReason: { 'archive-missing': 1, 'archive-incomplete': 2, 'product-incomplete': 2, 'archive-unavailable': 1 },
  })
})

it('does not log unexpected text from numeric columns in a damaged archive', () => {
  seed([first.date])
  const { db } = openWriter(archivePath())
  try {
    db.exec("UPDATE days SET calls=3, cost='/private/path'; COMMIT")
  } finally {
    db.close()
  }
  compareStatus({ ...range, productDays: [first] })
  expect(readShadowStatus()).toMatchObject({
    requestsCompared: 0, daysSkippedByReason: { 'archive-unavailable': 1 }, mismatches: 0, lastTenLines: [],
  })
  expect(existsSync(join(dirname(archivePath()), 'shadow', 'mismatches.jsonl'))).toBe(false)
})

it('caps the file at ten sanitized lines while retaining lifetime counts and times', () => {
  seed([first.date])
  vi.stubEnv('npm_package_version', '/secret/path')
  for (let calls = 2; calls <= 13; calls++) {
    compareStatus({ ...range, productDays: [{ ...first, calls }] })
  }
  expect(flushComparisons()).toBe(true)
  const log = readFileSync(join(dirname(archivePath()), 'shadow', 'mismatches.jsonl'), 'utf8')
  const rows = log.trim().split('\n').map(line => JSON.parse(line))
  const status = readShadowStatus()
  expect(rows).toEqual(status.lastTenLines)
  expect(rows).toEqual(Array.from({ length: 10 }, (_, index) => ({
    time: expect.any(String), date: first.date, field: 'calls', archive: 1, product: 4 + index,
    archiveVersion: key, productVersion: pkg.version,
  })))
  expect(status.mismatches).toBe(12)
  expect(Date.parse(status.firstMismatchTime!)).toBeLessThanOrEqual(Date.parse(rows[0].time))
  expect(status.lastMismatchTime).toBe(rows[9].time)
})

it('keeps the previous result visible while reserving a build and releases the reservation on completion', () => {
  const build = { time: '2020-01-01T00:00:00.000Z', seconds: 1.5, filesRead: 3, complete: false }
  recordBuild(build)
  expect(tryStartBuild('2020-01-01T00:01:00.000Z', 60_000)).toBe(true)
  expect(tryStartBuild('2020-01-01T00:01:30.000Z', 60_000)).toBe(false)
  expect(readShadowStatus().lastBuild).toEqual(build)
  expect(readShadowStatus()).not.toHaveProperty('startedAt')
  recordBuild(build)
  expect(tryStartBuild('2020-01-01T00:01:30.000Z', 60_000)).toBe(true)
})

it('lets a step start when the one that reserved the build has gone without recording it', () => {
  const hourAgo = Date.now() - 3600_000
  recordBuild({ time: new Date(hourAgo).toISOString(), seconds: 1, filesRead: 1, complete: true })
  // A step its helper killed mid-build never records, so its reservation stays behind.
  const gone = spawnSync(process.execPath, ['-e', '']).pid!
  expect(tryStartBuild(new Date().toISOString(), 300_000, gone)).toBe(true)
  expect(tryStartBuild(new Date(Date.now() + 1000).toISOString(), 300_000)).toBe(true)
  // A live step's reservation still turns the next one away.
  expect(tryStartBuild(new Date(Date.now() + 2000).toISOString(), 300_000)).toBe(false)
})

it('records a build and reserves the next while another process reads the status', async () => {
  recordBuild({ time: '2020-01-01T00:00:00.000Z', seconds: 1, filesRead: 1, complete: true })
  const path = join(dirname(archivePath()), 'shadow.sqlite')
  const reader = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(${JSON.stringify(path)}, { readOnly: true })
    db.exec('BEGIN')
    db.prepare('SELECT data FROM stats').get()
    console.log('held')
    setTimeout(() => { db.exec('COMMIT'); db.close() }, 400)
  `])
  const exited = once(reader, 'exit')
  await once(reader.stdout!, 'data')
  const build = { time: new Date().toISOString(), seconds: 2, filesRead: 3, complete: true }
  recordBuild(build)
  await exited
  expect(readShadowStatus().lastBuild).toEqual(build)

  const again = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(${JSON.stringify(path)}, { readOnly: true })
    db.exec('BEGIN')
    db.prepare('SELECT data FROM stats').get()
    console.log('held')
    setTimeout(() => { db.exec('COMMIT'); db.close() }, 400)
  `])
  const done = once(again, 'exit')
  await once(again.stdout!, 'data')
  expect(tryStartBuild(new Date(Date.now() + 3600_000).toISOString(), 300_000)).toBe(true)
  await done
})

it('reads the status after another process finishes writing it, not an empty one', async () => {
  const build = { time: '2020-01-01T00:00:00.000Z', seconds: 1, filesRead: 1, complete: true }
  recordBuild(build)
  const path = join(dirname(archivePath()), 'shadow.sqlite')
  const writer = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(${JSON.stringify(path)})
    db.exec('BEGIN EXCLUSIVE')
    console.log('held')
    setTimeout(() => { db.exec('COMMIT'); db.close() }, 400)
  `])
  const exited = once(writer, 'exit')
  await once(writer.stdout!, 'data')
  const status = readShadowStatus()
  await exited
  expect(status).toMatchObject({ lastBuild: build, incomplete: false })
})

it('retains aggregate mismatches while a contended diagnostic writer abandons its tail once', () => {
  seed([first.date])
  compareStatus({ ...range, productDays: [{ ...first, calls: 2 }] })
  expect(flushComparisons()).toBe(true)

  const blocker = openSqlite(join(dirname(archivePath()), 'shadow.sqlite'), false)
  blocker.exec('BEGIN IMMEDIATE')
  try {
    compareStatus({ ...range, productDays: [{ ...first, calls: 3 }] })
    expect(flushComparisons()).toBe(false)
    expect(flushComparisons()).toBe(false)
    expect(flushComparisons()).toBe(false)
    expect(readShadowStatus()).toMatchObject({ mismatches: 2, droppedRecords: 1, incomplete: true })
  } finally {
    blocker.exec('ROLLBACK')
    blocker.close()
  }
  expect(flushComparisons()).toBe(true)
  expect(readShadowStatus()).toMatchObject({ mismatches: 2, droppedRecords: 1, incomplete: true })
})

it('retries a transiently contended write and publishes the covered time span', () => {
  vi.useFakeTimers()
  try {
    seed([first.date])
    compareStatus({ ...range, productDays: [{ ...first, calls: 1 }] })
    expect(flushComparisons()).toBe(true)
    const blocker = openSqlite(join(dirname(archivePath()), 'shadow.sqlite'), false)
    blocker.exec('BEGIN IMMEDIATE')
    const mismatch = {
      time: '2020-01-03T00:00:00.000Z', date: first.date, field: 'calls' as const,
      archive: 1, product: 2, archiveVersion: key, productVersion: pkg.version,
    }
    recordComparison(1, {}, 0, [mismatch])
    try {
      expect(flushComparisons()).toBe(false)
    } finally {
      blocker.exec('ROLLBACK')
      blocker.close()
    }
    vi.advanceTimersByTime(100)
    expect(archive('shadow')).toMatchObject({
      mismatches: 1, droppedRecords: 0, incomplete: false,
      firstMismatchTime: mismatch.time, lastMismatchTime: mismatch.time,
    })
  } finally {
    vi.useRealTimers()
  }
})

it('spills an exhausted shutdown once and reapplies it on the next successful write', async () => {
  seed([first.date])
  const mismatch = {
    time: '2020-01-03T00:00:00.000Z', date: first.date, field: 'calls' as const,
    archive: 1, product: 2, archiveVersion: key, productVersion: pkg.version,
  }
  recordComparison(1, {}, 0, [mismatch])
  const blockerPath = join(dirname(archivePath()), 'shadow.sqlite')
  const blocker = openSqlite(blockerPath, false)
  blocker.exec('BEGIN IMMEDIATE')
  try {
    await flushComparisonsUntil(performance.now())
  } finally {
    blocker.exec('ROLLBACK')
    blocker.close()
  }

  recordBuild({ time: '2020-01-04T00:00:00.000Z', seconds: 1, filesRead: 1, complete: true })
  const report = archive('shadow')
  expect(report).toMatchObject({
    mismatches: 1, droppedRecords: 1, incomplete: true,
    firstMismatchTime: mismatch.time, lastMismatchTime: mismatch.time,
  })
  expect(report.firstComparedTime).toEqual(expect.any(String))
  expect(report.lastComparedTime).toEqual(expect.any(String))
  expect(Date.parse(report.firstComparedTime)).toBeLessThanOrEqual(Date.parse(report.lastComparedTime))

  recordBuild({ time: '2020-01-05T00:00:00.000Z', seconds: 1, filesRead: 1, complete: true })
  expect(archive('shadow')).toMatchObject({ mismatches: 1, droppedRecords: 1 })
})
