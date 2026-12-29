import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { createRequire } from 'module'
import { existsSync, readFileSync } from 'fs'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, relative } from 'path'
import { pathToFileURL } from 'url'
import { promisify } from 'util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { flushCodexCache, evictCachedCodexResults, writeCachedCodexResults, codexCacheFileName, withCodexCacheDirectory, clearCodexMemCaches } from '../src/codex-cache.js'
import { continues, rescueEntries, rescueFiles, rescueRoot, setRescueBatchCap, setStripWholeLimit, smallView, STRONGER_RULE_TOOLS, stripRescuedText } from '../src/history-rescue.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { antigravityCacheFileName, createAntigravityProvider, flushAntigravityCache } from '../src/providers/antigravity.js'
import type { ParsedProviderCall, SessionSource } from '../src/providers/types.js'
import {
  CACHE_VERSION,
  cacheStubs,
  cleanupOrphanedTempFiles,
  clearLoadCacheMemo,
  computeEnvFingerprint,
  evictCacheStub,
  loadCache,
  markCacheDirty,
  monthScopeForRange,
  noteCacheEviction,
  saveCache,
  sessionCacheDir,
  type CachedFile,
} from '../src/session-cache.js'
import { publishedMembers, readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'
import { replaceSource } from './helpers/replace-source.js'
import { setHome } from './setup/home.js'

const codexHome = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/cb-rescue-codex-${process.pid}`
  process.env['CODEX_HOME'] = path
  return path
})
const factoryHome = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/cb-rescue-factory-${process.pid}`
  process.env['FACTORY_DIR'] = path
  return path
})

let synthSources: SessionSource[] = []
let synthDurable = false
let synthYields: ParsedProviderCall[] = []

vi.mock('../src/providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/index.js')>()
  const discoverAllSessions = async (filter?: string): Promise<SessionSource[]> =>
    filter === 'test-synthetic' ? synthSources : actual.discoverAllSessions(filter)
  return {
    ...actual,
    discoverAllSessions,
    async discoverAllSessionsWithFailures(filter?: string) {
      return { sources: await discoverAllSessions(filter), failedProviders: [] }
    },
    async getProvider(name: string) {
      if (name !== 'test-synthetic') return actual.getProvider(name)
      return {
        name: 'test-synthetic',
        displayName: 'Test Synthetic',
        durableSources: synthDurable,
        modelDisplayName: (m: string) => m,
        toolDisplayName: (t: string) => t,
        async discoverSessions() { return synthSources },
        createSessionParser(_s: SessionSource, seen: Set<string>) {
          return {
            async *parse(): AsyncGenerator<ParsedProviderCall> {
              for (const call of synthYields) {
                if (seen.has(call.deduplicationKey)) continue
                seen.add(call.deduplicationKey)
                yield call
              }
            },
          }
        },
      }
    },
  }
})

let home: string
let cacheDir: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cb-rescue-home-'))
  cacheDir = await mkdtemp(join(tmpdir(), 'cb-rescue-cache-'))
  setHome(home)
  process.env['CODEBURN_CACHE_DIR'] = cacheDir
  process.env['CODEX_HOME'] = codexHome
  process.env['FACTORY_DIR'] = factoryHome
  synthSources = []
  synthDurable = false
  synthYields = []
  clearLoadCacheMemo()
})

afterEach(async () => {
  clearSessionCache()
  clearCodexMemCaches()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
  await rm(cacheDir, { recursive: true, force: true })
  await rm(codexHome, { recursive: true, force: true })
  await rm(factoryHome, { recursive: true, force: true })
  setRescueBatchCap(64 * 1024 * 1024)
  setStripWholeLimit(256 * 1024 * 1024)
})

type Rescued = { tool: string; family: string; version: number; path: string; reason: string; at: string; entry: unknown }

async function rescued(): Promise<Rescued[]> {
  const dir = join(rescueRoot(cacheDir), 'entries')
  if (!existsSync(dir)) return []
  const names = (await readdir(dir)).filter(name => name.endsWith('.jsonl'))
  const texts = await Promise.all(names.map(name => readFile(join(dir, name), 'utf-8')))
  return texts.flatMap(text => text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Rescued))
}

async function movedFolders(): Promise<Array<{ meta: { family: string; version: number; reason: string; from: string[] }; names: string[] }>> {
  const dir = join(rescueRoot(cacheDir), 'files')
  if (!existsSync(dir)) return []
  return Promise.all((await readdir(dir)).map(async name => ({
    meta: JSON.parse(await readFile(join(dir, name, 'rescue.json'), 'utf-8')),
    names: (await readdir(join(dir, name))).filter(n => n !== 'rescue.json').sort(),
  })))
}

async function failures(): Promise<unknown[]> {
  const path = join(rescueRoot(cacheDir), 'failed.jsonl')
  if (!existsSync(path)) return []
  return (await readFile(path, 'utf-8')).trim().split('\n').map(line => JSON.parse(line))
}

async function writeClaudeSession(name: string, prompt: string): Promise<string> {
  const dir = join(home, '.claude', 'projects', 'app')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${name}.jsonl`)
  await writeFile(path, [
    JSON.stringify({ type: 'user', sessionId: name, timestamp: '2026-07-18T12:00:00.000Z', message: { role: 'user', content: prompt } }),
    JSON.stringify({
      type: 'assistant', sessionId: name, timestamp: '2026-07-18T12:00:10.000Z',
      message: { id: `msg-${name}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: `tu-${name}`, name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 1000, output_tokens: 100 } },
    }),
  ].join('\n') + '\n')
  return path
}

function synthCall(key: string, timestamp = new Date().toISOString()): ParsedProviderCall {
  return {
    provider: 'test-synthetic', model: 'gpt-4o',
    inputTokens: 10, outputTokens: 5,
    cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
    cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
    costUSD: 0.001, tools: [], bashCommands: ['ls -la'],
    timestamp, speed: 'standard', deduplicationKey: key,
    userMessage: 'secret prompt', sessionId: `s-${key}`,
  }
}

