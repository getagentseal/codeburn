// The database stays out of use on a drive several machines can write to, and as long as nobody can say whether it is one.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async original => { const real = await original<typeof import('node:child_process')>(); return { ...real, execFileSync: vi.fn(real.execFileSync) } })
vi.mock('node:fs', async original => { const real = await original<typeof import('node:fs')>(); return { ...real, readFileSync: vi.fn(real.readFileSync) } })
import { databaseCommand } from '../src/db/cli.js'
import { onNetworkDrive, surelyOnNetworkDrive, UNKNOWN } from '../src/db/network-drive.js'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
/** The table of mounts, or none. */
function mounts(said: (() => string)) {
  if (process.platform === 'darwin') vi.mocked(execFileSync).mockImplementation(said as never)
  else vi.mocked(readFileSync).mockImplementation(said as never)
}
const folder = realpathSync(tmpdir())
const nfs = () => process.platform === 'darwin' ? `server:/export on ${folder} (nfs)\n` : `server:/export ${folder} nfs4 rw 0 0\n`

it.skipIf(process.platform === 'win32')('asks again when the system could not say it', () => {
  const file = join(folder, 'one.sqlite')
  let now = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  mounts(() => { throw new Error('ETIMEDOUT') })
  expect([onNetworkDrive(file), surelyOnNetworkDrive(file)]).toEqual([UNKNOWN, undefined])
  mounts(nfs)
  // Not with every question.
  expect(onNetworkDrive(file)).toBe(UNKNOWN)
  now += 60_000
  expect(onNetworkDrive(file)).toMatch(/^nfs/)
  expect(surelyOnNetworkDrive(file)).toMatch(/^nfs/)
})

it.skipIf(process.platform === 'win32')('fills none there by hand either', async () => {
  vi.stubEnv('CODEBURN_DB_PATH', join(folder, 'two.sqlite'))
  mounts(nfs)
  await expect(databaseCommand(['refresh'], () => { throw new Error('not asked') })).rejects.toThrow('network drive (nfs')
})
