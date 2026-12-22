import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LimitHistory, type FreshQuota, type LimitSeries } from './limit-history'
import { atomicWriteSecureFile, readSecureFile } from './security'
import type { QuotaProvider, QuotaWindow } from './types'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const NOW = Date.parse('2026-12-22T10:00:00.000Z')
const RESET = '2026-12-25T07:40:00.000Z'

let dir: string
let file: string
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'limit-history-')); file = path.join(dir, 'limit-history.json') })
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }) })

const row = (percent: number, resetsAt: string | null = RESET, label = 'Weekly'): QuotaWindow => ({ label, percent, resetsAt })
const read = (at: number, details: QuotaWindow[], provider: QuotaProvider['provider'] = 'codex', account: string | undefined = 'aaa'): FreshQuota => ({
  at, account, quota: { provider, connection: 'connected', primary: details[0] ?? null, details, planLabel: 'Plus', footerLines: ['Credits remaining · 12'] },
})
const saved = async (): Promise<LimitSeries[]> => (JSON.parse(await readFile(file, 'utf8')) as { series: LimitSeries[] }).series
const points = (s: LimitSeries) => s.readings.map(r => [(r.at - NOW) / MIN, (r.until - NOW) / MIN, r.usedFraction])

describe('LimitHistory', () => {
  it('adds a reading when the limit moves and stretches the last one when it does not', async () => {
    const history = new LimitHistory(file)
    for (const [at, used] of [[0, 0.41], [30, 0.41], [60, 0.41], [90, 0.44], [120, 0.44]] as const) await history.record([read(NOW + at * MIN, [row(used)])])
    const [series] = await saved()
    expect(series).toMatchObject({ provider: 'codex', account: 'aaa', window: 'Weekly' })
    expect(points(series!)).toEqual([[0, 60, 0.41], [90, 120, 0.44]])
  })

  it('goes on after a restart', async () => {
    await new LimitHistory(file).record([read(NOW, [row(0.1)])])
    await new LimitHistory(file).record([read(NOW + 30 * MIN, [row(0.2)])])
    expect(points((await saved())[0]!)).toEqual([[0, 0, 0.1], [30, 30, 0.2]])
  })

  it('keeps accounts, windows and services apart, and a login that names nobody as its own', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(0.1), row(0.2, RESET, '5-hour')], 'codex', 'aaa'), read(NOW, [row(0.7)], 'kimi', 'aaa')])
    await history.record([read(NOW + MIN, [row(0.9)], 'codex', 'bbb')])
    await history.record([{ ...read(NOW + 2 * MIN, [row(0.5)]), account: undefined }])
    expect((await saved()).map(s => [s.provider, s.account, s.window, s.readings.length])).toEqual([
      ['codex', 'aaa', '5-hour', 1], ['codex', 'aaa', 'Weekly', 1], ['kimi', 'aaa', 'Weekly', 1], ['codex', 'bbb', 'Weekly', 1], ['codex', null, 'Weekly', 1],
    ])
  })

  it('takes a reset that differs by moments as the same one, and a new week as a new reading at the same use', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(0, '2026-12-25T07:39:59.612Z')])])
    await history.record([read(NOW + 30 * MIN, [row(0, '2026-12-25T07:40:31.004Z')])])
    await history.record([read(NOW + 60 * MIN, [row(0.1, '2026-12-25T07:40:59.900Z')])])
    await history.record([read(NOW + 90 * MIN, [row(0.1, '2027-01-01T07:40:00.000Z')])])
    const [series] = await saved()
    expect(series!.readings.map(r => [r.usedFraction, new Date(r.resetsAt!).toISOString()])).toEqual([
      [0, '2026-12-25T07:40:00.000Z'], [0.1, '2026-12-25T07:40:00.000Z'], [0.1, '2027-01-01T07:40:00.000Z'],
    ])
    expect(points(series!)[0]).toEqual([0, 30, 0])
  })

  it('keeps an unknown reset time unknown', async () => {
    await new LimitHistory(file).record([read(NOW, [row(0.3, null), row(0.3, 'soon', 'Chat')], 'copilot')])
    expect((await saved()).map(s => s.readings[0]!.resetsAt)).toEqual([null, null])
  })

  it('files a window whose label carries figures under its name', async () => {
    const history = new LimitHistory(file)
    const credits = (label: string, percent: number): QuotaWindow => ({ label, name: 'Monthly usage limit', percent, resetsAt: RESET })
    await history.record([read(NOW, [credits('Monthly usage limit · 1,000 / 10,000 credits', 0.1)])])
    await history.record([read(NOW + MIN, [credits('Monthly usage limit · 10,000 / 10,000 credits · limit reached', 1)])])
    expect((await saved()).map(s => [s.window, s.readings.length])).toEqual([['Monthly usage limit', 2]])
  })

  it('forgets what is older than 90 days', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW - 100 * DAY, [row(0.5)], 'kimi'), read(NOW - 100 * DAY, [row(0.1)])])
    await history.record([read(NOW - 89 * DAY, [row(0.2)])])
    await history.record([read(NOW, [row(0.3)])])
    for (const at of [30, 60]) await history.record([read(NOW + at * MIN, [row(0.4)])])
    expect((await saved()).map(s => [s.provider, s.readings.map(r => r.usedFraction)])).toEqual([['codex', [0.2, 0.3, 0.4]]])
  })

  it('leaves the time nobody was reading open, also when the limit stands where it stood', async () => {
    await new LimitHistory(file).record([read(NOW, [row(0.41), row(0, null, '5-hour')])])
    await new LimitHistory(file).record([read(NOW + 63 * 60 * MIN, [row(0.41), row(0, null, '5-hour')])])
    expect((await saved()).map(points)).toEqual([[[0, 0, 0.41], [3780, 3780, 0.41]], [[0, 0, 0], [3780, 3780, 0]]])
  })

  it('reads on over one missed read, not over two', async () => {
    const history = new LimitHistory(file)
    for (const at of [0, 61, 152]) await history.record([read(NOW + at * MIN, [row(0.41)])])
    expect(points((await saved())[0]!)).toEqual([[0, 61, 0.41], [152, 152, 0.41]])
  })

  it('loses hours, not the history, while the clock is a year ahead', async () => {
    const history = new LimitHistory(file)
    for (let day = 0; day < 89; day++) await history.record([read(NOW + day * DAY, [row(day / 100)])])
    for (const at of [0, 5]) await history.record([read(NOW + 365 * DAY + at * MIN, [row(0.9 + at / 100)])])
    await history.record([read(NOW + 88 * DAY + 30 * MIN, [row(0.99)])])
    expect((await saved())[0]!.readings.filter(r => r.at < NOW + 89 * DAY)).toHaveLength(88)
  })

  it('starts over when its file is deleted, and writes nothing when there is nothing to add', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(0.1)])])
    await rm(file)
    await history.record([])
    expect(await readdir(dir)).toEqual([])
    await history.record([read(NOW + 30 * MIN, [row(0.2)])])
    expect(points((await saved())[0]!)).toEqual([[30, 30, 0.2]])
  })

  it('stays in order when the clock was wrong for a while', async () => {
    const history = new LimitHistory(file)
    for (const [at, used] of [[0, 0.1], [600, 0.2], [30, 0.2], [60, 0.2], [90, 0.3]] as const) await history.record([read(NOW + at * MIN, [row(used)])])
    expect(points((await saved())[0]!)).toEqual([[0, 0, 0.1], [30, 60, 0.2], [90, 90, 0.3], [600, 600, 0.2]])
  })

  it('takes a damaged file as no history, never as a reading of nothing', async () => {
    for (const damaged of ['', '{"version":1,"series":[{"prov', 'null', '[]', '{"version":1,"series":{}}']) {
      await writeFile(file, damaged, { mode: 0o600 })
      await new LimitHistory(file).record([read(NOW, [row(0.4)])])
      expect((await saved()).map(points)).toEqual([[[0, 0, 0.4]]])
    }
  })

  it('drops only the rows that make no sense', async () => {
    const good = { at: NOW - DAY, until: NOW - DAY, usedFraction: 0.2, resetsAt: null }
    const series = [
      { provider: 'codex', account: 'aaa', window: 'Weekly', readings: [good, null, { ...good, usedFraction: 41 }, { ...good, at: 'x' }, { ...good, until: 0 }, { ...good, resetsAt: 'x' }] },
      { provider: 'kimi', account: 5, window: 'Weekly', readings: [good] }, null, { provider: 'kimi', account: null, window: 'Weekly' },
    ]
    await writeFile(file, JSON.stringify({ version: 1, series }), { mode: 0o600 })
    await new LimitHistory(file).record([read(NOW, [row(0.4)])])
    expect((await saved()).map(s => [s.provider, s.readings.map(r => r.usedFraction)])).toEqual([['codex', [0.2, 0.4]]])
  })

  it('leaves the file of a newer app alone', async () => {
    const newer = JSON.stringify({ version: 2, limits: ['something else'] })
    await writeFile(file, newer, { mode: 0o600 })
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(0.4)])])
    await history.record([read(NOW + MIN, [row(0.5)])])
    expect(await readFile(file, 'utf8')).toBe(newer)
  })

  it('does not write over a history it could not read, and picks it up once it can', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await new LimitHistory(file).record([read(NOW, [row(0.1)])])
    let locked = true
    const history = new LimitHistory(file, {
      readFile: async (...args) => { if (locked) throw new Error('EMFILE'); return readSecureFile(...args) },
      writeFile: atomicWriteSecureFile,
    })
    await expect(history.record([read(NOW + 30 * MIN, [row(0.2)])])).resolves.toBeUndefined()
    expect(points((await saved())[0]!)).toEqual([[0, 0, 0.1]])
    expect(warn).toHaveBeenCalledOnce()
    locked = false
    await history.record([read(NOW + 60 * MIN, [row(0.3)])])
    expect(points((await saved())[0]!)).toEqual([[0, 0, 0.1], [60, 60, 0.3]])
  })

  it('loses only the reading a full disk refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let full = true
    const history = new LimitHistory(file, {
      readFile: readSecureFile,
      writeFile: async (...args) => { if (full) throw new Error('ENOSPC'); return atomicWriteSecureFile(...args) },
    })
    await new LimitHistory(file).record([read(NOW - 30 * MIN, [row(0)])])
    await history.record([read(NOW, [row(0.1)])])
    full = false
    await history.record([read(NOW + 30 * MIN, [row(0.2)])])
    expect(points((await saved())[0]!)).toEqual([[-30, -30, 0], [30, 30, 0.2]])
  })

  it('writes one after the other when several answers arrive together', async () => {
    const history = new LimitHistory(file)
    await Promise.all(Array.from({ length: 20 }, (_, i) => history.record([read(NOW + i * MIN, [row(i / 100)])])))
    expect((await saved())[0]!.readings).toHaveLength(20)
    expect(await readdir(dir)).toEqual(['limit-history.json'])
  })

  it.skipIf(process.platform === 'win32')('goes on with a copy put back readable by others, and makes it private again', async () => {
    await new LimitHistory(file).record([read(NOW, [row(0.1)])])
    await chmod(file, 0o644)
    await new LimitHistory(file).record([read(NOW + 30 * MIN, [row(0.2)])])
    expect((await saved())[0]!.readings).toHaveLength(2)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('is private to the user and holds no plan, credits or footer', async () => {
    await new LimitHistory(file).record([read(NOW, [row(0.1)])])
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readFile(file, 'utf8')).not.toMatch(/Plus|Credits/)
  })

  it('makes room in a file that has grown too large, and goes on', async () => {
    const readings = Array.from({ length: 90 * 288 }, (_, i) => ({ at: NOW - (90 * 288 - i) * 5 * MIN, until: NOW - (90 * 288 - i) * 5 * MIN, usedFraction: 0.1234, resetsAt: NOW }))
    const series = Array.from({ length: 16 }, (_, i) => ({ provider: 'claude', account: 'aaa', window: `Weekly ${i}`, readings }))
    await writeFile(file, JSON.stringify({ version: 1, series }), { mode: 0o600 })
    expect((await stat(file)).size).toBeGreaterThan(32 * 1024 * 1024)
    await new LimitHistory(file).record([read(NOW, [row(0.5)])])
    expect((await stat(file)).size).toBeLessThan(16 * 1024 * 1024)
    const left = await saved()
    expect(left).toHaveLength(17)
    expect(left[0]!.readings.at(-1)).toEqual(readings.at(-1))
    expect(left[0]!.readings.length).toBeGreaterThan(8_000)
  })

  it('files a window under a short clean name, and no more of them than make sense', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(0.1, RESET, `\u001b[31mWeekly\n${'x'.repeat(5000)}`)])])
    expect((await saved())[0]!.window).toMatch(/^\[31mWeekly x+$/)
    expect((await saved())[0]!.window).toHaveLength(80)
    await history.record([read(NOW, Array.from({ length: 300 }, (_, i) => row(0.1, RESET, `Window ${i}`))), read(NOW, [row(0.2)], 'kimi')])
    expect((await saved()).map(s => s.provider).filter(name => name === 'kimi')).toHaveLength(1)
    expect(await saved()).toHaveLength(101)
  })

  it('takes use above the limit as the whole limit, and no figure as no reading', async () => {
    const history = new LimitHistory(file)
    await history.record([read(NOW, [row(1.2), row(Number.NaN, RESET, '5-hour')])])
    expect(await saved()).toHaveLength(1)
    await history.record([read(NOW + 30 * MIN, [row(1.2)])])
    expect((await saved()).map(points)).toEqual([[[0, 30, 1]]])
  })

  it('sets a damaged file aside', async () => {
    await writeFile(file, '{"version":1,"series":[{"prov', { mode: 0o600 })
    await new LimitHistory(file).record([read(NOW, [row(0.5)])])
    expect(await readFile(`${file}.damaged`, 'utf8')).toBe('{"version":1,"series":[{"prov')
    expect(points((await saved())[0]!)).toEqual([[0, 0, 0.5]])
  })

  it.skipIf(process.platform === 'win32')('leaves the file behind a link as it is', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const other = path.join(dir, 'other.json')
    await writeFile(other, '{}', { mode: 0o644 })
    await symlink(other, file)
    await new LimitHistory(file).record([read(NOW, [row(0.5)])])
    expect((await stat(other)).mode & 0o777).toBe(0o644)
    expect(await readFile(other, 'utf8')).toBe('{}')
  })
})
