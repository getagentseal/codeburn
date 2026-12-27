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
const fnCall = (name: string, args: unknown = {}) => JSON.stringify({
  type: 'response_item', timestamp: at(),
  payload: { type: 'function_call', name, call_id: `fc-${clock}`, arguments: JSON.stringify(args) },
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

  it('keeps the price of a search when a page opened after it failed', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      searchItem(SEARCH), searchCall(SEARCH), searchItem(OPEN),
      JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'web_search_call', status: 'failed', action: OPEN } }),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.webSearchRequests).toBe(1)
  })

  it('prices a search recorded after its response once when a second rollout repeats both', async () => {
    const repeated = [taskStarted('t1'), user('look it up'), usage(), searchCall(SEARCH, 'ws-r'), taskComplete('t1')]
    await writeRollout('a', [meta(), ...repeated])
    await writeRollout('b', [meta('sess-1'), ...repeated, taskStarted('t2'), user('next'), usage(), taskComplete('t2')])
    const calls = await parseAll()
    expect(calls.map(call => call.webSearchRequests)).toEqual([1, 0])
  })

  it('prices a search recorded after an own response that follows a repeated one', async () => {
    const repeated = [user('look it up'), usage()]
    await writeRollout('a', [meta(), taskStarted('t1'), ...repeated, taskComplete('t1')])
    await writeRollout('b', [meta('sess-1'), taskStarted('t1'), ...repeated, usage(), searchCall(SEARCH, 'ws-own'), taskComplete('t1')])
    expect((await parseAll()).map(call => call.webSearchRequests)).toEqual([0, 1])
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

  const callWith = (action: Record<string, unknown>, status: string | undefined, id?: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'response_item', timestamp: at(), payload: { type: 'web_search_call', ...(id ? { id } : {}), ...(status ? { status } : {}), action, ...extra },
  })

  it('prices only a search call that completed', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      callWith(SEARCH, 'failed', 'ws-f'), callWith(SEARCH, 'in_progress', 'ws-i'), callWith(SEARCH, 'searching', 'ws-s'),
      callWith(SEARCH, undefined, 'ws-u'), callWith(SEARCH, 'completed', 'ws-c'),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toHaveLength(5)
    expect(call!.webSearchRequests).toBe(1)
    expect(call!.costUSD).toBeCloseTo(tokenCost() + searchPrice(), 12)
  })

  it('takes the status of a search item from the call record that repeats it', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      searchItem(SEARCH), callWith(SEARCH, 'failed'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-twin', query: 'q', action: SEARCH } } }),
      callWith(SEARCH, 'in_progress', 'ws-twin'),
      searchItem(SEARCH), callWith(SEARCH, 'completed'),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['WebSearch', 'WebSearch', 'WebSearch'])
    expect(call!.webSearchRequests).toBe(1)
  })

  it('takes the latest status of a search call and prices a completed one once', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      callWith(SEARCH, 'searching', 'ws-1'), callWith(SEARCH, 'completed', 'ws-1'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-1', query: 'q', action: SEARCH } } }),
      callWith(SEARCH, 'completed', 'ws-1'),
      callWith(SEARCH, 'completed', 'ws-2'), callWith(SEARCH, 'failed', 'ws-2'),
      callWith(SEARCH, 'in_progress', 'ws-3'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-3', query: 'q', action: SEARCH } } }),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['WebSearch', 'WebSearch', 'WebSearch'])
    expect(call!.webSearchRequests).toBe(1)
    expect(call!.costUSD).toBeCloseTo(tokenCost() + searchPrice(), 12)
  })

  it('prices a search whose call is first written while it runs, then completed, then as an item', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      callWith(SEARCH, 'searching', 'ws-run'), callWith(SEARCH, 'completed', 'ws-run'),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'WebSearch', id: 'ws-run', query: 'q', action: SEARCH } } }),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toEqual(['WebSearch'])
    expect(call!.webSearchRequests).toBe(1)
  })

  it('prices a standalone search only when it came back with results', async () => {
    const standalone = (results?: unknown[]) => JSON.stringify({
      type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', id: `ext-${++ids}`, query: 'q', action: SEARCH, ...(results ? { results } : {}) } },
    })
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      standalone(), standalone([]), standalone([{ url: 'https://example.com' }]),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toHaveLength(3)
    expect(call!.webSearchRequests).toBe(2)
  })

  it('does not price a search inside copied history that the parent does not hold', async () => {
    const t0 = Date.UTC(2026, 9, 7, 10, 0, 0)
    const ts = (ms: number) => new Date(t0 + ms).toISOString()
    await writeRollout('thread-sess-p', [meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent'), searchItem(OPEN, ts(5)), usage({ timestamp: ts(10) }), taskComplete('p1')], '01')
    await writeRollout('fork', [
      meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
      // The parent's own start line opens the copy.
      JSON.stringify({ type: 'session_meta', timestamp: ts(60_000), payload: { id: 'thread-sess-p', session_id: 'sess-p', cwd: '/Users/test/proj', model: 'gpt-5.5' } }),
      searchItem(SEARCH, ts(60_001)),
      taskStarted('f1'), user('fork'), usage({ timestamp: ts(70_000) }), taskComplete('f1'),
    ], '02')
    const calls = await parseAll()
    expect(calls[1]!.tools).toEqual(['WebSearch'])
    expect(calls.map(call => call.webSearchRequests)).toEqual([0, 0])
  })

  it('reads the status and the results of oversized search lines the way the full decoder does', async () => {
    const bulk = 'fixture result body '.repeat(3_000)
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('look it up'),
      callWith(SEARCH, 'failed', 'ws-big-f', { note: bulk }),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', id: 'ext-big-none', query: 'q', action: SEARCH, note: bulk } } }),
      JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', id: 'ext-big', query: 'q', action: SEARCH, results: [{ body: bulk }] } } }),
      usage(), taskComplete('t1'),
    ])
    const [call] = await parseAll()
    expect(call!.tools).toHaveLength(3)
    expect(call!.webSearchRequests).toBe(1)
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

  it('goes back to the turn\'s level after a successful compaction', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), turnContext('t1', 'high'), user('go'),
      configurationUpdate({ effort: 'low' }), usage({ turnId: 't1' }),
      JSON.stringify({ type: 'compacted', timestamp: at(), payload: { message: '', replacement_history: [] } }),
      usage({ turnId: 't1' }), usage(),
      configurationUpdate({ effort: 'minimal' }), usage({ turnId: 't1' }),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.effort)).toEqual(['low', 'high', 'high', 'minimal'])
  })

  it('ignores an update copied into a fork with the parent\'s history', async () => {
    const t0 = Date.UTC(2026, 9, 6, 10, 0, 0)
    const ts = (ms: number) => new Date(t0 + ms).toISOString()
    const ctx = (timestamp: string) => JSON.stringify({ type: 'turn_context', timestamp, payload: { turn_id: 'p1', model: 'gpt-5.5', effort: 'high' } })
    const update = (timestamp: string) => JSON.stringify({ type: 'response_item', timestamp, payload: { type: 'configuration_update', reasoning: { effort: 'low' } } })
    await writeRollout('parent', [meta('sess-p', {}, ts(0)), ctx(ts(1)), user('parent'), usage({ timestamp: ts(10) })], '01')
    await writeRollout('fork', [
      meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
      JSON.stringify({ type: 'session_meta', timestamp: ts(60_000), payload: { id: 'thread-sess-p', session_id: 'sess-p', cwd: '/Users/test/proj', model: 'gpt-5.5' } }),
      ctx(ts(60_001)), update(ts(60_002)),
      taskStarted('f1'), user('fork'), usage({ timestamp: ts(70_000) }), taskComplete('f1'),
    ], '02')
    const calls = await parseAll()
    expect(calls.map(call => call.effort)).toEqual(['high', 'high'])
  })

  it('resumes an appended tail after a compaction with the levels a full parse gives', async () => {
    const path = await writeRollout('a', [
      meta(), taskStarted('t1'), turnContext('t1', 'high'), user('go'), configurationUpdate({ effort: 'low' }), usage({ turnId: 't1' }), taskComplete('t1'),
      taskStarted('t1b'),
    ])
    const warm = join(tmpDir, 'warm')
    await parseAll(warm)
    await appendFile(path, [usage(), JSON.stringify({ type: 'compacted', timestamp: at(), payload: { message: '' } }), usage(), taskComplete('t1b')].join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(resumed.map(call => call.effort)).toEqual(['low', 'low', 'high'])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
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

describe('codex reviewer usage written into the parent rollout', () => {
  const reviewUsage = (responseId: string, opts: { model?: string; input?: number; guardian?: boolean; usage?: boolean; incomplete?: boolean; timestamp?: string } = {}) => JSON.stringify({
    type: 'event_msg', timestamp: opts.timestamp ?? at(),
    payload: {
      type: 'raw_response_completed', response_id: responseId,
      ...(opts.guardian === false ? {} : { guardian: { parent_turn_id: 't1', model: opts.model ?? 'gpt-5.4-mini', incomplete_error: opts.incomplete ?? false } }),
      token_usage: opts.usage === false ? null : { input_tokens: opts.input ?? 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: (opts.input ?? 4000) + 300 },
      usage_metadata: null,
    },
  })
  const reviewCost = (model = 'gpt-5.4-mini', input = 4000) => calculateCost(model, input - 1000, 300, 0, 1000, 0, 'standard', 0, 'codex')
  const reviewer = (responseId: string) => [
    JSON.stringify({ type: 'session_meta', timestamp: at(), payload: {
      id: 'thread-review', session_id: 'sess-review', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.4-mini',
      thread_source: 'guardian_review', parent_thread_id: 'thread-sess-1', source: { subagent: { other: 'guardian' } },
    } }),
    taskStarted('r1'),
    JSON.stringify({ type: 'token_usage_record', timestamp: at(), payload: { response_id: responseId, usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100 } } }),
    taskComplete('r1'),
  ]

  it('prices each reviewer response at the reviewer model, apart from the parent\'s own calls', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('delete the build folder'),
      fnCall('exec_command'), reviewUsage('resp-review-1'), reviewUsage('resp-review-2', { incomplete: true }),
      usage(), taskComplete('t1'),
    ])
    const calls = await parseAll()
    const review = calls.filter(call => call.model === 'gpt-5.4-mini')
    const own = calls.filter(call => call.model === 'gpt-5.5')
    expect(review).toHaveLength(2)
    expect(review.map(call => call.costUSD)).toEqual([reviewCost(), reviewCost()])
    expect(review.every(call => call.tools.length === 0 && !call.userMessage)).toBe(true)
    expect(review.every(call => call.turnId === own[0]!.turnId && call.sessionId === 'sess-1')).toBe(true)
    expect(own).toHaveLength(1)
    expect(own[0]!.tools).toEqual(['Bash'])
    expect(own[0]!.userMessage).toBe('delete the build folder')
  })

  it('keeps the turn\'s prompt on its first call when a reviewer response comes inside the turn', async () => {
    // A turn takes the prompt of its first call, so the reviewer's prompt-less
    // call must follow the turn's own calls.
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('delete the build folder'),
      fnCall('exec_command'), reviewUsage('resp-review-1'), usage(), usage(), taskComplete('t1'),
      taskStarted('t2'), user('now the cache'), reviewUsage('resp-review-2'), usage(),
    ])
    const calls = await parseAll()
    expect(calls.map(call => [call.model, call.userMessage])).toEqual([
      ['gpt-5.5', 'delete the build folder'], ['gpt-5.5', ''], ['gpt-5.4-mini', ''],
      ['gpt-5.5', 'now the cache'], ['gpt-5.4-mini', ''],
    ])
    for (const turn of new Set(calls.map(call => call.turnId))) {
      expect(calls.find(call => call.turnId === turn)!.userMessage).not.toBe('')
    }
  })

  it('counts a response the reviewer\'s own rollout also records once, in either file order', async () => {
    for (const [parentName, reviewName] of [['a', 'b'], ['b', 'a']]) {
      await rm(join(tmpDir, 'sessions'), { recursive: true, force: true })
      await writeRollout(parentName!, [meta(), taskStarted('t1'), user('go'), reviewUsage('resp-shared'), usage(), taskComplete('t1')])
      await writeRollout(reviewName!, reviewer('resp-shared'))
      const calls = await parseAll(join(tmpDir, `cache-${parentName}`))
      expect(calls.filter(call => call.model === 'gpt-5.4-mini')).toHaveLength(1)
      expect(calls).toHaveLength(2)
    }
  })

  it('ignores a response with no reviewer or no usage, and one inside copied history', async () => {
    const t0 = Date.UTC(2026, 9, 5, 10, 0, 0)
    const ts = (ms: number) => new Date(t0 + ms).toISOString()
    await writeRollout('parent', [
      meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent'),
      reviewUsage('resp-no-guardian', { guardian: false }), reviewUsage('resp-no-usage', { usage: false }),
      usage({ timestamp: ts(10) }), taskComplete('p1'),
    ], '01')
    await writeRollout('fork', [
      meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
      JSON.stringify({ type: 'session_meta', timestamp: ts(60_000), payload: { id: 'thread-sess-p', session_id: 'sess-p', cwd: '/Users/test/proj', model: 'gpt-5.5' } }),
      reviewUsage('resp-copied', { timestamp: ts(60_001) }),
      taskStarted('f1'), user('fork'), usage({ timestamp: ts(70_000) }), taskComplete('f1'),
    ], '02')
    const calls = await parseAll()
    expect(calls.map(call => call.model)).toEqual(['gpt-5.5', 'gpt-5.5'])
  })

  it('resumes an appended tail with the reviewer usage a full parse gives', async () => {
    const path = await writeRollout('a', [meta(), taskStarted('t1'), user('go'), usage(), taskComplete('t1'), taskStarted('t2'), user('next')])
    const warm = join(tmpDir, 'warm')
    await parseAll(warm)
    await appendFile(path, [reviewUsage('resp-tail'), usage(), taskComplete('t2')].join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(resumed.filter(call => call.model === 'gpt-5.4-mini')).toHaveLength(1)
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
  })
})

