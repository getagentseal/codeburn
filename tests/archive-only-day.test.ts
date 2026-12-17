import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { archiveFixture, at, menubarSessions } from './fixtures/archive.js'

describe('status for a past day in notebook-only', () => {
  const file = archiveFixture()
  it('splits a turn that crosses midnight as the old way does', () => {
    menubarSessions(file)
    const home = process.env.HOME!
    const day = at(1, 12).slice(0, 10)
    for (const provider of [['--provider', 'claude'], []]) {
      const run = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', ...provider, '--day', day, '--no-optimize', '--no-timeline'], {
        encoding: 'utf8', timeout: 200_000, env: { ...process.env, AI_GATEWAY_API_KEY: '', CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
      })
      const off = JSON.parse(run('off').stdout)
      const only = run('only')
      expect(only.status, only.stderr).toBe(0)
      // idleSeconds is the time since the last call, read at the moment of each run
      const strip = (x: unknown) => JSON.parse(JSON.stringify(x, (key, value) => key === 'generated' || key === 'idleSeconds' ? undefined : value))
      expect(strip(JSON.parse(only.stdout))).toEqual(strip(off))
    }
  }, 600_000)
})
