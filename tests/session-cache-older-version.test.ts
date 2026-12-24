// The folders this version can start from: that of CodeBurn 0.9.29, that of a version named after its parsers, and that of our
// test builds of December 2026, which kept the same files under the number 11. Both versions can be in use on one machine: the
// first run copies the folder, and after that neither changes what the other keeps.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CACHE_VERSION, cleanupOrphanedTempFiles, clearLoadCacheMemo, computeEnvFingerprint, isColdCacheOnDisk, loadCache, markCacheDirty, saveCache, sessionCacheDir, type CachedFile, type SessionCache } from '../src/session-cache.js'

let home: string
const before = process.env['CODEBURN_CACHE_DIR']
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-older-'))
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
  clearLoadCacheMemo()
})
afterEach(() => {
  vi.useRealTimers()
  clearLoadCacheMemo()
  if (before === undefined) delete process.env['CODEBURN_CACHE_DIR']; else process.env['CODEBURN_CACHE_DIR'] = before
  rmSync(home, { recursive: true })
})

const entry = (provider: string, key: string, day: string): CachedFile => ({
  fingerprint: { dev: 1, ino: 2, mtimeMs: 3, sizeBytes: 4 }, mcpInventory: [], prLinks: ['https://github.com/a/b/pull/1'],
  turns: [{ timestamp: `${day}T10:00:00.000Z`, sessionId: key, userMessage: 'go', calls: [{
    provider, model: 'm', costUSD: 1, speed: 'standard', timestamp: `${day}T10:00:00.000Z`, tools: [], bashCommands: [], skills: [], subagentTypes: [], deduplicationKey: key,
    usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
  }] }],
} as unknown as CachedFile)

/** Saves a cache as another version does: its folder, its number, and for Claude the mark of its own rules. */
async function saveOlder(folder: string, version: number, files: Record<string, Record<string, CachedFile>>, of = 'first') {
  const older = join(home, 'cache', folder)
  const cache: SessionCache = { version: CACHE_VERSION, complete: true, providers: Object.fromEntries(Object.entries(files).map(([provider, files]) =>
    [provider, { envFingerprint: provider === 'claude' ? 'rules-of-the-other' : computeEnvFingerprint(provider), complete: true, files }])) }
  for (const provider of Object.keys(files)) markCacheDirty(cache, provider)
  const real = process.env['CODEBURN_CACHE_DIR']!
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'made', folder + of)
  await saveCache(cache)
  const made = sessionCacheDir()
  process.env['CODEBURN_CACHE_DIR'] = real
  clearLoadCacheMemo()
  for (const name of readdirSync(made)) if (name === 'envelope.json' || name.startsWith('index.')) {
    writeFileSync(join(made, name), readFileSync(join(made, name), 'utf8').replace(`"version":${CACHE_VERSION}`, `"version":${version}`))
  }
  rmSync(older, { recursive: true, force: true })
  mkdirSync(join(home, 'cache'), { recursive: true })
  renameSync(made, older)
  return older
}
const bytes = (folder: string) => Object.fromEntries(readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name), 'utf8')]))
const versions = (folder: string) => new Set(readdirSync(folder).filter(name => name === 'envelope.json' || name.startsWith('index.')).map(name => JSON.parse(readFileSync(join(folder, name), 'utf8')).version))

describe.each([['session-cache.v10', 10], ['session-cache.v10-0123abcd', 10], ['session-cache.v11', 11]])('beside %s', (folder, version) => {
  it('takes what it holds as the start and leaves it as it is', async () => {
    const there = join(home, 'there.jsonl')
    writeFileSync(there, '')
    const gone = entry('claude', 'gone', '2026-05-01'), codex = entry('codex', 'thread', '2026-05-02')
    const older = await saveOlder(folder, version, { claude: { [there]: entry('claude', 'there', '2026-05-01'), '/gone.jsonl': gone }, codex: { '/rollout.jsonl': codex } })
    const was = bytes(older)
    const cache = await loadCache(undefined, true)
    // Read by the same rules: all of it. By others: what no log can give again, and the rest is read anew.
    expect(cache.providers['codex']!.files).toEqual({ '/rollout.jsonl': codex })
    expect(cache.providers['codex']!.complete).toBe(true)
    expect(cache.providers['claude']!.files['/gone.jsonl']).toEqual(gone)
    expect(cache.providers['claude']!.complete).toBeUndefined()
    expect(await isColdCacheOnDisk()).toBe(true)
    // The next version reads this folder in its turn, and knows its own number only.
    expect(versions(sessionCacheDir())).toEqual(new Set([CACHE_VERSION]))
    expect(bytes(older)).toEqual(was)
  })

  it('does not look at it again, and does not touch it when it saves', async () => {
    await saveOlder(folder, version, { codex: { '/rollout.jsonl': entry('codex', 'thread', '2026-05-02') } })
    await loadCache()
    // The other version saves something else between two updates of ours.
    const older = await saveOlder(folder, version, { codex: { '/other.jsonl': entry('codex', 'other', '2026-05-03') }, claude: { '/c.jsonl': entry('claude', 'c', '2026-05-03') } }, 'second')
    const theirs = bytes(older)
    const cache = await loadCache()
    expect(Object.keys(cache.providers)).toEqual(['codex'])
    cache.providers['codex']!.files['/new.jsonl'] = entry('codex', 'new', '2026-05-04')
    markCacheDirty(cache, 'codex', '/new.jsonl')
    await saveCache(cache)
    clearLoadCacheMemo()
    expect(Object.keys((await loadCache()).providers['codex']!.files).sort()).toEqual(['/new.jsonl', '/rollout.jsonl'])
    expect(bytes(older)).toEqual(theirs)
  })

  it('goes without a piece it cannot find, and takes the rest', async () => {
    const kept = entry('codex', 'kept', '2026-05-02')
    const older = await saveOlder(folder, version, { codex: { '/lost.jsonl': entry('codex', 'lost', '2026-05-01'), '/kept.jsonl': kept } })
    for (const name of readdirSync(older)) if (/^codex\.2026-05-01\.[0-9a-f]+\.json$/.test(name)) unlinkSync(join(older, name))
    expect((await loadCache()).providers['codex']!.files).toEqual({ '/kept.jsonl': kept })
  })

  it('starts empty when it says another number', async () => {
    const older = await saveOlder(folder, version, { codex: { '/rollout.jsonl': entry('codex', 'thread', '2026-05-02') } })
    writeFileSync(join(older, 'envelope.json'), readFileSync(join(older, 'envelope.json'), 'utf8').replace(`"version":${version}`, '"version":12'))
    expect((await loadCache()).providers).toEqual({})
  })

  it('removes it after 14 days on which only this version ran', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const older = await saveOlder(folder, version, { codex: { '/rollout.jsonl': entry('codex', 'thread', '2026-05-02') } })
    await saveCache(await loadCache())
    for (let day = 0; day < 15; day++) {
      expect(existsSync(older)).toBe(true)
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
      await cleanupOrphanedTempFiles()
    }
    expect(existsSync(older)).toBe(false)
  })
})

it('starts from the folder that was saved last', async () => {
  const release = await saveOlder('session-cache.v10', 10, { codex: { '/release.jsonl': entry('codex', 'release', '2026-05-02') } })
  await saveOlder('session-cache.v11', 11, { codex: { '/test-build.jsonl': entry('codex', 'test', '2026-05-02') } })
  utimesSync(join(release, 'envelope.json'), new Date('2026-12-01'), new Date('2026-12-01'))
  expect(Object.keys((await loadCache()).providers['codex']!.files)).toEqual(['/test-build.jsonl'])
})