describe('codex counter resets and hidden files', () => {
  const tokenCount = (timestamp: string, total: Record<string, number>, last: Record<string, number>) => JSON.stringify({
    type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } },
  })
  const counters = (input: number, output: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output })

  it('prices nothing for a context-window reset that zeroes the counters', async () => {
    await writeRollout('a', [
      meta(), taskStarted('t1'), user('go'),
      tokenCount(at(), counters(1000, 100), counters(1000, 100)),
      tokenCount(at(), counters(3000, 300), counters(2000, 200)),
      // Context window exceeded: the total becomes the window with empty
      // counters, and the per-call counter holds only a total.
      tokenCount(at(), { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 258_400 }, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 255_100 }),
      tokenCount(at(), { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 258_950 }, counters(500, 50)),
      taskComplete('t1'),
    ])
    const calls = await parseAll()
    expect(calls.map(call => [call.inputTokens, call.outputTokens])).toEqual([[1000, 100], [2000, 200], [500, 50]])
  })

  it('skips the hidden files Codex stages while it migrates or compresses a rollout', async () => {
    const path = await writeRollout('a', [meta(), taskStarted('t1'), user('go'), usage(), taskComplete('t1')])
    const dir = join(path, '..')
    const name = path.slice(dir.length + 1)
    const body = [meta('sess-2'), taskStarted('t9'), user('copy'), usage(), taskComplete('t9')].join('\n') + '\n'
    for (const hidden of [`.${name}.paginated.tmp`, `.${name}.paginated.zst.tmp`, `.${name}.decompressed.tmp`, '.rollout-materialize-x1y2z3', 'rollout-compress-locked-abc123.tmp']) {
      await writeFile(join(dir, hidden), body)
    }
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sessionId).toBe('sess-1')
  })
})

