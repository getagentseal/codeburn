import { existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { NewerNotebookError, resetNewerNotebook } from '../src/archive/only.js'
import { setFreeSpaceProbe } from '../src/archive/space.js'
import * as telemetry from '../src/archive/telemetry.js'
import { getConfigFilePath } from '../src/config.js'
import { withNotebook, type TelemetrySnapshot } from '../src/telemetry-snapshot.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const DAY = 86_400_000
const GB = 1024 ** 3
const MB = 1024 ** 2

const store = () => join(process.env.CODEBURN_CACHE_DIR!, 'notebook-telemetry.json')
const kept = () => JSON.parse(readFileSync(store(), 'utf8'))

function configure(settings: Record<string, unknown>) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify(settings))
}

/// The snapshot block a consenting client's request `days` from now would carry.
function blockAfter(days = 1) {
  vi.setSystemTime(Date.now() + days * DAY)
  telemetry.noteConsent(true)
  const input = telemetry.readNotebookTelemetry()
  const snapshot = withNotebook({ schema: 2 } as TelemetrySnapshot, input)
  return snapshot.notebook
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-10T12:00:00'))
  telemetry.resetNotebookConsent()
  resetNewerNotebook()
  setFreeSpaceProbe(() => 50 * GB)
})

afterEach(() => {
  vi.useRealTimers()
  setFreeSpaceProbe(undefined)
  telemetry.resetNotebookConsent()
  resetNewerNotebook()
})

describe('mode', () => {
  it('says which mode answers and whether a setting, the environment or the default chose it', () => {
    configure({ experimentalArchiveOnly: true })
    telemetry.noteConsent(true)
    expect(blockAfter(0)).toMatchObject({ on: true, mode: 'only', modeSet: 'user' })

    configure({ experimentalArchiveShadow: true })
    expect(blockAfter(0)).toMatchObject({ on: false, mode: 'shadow', modeSet: 'user' })

    configure({ experimentalArchiveRead: true })
    expect(blockAfter(0)).toMatchObject({ on: true, mode: 'read', modeSet: 'user' })

    configure({})
    vi.stubEnv('CODEBURN_ARCHIVE', 'only')
    expect(blockAfter(0)).toMatchObject({ on: true, mode: 'only', modeSet: 'env' })
    vi.stubEnv('CODEBURN_ARCHIVE', '')
    expect(telemetry.notebookMode({})).toEqual({ mode: 'off', modeSet: 'default' })
  })
})

describe('build', () => {
  const step = (seconds: number, filesRead: number, filesFound: number, remaining: number, rebuilt?: boolean) =>
    telemetry.noteBuildStep({ seconds, filesRead, filesFound, remaining, ...(rebuilt ? { rebuilt } : {}) })

  it('is building until a step leaves nothing to read; the first build is timed over all its steps', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    step(100, 400, 2000, 1600)
    expect(blockAfter(0)?.build).toEqual({ state: 'building', files: '100-1k' })
    step(150, 1600, 2000, 0)
    expect(blockAfter(0)?.build).toEqual({ state: 'ready', first: '1-5m', files: '1k-10k' })
  })

  it('times a catch-up from the first step with logs to read after the notebook was ready, to nothing left again', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    step(5, 20, 20, 0)
    step(1, 0, 20, 0)
    step(40, 3, 25, 2)
    step(30, 2, 25, 0)
    expect(blockAfter(0)?.build).toEqual({ state: 'ready', first: '<10s', catchUp: '1-5m', files: '1-100' })
  })

  it('does not time a first build it did not see start', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    // An older CodeBurn built most of it: 90 logs were already held.
    step(2, 10, 100, 0)
    expect(blockAfter(0)?.build).toEqual({ state: 'ready', files: '100-1k' })
  })

  it('a real build step records itself', async () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    writeFileSync(file(), jsonl(prompt('a', '2026-12-10T09:00:00Z'), reply('a', 10, '2026-12-10T09:00:01Z')))
    expect((await buildArchive()).complete).toBe(true)
    expect(blockAfter(0)?.build).toEqual({ state: 'ready', first: '<10s', files: '1-100' })
  })
})

