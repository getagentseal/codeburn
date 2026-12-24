import { Command } from 'commander'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getConfigFilePath, readConfig } from '../src/config.js'
import { getCurrency, loadCurrency } from '../src/currency.js'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database, withPublication, writeTransaction } from '../src/db/connection.js'
import { reportKey, reportReader } from '../src/db/prepared.js'
import { publishSnapshot } from '../src/db/refresh.js'
import { CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'
import { write } from './fixtures/served/index.js'

const args = ['models', '--format', 'json']
let dir: string
let config: string
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'db-serve-'))
  vi.stubEnv('CODEBURN_DB_PATH', join(dir, 'usage.sqlite'))
  config = JSON.stringify(await readConfig())
  publishSnapshot(database(), [], emptyCache())
})
afterEach(() => {
  closeDbWriter()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const generation = () => database().prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()!.value

/** A command line whose every report runs `render`. */
function program(render: () => void) {
  return () => {
    const program = new Command()
    for (const name of ['models', 'status', 'report', 'today', 'month']) {
      program.command(name).option('--format <format>').option('--provider <provider>').option('--no-optimize').action(render)
    }
    return program
  }
}

it('round trips the literal output, isolates arguments, and remembers an answer for as long as it runs', async () => {
  const output = '{"amount":0.30000000000000004,"name":"☕"}\n'
  const render = vi.fn(() => { process.stdout.write(output) })
  const read = reportReader(program(render), config)
  const first = await read(args)
  expect(first).toEqual({ cached: false, output, key: expect.any(String), reader: 'full' })
  expect(await read(args)).toEqual({ ...first, cached: true })
  expect(render).toHaveBeenCalledTimes(1)
  const other = await read([...args, '--provider', 'claude'])
  expect(other.cached).toBe(false)
  expect(other.key).not.toBe(first.key)
  // Nothing is kept on disk.
  expect(await reportReader(program(render), config)(args)).toEqual(first)
})

it('works an answer out again after a republication, even on the same clock tick', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const read = reportReader(program(() => { process.stdout.write('report') }), config)
  publishSnapshot(database(), [], emptyCache())
  const first = await read(args)
  expect((await read(args)).cached).toBe(true)
  publishSnapshot(database(), [], emptyCache())
  const second = await read(args)
  expect(second.cached).toBe(false)
  expect(second.key).not.toBe(first.key)
})

it.each([
  [['status', '--format', 'menubar-json', '--no-optimize'], false],
  [['status', '--format=json', '--format=menubar-json', '--no-optimize'], false],
  [['report', '--format', 'json'], false],
  [['today', '--format', 'json'], false],
  [['month', '--format', 'json'], false],
  [['status', '--format', 'json'], true],
  [['status', '--format=menubar-json', '--format', 'json', '--no-optimize'], true],
])('remembers %j only if the answer does not carry its own time', async (request, remembered) => {
  let n = 0
  const read = reportReader(program(() => { process.stdout.write(`answer ${++n}`) }), config)
  expect((await read(request)).output).toBe('answer 1')
  expect(await read(request)).toMatchObject(remembered ? { cached: true, output: 'answer 1' } : { cached: false, output: 'answer 2' })
})

it('invalidates unavailable snapshots, changed settings and requests crossing midnight', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 8, 22, 23, 59, 59))
  const db = database()
  const key = reportKey(args, db, config)
  expect(reportKey(args, db, '{"currency":{"code":"EUR"}}')).not.toBe(key)
  vi.setSystemTime(new Date(2026, 8, 23))
  expect(reportKey(args, db, config)).not.toBe(key)
  db.exec("DELETE FROM state WHERE key='snapshot:ready'")
  expect(() => reportKey(args, db, config)).toThrow('No complete SQLite snapshot')
})

it('rejects write-capable and unbounded commands without invoking handlers', async () => {
  const build = vi.fn(() => new Command())
  const read = reportReader(build, config)
  for (const command of [
    ['export', '--output', 'bad.json'], ['optimize', '--apply'], ['sessions', '--watch'],
    ['report', '--format', 'tui'], ['status', '--scope=combined'], ['models', '--to', '2026-09-20'],
  ]) await expect(read(command)).rejects.toThrow()
  expect(build).not.toHaveBeenCalled()
})

