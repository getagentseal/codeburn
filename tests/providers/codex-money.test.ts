// Codex money: a web search is priced once, at the price LiteLLM publishes
// for the call's model, and a mid-turn effort change labels the calls after it.
import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { clearCodexMemCaches, flushCodexCache, withCodexCacheDirectory } from '../../src/codex-cache.js'
import { createCodexProvider } from '../../src/providers/codex.js'
import { calculateCost, getModelCosts, loadPricing } from '../../src/models.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeAll(async () => {
  await loadPricing()
})

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-money-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

let clock = 0
const at = () => new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + 1000 * clock++).toISOString()

function meta(sessionId = 'sess-1', extra: Record<string, unknown> = {}, timestamp = at()): string {
  return JSON.stringify({
    type: 'session_meta', timestamp,
    payload: { id: `thread-${sessionId}`, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
}
const turnContext = (turnId: string, effort: string, model = 'gpt-5.5') => JSON.stringify({
  type: 'turn_context', timestamp: at(), payload: { turn_id: turnId, model, effort },
})
const configurationUpdate = (reasoning: unknown) => JSON.stringify({
  type: 'response_item', timestamp: at(), payload: { type: 'configuration_update', reasoning },
})
const taskStarted = (turnId: string) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'task_started', turn_id: turnId },
})
const taskComplete = (turnId: string) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1000 },
})
const user = (text: string) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
})
let resp = 0
const usage = (opts: { input?: number; output?: number; turnId?: string; timestamp?: string } = {}) => JSON.stringify({
  type: 'token_usage_record', timestamp: opts.timestamp ?? at(),
  payload: {
    response_id: `resp-${++resp}`,
    ...(opts.turnId ? { turn_id: opts.turnId } : {}),
    usage: { input_tokens: opts.input ?? 1000, cached_input_tokens: 0, output_tokens: opts.output ?? 100, reasoning_output_tokens: 0 },
  },
})
let ids = 0
const searchItem = (action: Record<string, unknown>, timestamp = at()) => JSON.stringify({
  type: 'event_msg', timestamp, payload: { type: 'item_completed', item: { type: 'WebSearch', id: `ws-item-${++ids}`, query: 'q', action } },
})
const extensionSearch = (action: Record<string, unknown>) => JSON.stringify({
  type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', id: `ext-${++ids}`, query: 'q', action, results: [] } },
})
const searchCall = (action: Record<string, unknown>, id?: string, timestamp = at()) => JSON.stringify({
  type: 'response_item', timestamp, payload: { type: 'web_search_call', ...(id ? { id } : {}), status: 'completed', action },
})
const SEARCH = { type: 'search', query: 'q', queries: ['q'] }
const OPEN = { type: 'open_page', url: 'https://example.com' }
const FIND = { type: 'find_in_page', url: 'https://example.com', pattern: 'x' }

async function writeRollout(name: string, lines: string[], day = '01'): Promise<string> {
  const dir = join(tmpDir, 'sessions', '2026', '10', day)
  await mkdir(dir, { recursive: true })
  const path = join(dir, `rollout-2026-10-${day}T10-00-00-${name}.jsonl`)
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

async function parseAll(cacheDir = join(tmpDir, 'cache')): Promise<ParsedProviderCall[]> {
  clearCodexMemCaches()
  return withCodexCacheDirectory(cacheDir, async () => {
    const provider = createCodexProvider(tmpDir)
    const sources = (await provider.discoverSessions()).sort((a, b) => a.path.localeCompare(b.path))
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const source of sources) {
      for await (const call of provider.createSessionParser!(source, seenKeys).parse()) calls.push(call)
    }
    await flushCodexCache()
    clearCodexMemCaches()
    return calls
  })
}

const tokenCost = (model = 'gpt-5.5') => calculateCost(model, 1000, 100, 0, 0, 0, 'standard', 0, 'codex')
const searchPrice = (model = 'gpt-5.5') => getModelCosts(model)!.webSearchCostPerRequest