describe('fallbacks to the old way', () => {
  it('counts each reason, declines as one, and anything else as other', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    for (const reason of ['older-codeburn', 'no-room', 'disk-full', 'disk-full', 'damaged', '/Users/alice/secret']) telemetry.noteFallback(reason)
    telemetry.noteRead({ reason: 'archive-incomplete' })
    telemetry.noteRead({ reason: 'normal-path' })
    expect(blockAfter()).toMatchObject({
      declined: { 'archive-incomplete': 1, 'normal-path': 1 },
      fallbacks: { 'older-codeburn': 1, 'no-room': 1, 'disk-full': 2, damaged: 1, declined: 2, other: 1 },
    })
  })

  it('a step with no room, a broken notebook and a newer notebook count where they happen', async () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    writeFileSync(file(), jsonl(prompt('a', '2026-12-10T09:00:00Z'), reply('a', 10, '2026-12-10T09:00:01Z')))
    setFreeSpaceProbe(() => 1 * MB)
    await expect(buildArchive()).rejects.toThrow(/No room/)
    setFreeSpaceProbe(() => 50 * GB)
    mkdirSync(dirname(archivePath()), { recursive: true })
    writeFileSync(archivePath(), 'not a database, but long enough to be looked at as one '.repeat(4))
    expect((await buildArchive()).setAside).toBeTruthy()
    void new NewerNotebookError(99, 1)
    void new NewerNotebookError(99, 1)
    await vi.waitFor(() => expect(kept().current.fallbacks?.['older-codeburn']).toBe(1))
    expect(kept().current.fallbacks).toEqual({ 'no-room': 1, damaged: 1, 'older-codeburn': 1 })
  })

  it('a process no client spoke to counts only into a file a consenting client keeps', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteFallback('no-room')
    expect(existsSync(store())).toBe(false)
    telemetry.noteConsent(true)
    telemetry.resetNotebookConsent()
    telemetry.noteFallback('no-room')
    expect(kept().current.fallbacks).toEqual({ 'no-room': 1 })
  })
})

describe('switched back', () => {
  it('marks once, the day it happened, that the user turned the notebook off after it was on', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    telemetry.noteAnswer(['status', '--period', 'week'], false, 4000)
    configure({ experimentalArchiveRead: false })
    telemetry.noteConsent(true)
    telemetry.noteConsent(true)
    const next = blockAfter()
    expect(next).toEqual({ on: false, mode: 'off', modeSet: 'user', switchedBack: 'config', speed: { 'week-old': '3-10s' } })
    // Sent the day after only.
    expect(blockAfter()).toBeUndefined()
  })

  it('says when the environment switch did it, and stays quiet for a user who never had the notebook on', () => {
    configure({ experimentalArchiveOnly: true })
    telemetry.noteConsent(true)
    vi.stubEnv('CODEBURN_ARCHIVE', 'off')
    telemetry.noteConsent(true)
    expect(blockAfter()).toMatchObject({ mode: 'off', modeSet: 'env', switchedBack: 'env' })

    vi.stubEnv('CODEBURN_ARCHIVE', '')
    configure({})
    telemetry.noteConsent(true)
    configure({ experimentalArchiveShadow: true })
    telemetry.noteConsent(true)
    configure({})
    telemetry.noteConsent(true)
    expect(blockAfter()).toBeUndefined()
  })
})

describe('correctness', () => {
  it('counts mismatched comparisons by the period kind they compared', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    telemetry.noteSample(false, ['status', '--period', 'week'])
    telemetry.noteSample(true, ['status', '--period', 'week'])
    telemetry.noteSample(true, ['status', '--period', '30days'])
    telemetry.noteSample(true, ['status', '--period', 'all'])
    telemetry.noteSample(true, ['status'])
    expect(blockAfter()).toMatchObject({ sampled: 5, mismatches: 4, mismatchPeriods: { today: 1, week: 1, month: 1, longer: 1 } })
  })
})

