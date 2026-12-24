import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { fetchVercelGatewayReport, vercelGateway } from '../../src/providers/vercel-gateway.js'
import { parseAllSessions, clearSessionCache } from '../../src/parser.js'
import { getDashboardScanRange } from '../../src/dashboard.js'

describe('vercel-gateway provider', () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.AI_GATEWAY_API_KEY

  beforeEach(() => {
    process.env.AI_GATEWAY_API_KEY = 'test-key'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.AI_GATEWAY_API_KEY
    else process.env.AI_GATEWAY_API_KEY = originalKey
    vi.restoreAllMocks()
  })

  it('discovers a session when API key is set', async () => {
    const sessions = await vercelGateway.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.provider).toBe('vercel-gateway')
  })

  it('returns empty discovery without API key', async () => {
    delete process.env.AI_GATEWAY_API_KEY
    delete process.env.VERCEL_OIDC_TOKEN
    const sessions = await vercelGateway.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('maps report rows to parsed calls', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        results: [{
          day: '2026-06-01',
          model: 'anthropic/claude-sonnet-4.6',
          total_cost: 1.25,
          input_tokens: 1000,
          output_tokens: 200,
          request_count: 3,
        }],
      }),
    })) as typeof fetch

    const range = {
      start: new Date('2026-06-01T00:00:00.000Z'),
      end: new Date('2026-06-02T23:59:59.999Z'),
    }
    const rows = await fetchVercelGatewayReport(range)
    expect(rows).toHaveLength(1)

    const source = { path: 'vercel-ai-gateway:report', project: 'Vercel AI Gateway', provider: 'vercel-gateway' }
    const seen = new Set<string>()
    const calls = []
    for await (const call of vercelGateway.createSessionParser(source, seen, range).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]?.costUSD).toBe(1.25)
    expect(calls[0]?.model).toBe('anthropic/claude-sonnet-4.6')
    // One row stands for the whole day's requests for that model. There is no
    // per-request record to yield, so the count rides on the single call.
    expect(calls[0]?.requestCount).toBe(3)
  })

  it('resolves vendor/slug ids through the global short-name table', () => {
    expect(vercelGateway.modelDisplayName('openai/gpt-5.6-terra')).toBe('GPT-5.6 Terra')
    expect(vercelGateway.modelDisplayName('accounts/fireworks/models/kimi-k2p6')).toBe('Kimi K2.6')
  })
})