function cachedFile(day: string, key: string): CachedFile {
  return {
    fingerprint: { dev: 1, ino: 2, mtimeMs: 3, sizeBytes: 4 },
    mcpInventory: [],
    turns: [{
      timestamp: `${day}T10:00:00Z`, sessionId: key, userMessage: 'a prompt',
      calls: [{
        provider: 'claude', model: 'claude-sonnet-4-5',
        usage: { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
        speed: 'standard', timestamp: `${day}T10:00:00Z`, tools: [], bashCommands: [], skills: [], subagentTypes: [], deduplicationKey: key,
      }],
    }],
  }
}

describe('entries evicted from the session cache', () => {
  it('keeps a deleted Claude transcript exactly as the cache stored it, and still evicts it', async () => {
    const path = await writeClaudeSession('gone', 'please fix the build')
    await parseAllSessions(undefined, 'claude')
    const stored = (await publishedMembers('claude'))[path]
    expect(stored).toBeDefined()

    await unlink(path)
    clearSessionCache()
    const after = await parseAllSessions(undefined, 'claude')

    expect(after.flatMap(p => p.sessions)).toEqual([])
    expect((await publishedMembers('claude'))[path]).toBeUndefined()
    const kept = await rescued()
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ tool: 'claude', family: 'session-cache', version: CACHE_VERSION, path, reason: 'source-gone' })
    expect(JSON.stringify(kept[0]!.entry)).toBe(JSON.stringify(stored))
  })

  it('keeps an entry of another tool whose source left discovery', async () => {
    const a = join(home, 'a.txt')
    const b = join(home, 'b.txt')
    await writeFile(a, 'a')
    await writeFile(b, 'b')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }, { path: b, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('only-a')]
    await parseAllSessions(undefined, 'test-synthetic')
    const stored = (await publishedMembers('test-synthetic'))[a]
    expect(stored?.turns).toHaveLength(1)

    clearSessionCache()
    synthSources = [{ path: b, project: 'p', provider: 'test-synthetic' }]
    synthYields = []
    await parseAllSessions(undefined, 'test-synthetic')

    expect((await publishedMembers('test-synthetic'))[a]).toBeUndefined()
    const kept = await rescued()
    expect(kept.map(r => [r.tool, r.path, r.reason])).toEqual([['test-synthetic', a, 'source-gone']])
    expect(kept[0]!.entry).toEqual(stored)
  })

  it('keeps a durable entry the 90-day age-out drops', async () => {
    const a = join(home, 'old.txt')
    await writeFile(a, 'a')
    synthDurable = true
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('old', new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString())]
    await parseAllSessions(undefined, 'test-synthetic')
    const stored = (await publishedMembers('test-synthetic'))[a]

    clearSessionCache()
    synthSources = []
    await parseAllSessions(undefined, 'test-synthetic')

    expect((await publishedMembers('test-synthetic'))[a]).toBeUndefined()
    const kept = await rescued()
    expect(kept.map(r => r.reason)).toEqual(['durable-age-out'])
    expect(kept[0]!.entry).toEqual(stored)
  })

  it('keeps a gone-source entry a fingerprint change leaves behind', async () => {
    const a = join(home, 'a.txt')
    const b = join(home, 'b.txt')
    await writeFile(a, 'a')
    await writeFile(b, 'b')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }, { path: b, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('fp')]
    await parseAllSessions(undefined, 'test-synthetic')
    const stored = (await publishedMembers('test-synthetic'))[a]
    expect(stored?.turns).toHaveLength(1)

    // The source goes while a parse-version bump lands: the new section is
    // built without it before the source-gone pass ever sees it.
    await unlink(a)
    clearSessionCache()
    const disk = await readCacheOnDisk()
    disk.providers['test-synthetic']!.envFingerprint = '0000000000000000'
    await writeCacheOnDisk(disk)
    synthSources = [{ path: b, project: 'p', provider: 'test-synthetic' }]
    synthYields = []
    await parseAllSessions(undefined, 'test-synthetic')

    expect((await publishedMembers('test-synthetic'))[a]).toBeUndefined()
    const kept = await rescued()
    expect(kept.map(r => [r.path, r.reason])).toEqual([[a, 'fingerprint-change']])
    expect(kept[0]!.entry).toEqual(stored)
  })

  it('keeps a stub of a ranged load from the piece that holds it', async () => {
    const early = cachedFile('2026-05-10', 'early')
    await saveCache({ version: CACHE_VERSION, complete: true, providers: { claude: { envFingerprint: computeEnvFingerprint('claude'), files: { '/p/early.jsonl': early, '/p/late.jsonl': cachedFile('2026-05-20', 'late') } } } })
    clearLoadCacheMemo()
    const cache = await loadCache(monthScopeForRange(new Date('2026-05-19T00:00:00Z'), new Date('2026-05-21T00:00:00Z')))
    expect([...cacheStubs(cache, 'claude')!.keys()]).toEqual(['/p/early.jsonl'])

    evictCacheStub(cache, 'claude', '/p/early.jsonl')
    noteCacheEviction(cache, 'claude', '/p/early.jsonl', 'source-gone')
    await saveCache(cache)

    expect((await publishedMembers('claude'))['/p/early.jsonl']).toBeUndefined()
    expect((await rescued()).map(r => r.entry)).toEqual([early])
  })

  it('keeps nothing for an eviction a later re-parse undid', async () => {
    const file = cachedFile('2026-05-10', 'back')
    const cache = { version: CACHE_VERSION, complete: true, providers: { claude: { envFingerprint: computeEnvFingerprint('claude'), files: { '/p/back.jsonl': file } } } }
    await saveCache(cache)
    delete cache.providers.claude.files['/p/back.jsonl']
    noteCacheEviction(cache, 'claude', '/p/back.jsonl', 'source-gone')
    cache.providers.claude.files['/p/back.jsonl'] = file
    markCacheDirty(cache, 'claude', '/p/back.jsonl')
    await saveCache(cache)
    expect(await rescued()).toEqual([])
  })

  it('moves a retired provider\'s files instead of deleting them', async () => {
    await saveCache({ version: CACHE_VERSION, complete: true, providers: { 'roo-code': { envFingerprint: 'fp', files: { '/r/a.json': cachedFile('2026-05-10', 'roo') } } } })
    const before = (await readdir(sessionCacheDir())).filter(name => name.includes('roo-code')).sort()
    clearLoadCacheMemo()
    await saveCache(await loadCache())

    expect((await readdir(sessionCacheDir())).some(name => name.includes('roo-code'))).toBe(false)
    const [folder] = await movedFolders()
    expect(folder!.meta).toMatchObject({ family: 'session-cache', version: CACHE_VERSION, reason: 'provider-retired' })
    expect(folder!.names).toEqual(before)
  })
})

describe('superseded layouts and files', () => {
  it('moves the v7 file after its re-layout', async () => {
    const v7 = join(cacheDir, 'session-cache.v7.json')
    const text = JSON.stringify({ version: 7, complete: true, providers: { claude: { envFingerprint: 'fp', files: { '/a.jsonl': cachedFile('2026-05-10', 'a') } } } })
    await writeFile(v7, text)
    await loadCache()
    expect(existsSync(v7)).toBe(false)
    const [folder] = await movedFolders()
    expect(folder!.meta).toMatchObject({ family: 'session-cache', version: 7, reason: 'superseded' })
    expect(await readFile(join(rescueRoot(cacheDir), 'files', (await readdir(join(rescueRoot(cacheDir), 'files')))[0]!, 'session-cache.v7.json'), 'utf-8')).toBe(text)
  })

  it('moves the v8 and v9 directories after their re-layout', async () => {
    const v8 = join(cacheDir, 'session-cache.v8')
    await mkdir(v8)
    await writeFile(join(v8, 'claude.abc.json'), JSON.stringify({ envFingerprint: 'fp', files: { '/a.jsonl': cachedFile('2026-05-10', 'a') } }))
    await writeFile(join(v8, 'envelope.json'), JSON.stringify({ version: 8, complete: true, nonce: 'n', shards: { claude: 'claude.abc.json' } }))
    await loadCache()
    expect(existsSync(v8)).toBe(false)

    await rm(sessionCacheDir(), { recursive: true })
    clearLoadCacheMemo()
    const v9 = join(cacheDir, 'session-cache.v9')
    await mkdir(v9)
    await writeFile(join(v9, 'claude.2026-05.a.json'), JSON.stringify({ '/b.jsonl': cachedFile('2026-05-11', 'b') }))
    await writeFile(join(v9, 'envelope.json'), JSON.stringify({ version: 9, complete: true, nonce: 'n', providers: {
      claude: { envFingerprint: computeEnvFingerprint('claude'), shards: { '2026-05': { name: 'claude.2026-05.a.json', until: '2026-05' } } },
    } }))
    await loadCache()
    expect(existsSync(v9)).toBe(false)

    const folders = (await movedFolders()).map(f => [f.meta.version, f.names]).sort()
    expect(folders).toEqual([[8, ['session-cache.v8']], [9, ['session-cache.v9']]])
    const files = join(rescueRoot(cacheDir), 'files')
    const v9Folder = (await movedFolders()).findIndex(f => f.meta.version === 9)
    const v9Moved = join(files, (await readdir(files))[v9Folder]!, 'session-cache.v9')
    expect((await readdir(v9Moved)).sort()).toEqual(['claude.2026-05.a.json', 'envelope.json'])
  })

  it('moves leftover v7, v8 and v9 layouts the cleanup retires', async () => {
    await saveCache({ version: CACHE_VERSION, complete: true, providers: { claude: { envFingerprint: 'fp', files: { '/a.jsonl': cachedFile('2026-05-10', 'a') } } } })
    const v8 = join(cacheDir, 'session-cache.v8')
    const v9 = join(cacheDir, 'session-cache.v9')
    const v7 = join(cacheDir, 'session-cache.v7.json')
    await mkdir(v8)
    await mkdir(v9)
    await writeFile(join(v8, 'envelope.json'), '{}')
    await writeFile(join(v9, 'envelope.json'), '{}')
    await writeFile(v7, '{}')
    const old = new Date(Date.now() - 90 * 60 * 1000)
    for (const path of [join(v8, 'envelope.json'), join(v9, 'envelope.json'), v7]) await utimes(path, old, old)

    await cleanupOrphanedTempFiles()

    for (const path of [v7, v8, v9]) expect(existsSync(path)).toBe(false)
    expect((await movedFolders()).map(f => f.names[0]).sort()).toEqual(['session-cache.v7.json', 'session-cache.v8', 'session-cache.v9'])
  })
})