describe('codex web search is priced per search', () => {
  it('uses the published price for the Codex model', () => {
    expect(getModelCosts('gpt-5.5')).toMatchObject({ webSearchCostPerRequest: 0.01, webSearchCostIsExplicit: true })
  })

  it('prices each search a WebSearch item, a web.search extension and a response call record', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      searchItem(SEARCH), extensionSearch(SEARCH), searchCall(SEARCH, 'ws-call-1'),
      usage(), taskComplete('t1'),
    ])
    const [call, ...rest] = await parseAll()
    expect(rest).toHaveLength(0)
    expect(call!.tools).toEqual(['WebSearch', 'WebSearch', 'WebSearch'])
    expect(call!.webSearchRequests).toBe(3)
    expect(call!.costUSD).toBeCloseTo(tokenCost() + 3 * searchPrice(), 12)
  })

  it('counts opening and reading a page as tool use, not as a search', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('read it'),
      searchItem(OPEN), searchItem(FIND), searchCall(OPEN, 'ws-call-1'), extensionSearch({ type: 'openPage', url: 'https://example.com' }),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toHaveLength(4)
    expect(call!.webSearchRequests).toBe(0)
    expect(call!.costUSD).toBeCloseTo(tokenCost(), 12)
  })

  it('prices a search its id-less mirror repeats once', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      searchItem(SEARCH), searchCall(SEARCH),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.webSearchRequests).toBe(1)
    expect(call!.costUSD).toBeCloseTo(tokenCost() + searchPrice(), 12)
  })

  it('prices a search written after the last usage record on that call', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      usage(), usage(), searchItem(SEARCH), taskComplete('t1'),
      taskStarted('t2'), user('next'), usage(), taskComplete('t2'),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.webSearchRequests)).toEqual([0, 1, 0])
    expect(calls[1]!.tools).toEqual(['WebSearch'])
    expect(calls[1]!.costUSD).toBeCloseTo(tokenCost() + searchPrice(), 12)
    expect(calls[2]!.costUSD).toBeCloseTo(tokenCost(), 12)
  })

  it('leaves the search unpriced for a model with no published search price', async () => {
    expect(getModelCosts('gpt-5-codex')?.webSearchCostIsExplicit).toBe(false)
    await writeRollout('a', [
      meta('sess-1', { model: 'gpt-5-codex' }), taskStarted('t1'), turnContext('t1', 'low', 'gpt-5-codex'), user('look it up'),
      searchItem(SEARCH), usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['WebSearch'])
    expect(call!.webSearchRequests).toBe(0)
    expect(call!.costUSD).toBeCloseTo(tokenCost('gpt-5-codex'), 12)
  })

  it('prices a search a fork copied from its parent only in the parent', async () => {
    const t0 = Date.UTC(2026, 9, 2, 10, 0, 0)
    const ts = (ms: number) => new Date(t0 + ms).toISOString()
    const parentSearch = (timestamp: string) => JSON.stringify({
      type: 'event_msg', timestamp, payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-parent', query: 'q', action: SEARCH } },
    })
    const parentUsage = (timestamp: string) => JSON.stringify({
      type: 'token_usage_record', timestamp,
      payload: { response_id: 'resp-parent', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } },
    })
    await writeRollout('parent', [
      meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent'),
      parentSearch(ts(1000)), parentUsage(ts(2000)), taskComplete('p1'),
    ], '01')
    await writeRollout('fork', [
      meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
      parentSearch(ts(60_001)), parentUsage(ts(60_002)),
      taskStarted('f1'), user('fork'), usage({ timestamp: ts(70_000) }), taskComplete('f1'),
    ], '02')
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls.map(call => call.webSearchRequests)).toEqual([1, 0])
  })

  it('resumes an appended tail with the pending search priced as a full parse prices it', async () => {
    const path = await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'), searchItem(SEARCH), taskComplete('t1'),
      taskStarted('t2'), user('now answer'),
    ])
    const warm = join(tmpDir, 'warm')
    expect(await parseAll(warm)).toHaveLength(0)
    await appendFile(path, [usage(), taskComplete('t2')].join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(resumed.map(call => call.webSearchRequests)).toEqual([1])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
  })
})