describe('speed', () => {
  it('sends the median answer-time bucket per period kind and who answered', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    for (const ms of [100, 200, 5000]) telemetry.noteAnswer(['status', '--period', 'today'], false, ms)
    for (const ms of [2500, 2600]) telemetry.noteAnswer(['status', '--period', 'month'], false, ms)
    for (const ms of [300, 400, 60_000]) telemetry.noteAnswer(['status', '--period', 'month'], true, ms)
    telemetry.noteAnswer(['status', '--period', 'lifetime'], true, 12_000)
    telemetry.noteAnswer(['report', '--period', 'week'], true, 12_000)
    expect(blockAfter()?.speed).toEqual({ 'today-old': '<0.25s', 'month-old': '1-3s', 'month-notebook': '0.25-1s', 'longer-notebook': '10-30s' })
  })

  it('a one-shot status run told its consent by the tray records its answer time; told no consent, deletes the file', () => {
    configure({ experimentalArchiveRead: true })
    writeFileSync(file(), jsonl(prompt('a', new Date().toISOString()), reply('a', 10, new Date().toISOString())))
    const run = (flag: string) => {
      vi.stubEnv('CODEBURN_TELEMETRY', flag)
      const result = cli('status', '--format', 'menubar-json', '--no-optimize', '--period', 'today')
      expect(result.status, result.stderr).toBe(0)
    }
    run('1')
    const speed = kept().current.speed as Record<string, Record<string, number>>
    expect(Object.keys(speed)).toEqual(['today-old'])
    expect(Object.values(speed['today-old']!).reduce((a, b) => a + b, 0)).toBe(1)
    run('0')
    expect(existsSync(store())).toBe(false)
  }, 60_000)
})

describe('disk', () => {
  it('buckets the numbers database with its journal, the compressed frames, the kept broken copies and free space apart', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    const path = archivePath()
    const sized = (name: string, bytes: number) => {
      mkdirSync(dirname(name), { recursive: true })
      writeFileSync(name, '')
      truncateSync(name, bytes)
    }
    sized(path, 150 * MB)
    sized(path + '-wal', 400 * MB)
    sized(path + '.frames', 3 * GB)
    sized(path + '.frames.2', 50 * MB)
    sized(join(dirname(path), 'broken-2026-12-01T00-00-00-000Z', 'archive.sqlite'), 20 * MB)
    setFreeSpaceProbe(() => 12 * GB)
    expect(blockAfter(0)?.disk).toEqual({ database: '0.5-1GB', frames: '2-4GB', broken: '<100MB', free: '5-20GB' })
  })
})

