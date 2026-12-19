import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { archiveFixture, menubarSessions } from './fixtures/archive.js'

describe('sessions --why for a tool session in notebook-only', () => {
  const file = archiveFixture()
  it('answers as the old way does, with no old-path answer parse', () => {
    menubarSessions(file)
    const home = process.env.HOME!
    const trip = join(home, 'trip.jsonl')
    const run = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'sessions', '--id', 'copilot-shared', '--why', '--format', 'json'], {
      encoding: 'utf8', timeout: 200_000, env: { ...process.env, AI_GATEWAY_API_KEY: '', CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode), CODEBURN_TRIPWIRE_FILE: trip },
    })
    const off = run('off')
    const only = run('only')
    expect(off.status, off.stderr).toBe(0)
    expect(only.status, only.stderr).toBe(0)
    expect(only.stdout).toBe(off.stdout)
    const last = readFileSync(trip, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.only).at(-1)
    expect(last.oldParse.answer).toBe(0)
  }, 300_000)
})