describe('codex effort changed mid-turn', () => {
  it('labels the calls after the change with the new level', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), turnContext('t1', 'high'), user('go'),
      usage({ turnId: 't1' }),
      configurationUpdate({ effort: 'medium' }),
      usage({ turnId: 't1' }), usage(),
      taskComplete('t1'),
      taskStarted('t2'), turnContext('t2', 'low'), user('next'), usage({ turnId: 't2' }), taskComplete('t2'),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.effort)).toEqual(['high', 'medium', 'medium', 'low'])
  })

  it('keeps the level when the update names no known effort', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), turnContext('t1', 'xhigh'), user('go'),
      configurationUpdate({ summary: 'auto' }), usage({ turnId: 't1' }),
      configurationUpdate({ effort: 'ludicrous' }), usage({ turnId: 't1' }),
      configurationUpdate(null), usage({ turnId: 't1' }),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.effort)).toEqual(['xhigh', 'xhigh', 'xhigh'])
  })

  it('moves no tokens or cost', async () => {
    const lines = (update: string[]) => [
      meta(), taskStarted('t1'), turnContext('t1', 'high'), user('go'),
      usage({ turnId: 't1' }), ...update, usage({ turnId: 't1' }), taskComplete('t1'),
    ]
    resp = 0
    await writeRollout('a', lines([configurationUpdate({ effort: 'low' })]))
    const changed = await parseAll()
    await rm(join(tmpDir, 'sessions'), { recursive: true, force: true })
    resp = 0
    await writeRollout('a', lines([]))
    const plain = await parseAll(join(tmpDir, 'cache2'))
    expect(changed.map(call => call.costUSD)).toEqual(plain.map(call => call.costUSD))
    expect(changed.map(call => call.effort)).toEqual(['high', 'low'])
  })
})

describe('codex oversized lines', () => {
  const bulk = 'fixture result body '.repeat(3_000)

  it('reads the search action and the mid-turn effort the way the full decoder does', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), turnContext('t1', 'high'), user('go'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-big', query: 'q', action: SEARCH, results: [{ body: bulk }] } } }),
      JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'web_search_call', id: 'ws-big-call', status: 'completed', action: OPEN, results: [{ body: bulk }] } }),
      JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'web_search_call', id: 'ws-big-search', status: 'completed', action: SEARCH, results: [{ body: bulk }] } }),
      JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'configuration_update', reasoning: { effort: 'low' }, note: bulk } }),
      usage({ turnId: 't1' }), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['WebSearch', 'WebSearch', 'WebSearch'])
    expect(call!.webSearchRequests).toBe(2)
    expect(call!.effort).toBe('low')
  })
})

describe('codex empty-counter records', () => {
  const tokenCount = (timestamp: string, total: [number, number], last: [number, number]) => JSON.stringify({
    type: 'event_msg', timestamp,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: total[0], cached_input_tokens: 0, output_tokens: total[1], reasoning_output_tokens: 0, total_tokens: total[0] + total[1] },
        last_token_usage: { input_tokens: last[0], cached_input_tokens: 0, output_tokens: last[1], reasoning_output_tokens: 0, total_tokens: last[0] + last[1] + (last[0] === 0 ? 5000 : 0) },
      },
    },
  })

  it('does not price again a running-total jump whose usage another rollout already counts', async () => {
    const t0 = Date.UTC(2026, 9, 3, 10, 0, 0)
    const ts = (ms: number) => new Date(t0 + ms).toISOString()
    await writeRollout('parent', [
      meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent'),
      tokenCount(ts(1000), [1000, 100], [1000, 100]),
      tokenCount(ts(2000), [3000, 300], [2000, 200]),
      taskComplete('p1'),
    ], '01')
    // The fork copied only the first parent record; at its first own turn
    // Codex's running total jumps to the parent's, with empty counters.
    await writeRollout('fork', [
      meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
      tokenCount(ts(60_001), [1000, 100], [1000, 100]),
      taskStarted('f1'), user('fork'),
      tokenCount(ts(70_000), [3000, 300], [0, 0]),
      tokenCount(ts(71_000), [3500, 350], [500, 50]),
      taskComplete('f1'),
    ], '02')
    const calls = await parseAll()
    expect(calls.map(call => call.inputTokens + call.cacheReadInputTokens)).toEqual([1000, 2000, 500])
    expect(calls.map(call => call.outputTokens)).toEqual([100, 200, 50])
  })
})