describe('privacy', () => {
  const allowed = new Set([
    // keys
    'on', 'mode', 'modeSet', 'switchedBack', 'answered', 'declined', 'sampled', 'mismatches', 'mismatchPeriods', 'fallbacks',
    'speed', 'build', 'disk', 'sizeBucket', 'buildBucket', 'state', 'first', 'catchUp', 'files', 'database', 'frames', 'broken', 'free',
    // fixed values and keys of counted maps
    'off', 'shadow', 'read', 'only', 'user', 'env', 'default', 'config', 'none', 'building', 'ready',
    'older-codeburn', 'no-room', 'disk-full', 'damaged', 'other', 'today', 'week', 'month', 'longer',
    'today-old', 'today-notebook', 'week-old', 'week-notebook', 'month-old', 'month-notebook', 'longer-old', 'longer-notebook',
    '<0.25s', '0.25-1s', '1-3s', '3-10s', '10-30s', '30s+', '<10s', '10-60s', '1-5m', '5-15m', '15-60m', '1h+', '15m+', 'failed',
    '0', '1-100', '100-1k', '1k-10k', '10k+', '<100MB', '100-500MB', '0.5-1GB', '1-2GB', '2-4GB', '4GB+', '<0.5GB',
    'unknown', '<1GB', '1-5GB', '5-20GB', '20-100GB', '100GB+',
    'archive-missing', 'archive-unavailable', 'archive-incomplete', 'archive-child-failed', 'moving-day', 'stale-derivation',
    'past-range', 'normal-path', 'unsupported-provider', 'terminal', 'optimize', 'invalid-cursor', 'oversized-source',
    'source-changed', 'source-without-status', 'resumed-owner', 'resumed-tail', 'partial-tail', 'undated-tail',
  ])
  const COUNTS = new Set(['answered', 'sampled', 'mismatches'])
  const COUNTED = new Set(['declined', 'fallbacks', 'mismatchPeriods'])

  it('no field can carry a path, a project name or a dollar amount: fixed lists, buckets and counts only', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    telemetry.noteBuildStep({ seconds: 30, filesRead: 5, filesFound: 5, remaining: 0 })
    const secret = '/Users/alice/acme-payroll'
    const dollars = '$1234.56'
    // Every field of the kept file filled with what must never be sent.
    const held = kept()
    writeFileSync(store(), JSON.stringify({
      ...held, mode: secret, path: secret, cost: 1234.56,
      current: {
        answered: 3, sampled: 2, mismatches: 1, cost: 1234.56, project: 'acme-payroll', switchedBack: secret,
        declined: { [secret]: 2, 'acme-payroll': 1, [dollars]: 1, 'normal-path': 4 },
        fallbacks: { [secret]: 1, 'acme-payroll': 2, 'no-room': 1, declined: 1.5 },
        mismatchPeriods: { [secret]: 1, week: 1, cost: 1234 },
        speed: { [secret]: { '<0.25s': 1 }, 'today-old': { [dollars]: 9, '1-3s': 2 }, 'acme-payroll-old': { '<0.25s': 3 } },
      },
    }))
    writeFileSync(join(process.env.CODEBURN_CACHE_DIR!, 'notebook-build-times.json'),
      JSON.stringify({ version: 1, ready: true, building: 0, first: 1234.56, files: 1234.56, path: secret }))
    const block = blockAfter()!
    const text = JSON.stringify(block)
    expect(text).not.toMatch(/alice|acme|payroll|1234|\$/)
    expect(block).toMatchObject({
      declined: { 'normal-path': 4, other: 4 }, fallbacks: { 'no-room': 1, other: 3 },
      mismatchPeriods: { week: 1 }, speed: { 'today-old': '1-3s' },
    })
    expect(block.switchedBack).toBeUndefined()

    const walk = (value: unknown, key: string, parent: string) => {
      if (typeof value === 'string') expect(allowed, `${parent}.${key}=${value}`).toContain(value)
      else if (typeof value === 'number') {
        // Numbers are counts only, never amounts: whole and under a cap.
        expect(COUNTS.has(key) || COUNTED.has(parent), `${parent}.${key}`).toBe(true)
        expect(Number.isInteger(value) && value >= 0 && value <= 1_000_000).toBe(true)
      } else if (typeof value === 'boolean') expect(key).toBe('on')
      else {
        const entries = Object.entries(value as object)
        // The sanitizers keep 16 keys an object.
        expect(entries.length).toBeLessThanOrEqual(16)
        for (const [inner, next] of entries) {
          expect(allowed, `${key}.${inner}`).toContain(inner)
          walk(next, inner, key)
        }
      }
    }
    walk(block, 'notebook', '')
  })

  it('with consent withdrawn, nothing is kept or counted', () => {
    configure({ experimentalArchiveRead: true })
    telemetry.noteConsent(true)
    telemetry.noteAnswer(['status'], true, 10)
    telemetry.noteConsent(false)
    expect(existsSync(store())).toBe(false)
    telemetry.noteAnswer(['status'], true, 10)
    telemetry.noteFallback('no-room')
    expect(existsSync(store())).toBe(false)
  })
})