describe('result caches', () => {
  it('keeps a Codex result entry whose rollout is gone, as the results file stored it', async () => {
    const rollout = join(home, 'rollout.jsonl')
    await writeFile(rollout, 'x')
    const s = await stat(rollout)
    await withCodexCacheDirectory(cacheDir, async () => {
      await writeCachedCodexResults(rollout, 'proj', [synthCall('codex-1') as ParsedProviderCall], { dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs, sizeBytes: s.size })
      await flushCodexCache()
      const stored = JSON.parse(await readFile(join(cacheDir, codexCacheFileName()), 'utf-8')).files[rollout]
      await unlink(rollout)
      await flushCodexCache()
      expect(JSON.parse(await readFile(join(cacheDir, codexCacheFileName()), 'utf-8')).files[rollout]).toBeUndefined()
      const kept = await rescued()
      expect(kept.map(r => [r.tool, r.family, r.reason])).toEqual([['codex', 'codex-results', 'source-gone']])
      expect(kept[0]!.entry).toEqual(stored)
    })
  })

  it('keeps a Codex result entry evicted by path', async () => {
    const rollout = join(home, 'wsl-rollout.jsonl')
    await withCodexCacheDirectory(cacheDir, async () => {
      await writeCachedCodexResults(rollout, 'proj', [synthCall('codex-2') as ParsedProviderCall], { dev: 0, ino: 0, mtimeMs: 1, sizeBytes: 2 })
      expect(await evictCachedCodexResults([rollout])).toBe(true)
      expect((await rescued()).map(r => r.path)).toEqual([rollout])
    })
  })

  it('keeps an Antigravity conversation that is no longer live', async () => {
    const conversations = join(home, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(conversations, { recursive: true })
    const pb = join(conversations, 'conv.pb')
    await writeFile(pb, 'opaque')
    const previous = Number(antigravityCacheFileName().match(/\.v(\d+)\.json$/)![1]) - 1
    await writeFile(join(cacheDir, antigravityCacheFileName(previous)), JSON.stringify({ version: previous, cascades: { conv: { mtimeMs: 1, sizeBytes: 6, calls: [{ ...synthCall('ag'), provider: 'antigravity' }] } } }))
    const parser = createAntigravityProvider().createSessionParser({ path: pb, project: 'antigravity-cli', provider: 'antigravity' }, new Set())
    for await (const _ of parser.parse()) { /* drain */ }
    await flushAntigravityCache(undefined, cacheDir)
    const stored = JSON.parse(await readFile(join(cacheDir, antigravityCacheFileName()), 'utf-8')).cascades['conv']

    await flushAntigravityCache(new Set(), cacheDir)

    expect(JSON.parse(await readFile(join(cacheDir, antigravityCacheFileName()), 'utf-8')).cascades['conv']).toBeUndefined()
    const kept = await rescued()
    expect(kept.map(r => [r.tool, r.path, r.reason])).toEqual([['antigravity', 'conv', 'conversation-gone']])
    expect(kept[0]!.entry).toEqual(stored)
  })
})

describe('rescue failures', () => {
  it('a rescue write that fails still evicts, never fails the run, and is counted', async () => {
    await mkdir(rescueRoot(cacheDir), { recursive: true })
    await writeFile(join(rescueRoot(cacheDir), 'entries'), 'damaged')
    const path = await writeClaudeSession('lost', 'p')
    await parseAllSessions(undefined, 'claude')
    await unlink(path)
    clearSessionCache()

    await expect(parseAllSessions(undefined, 'claude')).resolves.toEqual([])
    expect((await publishedMembers('claude'))[path]).toBeUndefined()
    expect(await failures()).toMatchObject([{ tool: 'claude', path, reason: 'source-gone' }])
  })

  it('a file that cannot be moved is deleted as before and counted', async () => {
    await mkdir(rescueRoot(cacheDir), { recursive: true })
    await writeFile(join(rescueRoot(cacheDir), 'files'), 'damaged')
    const doomed = join(cacheDir, 'session-cache.v5.json')
    await writeFile(doomed, '{}')
    await rescueFiles(cacheDir, [doomed], { family: 'session-cache', version: 5, reason: 'superseded' }, p => unlink(p))
    expect(existsSync(doomed)).toBe(false)
    expect(await failures()).toHaveLength(1)
  })
})

describe('rescued once', () => {
  const entry = (text: string) => ({ tool: 't', family: 'session-cache', version: 1, path: '/x', reason: 'source-gone', read: () => text })

  it('the same eviction seen twice, or concurrently, keeps one copy', async () => {
    await Promise.all([rescueEntries(cacheDir, [entry('{"a":1}')]), rescueEntries(cacheDir, [entry('{"a":1}')])])
    await rescueEntries(cacheDir, [entry('{"a":1}')])
    expect(await rescued()).toHaveLength(1)
    await rescueEntries(cacheDir, [entry('{"a":2}')])
    expect(await rescued()).toHaveLength(2)
    expect(await readdir(join(rescueRoot(cacheDir), 'tmp'))).toEqual([])
  })

  it('two processes rescuing the same entry keep one copy', async () => {
    const module = pathToFileURL(join(process.cwd(), 'src', 'history-rescue.ts')).href
    const script = `import(${JSON.stringify(module)}).then(m => m.rescueEntries(${JSON.stringify(cacheDir)}, Array.from({ length: 50 }, (_, i) => ({ tool: 't', family: 'f', version: 1, path: '/p' + i, reason: 'r', read: () => '{"i":' + i + '}' }))))`
    const run = () => promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', script])
    await Promise.all([run(), run()])
    expect(await rescued()).toHaveLength(50)
    expect(await failures()).toEqual([])
  })
})

describe('stripRescuedText', () => {
  it('removes prompt and command text and nothing else', async () => {
    const file: CachedFile = {
      ...cachedFile('2026-05-10', 'k'),
      title: 'Fix the flaky login test',
    }
    file.turns[0]!.calls[0]!.bashCommands = ['rm -rf build']
    file.turns[0]!.calls[0]!.toolSequence = [[{ tool: 'Bash', command: 'rm -rf build', commits: ['abcdef1'] }, { tool: 'Read', file: '/a.ts' }]]
    await rescueEntries(cacheDir, [{ tool: 'claude', family: 'session-cache', version: CACHE_VERSION, path: '/a.jsonl', reason: 'source-gone', read: () => JSON.stringify(file) }])
    const moved = join(cacheDir, 'codex-results.v1.json')
    const call = synthCall('c', '2026-05-10T10:00:00Z')
    await writeFile(moved, JSON.stringify({ version: 1, files: { '/r': { project: 'p', calls: [{ ...call, bashCommands: ['git push'] }] } } }))
    await rescueFiles(cacheDir, [moved], { family: 'codex-results', version: 1, reason: 'superseded' }, p => unlink(p))
    const [before] = await rescued()

    await stripRescuedText(cacheDir)

    const [after] = await rescued()
    const expected = structuredClone(before!.entry) as CachedFile
    delete expected.title
    expected.turns[0]!.userMessage = ''
    expected.turns[0]!.calls[0]!.bashCommands = []
    delete expected.turns[0]!.calls[0]!.toolSequence![0]![0]!.command
    expect(after).toEqual({ ...before, entry: expected })
    const files = join(rescueRoot(cacheDir), 'files')
    const strippedFile = JSON.parse(await readFile(join(files, (await readdir(files))[0]!, 'codex-results.v1.json'), 'utf-8'))
    expect(strippedFile.files['/r'].calls[0]).toEqual({ ...call, userMessage: '', bashCommands: [] })
  })
})

describe('a source re-read with less history than the cache held', () => {
  it('keeps a Claude transcript emptied in place', async () => {
    const path = await writeClaudeSession('emptied', 'the prompt that must survive')
    await parseAllSessions(undefined, 'claude')
    const stored = (await publishedMembers('claude'))[path]
    await writeFile(path, '')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')

    expect((await publishedMembers('claude'))[path]?.turns ?? []).toEqual([])
    const kept = await rescued()
    expect(kept.map(r => [r.tool, r.path, r.reason])).toEqual([['claude', path, 'source-replaced']])
    expect(kept[0]!.entry).toEqual(stored)
  })

  it('keeps a Claude transcript deleted and recreated with different content', async () => {
    const path = await writeClaudeSession('swap', 'first prompt')
    await parseAllSessions(undefined, 'claude')
    const stored = (await publishedMembers('claude'))[path]
    const other = await writeClaudeSession('other', 'second prompt')
    await replaceSource(path, next => rename(other, next))
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')

    expect((await rescued()).map(r => r.entry)).toEqual([stored])
  })

  it('keeps another tool\'s entry when its re-read loses calls', async () => {
    const a = join(home, 'a.txt')
    await writeFile(a, 'two calls')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('one'), synthCall('two')]
    await parseAllSessions(undefined, 'test-synthetic')
    const stored = (await publishedMembers('test-synthetic'))[a]

    await replaceSource(a, next => writeFile(next, 'one call, rewritten'))
    synthYields = [synthCall('one')]
    clearSessionCache()
    await parseAllSessions(undefined, 'test-synthetic')

    const kept = await rescued()
    expect(kept.map(r => r.reason)).toEqual(['source-replaced'])
    expect(kept[0]!.entry).toEqual(stored)
  })

  it('keeps a Codex result entry a full re-read shrinks', async () => {
    await withCodexCacheDirectory(cacheDir, async () => {
      const fp = { dev: 1, ino: 2, mtimeMs: 3, sizeBytes: 4 }
      const at = (key: string, min: number) => synthCall(key, `2026-05-10T10:0${min}:00Z`)
      await writeCachedCodexResults('/r.jsonl', 'p', [at('x', 1), at('y', 2)], fp)
      await writeCachedCodexResults('/r.jsonl', 'p', [at('x', 1), at('y', 2), at('z', 3)], fp)
      expect(await rescued()).toEqual([])
      await writeCachedCodexResults('/r.jsonl', 'p', [at('z', 3)], fp)
      expect((await rescued()).map(r => [r.family, r.reason])).toEqual([['codex-results', 'source-replaced']])
    })
  })

  it('an append and an unchanged re-run keep nothing', async () => {
    const path = await writeClaudeSession('grows', 'p')
    const a = join(home, 'a.txt')
    await writeFile(a, 'a')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('only')]
    await parseAllSessions(undefined, 'claude')
    await parseAllSessions(undefined, 'test-synthetic')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    await parseAllSessions(undefined, 'test-synthetic')
    await writeFile(path, (await readFile(path, 'utf-8')) + JSON.stringify({
      type: 'assistant', sessionId: 'grows', timestamp: '2026-07-18T12:01:00.000Z',
      message: { id: 'msg-grows-2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'more' }], usage: { input_tokens: 10, output_tokens: 1 } },
    }) + '\n')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')

    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })
})

