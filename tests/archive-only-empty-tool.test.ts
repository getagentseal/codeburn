import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

describe('a read scoped to a tool with no data on this machine in notebook-only', () => {
  const file = archiveFixture()
  it.each(['report', 'models', 'sessions', 'optimize', 'export'])('%s answers empty, as the old way does', command => {
    const home = process.env.HOME!
    writeFileSync(file('s1'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10))))
    const args = command === 'report' ? ['report', '--format', 'json'] : command === 'models' ? ['models', '--format', 'json'] : command === 'sessions' ? ['sessions', '--format', 'json'] : command === 'export' ? ['export', '--format', 'json', '--output', join(home, 'out-X.json')] : ['optimize', '--format', 'json']
    const run = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args.map(a => a.replace('X', mode)), '--period', 'all', '--provider', 'cline'], {
      encoding: 'utf8', timeout: 200_000, env: { ...process.env, CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
    })
    const off = run('off')
    const only = run('only')
    expect(only.status, only.stderr).toBe(off.status)
    if (command !== 'export') expect(only.stdout.replace(/"generated[^\n]*/g, '')).toBe(off.stdout.replace(/"generated[^\n]*/g, ''))
  }, 300_000)
})
