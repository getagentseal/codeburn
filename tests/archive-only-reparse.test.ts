import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { archiveFixture } from './fixtures/archive.js'

describe('a tool the old way always parses again, in notebook-only', () => {
  archiveFixture()
  it('answers as the old way does: a Grok session directory with no turns', () => {
    const home = process.env.HOME!
    const dir = join(home, 'grok', 'sessions', 'cwd1', 'sess1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { cwd: '/x/proj' } }))
    writeFileSync(join(dir, 'updates.jsonl'), '')
    const run = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'models', '--format', 'json', '--period', 'all', '--provider', 'grok'], {
      encoding: 'utf8', timeout: 200_000, env: { ...process.env, GROK_HOME: join(home, 'grok'), CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
    })
    const off = run('off')
    const only = run('only')
    expect(only.status, only.stderr).toBe(0)
    expect(only.stdout).toBe(off.stdout)
    expect(run('only').stdout).toBe(off.stdout)
  }, 300_000)
})