describe('the same history evicted again', () => {
  it('keeps one copy across repeated create and delete cycles, and a new copy for different history', async () => {
    const dir = join(home, '.claude', 'projects', 'app')
    for (let cycle = 0; cycle < 5; cycle++) {
      const path = await writeClaudeSession('again', 'same prompt')
      const later = new Date(Date.now() + cycle * 60_000)
      await utimes(path, later, later)
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
      await unlink(path)
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
    }
    expect(await rescued()).toHaveLength(1)

    await writeClaudeSession('again', 'a different prompt')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    await unlink(join(dir, 'again.jsonl'))
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(await rescued()).toHaveLength(2)
  })
})

describe('rescue area protection', () => {
  it.skipIf(process.platform === 'win32')('makes moved files 0600 and moved folders 0700, recursively', async () => {
    const file = join(cacheDir, 'session-cache.v7.json')
    const folder = join(cacheDir, 'session-cache.v8')
    await writeFile(file, '{}', { mode: 0o644 })
    await mkdir(join(folder, 'inner'), { recursive: true, mode: 0o755 })
    await writeFile(join(folder, 'inner', 'shard.json'), '{}', { mode: 0o644 })
    await rescueFiles(cacheDir, [file, folder], { family: 'session-cache', version: 7, reason: 'superseded' }, p => rm(p, { recursive: true }))

    const files = join(rescueRoot(cacheDir), 'files')
    const moved = join(files, (await readdir(files))[0]!)
    const mode = async (p: string) => (await stat(p)).mode & 0o777
    expect(await mode(join(moved, 'session-cache.v7.json'))).toBe(0o600)
    expect(await mode(join(moved, 'session-cache.v8'))).toBe(0o700)
    expect(await mode(join(moved, 'session-cache.v8', 'inner'))).toBe(0o700)
    expect(await mode(join(moved, 'session-cache.v8', 'inner', 'shard.json'))).toBe(0o600)
  })

  it('clears crash leftovers older than a day when it next writes, never a kept entry', async () => {
    const tmp = join(rescueRoot(cacheDir), 'tmp')
    const entries = join(rescueRoot(cacheDir), 'entries')
    await mkdir(tmp, { recursive: true })
    await mkdir(entries, { recursive: true })
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    await writeFile(join(tmp, 'old.tmp'), 'partial')
    await utimes(join(tmp, 'old.tmp'), old, old)
    await writeFile(join(tmp, 'fresh.tmp'), 'in flight')
    await writeFile(join(entries, 'kept.jsonl'), '{"entry":{}}\n')
    await utimes(join(entries, 'kept.jsonl'), old, old)

    await rescueEntries(cacheDir, [{ tool: 't', family: 'f', version: 1, path: '/p', reason: 'r', read: () => '{"a":1}' }])

    expect((await readdir(tmp)).sort()).toEqual(['fresh.tmp'])
    expect((await readdir(entries)).filter(n => n !== 'kept.jsonl')).toHaveLength(1)
    expect(existsSync(join(entries, 'kept.jsonl'))).toBe(true)
  })
})