describe('codex copy boundary of paginated helper rollouts', () => {
  const t0 = Date.UTC(2026, 9, 4, 10, 0, 0)
  const ts = (ms: number) => new Date(t0 + ms).toISOString()
  const line = (ordinal: number, obj: Record<string, unknown>) => JSON.stringify({ timestamp: obj['timestamp'] ?? ts(ordinal), ordinal, ...obj })
  const parent = () => writeRollout('parent', [
    meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent work'),
    JSON.stringify({ type: 'token_usage_record', timestamp: ts(10), payload: { response_id: 'resp-parent', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } } }),
    taskComplete('p1'),
  ], '01')
  // A helper whose own first call lands inside the copy's timestamp burst.
  function helper(opts: { historyMode?: string; startOrdinal?: number; ordinals?: boolean } = {}): string[] {
    const at = (ms: number) => ts(60_000 + ms)
    const rows: Array<Record<string, unknown>> = [
      { type: 'session_meta', timestamp: at(0), payload: {
        id: 'thread-helper', session_id: 'sess-p', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5',
        source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } },
        ...(opts.historyMode ? { history_mode: opts.historyMode } : {}),
        ...(opts.startOrdinal !== undefined ? { subagent_history_start_ordinal: opts.startOrdinal } : {}),
      } },
      { type: 'response_item', timestamp: at(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent work' }] } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are now a newly spawned child agent.' }] } },
      { type: 'event_msg', timestamp: at(3), payload: { type: 'task_started', turn_id: 'h1' } },
      { type: 'response_item', timestamp: at(4), payload: { type: 'agent_message', id: 'amsg-1', author: '/root', recipient: '/root/audit', content: [{ type: 'input_text', text: 'audit the parser' }] } },
      { type: 'token_usage_record', timestamp: at(5), payload: { response_id: 'resp-helper', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } } },
      { type: 'event_msg', timestamp: at(6), payload: { type: 'task_complete', turn_id: 'h1', duration_ms: 10 } },
    ]
    return rows.map((row, i) => opts.ordinals === false ? JSON.stringify(row) : line(i, row))
  }
  const helperCalls = (calls: ParsedProviderCall[]) => calls.filter(call => call.deduplicationKey.includes('resp-helper'))

  it('counts the helper\'s own call inside the burst when the field points inside a paginated file', async () => {
    await parent()
    await writeRollout('helper', helper({ historyMode: 'paginated', startOrdinal: 3 }), '02')
    const calls = await parseAll()
    expect(helperCalls(calls)).toHaveLength(1)
    expect(helperCalls(calls)[0]!.userMessage).toBe('audit the parser')
    expect(calls.filter(call => call.deduplicationKey.includes('resp-parent'))).toHaveLength(1)
  })

  it('counts nothing below the boundary, also where the parent no longer holds a copied record', async () => {
    const record = (id: string, ms: number) => ({ type: 'token_usage_record', timestamp: ts(60_000 + ms), payload: { response_id: id, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } } })
    await writeRollout('thread-sess-p', [
      meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent work'), JSON.stringify(record('resp-kept', -50_000)), taskComplete('p1'),
    ], '01')
    await writeRollout('helper', [
      { type: 'session_meta', timestamp: ts(60_000), payload: {
        id: 'thread-c', session_id: 'sess-p', forked_from_id: 'thread-sess-p', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5', cli_version: '0.166.0',
        history_mode: 'paginated', subagent_history_start_ordinal: 3, source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } },
      } },
      record('resp-kept', 1), record('resp-lost', 2),
      { type: 'event_msg', timestamp: ts(60_100), payload: { type: 'task_started', turn_id: 'c1' } }, record('resp-own', 200),
    ].map((row, i) => line(i, row)), '02')
    expect((await parseAll()).map(call => call.deduplicationKey.split(':').at(-1))).toEqual(['resp-kept', 'resp-own'])
  })

  it('keeps the timestamp rule where the field points past the end, the file is not paginated, or lines carry no ordinal', async () => {
    await parent()
    const baseline = async (lines: string[], name: string) => {
      await rm(join(tmpDir, 'sessions', '2026', '10', '02'), { recursive: true, force: true })
      await writeRollout('helper', lines, '02')
      return (await parseAll(join(tmpDir, `cache-${name}`))).map(call => [call.deduplicationKey, call.costUSD, call.userMessage])
    }
    const today = await baseline(helper({ ordinals: false }), 'today')
    // No parent rollout by this thread id is on disk, so the child cannot check
    // the burst against it and keeps treating it as copied.
    expect(today.some(([key]) => String(key).includes('resp-helper'))).toBe(false)
    expect(await baseline(helper({ historyMode: 'paginated', startOrdinal: 7 }), 'past-end')).toEqual(today)
    expect(await baseline(helper({ startOrdinal: 3 }), 'legacy')).toEqual(today)
    expect(await baseline(helper({ historyMode: 'paginated', startOrdinal: 3, ordinals: false }), 'no-ordinals')).toEqual(today)
  })

  describe('a helper or fork that copied no history', () => {
    const at = (ms: number) => ts(60_000 + ms)
    const own = (extra: Record<string, unknown>, firstUsage = 400) => [
      JSON.stringify({ type: 'session_meta', timestamp: at(0), payload: {
        id: 'thread-child', session_id: 'sess-c', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5', cli_version: '0.130.0', ...extra,
      } }),
      JSON.stringify({ type: 'event_msg', timestamp: at(1), payload: { type: 'task_started', turn_id: 'c1' } }),
      JSON.stringify({ type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check the docs' }] } }),
      JSON.stringify({ type: 'token_usage_record', timestamp: at(firstUsage), payload: { response_id: 'resp-quick', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } } }),
      JSON.stringify({ type: 'event_msg', timestamp: at(firstUsage + 100), payload: { type: 'task_complete', turn_id: 'c1', duration_ms: 500 } }),
    ]
    const quick = (calls: ParsedProviderCall[]) => calls.filter(call => call.deduplicationKey.includes('resp-quick'))
    // Named by its thread id, as Codex names rollouts, so the child finds it.
    const parent = () => writeRollout('thread-sess-p', [
      meta('sess-p', {}, ts(0)), taskStarted('p1'), user('parent work'),
      JSON.stringify({ type: 'token_usage_record', timestamp: ts(10), payload: { response_id: 'resp-parent', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } } }),
      taskComplete('p1'),
    ], '01')

    for (const [name, extra] of [
      ['a helper spawned without history', { source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } } }],
      ['an older helper naming its parent', { parent_thread_id: 'thread-sess-p' }],
      ['a fork that wrote no copy', { forked_from_id: 'thread-sess-p' }],
    ] as const) {
      it(`counts the own first call of ${name}, with its prompt and turn`, async () => {
        await parent()
        await writeRollout('child', own(extra), '02')
        const calls = await parseAll()
        expect(quick(calls).map(call => [call.userMessage, call.turnId])).toEqual([['check the docs', 'sess-c:c1']])
        expect(quick(calls)[0]!.costUSD).toBeGreaterThan(0)
        expect(calls.filter(call => call.deduplicationKey.includes('resp-parent'))).toHaveLength(1)
      })
    }

    it('still drops a copy that opens with the parent\'s records, without the parent\'s start line', async () => {
      await parent()
      await writeRollout('child', [
        JSON.stringify({ type: 'session_meta', timestamp: at(0), payload: { id: 'thread-child', session_id: 'sess-c', cwd: '/Users/test/proj', model: 'gpt-5.5', forked_from_id: 'thread-sess-p' } }),
        JSON.stringify({ type: 'event_msg', timestamp: at(1), payload: { type: 'task_started', turn_id: 'p1' } }),
        JSON.stringify({ type: 'response_item', timestamp: at(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent work' }] } }),
        JSON.stringify({ type: 'token_usage_record', timestamp: at(2), payload: { response_id: 'resp-parent', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } } }),
        ...own({}).slice(1).map(row => { const parsed = JSON.parse(row); parsed.timestamp = at(20_000 + Date.parse(parsed.timestamp) - (t0 + 60_000)); return JSON.stringify(parsed) }),
      ], '02')
      const calls = await parseAll()
      expect(calls.filter(call => call.deduplicationKey.includes('resp-parent'))).toHaveLength(1)
      expect(quick(calls).map(call => call.userMessage)).toEqual(['check the docs'])
    })

    it('still drops a burst that opens with the parent\'s start line', async () => {
      await parent()
      const rows = own({ forked_from_id: 'thread-sess-p' })
      rows.splice(1, 0, JSON.stringify({ type: 'session_meta', timestamp: at(1), payload: { id: 'thread-sess-p', session_id: 'sess-p', cwd: '/Users/test/proj', model: 'gpt-5.5' } }))
      await writeRollout('child', rows, '02')
      expect(quick(await parseAll())).toHaveLength(0)
    })

    it('resumes an appended tail of such a helper the way a full parse reads it', async () => {
      await parent()
      const rows = own({ source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } } })
      const path = await writeRollout('child', rows.slice(0, 3), '02')
      const warm = join(tmpDir, 'warm')
      await parseAll(warm)
      await appendFile(path, rows.slice(3).join('\n') + '\n')
      const resumed = await parseAll(warm)
      expect(quick(resumed)).toHaveLength(1)
      expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
    })
  })

  it('reads the boundary off oversized lines the way the full decoder does', async () => {
    await parent()
    const bulk = 'fixture bulk '.repeat(4_000)
    const rows = helper({ historyMode: 'paginated', startOrdinal: 3 }).map((row, i) => {
      if (i !== 0 && i !== 3) return row
      const parsed = JSON.parse(row)
      parsed.payload.note = bulk
      return JSON.stringify(parsed)
    })
    expect(rows[0]!.length).toBeGreaterThan(32 * 1024)
    await writeRollout('helper', rows, '02')
    const calls = await parseAll()
    expect(helperCalls(calls)).toHaveLength(1)
    expect(helperCalls(calls)[0]!.userMessage).toBe('audit the parser')
  })

  it('leaves a later agent message out of a later turn\'s prompt', async () => {
    await parent()
    const rows = helper({ historyMode: 'paginated', startOrdinal: 3 })
    const extra = [
      line(7, { timestamp: ts(80_000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'h2' } }),
      line(8, { timestamp: ts(80_001), type: 'response_item', payload: { type: 'agent_message', id: 'amsg-2', author: '/root', recipient: '/root/audit', content: [{ type: 'input_text', text: 'status?' }] } }),
      line(9, { timestamp: ts(80_002), type: 'token_usage_record', payload: { response_id: 'resp-helper-2', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } } }),
    ]
    await writeRollout('helper', [...rows, ...extra], '02')
    const calls = helperCalls(await parseAll())
    expect(calls.map(call => call.userMessage)).toEqual(['audit the parser', ''])
  })

  // A newer helper (0.156+) whose copied history runs past the timestamp
  // burst: a copied tool call and prompt arrive seconds after the meta line.
  function slowCopy(opts: { cli?: string; startOrdinal?: number; firstOrdinal?: number; bigMeta?: boolean } = {}): string[] {
    const at = (ms: number) => ts(60_000 + ms)
    const base = opts.firstOrdinal ?? 0
    const rows: Array<Record<string, unknown>> = [
      { type: 'session_meta', timestamp: at(0), payload: {
        id: 'thread-helper', session_id: 'sess-p', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5',
        source: { subagent: { thread_spawn: { parent_thread_id: 'thread-sess-p' } } }, history_mode: 'paginated',
        subagent_history_start_ordinal: opts.startOrdinal ?? base + 6, ...(opts.cli ? { cli_version: opts.cli } : {}),
        ...(opts.bigMeta ? { note: 'fixture bulk '.repeat(4_000) } : {}),
      } },
      { type: 'response_item', timestamp: at(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent work' }] } },
      { type: 'event_msg', timestamp: at(3_000), payload: { type: 'task_started', turn_id: 'p2' } },
      { type: 'response_item', timestamp: at(3_001), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent follow-up' }] } },
      { type: 'response_item', timestamp: at(3_002), payload: { type: 'function_call', name: 'exec_command', call_id: 'fc-copied', arguments: '{"cmd":"ls"}' } },
      { type: 'event_msg', timestamp: at(3_003), payload: { type: 'task_complete', turn_id: 'p2', duration_ms: 3 } },
      { type: 'event_msg', timestamp: at(10_000), payload: { type: 'task_started', turn_id: 'h1' } },
      { type: 'response_item', timestamp: at(10_001), payload: { type: 'agent_message', id: 'amsg-1', author: '/root', recipient: '/root/audit', content: [{ type: 'input_text', text: 'audit the parser' }] } },
      { type: 'token_usage_record', timestamp: at(10_002), payload: { response_id: 'resp-helper', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } } },
      { type: 'event_msg', timestamp: at(10_003), payload: { type: 'task_complete', turn_id: 'h1', duration_ms: 10 } },
    ]
    return rows.map((row, i) => line(i === 0 ? base : base + i, row))
  }

  it('treats every line before the field as copied from the first line on, in a newer helper', async () => {
    await parent()
    await writeRollout('helper', slowCopy({ cli: '0.166.0' }), '02')
    const [call, ...rest] = helperCalls(await parseAll())
    expect(rest).toHaveLength(0)
    expect(call!.tools).toEqual([])
    expect(call!.userMessage).toBe('audit the parser')
    expect(call!.turnId).toBe('sess-p:h1')
  })

  it('compares the line\'s own ordinal, so a file that starts past ordinal 0 works the same', async () => {
    await parent()
    await writeRollout('helper', slowCopy({ cli: '0.166.0', firstOrdinal: 40 }), '02')
    const [call] = helperCalls(await parseAll())
    expect(call!.tools).toEqual([])
    expect(call!.userMessage).toBe('audit the parser')
  })

  it('reads the version off an oversized meta line the way the full decoder does', async () => {
    await parent()
    const rows = slowCopy({ cli: '0.166.0', bigMeta: true })
    expect(rows[0]!.length).toBeGreaterThan(32 * 1024)
    await writeRollout('helper', rows, '02')
    const [call] = helperCalls(await parseAll())
    expect(call!.tools).toEqual([])
  })

  it('keeps the timestamp rule in helpers older than 0.156, whose field covers the whole file', async () => {
    await parent()
    await writeRollout('helper', slowCopy({ cli: '0.130.0' }), '02')
    const [older] = helperCalls(await parseAll())
    expect(older!.tools).toEqual(['Bash'])
    await rm(join(tmpDir, 'sessions', '2026', '10', '02'), { recursive: true, force: true })
    await writeRollout('helper', slowCopy({}), '02')
    const [unversioned] = helperCalls(await parseAll(join(tmpDir, 'cache-unversioned')))
    expect(unversioned!.tools).toEqual(['Bash'])
  })

  it('resumes an appended tail of a newer helper as a full parse reads it', async () => {
    await parent()
    const rows = slowCopy({ cli: '0.166.0' })
    const path = await writeRollout('helper', rows.slice(0, 7), '02')
    const warm = join(tmpDir, 'warm')
    await parseAll(warm)
    await appendFile(path, rows.slice(7).join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(helperCalls(resumed)[0]?.tools).toEqual([])
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
  })

  it('resumes an appended tail at the boundary with the spawn prompt a full parse gives', async () => {
    await parent()
    const rows = helper({ historyMode: 'paginated', startOrdinal: 3 })
    const path = await writeRollout('helper', [...rows.slice(0, 4), line(4, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'h0', duration_ms: 1 } }), line(5, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'h1' } })], '02')
    const warm = join(tmpDir, 'warm')
    await parseAll(warm)
    const reorder = (s: string, ordinal: number) => s.replace(/"ordinal":\d+/, `"ordinal":${ordinal}`)
    await appendFile(path, [reorder(rows[4]!, 6), reorder(rows[5]!, 7), reorder(rows[6]!, 8)].join('\n') + '\n')
    const resumed = await parseAll(warm)
    expect(helperCalls(resumed)[0]?.userMessage).toBe('audit the parser')
    expect(JSON.stringify(resumed)).toBe(JSON.stringify(await parseAll(join(tmpDir, 'cold'))))
  })
})