describe('vercel-gateway end-to-end (parseAllSessions network path)', () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.AI_GATEWAY_API_KEY
  const originalCacheDir = process.env.CODEBURN_CACHE_DIR
  let cacheDir: string

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'cb-vercel-cache-'))
    process.env.CODEBURN_CACHE_DIR = cacheDir
    process.env.AI_GATEWAY_API_KEY = 'test-key'
    clearSessionCache()
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.AI_GATEWAY_API_KEY
    else process.env.AI_GATEWAY_API_KEY = originalKey
    if (originalCacheDir === undefined) delete process.env.CODEBURN_CACHE_DIR
    else process.env.CODEBURN_CACHE_DIR = originalCacheDir
    clearSessionCache()
    vi.restoreAllMocks()
    await rm(cacheDir, { recursive: true, force: true })
  })

  // Regression: the synthetic source path `vercel-ai-gateway:report` has no file
  // on disk, so it was dropped by the fingerprintFile gate in parseProviderSources
  // and the provider always reported $0. Network providers must survive that gate
  // and contribute their fetched cost through the real aggregation pipeline.
  it('network source survives the fingerprint gate and contributes cost', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        results: [
          // Relative so the rolling 6-month dashboard window always contains
          // it; a fixed date here starts failing once the window moves past it.
          { day: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), model: 'openai/gpt-4o', total_cost: 12.34, input_tokens: 1000, output_tokens: 500, request_count: 3 },
        ],
      }),
    })) as typeof fetch

    const range = getDashboardScanRange('week', null, null)
    const projects = await parseAllSessions(range, 'vercel-gateway')
    const total = projects.reduce((sum, p) => sum + p.totalCostUSD, 0)

    expect(total).toBeCloseTo(12.34, 2)
    // request_count was parsed and then dropped, so a day+model row with three
    // requests counted as one call on every surface.
    expect(projects.reduce((sum, p) => sum + p.totalApiCalls, 0)).toBe(3)

    // The network source is written into the session cache as CachedTurns and
    // served back through cachedCallToApiCall, so the count has to survive both
    // halves of that round-trip — the total above is the read half, the stored
    // record is the write half.
    const { readdirSync, readFileSync } = await import('node:fs')
    const { sessionCacheDir } = await import('../../src/session-cache.js')
    const cacheRoot = sessionCacheDir()
    const stored = readdirSync(cacheRoot)
      .map(f => readFileSync(join(cacheRoot, f), 'utf-8'))
      .join('')
    expect(stored).toContain('"requestCount":3')
  })

  it('keeps serving the cached report when a refresh cannot reach the gateway', async () => {
    const day = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ results: [{ day, model: 'openai/gpt-4o', total_cost: 12.34, input_tokens: 1000, output_tokens: 500 }] }),
    })) as typeof fetch
    const range = getDashboardScanRange('week', null, null)
    const total = async () => (await parseAllSessions(range, 'vercel-gateway')).reduce((sum, p) => sum + p.totalCostUSD, 0)
    expect(await total()).toBeCloseTo(12.34, 2)

    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    for (const failing of [
      vi.fn(async () => ({ ok: false, status: 503, text: async () => '' })),
      vi.fn(async () => ({ ok: false, status: 408, text: async () => '' })),
      vi.fn(async () => { throw new Error('getaddrinfo ENOTFOUND') }),
    ]) {
      globalThis.fetch = failing as unknown as typeof fetch
      clearSessionCache()
      expect(await total()).toBeCloseTo(12.34, 2)
    }
  })

  it('holds a gateway that keeps failing as failed for the day, keeping its rows', async () => {
    const day = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ results: [{ day, model: 'openai/gpt-4o', total_cost: 12.34, input_tokens: 1000, output_tokens: 500 }] }),
    })) as typeof fetch
    const range = getDashboardScanRange('week', null, null)
    const total = async () => {
      clearSessionCache()
      return (await parseAllSessions(range, 'vercel-gateway')).reduce((sum, p) => sum + p.totalCostUSD, 0)
    }
    expect(await total()).toBeCloseTo(12.34, 2)

    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const failing = vi.fn(async () => ({ ok: false, status: 500, text: async () => '' }))
    globalThis.fetch = failing as unknown as typeof fetch
    for (let run = 1; run <= 4; run++) expect(await total()).toBeCloseTo(12.34, 2)
    // Three failures mark it failed; the fourth refresh serves the kept rows
    // without fetching again.
    expect(failing).toHaveBeenCalledTimes(3)

    const { loadCache } = await import('../../src/session-cache.js')
    const entry = (await loadCache()).providers['vercel-gateway']?.files['vercel-ai-gateway:report']
    expect(entry?.failed).toBe(true)
    expect(entry?.retryableFailures).toBe(3)
  })

  it.each([408, 409, 425, 429, 500, 503])('keeps the cached report on HTTP %i', async (status) => {
    const day = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ results: [{ day, model: 'openai/gpt-4o', total_cost: 12.34, input_tokens: 1000, output_tokens: 500 }] }),
    })) as typeof fetch
    const range = getDashboardScanRange('week', null, null)
    const total = async () => {
      clearSessionCache()
      return (await parseAllSessions(range, 'vercel-gateway')).reduce((sum, p) => sum + p.totalCostUSD, 0)
    }
    expect(await total()).toBeCloseTo(12.34, 2)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    globalThis.fetch = vi.fn(async () => ({ ok: false, status, text: async () => '' })) as unknown as typeof fetch
    expect(await total()).toBeCloseTo(12.34, 2)
  })

  it('reads a refused credential (HTTP 403) as no report', async () => {
    const day = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ results: [{ day, model: 'openai/gpt-4o', total_cost: 12.34, input_tokens: 1000, output_tokens: 500 }] }),
    })) as typeof fetch
    const range = getDashboardScanRange('week', null, null)
    clearSessionCache()
    await parseAllSessions(range, 'vercel-gateway')
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 403, text: async () => '' })) as unknown as typeof fetch
    clearSessionCache()
    expect((await parseAllSessions(range, 'vercel-gateway')).reduce((sum, p) => sum + p.totalCostUSD, 0)).toBe(0)
  })

  it('emits no gateway rows at all without a credential', async () => {
    delete process.env.AI_GATEWAY_API_KEY
    delete process.env.VERCEL_OIDC_TOKEN
    globalThis.fetch = vi.fn(async () => { throw new Error('must not be called') }) as unknown as typeof fetch

    const projects = await parseAllSessions(getDashboardScanRange('week', null, null), 'vercel-gateway')

    expect(projects).toEqual([])
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })
})