describe('a source replaced by another conversation under the same identity', () => {
  const requireForTest = createRequire(import.meta.url)
  const fixture = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/antigravity-standalone/gen-metadata.json'), 'utf-8')) as { rows: Array<{ idx: number; hex: string }> }
  const conversations = () => join(home, '.gemini', 'antigravity-cli', 'conversations')

  // A user_input step: payload field 19 holding the query as field 1.
  function promptPayload(text: string): Buffer {
    const query = Buffer.concat([Buffer.from([0x0a, Buffer.byteLength(text)]), Buffer.from(text)])
    return Buffer.concat([Buffer.from([0x9a, 0x01, query.length]), query])
  }

  async function writeAntigravityDb(id: string, prompt: string, rows: number, at: Date): Promise<string> {
    await mkdir(conversations(), { recursive: true })
    const path = join(conversations(), `${id}.db`)
    const { DatabaseSync } = requireForTest('node:sqlite') as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void } }
    await replaceSource(path, async next => {
      const db = new DatabaseSync(next)
      db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
      db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
      db.exec('CREATE TABLE steps (idx integer, step_type integer, step_payload blob, metadata blob, PRIMARY KEY (idx))')
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', Buffer.from('file:///work/app'))
      db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(0, 14, promptPayload(prompt))
      for (const row of fixture.rows.slice(0, rows)) {
        const data = Buffer.from(row.hex, 'hex')
        db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(row.idx, data, data.length)
      }
      db.close()
    })
    await utimes(path, at, at)
    return path
  }

  async function writeRollout(name: string, prompt: string, events = 1, write: (path: string, text: string) => Promise<unknown> = writeFile): Promise<string> {
    const dir = join(codexHome, 'sessions', '2026', '04', '14')
    await mkdir(dir, { recursive: true })
    const path = join(dir, name)
    const lines = [
      { type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { session_id: 'sess-r', model: 'gpt-5.5', cwd: '/work/app', originator: 'codex_cli_rs' } },
      { type: 'response_item', timestamp: '2026-04-14T10:00:10Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
      ...Array.from({ length: events }, (_, i) => ({ type: 'event_msg', timestamp: `2026-04-14T10:0${i + 1}:00Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300 + i, output_tokens: 100 }, total_token_usage: { total_tokens: 400 * (i + 1) } } } })),
    ]
    await write(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    return path
  }

  const reasons = async () => (await rescued()).map(r => [r.family, r.reason]).sort()

  it('keeps an Antigravity conversation whose database is replaced at the same path', async () => {
    const path = await writeAntigravityDb('conv', 'first conversation prompt', 2, new Date(Date.now() - 60_000))
    await parseAllSessions(undefined, 'antigravity')
    const stored = (await publishedMembers('antigravity'))[path]
    const storedCascade = JSON.parse(await readFile(join(cacheDir, antigravityCacheFileName()), 'utf-8')).cascades['conv']
    expect(stored?.turns.length).toBeGreaterThan(0)

    await writeAntigravityDb('conv', 'a different conversation', 2, new Date())
    clearSessionCache()
    await parseAllSessions(undefined, 'antigravity')

    const kept = await rescued()
    expect(kept.map(r => [r.family, r.reason]).sort()).toEqual([['antigravity-results', 'source-replaced'], ['session-cache', 'source-replaced']])
    expect(kept.find(r => r.family === 'session-cache')!.entry).toEqual(stored)
    expect(kept.find(r => r.family === 'antigravity-results')!.entry).toEqual(storedCascade)
  })

  it('an Antigravity conversation that only grows keeps nothing across five runs', async () => {
    const start = Date.now() - 600_000
    for (let run = 0; run < 5; run++) {
      // Runs 0-3 add a call; run 4 rewrites the last one in place.
      await writeAntigravityDb('grow', 'the same prompt', Math.min(run + 1, 4), new Date(start + run * 60_000))
      clearSessionCache()
      await parseAllSessions(undefined, 'antigravity')
    }
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('keeps a Claude transcript replaced by another conversation with the same message ids', async () => {
    const path = await writeClaudeSession('same-ids', 'the original prompt')
    await parseAllSessions(undefined, 'claude')
    const stored = (await publishedMembers('claude'))[path]
    const replacement = (await readFile(path, 'utf-8')).replace('the original prompt', 'an unrelated prompt!')
    await replaceSource(path, next => writeFile(next, replacement))
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')

    expect((await rescued()).map(r => [r.reason, r.entry])).toEqual([['source-replaced', stored]])
  })

  it('a Claude transcript that grows or updates its last call in place keeps nothing across five runs', async () => {
    const path = await writeClaudeSession('growing', 'p')
    for (let run = 0; run < 5; run++) {
      const text = await readFile(path, 'utf-8')
      if (run % 2 === 0) {
        await writeFile(path, text + JSON.stringify({
          type: 'assistant', sessionId: 'growing', timestamp: `2026-07-18T12:0${run + 1}:00.000Z`,
          message: { id: `msg-growing-${run}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'more' }], usage: { input_tokens: 10, output_tokens: 1 } },
        }) + '\n')
      } else {
        await writeFile(path, text.replace(/"output_tokens":(\d+)\}\}\}\n$/, (_, n) => `"output_tokens":${Number(n) + 5}}}}\n`))
      }
      const later = new Date(Date.now() + (run + 1) * 60_000)
      await utimes(path, later, later)
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
    }
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('keeps a Codex rollout replaced by another conversation with the same keys', async () => {
    const path = await writeRollout('rollout-2026-04-14T10-00-00-r.jsonl', 'the first codex prompt')
    await parseAllSessions(undefined, 'codex')
    const stored = (await publishedMembers('codex'))[path]
    expect(stored?.turns.length).toBeGreaterThan(0)
    await writeRollout('rollout-2026-04-14T10-00-00-r.jsonl', 'another codex prompt entirely', 1, (p, text) => replaceSource(p, next => writeFile(next, text)))
    clearSessionCache()
    clearCodexMemCaches()
    await parseAllSessions(undefined, 'codex')

    expect(await reasons()).toEqual([['codex-results', 'source-replaced'], ['session-cache', 'source-replaced']])
    expect((await rescued()).find(r => r.family === 'session-cache')!.entry).toEqual(stored)
  })

  it('a Codex rollout that only grows in place keeps nothing across five runs', async () => {
    for (let run = 0; run < 5; run++) {
      await writeRollout('rollout-2026-04-14T10-00-00-g.jsonl', 'same prompt', run + 1)
      clearSessionCache()
      await parseAllSessions(undefined, 'codex')
    }
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('keeps another tool\'s entry replaced by a conversation with the same keys', async () => {
    const a = join(home, 'a.txt')
    await writeFile(a, 'first')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }]
    synthYields = [synthCall('k1', '2026-05-10T10:00:00Z')]
    await parseAllSessions(undefined, 'test-synthetic')
    const stored = (await publishedMembers('test-synthetic'))[a]

    await replaceSource(a, next => writeFile(next, 'second, a different conversation'))
    synthYields = [{ ...synthCall('k1', '2026-05-10T10:00:00Z'), userMessage: 'a different prompt' }]
    clearSessionCache()
    await parseAllSessions(undefined, 'test-synthetic')

    expect((await rescued()).map(r => [r.reason, r.entry])).toEqual([['source-replaced', stored]])
  })

  it('another tool\'s conversation that grows or updates its last call keeps nothing across five runs', async () => {
    const a = join(home, 'g.txt')
    synthSources = [{ path: a, project: 'p', provider: 'test-synthetic' }]
    for (let run = 0; run < 5; run++) {
      await replaceSource(a, next => writeFile(next, `run ${run}`))
      const calls = Array.from({ length: Math.min(run + 1, 3) }, (_, i) => synthCall(`g${i}`, `2026-05-10T10:0${i}:00Z`))
      calls[calls.length - 1] = { ...calls[calls.length - 1]!, outputTokens: 5 + run }
      synthYields = calls
      clearSessionCache()
      await parseAllSessions(undefined, 'test-synthetic')
    }
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })
})

