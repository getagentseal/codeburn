import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { archiveFixture, at, codexRollout } from './fixtures/archive.js'

const codexHome = join(process.env.HOME!, '.codex')

describe('a tool whose environment changes in notebook-only', () => {
  archiveFixture()
  it('is stepped again and answers as the old way does, never stuck', () => {
    const home = process.env.HOME!
    codexRollout('e1', at(2, 11), home, 'first')
    const run = (mode: string, codex: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'models', '--format', 'json', '--period', 'all', '--provider', 'codex'], {
      encoding: 'utf8', timeout: 200_000, env: { ...process.env, CODEX_HOME: codex, CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
    })
    expect(run('only', codexHome).status).toBe(0)
    // The same folder under another spelling: the tool's parse environment is not the one the notebook stored.
    const changed = codexHome + '/'
    const only = run('only', changed)
    expect(only.status, only.stderr).toBe(0)
    expect(only.stdout).toBe(run('off', changed).stdout)
    expect(run('only', changed).status).toBe(0)
  }, 300_000)
})
