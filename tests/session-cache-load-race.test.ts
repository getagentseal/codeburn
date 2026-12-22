// A save in another process publishes a new envelope, then unlinks the files
// the old one named. A load that read the old envelope must not report what
// those files held as absent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

const reads = vi.hoisted(() => ({ target: '', seen: 0, after: null as (() => Promise<void>) | null }))

vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const result = await fs.readFile(...args)
      const after = reads.after
      if (after && String(args[0]).includes(reads.target)) {
        reads.after = null
        reads.seen++
        await after()
      }
      return result
    },
  }
})

import {
  CACHE_VERSION,
  cacheEntriesInLoadOrder,
  clearLoadCacheMemo,
  computeEnvFingerprint,
  loadCache,
  markCacheDirty,
  monthScopeForRange,
  saveCache,
  type CachedFile,
  type SessionCache,
} from '../src/session-cache.js'

const DAYS = ['05', '12', '20']
const PROVIDERS = ['claude', 'codex', 'gemini']
const SCOPES = {
  'a full load': undefined,
  'a ranged load': monthScopeForRange(new Date('2026-05-20T00:00:00.000Z'), new Date('2026-05-20T23:59:59.999Z')),
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codeburn-load-race-'))
  process.env['CODEBURN_CACHE_DIR'] = dir
  clearLoadCacheMemo()
  await publishAll()
})

afterEach(async () => {
  reads.after = null
  reads.seen = 0
  clearLoadCacheMemo()
  await rm(dir, { recursive: true, force: true })
})

function fileOn(provider: string, day: string, key: string): CachedFile {
  const timestamp = `2026-05-${day}T10:00:00.000Z`
  return {
    fingerprint: { dev: 1, ino: 2, mtimeMs: 3, sizeBytes: 4 },
    lastCompleteLineOffset: 9,
    mcpInventory: [],
    turns: [{
      timestamp,
      sessionId: key,
      userMessage: 'go',
      calls: [{
        provider,
        model: 'claude-sonnet-4-20250514',
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
        costUSD: 0.01,
        speed: 'standard',
        timestamp,
        tools: [],
        bashCommands: [],
        skills: [],
        subagentTypes: [],
        deduplicationKey: key,
      }],
    }],
  }
}

async function publishAll(): Promise<void> {
  const cache: SessionCache = { version: CACHE_VERSION, complete: true, providers: {} }
  for (const provider of PROVIDERS) {
    const files = Object.fromEntries(DAYS.map(day => [`/${provider}/${day}`, fileOn(provider, day, `${provider}-${day}`)]))
    cache.providers[provider] = { envFingerprint: computeEnvFingerprint(provider), files }
    markCacheDirty(cache, provider)
  }
  expect(await saveCache(cache)).toBe(true)
  clearLoadCacheMemo()
}

// A second module instance stands in for the other process: it shares the disk
// and none of the memos.
async function publishElsewhere(name: string): Promise<void> {
  vi.resetModules()
  const other = await import('../src/session-cache.js')
  const cache = await other.loadCache()
  for (const day of DAYS) {
    const path = `/claude/${day}-${name}`
    cache.providers['claude']!.files[path] = fileOn('claude', day, `claude-${day}-${name}`)
    other.markCacheDirty(cache, 'claude', path)
  }
  expect(await other.saveCache(cache)).toBe(true)
}

function publishAfterReading(target: string, publish: () => Promise<void>): void {
  reads.target = target
  reads.after = publish
}

function pathsOf(cache: SessionCache): Record<string, string[]> {
  return Object.fromEntries(Object.keys(cache.providers).sort().map(provider =>
    [provider, cacheEntriesInLoadOrder(cache, provider).map(([path]) => path).sort()]))
}

function published(...names: string[]): Record<string, string[]> {
  return Object.fromEntries(PROVIDERS.map(provider => [provider, [
    ...DAYS.map(day => `/${provider}/${day}`),
    ...(provider === 'claude' ? names.flatMap(name => DAYS.map(day => `/claude/${day}-${name}`)) : []),
  ].sort()]))
}

describe('a load that another process publishes into', () => {
  for (const [label, scope] of Object.entries(SCOPES)) {
    for (const target of ['envelope.json', 'index.claude']) {
      it(`${label} sees every provider in full when the publish lands after ${target} is read`, async () => {
        publishAfterReading(target, () => publishElsewhere('new'))
        const cache = await loadCache(scope)
        expect(reads.seen).toBe(1)
        expect(pathsOf(cache)).toEqual(published('new'))

        cache.providers['codex']!.files['/codex/mine'] = fileOn('codex', '20', 'codex-mine')
        markCacheDirty(cache, 'codex', '/codex/mine')
        expect(await saveCache(cache)).toBe(true)
        clearLoadCacheMemo()
        const expected = published('new')
        expected['codex'] = [...expected['codex']!, '/codex/mine'].sort()
        expect(pathsOf(await loadCache())).toEqual(expected)
      })
    }
  }

  it('widening a load held in memory sees every provider in full', async () => {
    await loadCache(SCOPES['a ranged load'])
    publishAfterReading('envelope.json', () => publishElsewhere('new'))
    const wider = monthScopeForRange(new Date('2026-05-01T00:00:00.000Z'), new Date('2026-05-20T23:59:59.999Z'))
    const cache = await loadCache(wider)
    expect(reads.seen).toBe(1)
    expect(pathsOf(cache)).toEqual(published('new'))
  })

  it('gives up after two more tries, and the next load is full again', async () => {
    const publishAgain = async (): Promise<void> => {
      await publishElsewhere(`n${reads.seen}`)
      publishAfterReading('index.claude', publishAgain)
    }
    publishAfterReading('index.claude', publishAgain)
    await loadCache()
    expect(reads.seen).toBe(3)
    reads.after = null
    expect(pathsOf(await loadCache())).toEqual(published('n1', 'n2', 'n3'))
  })

  it('keeps unsaved changes held in memory, and saves them over the other publish', async () => {
    const cache = await loadCache()
    cache.providers['codex']!.files['/codex/unsaved'] = fileOn('codex', '20', 'codex-unsaved')
    markCacheDirty(cache, 'codex', '/codex/unsaved')
    publishAfterReading('envelope.json', () => publishElsewhere('new'))
    expect(await loadCache()).toBe(cache)
    expect(reads.seen).toBe(1)

    expect(await saveCache(cache)).toBe(true)
    clearLoadCacheMemo()
    const expected = published('new')
    expected['codex'] = [...expected['codex']!, '/codex/unsaved'].sort()
    expect(pathsOf(await loadCache())).toEqual(expected)
  })
})