describe('the stronger continuation rule', () => {
  it('keeps a Claude transcript whose earlier call changed under the same keys and first turn', async () => {
    const path = await writeClaudeSession('mid', 'same opening prompt')
    const more = (id: string, minute: number, output: number) => JSON.stringify({
      type: 'assistant', sessionId: 'mid', timestamp: `2026-07-18T12:0${minute}:00.000Z`,
      message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 10, output_tokens: output } },
    })
    const opening = await readFile(path, 'utf-8')
    await writeFile(path, opening + more('msg-mid-2', 2, 5) + '\n' + more('msg-mid-3', 3, 5) + '\n')
    await parseAllSessions(undefined, 'claude')
    const stored = (await publishedMembers('claude'))[path]

    await replaceSource(path, next => writeFile(next, opening + more('msg-mid-2', 2, 999) + '\n' + more('msg-mid-3', 3, 5) + '\n' + more('msg-mid-4', 4, 5) + '\n'))
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')

    expect((await rescued()).map(r => [r.reason, r.entry])).toEqual([['source-replaced', stored]])
  })

  it('a Claude transcript that appends a re-emitted earlier call keeps nothing across five runs', async () => {
    const path = await writeClaudeSession('echo', 'p')
    const first = (await readFile(path, 'utf-8')).split('\n')[1]!
    for (let run = 0; run < 5; run++) {
      const extra = JSON.stringify({
        type: 'assistant', sessionId: 'echo', timestamp: `2026-07-18T12:0${run + 1}:00.000Z`,
        message: { id: `msg-echo-${run}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, output_tokens: 1 } },
      })
      await writeFile(path, (await readFile(path, 'utf-8')) + first + '\n' + extra + '\n')
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
    }
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('decides the same from the small view that a catch-up holds', () => {
    const call = (key: string, minute: number, output = 5) => ({ key, model: 'm', timestamp: `2026-07-18T12:0${minute}:00.000Z`, tokens: [10, output] })
    const turn = (minute: number, userMessage: string) => ({ timestamp: `2026-07-18T12:0${minute}:00.000Z`, userMessage, calls: ['the whole turn'] })
    // Listed in no order: the earliest one is the start.
    const before = { calls: [call('a', 1), call('b', 2)], starts: [turn(2, 'more'), turn(1, 'open')] }
    const after = {
      grown: { calls: [...before.calls, call('c', 3)], starts: [...before.starts, turn(3, 'last')] },
      'other prompt': { calls: before.calls, starts: [turn(1, 'another'), turn(2, 'more')] },
      'other time': { calls: before.calls, starts: [turn(0, 'open')] },
      'other figures': { calls: [call('a', 1, 99), call('b', 2)], starts: before.starts },
      'lost a call': { calls: [call('b', 2)], starts: before.starts },
      empty: { calls: [], starts: [] },
    }
    for (const tool of ['claude', 'droid']) {
      const small = smallView(tool, before)
      expect(small.starts).toEqual([tool === 'claude' ? { timestamp: '2026-07-18T12:01:00.000Z', userMessage: 'open' } : { timestamp: '2026-07-18T12:02:00.000Z', userMessage: 'more' }])
      const decide = (view: typeof before) => Object.entries(after).map(([name, next]) => [name, continues(tool, view, next)])
      expect(decide(small as typeof before)).toEqual(decide(before))
    }
    expect(smallView('claude', { calls: [], starts: [] })).toEqual({ calls: [], starts: [] })
  })

  it('treats malformed input as no continuation instead of throwing', () => {
    expect(continues('claude', { calls: null as never, starts: [] }, { calls: [], starts: [] })).toBe(false)
  })
})

describe('strip covers every format the area holds', () => {
  it('leaves no prompt, command or title text anywhere', async () => {
    const marker = 'PLANTED-SECRET-TEXT'
    const file: CachedFile = { ...cachedFile('2026-05-10', 'k'), title: `${marker} title` }
    file.turns[0]!.userMessage = `${marker} prompt`
    file.turns[0]!.calls[0]!.bashCommands = [`${marker} cmd`]
    file.turns[0]!.calls[0]!.toolSequence = [[{ tool: 'Bash', command: `${marker} seq` }]]
    await rescueEntries(cacheDir, [{ tool: 'claude', family: 'session-cache', version: CACHE_VERSION, path: '/a.jsonl', reason: 'source-gone', read: () => JSON.stringify(file) }])

    const bak = join(cacheDir, 'session-cache.json.v7.bak')
    await writeFile(bak, JSON.stringify({ version: 7, providers: { claude: { files: { '/b': file } } } }))
    const codex = join(cacheDir, 'codex-results.v24.json')
    await writeFile(codex, JSON.stringify({ version: 24, files: { '/r': { calls: [{ ...synthCall('c'), userMessage: `${marker} c` }], resumeState: { pendingUserMessage: `${marker} pending`, pendingTools: ['Bash'] } } } }))
    const v9 = join(cacheDir, 'session-cache.v9')
    await mkdir(v9)
    await writeFile(join(v9, 'claude.2026-05.a.json'), JSON.stringify({ '/c': file }))
    await writeFile(join(v9, 'claude.2026-05.a.json.0123456789abcdef.tmp'), `{"/d":{"turns":[{"userMessage":"${marker} torn`)
    await rescueFiles(cacheDir, [bak, codex, v9], { family: 'mixed', version: 1, reason: 'superseded' }, p => rm(p, { recursive: true }))
    await mkdir(join(rescueRoot(cacheDir), 'tmp'), { recursive: true })
    await writeFile(join(rescueRoot(cacheDir), 'tmp', 'crash.tmp'), `{"entry":{"userMessage":"${marker} crash`)

    await stripRescuedText(cacheDir)

    const leftovers: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await walk(path)
        else if ((await readFile(path, 'utf-8')).includes(marker)) leftovers.push(path)
      }
    }
    await walk(rescueRoot(cacheDir))
    expect(leftovers).toEqual([])
    const log = (await readFile(join(rescueRoot(cacheDir), 'stripped.jsonl'), 'utf-8')).trim().split('\n').map(l => JSON.parse(l) as { path: string; what: string }).filter(l => l.what.startsWith('removed')).map(l => l.path)
    expect(log.map(p => p.split(/[\\/]/).pop()).sort()).toEqual(['claude.2026-05.a.json.0123456789abcdef.tmp', 'crash.tmp'])
    const kept = await rescued()
    expect(kept).toHaveLength(1)
    expect((kept[0]!.entry as CachedFile).turns[0]!.calls[0]!.usage).toEqual(file.turns[0]!.calls[0]!.usage)
  })
})

describe('rescueFiles', () => {
  it('keeps two files that share a base name', async () => {
    await mkdir(join(cacheDir, 'x'))
    await mkdir(join(cacheDir, 'y'))
    await writeFile(join(cacheDir, 'x', 'same.json'), '1')
    await writeFile(join(cacheDir, 'y', 'same.json'), '2')
    await rescueFiles(cacheDir, [join(cacheDir, 'x', 'same.json'), join(cacheDir, 'y', 'same.json')], { family: 'f', version: 1, reason: 'r' }, p => unlink(p))
    const [folder] = await movedFolders()
    expect(folder!.names).toEqual(['1-same.json', 'same.json'])
  })
})

describe('batches', () => {
  it('splits an eviction over the cap into batches and keeps every entry once', async () => {
    setRescueBatchCap(4096)
    const big = (i: number) => JSON.stringify({ i, pad: 'p'.repeat(3000) })
    const entries = [0, 1, 2, 3, 4, 5].map(i => ({ tool: 't', family: 'f', version: 1, path: `/big${i}`, reason: 'r', read: () => big(i) }))
    await rescueEntries(cacheDir, [...entries, { tool: 't', family: 'f', version: 1, path: '/small', reason: 'r', read: () => '{"small":true}' }])

    const files = await readdir(join(rescueRoot(cacheDir), 'entries'))
    expect(files.length).toBeGreaterThanOrEqual(6)
    expect((await rescued()).map(r => r.path).sort()).toEqual(['/big0', '/big1', '/big2', '/big3', '/big4', '/big5', '/small'])
    expect(await readdir(join(rescueRoot(cacheDir), 'ids'))).toHaveLength(7)
  })

  it('logs a failed entry by error kind only, never its text, and keeps the others', async () => {
    await rescueEntries(cacheDir, [
      { tool: 't', family: 'f', version: 1, path: '/bad', reason: 'r', read: () => '{"userMessage":"SECRETFRAG' },
      { tool: 't', family: 'f', version: 1, path: '/good', reason: 'r', read: () => '{"ok":1}' },
    ])
    const log = await readFile(join(rescueRoot(cacheDir), 'failed.jsonl'), 'utf-8')
    expect(log).not.toContain('SECRETFRAG')
    expect(JSON.parse(log.trim()).error).toBe('SyntaxError')
    expect((await rescued()).map(r => r.path)).toEqual(['/good'])
  })

  it('strips a batch line by line, never removes it, and keeps markers and entries matched', async () => {
    const entries = Array.from({ length: 300 }, (_, i) => ({ tool: 't', family: 'f', version: 1, path: `/e${i}`, reason: 'r', read: () => JSON.stringify({ i, turns: [{ userMessage: `PROMPT-${i}` }] }) }))
    await rescueEntries(cacheDir, entries)
    const dir = join(rescueRoot(cacheDir), 'entries')
    const [batch] = await readdir(dir)
    const lines = (await readFile(join(dir, batch!), 'utf-8')).trim().split('\n')
    const tornId = JSON.parse(lines[7]!).id as string
    lines[7] = lines[7]!.slice(0, 120)
    await writeFile(join(dir, batch!), lines.join('\n') + '\n')

    await stripRescuedText(cacheDir)

    expect(await readdir(dir)).toEqual([batch])
    const after = await rescued()
    expect(after).toHaveLength(299)
    expect(JSON.stringify(after)).not.toContain('PROMPT-')
    const ids = await readdir(join(rescueRoot(cacheDir), 'ids'))
    expect(ids).not.toContain(tornId)
    expect(ids.sort()).toEqual(after.map(r => (r as unknown as { id: string }).id).sort())
  })
})

describe('the stronger rule is for tools proven stable', () => {
  it('lists exactly the tools with a growth test below', () => {
    expect([...STRONGER_RULE_TOOLS].sort()).toEqual(['antigravity', 'claude', 'codex'])
  })

  async function rewriteUnchanged(path: string): Promise<void> {
    const bytes = await readFile(path)
    await replaceSource(path, next => writeFile(next, bytes))
  }

  it('claude: five growing re-reads and one of unchanged bytes keep nothing', async () => {
    const path = await writeClaudeSession('stable', 'p')
    for (let run = 0; run < 5; run++) {
      await writeFile(path, (await readFile(path, 'utf-8')) + JSON.stringify({
        type: 'assistant', sessionId: 'stable', timestamp: `2026-07-18T12:1${run}:00.000Z`,
        message: { id: `msg-stable-${run}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 7, output_tokens: 2 } },
      }) + '\n')
      await rewriteUnchanged(path)
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
    }
    await rewriteUnchanged(path)
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('codex: five growing re-reads and one of unchanged bytes keep nothing', async () => {
    const dir = join(codexHome, 'sessions', '2026', '04', '14')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'rollout-2026-04-14T10-00-00-stable.jsonl')
    const lines = (n: number) => [
      { type: 'session_meta', timestamp: '2026-04-14T10:00:00Z', payload: { session_id: 'sess-stable', model: 'gpt-5.5', cwd: '/work/app', originator: 'codex_cli_rs' } },
      ...Array.from({ length: n }, (_, i) => [
        { type: 'response_item', timestamp: `2026-04-14T10:0${i}:10Z`, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${i}` }] } },
        { type: 'event_msg', timestamp: `2026-04-14T10:0${i}:50Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, output_tokens: 100 }, total_token_usage: { total_tokens: 400 * (i + 1) } } } },
      ]).flat(),
    ].map(l => JSON.stringify(l)).join('\n') + '\n'
    for (let run = 1; run <= 5; run++) {
      await replaceSource(path, next => writeFile(next, lines(run)))
      clearSessionCache()
      clearCodexMemCaches()
      await parseAllSessions(undefined, 'codex')
    }
    await rewriteUnchanged(path)
    clearSessionCache()
    clearCodexMemCaches()
    await parseAllSessions(undefined, 'codex')
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('antigravity: five growing re-reads and one of unchanged bytes keep nothing', async () => {
    const requireForTest = createRequire(import.meta.url)
    const fixture = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/antigravity-standalone/gen-metadata.json'), 'utf-8')) as { rows: Array<{ idx: number; hex: string }> }
    const dir = join(home, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'stable.db')
    const write = (rows: number): Promise<void> => replaceSource(path, async next => {
      const { DatabaseSync } = requireForTest('node:sqlite') as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void } }
      const db = new DatabaseSync(next)
      db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
      db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', Buffer.from('file:///work/app'))
      for (const row of fixture.rows.slice(0, rows)) {
        const data = Buffer.from(row.hex, 'hex')
        db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(row.idx, data, data.length)
      }
      db.close()
    })
    for (let run = 1; run <= 5; run++) {
      await write(run)
      clearSessionCache()
      await parseAllSessions(undefined, 'antigravity')
    }
    await rewriteUnchanged(path)
    clearSessionCache()
    await parseAllSessions(undefined, 'antigravity')
    expect(existsSync(rescueRoot(cacheDir))).toBe(false)
  })

  it('droid rewrites earlier calls as it grows, so it keeps the weaker rule and stays at one copy at most', async () => {
    const dir = join(factoryHome, 'sessions', '-work-app')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'grow.jsonl')
    const stored: CachedFile[] = []
    for (let turns = 1; turns <= 8; turns++) {
      const lines: unknown[] = [{ type: 'session_start', id: 'grow', cwd: '/work/app', title: 'growing' }]
      for (let t = 0; t < turns; t++) {
        lines.push({ type: 'message', id: `u${t}`, timestamp: `2026-04-20T10:0${t}:00.000Z`, message: { role: 'user', content: [{ type: 'text', text: `ask ${t}` }] } })
        lines.push({ type: 'message', id: `a${t}`, timestamp: `2026-04-20T10:0${t}:30.000Z`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
      }
      await replaceSource(path, next => writeFile(next, lines.map(l => JSON.stringify(l)).join('\n')))
      await replaceSource(join(dir, 'grow.settings.json'), next => writeFile(next, JSON.stringify({ model: 'gpt-5', tokenUsage: { inputTokens: 1000 * turns, outputTokens: 100 * turns, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 } })))
      clearSessionCache()
      await parseAllSessions(undefined, 'droid')
      const member = (await publishedMembers('droid'))[path]
      if (member) stored.push(member)
    }
    expect(stored.length).toBe(8)
    const view = (f: CachedFile) => ({ calls: f.turns.flatMap(t => t.calls.map(c => ({ key: c.deduplicationKey, model: c.model, timestamp: c.timestamp, tokens: [c.usage.inputTokens, c.usage.outputTokens] }))), starts: f.turns })
    expect(continues('droid', view(stored[2]!), view(stored[3]!), true)).toBe(false)
    expect(continues('droid', view(stored[2]!), view(stored[3]!))).toBe(true)
    expect((await rescued()).filter(r => r.tool === 'droid').length).toBeLessThanOrEqual(1)
  })
})

describe('strip of a file too large to read whole', () => {
  it('removes it, logs it, and leaves batches and markers alone', async () => {
    await rescueEntries(cacheDir, [{ tool: 't', family: 'f', version: 1, path: '/kept', reason: 'r', read: () => '{"turns":[]}' }])
    const moved = join(cacheDir, 'session-cache.v6.json')
    await writeFile(moved, JSON.stringify({ providers: { claude: { files: { '/x': { turns: [{ userMessage: 'OVERSIZED-MARKER '.repeat(200) }] } } } } }))
    await rescueFiles(cacheDir, [moved], { family: 'session-cache', version: 6, reason: 'superseded' }, p => unlink(p))
    const entries = join(rescueRoot(cacheDir), 'entries')
    const batchesBefore = await Promise.all((await readdir(entries)).map(n => readFile(join(entries, n), 'utf-8')))
    const idsBefore = await readdir(join(rescueRoot(cacheDir), 'ids'))
    setStripWholeLimit(1024)

    await stripRescuedText(cacheDir)

    const files = join(rescueRoot(cacheDir), 'files')
    const [folder] = await readdir(files)
    expect(await readdir(join(files, folder!))).toEqual(['rescue.json'])
    const log = (await readFile(join(rescueRoot(cacheDir), 'stripped.jsonl'), 'utf-8')).trim().split('\n').map(l => JSON.parse(l) as { path: string; what: string })
    expect(log).toHaveLength(1)
    expect(log[0]!.path.endsWith('session-cache.v6.json')).toBe(true)
    expect(log[0]!.what).toMatch(/^removed \d+ bytes: too large/)
    expect(await Promise.all((await readdir(entries)).map(n => readFile(join(entries, n), 'utf-8')))).toEqual(batchesBefore)
    expect(await readdir(join(rescueRoot(cacheDir), 'ids'))).toEqual(idsBefore)
  })
})

describe('the holding area is used only through real folders', () => {
  const posix = process.platform !== 'win32'
  const entry = (read: () => string = () => '{"a":1}') => ({ tool: 't', family: 'f', version: 1, path: '/p', reason: 'r', read })
  let outside: string
  beforeEach(async () => { outside = await mkdtemp(join(tmpdir(), 'cb-rescue-outside-')) })
  afterEach(async () => { await rm(outside, { recursive: true, force: true }) })

  async function snapshot(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const item of await readdir(dir, { withFileTypes: true, recursive: true })) {
      const path = join(item.parentPath, item.name)
      const info = await lstat(path)
      out[relative(dir, path)] = info.isFile() ? `${(info.mode & 0o777).toString(8)} ${createHash('sha256').update(await readFile(path)).digest('hex')}` : info.isDirectory() ? 'dir' : 'other'
    }
    return out
  }

  it.skipIf(!posix)('never clears temps in a folder reached through a link', async () => {
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    await mkdir(join(outside, 'v1', 'tmp'), { recursive: true })
    for (const path of [join(outside, 'old.tmp'), join(outside, 'v1', 'tmp', 'old.tmp')]) {
      await writeFile(path, 'canary')
      await utimes(path, old, old)
    }
    const before = await snapshot(outside)
    const tmpLinked = join(cacheDir, 'tmp-linked')
    await mkdir(rescueRoot(tmpLinked), { recursive: true })
    await symlink(outside, join(rescueRoot(tmpLinked), 'tmp'))
    const areaLinked = join(cacheDir, 'area-linked')
    await mkdir(areaLinked)
    await symlink(outside, join(areaLinked, 'history-rescue'))

    for (const dir of [tmpLinked, areaLinked]) await rescueEntries(dir, [entry()])

    expect(await snapshot(outside)).toEqual(before)
  })

  it.skipIf(!posix)('writes, moves and marks nothing through a linked folder or log', async () => {
    await writeFile(join(outside, 'canary.json'), 'keep me')
    const before = await snapshot(outside)
    for (const at of ['history-rescue', 'history-rescue/v1', 'history-rescue/v1/entries', 'history-rescue/v1/ids', 'history-rescue/v1/files']) {
      const dir = join(cacheDir, at.replaceAll('/', '-'))
      await mkdir(dirname(join(dir, at)), { recursive: true })
      await symlink(outside, join(dir, at))
      const superseded = join(dir, 'session-cache.v5.json')
      await writeFile(superseded, '{}')

      await rescueEntries(dir, [entry()])
      await rescueFiles(dir, [superseded], { family: 'session-cache', version: 5, reason: 'superseded' }, p => unlink(p))

      expect(existsSync(superseded)).toBe(false)
      expect(await snapshot(outside), at).toEqual(before)
    }
  })

  it.skipIf(!posix)('appends to a log only when it is a plain file of its own', async () => {
    const canary = join(outside, 'canary.jsonl')
    await writeFile(canary, '{"keep":"me"}\n')
    const before = await snapshot(outside)
    for (const [name, plant] of [['linked', symlink], ['hard-linked', link]] as const) {
      const dir = join(cacheDir, name)
      await mkdir(rescueRoot(dir), { recursive: true })
      await plant(canary, join(rescueRoot(dir), 'failed.jsonl'))
      await rescueEntries(dir, [entry(() => { throw new Error('unreadable') })])
    }
    expect(await snapshot(outside)).toEqual(before)
  })

  it.skipIf(!posix)('making a moved folder private leaves a file hard-linked from outside as it was', async () => {
    const shared = join(outside, 'shared.json')
    await writeFile(shared, '{}')
    await chmod(shared, 0o644)
    const folder = join(cacheDir, 'session-cache.v8')
    await mkdir(folder)
    await link(shared, join(folder, 'shard.json'))
    const before = await snapshot(outside)

    await rescueFiles(cacheDir, [folder], { family: 'session-cache', version: 8, reason: 'superseded' }, p => rm(p, { recursive: true }))

    expect(await snapshot(outside)).toEqual(before)
    expect((await movedFolders())[0]!.names).toEqual(['session-cache.v8'])
  })

  it('a moved folder holds its note before the first file arrives, so a stop at any point leaves it explained', async () => {
    const first = join(cacheDir, 'session-cache.v7.json')
    await writeFile(first, '{}')
    const unmovable = join(cacheDir, 'not\0a-name')
    let midway: Awaited<ReturnType<typeof movedFolders>> | undefined

    await rescueFiles(cacheDir, [first, unmovable], { family: 'session-cache', version: 7, reason: 'superseded' }, async () => { midway = await movedFolders() })

    expect(midway).toMatchObject([{ meta: { reason: 'superseded', from: [first, unmovable] }, names: ['session-cache.v7.json'] }])
    expect(await movedFolders()).toMatchObject([{ meta: { from: [first] }, names: ['session-cache.v7.json'] }])
  })

  it.skipIf(!posix)('a pipe in place of the failure log never holds up a run', async () => {
    await mkdir(rescueRoot(cacheDir), { recursive: true })
    await promisify(execFile)('mkfifo', [join(rescueRoot(cacheDir), 'failed.jsonl')])
    const module = join(process.cwd(), 'src', 'history-rescue.ts')
    const script = `import(${JSON.stringify(module)}).then(m => m.rescueEntries(${JSON.stringify(cacheDir)}, [{ tool: 't', family: 'f', version: 1, path: '/p', reason: 'r', read: () => { throw new Error('unreadable') } }]))`
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', script], { timeout: 15_000 })).resolves.toBeDefined()
  }, 30_000)
})