describe('outside review: money', () => {
  let clock = 0
  const at = () => new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + 1000 * clock++).toISOString()
  const J = (o: unknown) => JSON.stringify(o)
  const meta = (sessionId = 'sess-1', extra: Record<string, unknown> = {}) => J({
    type: 'session_meta', timestamp: at(),
    payload: { id: `thread-${sessionId}`, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
  const taskStarted = (turnId?: string) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'task_started', ...(turnId ? { turn_id: turnId } : {}) } })
  const taskComplete = (turnId: string) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1000 } })
  const userBlocks = (blocks: unknown[]) => J({ type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'user', content: blocks } })
  const user = (text: string) => userBlocks([{ type: 'input_text', text }])
  let resp = 0
  const usage = (input = 1000, output = 100) => J({
    type: 'token_usage_record', timestamp: at(),
    payload: { response_id: `resp-${++resp}`, usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } },
  })
  const tokenCount = (total: [number, number], last: [number, number]) => J({
    type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: total[0], cached_input_tokens: 0, output_tokens: total[1], reasoning_output_tokens: 0, total_tokens: total[0] + total[1] },
      last_token_usage: { input_tokens: last[0], cached_input_tokens: 0, output_tokens: last[1], reasoning_output_tokens: 0, total_tokens: last[0] + last[1] },
    } },
  })
  const fnCall = (name: string, args: unknown = {}, namespace?: string) => J({
    type: 'response_item', timestamp: at(), payload: { type: 'function_call', name, call_id: `fc-${clock}`, arguments: J(args), ...(namespace ? { namespace } : {}) },
  })
  const execScript = (input: string) => J({ type: 'response_item', timestamp: at(), payload: { type: 'custom_tool_call', name: 'exec', call_id: `ct-${clock}`, input } })
  const item = (it: Record<string, unknown>) => J({ type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: it } })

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
      for (const source of sources) for await (const call of provider.createSessionParser!(source, seenKeys).parse()) calls.push(call)
      await flushCodexCache()
      clearCodexMemCaches()
      return calls
    })
  }
  const BIG = 'x'.repeat(40 * 1024) // pushes a line past the 32 KB compact-decoder threshold

  describe('F1 high: copied parent session_meta in a paginated reviewer file breaks reviewer dedup', () => {
    it('counts a reviewer response once when the parent also records it', async () => {
      await writeRollout('a', [
        meta(), taskStarted('t1'), user('go'),
        J({ type: 'event_msg', timestamp: at(), payload: { type: 'raw_response_completed', response_id: 'resp-shared',
          guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
          token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 4300 } } }),
        usage(), taskComplete('t1'),
      ])
      await writeRollout('b', [
        J({ type: 'session_meta', ordinal: 0, timestamp: at(), payload: { id: 'thread-review', session_id: 'sess-1', cwd: '/Users/test/proj', model: 'gpt-5.4-mini',
          thread_source: 'guardian_review', parent_thread_id: 'thread-sess-1', history_mode: 'paginated', subagent_history_start_ordinal: 2, cli_version: '0.178.0' } }),
        // the parent's own meta, copied with its history
        J({ type: 'session_meta', ordinal: 1, timestamp: at(), payload: { id: 'thread-sess-1', session_id: 'sess-1', cwd: '/Users/test/proj', model: 'gpt-5.5' } }),
        J({ type: 'token_usage_record', ordinal: 2, timestamp: at(), payload: { response_id: 'resp-shared', usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 0 } } }),
      ])
      const calls = await parseAll()
      expect(calls.filter(c => c.deduplicationKey.includes('resp-shared'))).toHaveLength(1)
    })
  })

  describe('F8 low: Flex calls price searches at the $0.01 default, not the published price', () => {
    it('keeps a row\'s published search price under flex', () => {
      const model = 'azure/gpt-5.6-sol' // a row with flex rates and a $0.014 search
      const costs = getModelCosts(model)!
      expect(costs.flex).toBeDefined()
      expect(costs.publishedWebSearchCostPerRequest).toBe(0.014)
      expect(calculateCost(model, 0, 0, 0, 0, 1, 'flex', 0, 'codex')).toBeCloseTo(0.014, 10)
    })
  })

  describe('F9 low: a search first recorded in progress is never priced when it completes', () => {
    it('prices the completed status of a search seen in progress', async () => {
      const ws = (status: string) => J({ type: 'response_item', timestamp: at(), payload: { type: 'web_search_call', id: 'ws-1', status, action: { type: 'search', query: 'q' } } })
      await writeRollout('a', [meta(), taskStarted('t1'), user('look'), ws('in_progress'), ws('completed'), usage(), taskComplete('t1')])
      const [call] = await parseAll()
      expect(call!.webSearchRequests).toBe(1)
    })
  })

  describe('token_count-only rollouts', () => {
    it('price each event at its last_token_usage, not at the advance of the total', async () => {
      // Real rollouts show the two equal on every advancing event; when they
      // differ, the event's own usage is what is priced.
      await writeRollout('a', [
        meta('sess-1', { cli_version: '0.120.0' }), taskStarted('t1'), user('go'),
        tokenCount([1000, 100], [1000, 100]),
        tokenCount([2700, 280], [1000, 100]),
        taskComplete('t1'),
      ])
      const calls = await parseAll()
      expect(calls.reduce((s, c) => s + c.inputTokens, 0)).toBe(2000)
      expect(calls.reduce((s, c) => s + c.outputTokens, 0)).toBe(200)
    })
  })

})

