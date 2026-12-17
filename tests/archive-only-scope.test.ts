import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { truncateSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'

const codexHome = join(process.env.HOME!, '.codex')

describe('a read scoped to one tool in notebook-only', () => {
  const file = archiveFixture()
  it('answers though a Claude log is too big for the notebook, as the old way does', () => {
    const home = process.env.HOME!
    writeFileSync(file('huge'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10))))
    truncateSync(file('huge'), 5 * 1024 ** 3)
    codexRollout('c1', at(2, 11), home, 'codex prompt')
    const run = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'models', '--format', 'json', '--period', 'all', '--provider', 'codex'], {
      encoding: 'utf8', timeout: 200_000, env: { ...process.env, CODEX_HOME: codexHome, CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
    })
    const off = run('off')
    const only = run('only')
    expect(only.status, only.stderr).toBe(0)
    expect(only.stdout).toBe(off.stdout)
  }, 300_000)
})
