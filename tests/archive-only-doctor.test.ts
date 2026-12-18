import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('doctor lists the Claude logs with no turn in notebook-only as the old way lists them', () => {
  const home = process.env.HOME!
  writeFileSync(file('s1'), jsonl(prompt('a1', at(3, 9)), reply('a1', 30, at(3, 10))))
  writeFileSync(file('empty'), jsonl({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__a__b'] } }))
  const run = (mode: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 200_000, env: { ...process.env, CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) },
  })
  const issues = (mode: string) => {
    run(mode, 'report', '--format', 'json', '--period', 'all', '--provider', 'claude')
    const out = run(mode, 'doctor', '--json')
    expect(out.status, out.stderr).toBe(0)
    const report = JSON.parse(out.stdout)
    cached[mode] = report.providers.find((p: { provider: string }) => p.provider === 'claude').cachedFiles
    return (report.cacheHealth?.sessionCacheIssues ?? []) as { provider: string; path: string; reason: string }[]
  }
  const cached: Record<string, number> = {}
  const off = issues('off')
  expect(off.length).toBeGreaterThan(0)
  expect(issues('only')).toEqual(off)
  expect(cached['only']).toBe(cached['off'])
}, 300_000)