describe('money check: searches and reviewer usage', () => {
  let clock = 0
  const at = () => new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + 1000 * clock++).toISOString()
  const meta = (sessionId = 'sess-1', extra: Record<string, unknown> = {}, timestamp = at()) => JSON.stringify({
    type: 'session_meta', timestamp,
    payload: { id: `thread-${sessionId}`, cwd: '/Users/test/proj', originator: 'codex_exec', session_id: sessionId, model: 'gpt-5.5', ...extra },
  })
  const taskStarted = (turnId: string) => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'task_started', turn_id: turnId } })
  const taskComplete = (turnId: string) => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1000 } })
  const user = (text: string) => JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
  let resp = 0
  const usage = (opts: { timestamp?: string; id?: string } = {}) => JSON.stringify({
    type: 'token_usage_record', timestamp: opts.timestamp ?? at(),
    payload: { response_id: opts.id ?? `resp-${++resp}`, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } },
  })
  let ids = 0
  const searchItem = (action: Record<string, unknown>, id = `ws-item-${++ids}`, timestamp = at()) => JSON.stringify({
    type: 'event_msg', timestamp, payload: { type: 'item_completed', item: { type: 'WebSearch', id, query: 'q', action } },
  })
  const searchCall = (action: Record<string, unknown>, id?: string, status = 'completed', timestamp = at()) => JSON.stringify({
    type: 'response_item', timestamp, payload: { type: 'web_search_call', ...(id ? { id } : {}), status, action },
  })
  const tier = (serviceTier: string) => JSON.stringify({
    type: 'event_msg', timestamp: at(), payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.5', service_tier: serviceTier } },
  })
  const SEARCH = { type: 'search', query: 'q', queries: ['q'] }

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
      for (const source of sources) for await (const call of provider.createSessionParser!(source, seenKeys).parse()) calls.push(call)
      await flushCodexCache()
      clearCodexMemCaches()
      return calls
    })
  }
  const tokenCost = (speed: 'standard' | 'fast' = 'standard') => calculateCost('gpt-5.5', 1000, 100, 0, 0, 0, speed, 0, 'codex')
  const sum = (calls: ParsedProviderCall[]) => ({ calls: calls.length, searches: calls.reduce((n, c) => n + c.webSearchRequests, 0), cost: +calls.reduce((n, c) => n + c.costUSD, 0).toFixed(9) })

  describe('F1: a search on a Fast (priority tier) turn', () => {
    it('costs the published per-query price, not that price times the token speed multiplier', async () => {
      expect(getModelCosts('gpt-5.5')).toMatchObject({ webSearchCostPerRequest: 0.01, webSearchCostIsExplicit: true })
      await writeRollout('a', [meta(), tier('priority'), taskStarted('t1'), user('look it up'), searchItem(SEARCH), searchCall(SEARCH), usage(), taskComplete('t1')])
      const [call] = await parseAll()
      expect(call!.speed).toBe('fast')
      expect(call!.webSearchRequests).toBe(1)
      // LiteLLM publishes one flat price per query; priority processing reprices tokens only.
      expect(call!.costUSD - tokenCost('fast')).toBeCloseTo(0.01, 9)
    })
  })

  describe('F2: an append resume that lands between a search item and its id-less mirror', () => {
    it('prices the search once, as a cold parse does', async () => {
      const head = [meta(), taskStarted('t1'), user('look it up'), searchItem(SEARCH)]
      const tail = [searchCall(SEARCH), usage(), taskComplete('t1')]
      const path = await writeRollout('a', head)
      const warm = join(tmpDir, 'warm')
      await parseAll(warm)
      await appendFile(path, tail.join('\n') + '\n')
      const resumed = await parseAll(warm)
      const cold = await parseAll(join(tmpDir, 'cold'))
      expect(sum(cold)).toEqual({ calls: 1, searches: 1, cost: +(tokenCost() + 0.01).toFixed(9) })
      expect(sum(resumed)).toEqual(sum(cold))
    })
  })

  describe('F3: a thread continued in a second rollout that repeats the first one\'s lines', () => {
    it('does not price the repeated search again on the first new call', async () => {
      const t0 = Date.UTC(2026, 9, 2, 10, 0, 0)
      const ts = (ms: number) => new Date(t0 + ms).toISOString()
      const history = [
        JSON.stringify({ type: 'event_msg', timestamp: ts(100), payload: { type: 'task_started', turn_id: 'p1' } }),
        searchItem(SEARCH, 'ws-old', ts(1000)), searchCall(SEARCH, undefined, 'completed', ts(1001)),
        usage({ timestamp: ts(2000), id: 'resp-old' }),
        JSON.stringify({ type: 'event_msg', timestamp: ts(2100), payload: { type: 'task_complete', turn_id: 'p1', duration_ms: 1000 } }),
      ]
      await writeRollout('one', [meta('sess-p', {}, ts(0)), ...history], '01')
      // Same thread id, no fork marker: the resumed file carries the old lines, then a new turn.
      await writeRollout('two', [
        meta('sess-p', {}, ts(0)), ...history,
        JSON.stringify({ type: 'event_msg', timestamp: ts(90_000), payload: { type: 'task_started', turn_id: 'p2' } }),
        usage({ timestamp: ts(91_000), id: 'resp-new' }),
        JSON.stringify({ type: 'event_msg', timestamp: ts(92_000), payload: { type: 'task_complete', turn_id: 'p2', duration_ms: 1000 } }),
      ], '02')
      const calls = await parseAll()
      expect(calls).toHaveLength(2)
      expect(sum(calls).searches).toBe(1)
      expect(sum(calls).cost).toBe(+(2 * tokenCost() + 0.01).toFixed(9))
    })
  })

  describe('F4: a reviewer rollout that also holds a copied session_meta', () => {
    const reviewUsage = (responseId: string) => JSON.stringify({
      type: 'event_msg', timestamp: at(),
      payload: { type: 'raw_response_completed', response_id: responseId, guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
        token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 4300 }, usage_metadata: null },
    })
    it('still counts a response its parent also records once', async () => {
      await writeRollout('a', [meta(), taskStarted('t1'), user('go'), reviewUsage('resp-shared'), usage(), taskComplete('t1')])
      await writeRollout('b', [
        JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-review', session_id: 'sess-review', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.4-mini',
          thread_source: 'guardian_review', parent_thread_id: 'thread-sess-1', source: { subagent: { other: 'guardian' } } } }),
        // The parent's own meta line, kept by the history copy (agent/history.rs keeps SessionMeta).
        meta(),
        taskStarted('r1'),
        JSON.stringify({ type: 'token_usage_record', timestamp: at(), payload: { response_id: 'resp-shared', usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100 } } }),
        taskComplete('r1'),
      ])
      const calls = await parseAll()
      // The parent's own call and the one reviewer response: two calls, not three.
      expect(calls.map(call => [call.model, call.deduplicationKey])).toHaveLength(2)
    })
  })

  describe('F6: a fork rollout read before its parent', () => {
    it('prices the copied search once', async () => {
      const t0 = Date.UTC(2026, 9, 2, 10, 0, 0)
      const ts = (ms: number) => new Date(t0 + ms).toISOString()
      const parentSearch = [searchItem(SEARCH, 'ws-parent', ts(1000)), searchCall(SEARCH, undefined, 'completed', ts(1001))]
      const parentUsage = (timestamp: string) => usage({ timestamp, id: 'resp-parent' })
      // 'a-fork' sorts before 'b-parent'.
      await writeRollout('a-fork', [
        meta('sess-f', { id: 'thread-fork', forked_from_id: 'thread-sess-p' }, ts(60_000)),
        searchItem(SEARCH, 'ws-parent', ts(60_001)), searchCall(SEARCH, undefined, 'completed', ts(60_001)), parentUsage(ts(60_002)),
        JSON.stringify({ type: 'event_msg', timestamp: ts(69_000), payload: { type: 'task_started', turn_id: 'f1' } }),
        usage({ timestamp: ts(70_000), id: 'resp-fork' }),
        JSON.stringify({ type: 'event_msg', timestamp: ts(71_000), payload: { type: 'task_complete', turn_id: 'f1', duration_ms: 1000 } }),
      ], '01')
      await writeRollout('b-parent', [
        meta('sess-p', {}, ts(0)),
        JSON.stringify({ type: 'event_msg', timestamp: ts(100), payload: { type: 'task_started', turn_id: 'p1' } }),
        ...parentSearch, parentUsage(ts(2000)),
        JSON.stringify({ type: 'event_msg', timestamp: ts(2100), payload: { type: 'task_complete', turn_id: 'p1', duration_ms: 1000 } }),
      ], '01')
      const calls = await parseAll()
      expect(sum(calls)).toEqual({ calls: 2, searches: 1, cost: +(2 * tokenCost() + 0.01).toFixed(9) })
    })
  })

  describe('F7: a search in a turn whose first usage is a rate-limit ping estimate', () => {
    const ping = () => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: null } })
    const assistant = (text: string) => JSON.stringify({ type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    it('is priced once when measured usage replaces the estimate', async () => {
      await writeRollout('a', [meta(), taskStarted('t1'), user('look it up'), searchItem(SEARCH), searchCall(SEARCH), assistant('found it'), ping(), searchItem(SEARCH), searchCall(SEARCH), usage(), taskComplete('t1')])
      const calls = await parseAll()
      expect(sum(calls).searches).toBe(2)
      expect(sum(calls).cost).toBe(+(calls.length * tokenCost() + 0.02).toFixed(9))
    })
  })

  // Every prefix of one rollout, parsed warm, then the rest appended: money must match a cold parse.
  describe('F5: append resume at every line of a rollout with searches and reviewer usage', () => {
    it('gives the calls, searches and cost of a cold parse wherever the file was cut', async () => {
      const reviewUsage = (responseId: string) => JSON.stringify({
        type: 'event_msg', timestamp: at(),
        payload: { type: 'raw_response_completed', response_id: responseId, guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
          token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 4300 }, usage_metadata: null },
      })
      const lines = [
        meta(), taskStarted('t1'), user('look it up'),
        searchItem(SEARCH), searchCall(SEARCH),
        usage(),
        searchItem(SEARCH, 'ws-twin'), searchCall(SEARCH, 'ws-twin'),
        reviewUsage('resp-review-1'),
        searchItem(SEARCH, 'ws-failed'), searchCall(SEARCH, 'ws-failed', 'failed'),
        usage(),
        searchItem(SEARCH), searchCall(SEARCH, undefined, 'failed'),
        searchItem(SEARCH), searchCall(SEARCH),
        taskComplete('t1'),
        taskStarted('t2'), user('again'), reviewUsage('resp-review-2'), searchCall(SEARCH, 'ws-late'), usage(), searchItem(SEARCH), searchCall(SEARCH), taskComplete('t2'),
      ]
      const path = await writeRollout('a', lines)
      const cold = sum(await parseAll(join(tmpDir, 'cold')))
      const bad: Array<{ cut: number; after: string; got: ReturnType<typeof sum> }> = []
      for (let cut = 1; cut < lines.length; cut++) {
        await writeFile(path, lines.slice(0, cut).join('\n') + '\n')
        const warm = join(tmpDir, `warm-${cut}`)
        await parseAll(warm)
        await appendFile(path, lines.slice(cut).join('\n') + '\n')
        const got = sum(await parseAll(warm))
        if (JSON.stringify(got) !== JSON.stringify(cold)) bad.push({ cut, after: JSON.parse(lines[cut - 1]!).payload.type ?? JSON.parse(lines[cut - 1]!).type, got })
      }
      expect({ cold, bad }).toEqual({ cold, bad: [] })
    })
  })

  describe('F8: a search count on a call of another provider', () => {
    it('is priced as it was before this change', () => {
      // main and the counts branch: 0.01 for every model. Claude Code through a
      // non-Anthropic backend, OpenClaude and Command Code carry search counts.
      for (const model of ['claude-sonnet-4-5', 'claude-opus-4-6', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gpt-4.1']) {
        expect([model, calculateCost(model, 0, 0, 0, 0, 1, 'standard', 0, 'claude')]).toEqual([model, 0.01])
      }
    })
  })

  describe('F9: a search call record written first in progress, then completed, under one id', () => {
    it('is priced once it completed', async () => {
      await writeRollout('a', [meta(), taskStarted('t1'), user('look it up'), searchCall(SEARCH, 'ws-1', 'in_progress'), searchCall(SEARCH, 'ws-1', 'completed'), usage(), taskComplete('t1')])
      const calls = await parseAll()
      expect(sum(calls)).toEqual({ calls: 1, searches: 1, cost: +(tokenCost() + 0.01).toFixed(9) })
    })
  })

  describe('F10: a reviewer rollout with usage records and their token_count twins, beside its parent', () => {
    const reviewUsage = (responseId: string) => JSON.stringify({
      type: 'event_msg', timestamp: at(),
      payload: { type: 'raw_response_completed', response_id: responseId, guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
        token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 4300 }, usage_metadata: null },
    })
    const twin = (total: number) => JSON.stringify({ type: 'event_msg', timestamp: at(), payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: total * 4000, cached_input_tokens: total * 1000, output_tokens: total * 300, reasoning_output_tokens: total * 100, total_tokens: total * 4300 },
      last_token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 4300 } } } })
    const record = (id: string) => JSON.stringify({ type: 'token_usage_record', timestamp: at(), payload: { response_id: id, model: 'gpt-5.4-mini', usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100 } } })
    const reviewCost = calculateCost('gpt-5.4-mini', 3000, 300, 0, 1000, 0, 'standard', 0, 'codex')
    for (const [parentName, reviewName] of [['a', 'b'], ['b', 'a']]) {
      it(`counts each reviewer response once, parent file ${parentName === 'a' ? 'first' : 'second'}`, async () => {
        await writeRollout(parentName!, [meta(), taskStarted('t1'), user('go'), reviewUsage('resp-r1'), reviewUsage('resp-r2'), usage(), taskComplete('t1')])
        await writeRollout(reviewName!, [
          JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-review', session_id: 'sess-review', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.4-mini',
            thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } } }),
          taskStarted('r1'), record('resp-r1'), twin(1), record('resp-r2'), twin(2), taskComplete('r1'),
        ])
        const calls = await parseAll()
        expect(sum(calls)).toEqual({ calls: 3, searches: 0, cost: +(tokenCost() + 2 * reviewCost).toFixed(9) })
      })
    }
  })

})

