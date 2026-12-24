import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { databaseOff, databaseUsed, noteWorker, setAsideDamaged, workerGivenUp } from '../src/db/switch.js'
import { residentEnv } from './db-resident.js'
import { write } from './fixtures/served/index.js'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'codeburn-switch-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })
const config = () => join(home, '.config', 'codeburn', 'config.json')
const saved = () => readFileSync(config(), 'utf8')
function cli(env: NodeJS.ProcessEnv, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'database', ...args], { env: { ...residentEnv(home), ...env }, encoding: 'utf8' })
  return { status, stdout, stderr }
}
const says = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const { status, stdout, stderr } = cli(env, ...args, '--format', 'json')
  expect(status, stderr).toBe(0)
  return JSON.parse(stdout)
}

it('is used by this build, and CODEBURN_DB=off wins over the rest', () => {
  expect([databaseUsed(), databaseOff({}), databaseOff({ usageDatabase: false })]).toEqual([true, false, true])
  vi.stubEnv('CODEBURN_DB', 'off')
  expect([databaseUsed(), databaseOff({})]).toEqual([false, true])
  // In a build that does not use it by default.
  vi.unstubAllEnvs()
  expect(databaseUsed(false)).toBe(false)
  vi.stubEnv('CODEBURN_DB', 'on')
  expect(databaseUsed(false)).toBe(true)
})

it('is turned off by one command, which leaves the file and says where it is, and on again without a trace in the settings', () => {
  const file = databaseHome(process.platform, residentEnv(home), home)
  expect(says({})).toEqual({ state: 'on', file, bytes: null })
  expect(says({ CODEBURN_DB: 'off' }).state).toBe('off')
  expect(existsSync(config())).toBe(false)
  write(config(), JSON.stringify({ cursorSync: false }, null, 2) + '\n')
  write(file, 'x'.repeat(2_000_000))
  write(file + '-wal', 'y'.repeat(500_000))
  const before = saved()
  expect(says({}, 'off')).toEqual({ state: 'off', file, bytes: 2_500_000 })
  expect(JSON.parse(saved())).toEqual({ cursorSync: false, usageDatabase: false })
  expect(readFileSync(file, 'utf8').length).toBe(2_000_000)
  expect(cli({}, 'off').stdout).toBe(`Usage database: off. Everything is read from the logs.\nFile: ${file} (2.5 MB)\n`)
  // The database compares the settings it was filled under, so they have to be the same text again.
  expect(says({}, 'on').state).toBe('on')
  expect(saved()).toBe(before)
  expect(cli({}, 'maybe').status).toBe(1)
}, 60_000)

it.each([1, 2, 3])('keeps every other setting when the settings cannot be read for a moment, at read %i', nth => {
  // A program that looks at new files can hold one for a moment.
  write(join(home, 'held.mjs'), `import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
const read = fs.readFile
let left = ${nth}
fs.readFile = async (path, ...rest) => {
  if (String(path).endsWith('config.json') && --left === 0) throw Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' })
  return read(path, ...rest)
}
syncBuiltinESMExports()`)
  const settings = { claudeConfigDirs: ['/made-up/one'], priceOverrides: { 'made-up': { input: 1, output: 2 } } }
  for (const mode of ['off', 'on']) {
    write(config(), JSON.stringify({ ...settings, ...(mode === 'on' && { usageDatabase: false }) }))
    const { status } = cli({ NODE_OPTIONS: `--import=${pathToFileURL(join(home, 'held.mjs')).href}` }, mode)
    const { usageDatabase, ...rest } = JSON.parse(saved())
    expect(rest).toEqual(settings)
    // It says so when it could not do it.
    expect(status === 0).toBe((usageDatabase === false) === (mode === 'off'))
  }
}, 60_000)

it('gives a worker up that died three times in a row, until the next build or until it is turned on again', () => {
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  expect([noteWorker('died'), noteWorker('died'), noteWorker('worked'), noteWorker('died'), noteWorker('died')]).toEqual([true, true, true, true, true])
  expect(workerGivenUp()).toBe(false)
  expect([noteWorker('died'), workerGivenUp()]).toEqual([false, true])
  const env = { CODEBURN_DB_PATH: join(home, 'usage.sqlite') }
  expect(says(env).state).toBe('stopped')
  const health = join(home, 'usage.sqlite.health.json')
  write(health, JSON.stringify({ ...JSON.parse(readFileSync(health, 'utf8')), version: '0.0.1' }))
  expect(workerGivenUp()).toBe(false)
  for (let i = 0; i < 3; i++) noteWorker('died')
  expect(says(env, 'on').state).toBe('on')
  expect(workerGivenUp()).toBe(false)
  vi.unstubAllEnvs()
}, 60_000)

it('sets only a damaged file aside, whole and under a dated name', () => {
  const file = join(home, 'usage.sqlite')
  vi.stubEnv('CODEBURN_DB_PATH', file)
  write(file, 'text')
  write(file + '-wal', 'log')
  for (const other of ['database is locked', 'The database belongs to CodeBurn 9.9.9', 'unable to open database file']) expect(setAsideDamaged(new Error(other))).toBeUndefined()
  const aside = setAsideDamaged(new Error('database disk image is malformed'), new Date('2026-12-23T08:00:00Z'))!
  expect(readdirSync(home).sort()).toEqual(['usage.sqlite.damaged-2026-12-23T08-00-00-000Z', 'usage.sqlite.damaged-2026-12-23T08-00-00-000Z-wal'])
  expect([readFileSync(aside, 'utf8'), readFileSync(aside + '-wal', 'utf8')]).toEqual(['text', 'log'])
  vi.unstubAllEnvs()
})
