import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterEach, describe, expect, it } from 'vitest'

import { allProviderNames, getAllProviders } from '../src/providers/index.js'

let homes: string[] = []

afterEach(async () => {
  while (homes.length > 0) {
    const h = homes.pop()
    if (h) await rm(h, { recursive: true, force: true })
  }
})

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'codeburn-provider-cli-'))
  homes.push(home)
  return home
}

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TZ: 'UTC' },
    encoding: 'utf-8',
    timeout: 30_000,
  })
}

describe('allProviderNames', () => {
  it('is non-empty, sorted, and excludes the "all" sentinel', () => {
    const names = allProviderNames()
    expect(names.length).toBeGreaterThan(0)
    expect([...names]).toEqual([...names].sort())
    expect(names).not.toContain('all')
  })

  it('covers every loadable provider (guards against lazy-list drift)', async () => {
    const loaded = (await getAllProviders()).map(p => p.name)
    const names = allProviderNames()
    for (const name of loaded) {
      expect(names).toContain(name)
    }
  })
})

describe('codeburn --provider validation', () => {
  it('rejects an unknown provider with a clear error and exit 1', async () => {
    const home = await makeHome()
    const res = runCli(['report', '--provider', 'claud', '-p', 'today'], home)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('unknown provider "claud"')
    expect(res.stderr).toContain('Valid values: all,')
  })

  it('accepts a valid provider', async () => {
    const home = await makeHome()
    const res = runCli(['status', '--provider', 'claude', '--format', 'json'], home)
    expect(res.status).toBe(0)
    expect(res.stderr).not.toContain('unknown provider')
  })

  it('quota reads one provider, and names its own when it does not know one', async () => {
    const home = await makeHome()
    const wrong = runCli(['quota', '--provider', 'antigravty', '--format', 'json'], home)
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toContain('codeburn quota: unknown provider "antigravty". Valid values: all, claude,')
    const one = runCli(['quota', '--provider', 'zai', '--format', 'json'], home)
    expect(one.status).toBe(0)
    expect(JSON.parse(one.stdout).providers.map((row: { id: string }) => row.id)).toEqual(['zai'])
    // Reports take these two as one tool, but each has its own limits.
    const cursor = runCli(['quota', '--provider', 'cursor', '--format', 'json'], home)
    expect(JSON.parse(cursor.stdout).providers.map((row: { id: string }) => row.id)).toEqual(['cursor'])
  })

  it.skipIf(existsSync('/Applications/Grok Bot.app'))('says that Grok Bot is not installed rather than printing an empty table', async () => {
    const res = runCli(['quota', '--provider', 'grokbot'], await makeHome())
    expect(res.stdout).toBe('Grok Bot is not installed on this computer.\n')
    expect(res.status).toBe(0)
  })

  it('accepts the "all" sentinel', async () => {
    const home = await makeHome()
    const res = runCli(['status', '--provider', 'all', '--format', 'json'], home)
    expect(res.status).toBe(0)
  })
})