// Dedup keys are what sync pushes. A call 0.9.29 counted must keep the key it
// gave it, or a sync over that window sends it again under a new one. The
// expected keys below are the 0.9.29 rule: the forked-from (else own) thread of
// the LAST session_meta line read, and its session id for estimates.
describe('dedup keys stay those 0.9.29 gave', () => {
  const record = (id: string) => JSON.stringify({ type: 'token_usage_record', timestamp: at(), payload: { response_id: id, model: 'gpt-5.4-mini', usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100 } } })
  const reviewUsage = (responseId: string) => JSON.stringify({
    type: 'event_msg', timestamp: at(),
    payload: { type: 'raw_response_completed', response_id: responseId, guardian: { parent_turn_id: 't1', model: 'gpt-5.4-mini', incomplete_error: false },
      token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 4300 }, usage_metadata: null },
  })
  const keys = (calls: ParsedProviderCall[]) => calls.map(call => call.deduplicationKey).sort()

  it('keys a helper that holds its parent\'s copied start line by the last start line, as before', async () => {
    // Own start line, then the parent's (a depth-2 helper of a depth-1 helper).
    await writeRollout('helper', [
      JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-c', session_id: 'sess-root', forked_from_id: 'thread-p', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5', history_mode: 'paginated', cli_version: '0.156.1' } }),
      JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-p', session_id: 'sess-root', forked_from_id: 'thread-root', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.5', history_mode: 'paginated', cli_version: '0.156.1' } }),
      taskStarted('c1'), user('go'), record('resp-c1'), taskComplete('c1'),
    ])
    clock += 60
    expect(keys(await parseAll())).toEqual(['codex:thread-root:response:resp-c1'])
  })

  for (const named of [true, false]) {
    it(`keys a reviewer's own responses as before, ${named ? 'naming' : 'not naming'} its parent`, async () => {
      await writeRollout('review', [
        JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-review', session_id: 'sess-review', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.4-mini',
          thread_source: 'guardian_review', ...(named ? { parent_thread_id: 'thread-sess-1' } : {}), source: { subagent: { other: 'guardian' } } } }),
        // Past the opening burst: no parent rollout is on disk here.
        ...(clock += 60, []),
        taskStarted('r1'), record('resp-r1'), taskComplete('r1'),
      ])
      expect(keys(await parseAll())).toEqual([`codex:${named ? 'thread-sess-1' : 'thread-review'}:response:resp-r1`])
    })
  }

  for (const [parentName, reviewName] of [['a', 'b'], ['b', 'a']]) {
    it(`keeps the reviewer's key when its parent also records the response, parent file ${parentName === 'a' ? 'first' : 'second'}`, async () => {
      await writeRollout(parentName!, [meta(), taskStarted('t1'), user('go'), reviewUsage('resp-r1'), usage(), taskComplete('t1')])
      await writeRollout(reviewName!, [
        JSON.stringify({ type: 'session_meta', timestamp: at(), payload: { id: 'thread-review', session_id: 'sess-review', cwd: '/Users/test/proj', originator: 'codex_exec', model: 'gpt-5.4-mini',
          thread_source: 'guardian_review', parent_thread_id: 'thread-sess-1', source: { subagent: { other: 'guardian' } } } }),
        taskStarted('r1'), record('resp-r1'), taskComplete('r1'),
      ])
      const calls = await parseAll()
      expect(calls).toHaveLength(2)
      expect(keys(calls)).toContain('codex:thread-sess-1:response:resp-r1')
    })
  }
})