it('loads the prices again before it takes the database for one of other prices', async () => {
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '')
  const list = (name: string, dollars: number) => {
    write(join(dir, name, 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { 'claude-sonnet-4-5': {
      inputCostPerToken: dollars / 1e6, outputCostPerToken: 0, cacheWriteCostPerToken: 0, cacheReadCostPerToken: 0, webSearchCostPerRequest: 0, fastMultiplier: 1 } } }))
    vi.stubEnv('CODEBURN_CACHE_DIR', join(dir, name))
    return loadPricing()
  }
  const read = reportReader(program(() => { process.stdout.write('report') }), config)
  // Only the prices of the models in the file count.
  database().exec("INSERT INTO models(name) VALUES ('claude-sonnet-4-5')")
  await list('new', 6)
  publishSnapshot(database(), [], emptyCache())
  // This reader still has the list of its last answer.
  await list('old', 3)
  await expect(read(args)).rejects.toThrow('No complete SQLite snapshot')
  vi.stubEnv('CODEBURN_CACHE_DIR', join(dir, 'new'))
  expect((await read(args)).output).toBe('report')
})

it('works an answer out again under another exchange rate', async () => {
  write(getConfigFilePath(), JSON.stringify({ currency: { code: 'EUR' } }))
  vi.stubEnv('CODEBURN_CACHE_DIR', dir)
  const rate = (rate: number) => write(join(dir, 'exchange-rate.json'), JSON.stringify({ timestamp: Date.now(), code: 'EUR', rate }))
  try {
    const read = reportReader(program(() => { process.stdout.write(String(getCurrency().rate)) }), JSON.stringify(await readConfig()))
    rate(0.5)
    expect(await read(args)).toMatchObject({ cached: false, output: '0.5' })
    expect(await read(args)).toMatchObject({ cached: true, output: '0.5' })
    rate(0.8)
    expect(await read(args)).toMatchObject({ cached: false, output: '0.8' })
  } finally {
    rmSync(getConfigFilePath())
    await loadCurrency()
  }
})

it('neither returns nor remembers partial stdout if a calculation fails', async () => {
  let fail = true
  const read = reportReader(program(() => {
    process.stdout.write('partial')
    if (fail) throw new Error('incomplete')
  }), config)
  await expect(read(args)).rejects.toThrow('incomplete')
  fail = false
  expect(await read(args)).toMatchObject({ cached: false, output: 'partial' })
})

it('keeps the previous generation readable until the whole pass succeeds', async () => {
  const db = database()
  const old = generation()
  const read = reportReader(program(() => { process.stdout.write('report') }), config)
  const { key } = await read(args)
  const publish = (fail: boolean) => withPublication(db, async () => {
    publishSnapshot(db, [], emptyCache())
    // Even in this async context, a reader must see only what is committed.
    expect(await read(args)).toMatchObject({ cached: true, key })
    if (fail) throw new Error('the pass failed')
  })
  await expect(publish(true)).rejects.toThrow('the pass failed')
  expect(generation()).toBe(old)
  expect((await read(args)).key).toBe(key)
  await publish(false)
  expect(generation()).not.toBe(old)
  expect((await read(args)).key).not.toBe(key)
})

it('rolls back the pass even if a nested writer catches its own error', async () => {
  const db = database()
  const old = generation()
  await expect(withPublication(db, async () => {
    publishSnapshot(db, [], emptyCache())
    expect(() => writeTransaction(db, () => { throw new Error('nested write failed') })).toThrow('nested write failed')
  })).rejects.toThrow('nested write failed')
  expect(generation()).toBe(old)
  // A second one could not begin while the first is open.
  db.exec('BEGIN; ROLLBACK')
})

it('makes an answer once more when what it was asked under changes meanwhile, and gives up when that goes on', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 8, 22, 12))
  let changes = 1
  let n = 0
  const read = reportReader(program(() => {
    process.stdout.write(`answer ${++n}`)
    if (changes-- > 0) vi.setSystemTime(Date.now() + 86_400_000)
  }), config)
  const answer = await read(args)
  expect(answer).toMatchObject({ cached: false, output: 'answer 2', key: reportKey(args, database(), config) })
  expect(await read(args)).toEqual({ ...answer, cached: true })
  changes = Infinity
  await expect(read([...args, '--provider', 'claude'])).rejects.toThrow('Report inputs changed')
  expect(n).toBe(5)
})
